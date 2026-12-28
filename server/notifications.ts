import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginHookEvents, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { z } from "zod";

const metadataSchema = z.object({
  version: z.literal(1),
  profileId: z.string().min(1),
  notifyParentId: z.string().min(1).nullable(),
  detached: z.boolean(),
  createdAt: z.string(),
});

export const CALLBACK_DELIVERY = "queue" as const;

export function getSubscription(agent: PluginHookAgent) {
  const parsed = metadataSchema.safeParse(agent.metadata?.profileDispatch);
  if (!parsed.success || !parsed.data.notifyParentId || agent.parentAgentId !== parsed.data.notifyParentId) return null;
  return parsed.data;
}

export class BoundedKeys {
  private readonly keys = new Set<string>();

  constructor(private readonly limit = 500) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("去重集合容量必须为正整数。");
  }

  get size() { return this.keys.size; }
  has(key: string) { return this.keys.has(key); }
  delete(key: string) { this.keys.delete(key); }
  clear() { this.keys.clear(); }

  claim(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    if (this.keys.size > this.limit) this.keys.delete(this.keys.values().next().value!);
    return true;
  }
}

export const MAX_REPLY_CHARS = 3500;
export const MAX_TIMELINE_PAGES = 8;

export function truncateText(text: string, limit = MAX_REPLY_CHARS): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

type Timeline = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
type TimelineCursor = NonNullable<Timeline["startCursor"]>;
type TimelineRefetchOptions = NonNullable<Parameters<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>[0]>;
export type TimelineEntry = Pick<Timeline["entries"][number], "turnId" | "seqEnd" | "item">;

export type ReplyStatus = "ok" | "missing" | "no_reply" | "read_error";

export interface TurnReply {
  status: ReplyStatus;
  /** 目标 turn 最后一条非空 assistant_message 原文；仅 status 为 ok 时非空。 */
  text: string;
  /** 不可得时的机器可读原因，例如 turn_id_missing / no_assistant_message / read_failed。 */
  reason?: string;
}

export interface ReplyReadRetryOptions {
  attempts?: number;
  deadlineMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export interface ParentNotificationOptions {
  maxReplyChars?: number;
  maxTimelinePages?: number;
  retry?: ReplyReadRetryOptions;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface ResolvedRetry {
  attempts: number;
  deadlineMs: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

function resolveRetry(options?: ReplyReadRetryOptions): ResolvedRetry {
  const attempts = Math.max(1, Math.floor(options?.attempts ?? 4));
  const deadlineMs = Math.max(0, options?.deadlineMs ?? 3000);
  const initialDelayMs = Math.max(0, options?.initialDelayMs ?? 150);
  const maxDelayMs = Math.max(initialDelayMs, options?.maxDelayMs ?? 600);
  return { attempts, deadlineMs, initialDelayMs, maxDelayMs };
}

interface ExtractedReply {
  found: boolean;
  text: string;
}

/** 只读取目标 turn 中按 seqEnd 最新的非空 assistant_message，忽略 reasoning/tool/user/notification。 */
export function extractTurnReply(entries: readonly TimelineEntry[], turnId: string | null): ExtractedReply {
  if (!turnId) return { found: false, text: "" };
  let finalReply = "";
  let lastSequence = -Infinity;
  for (const entry of entries) {
    if (entry.turnId !== turnId || entry.item.type !== "assistant_message") continue;
    const text = entry.item.text;
    if (!text.trim()) continue;
    if (entry.seqEnd >= lastSequence) {
      finalReply = text;
      lastSequence = entry.seqEnd;
    }
  }
  return finalReply ? { found: true, text: finalReply } : { found: false, text: "" };
}

export function extractFinalReply(entries: readonly TimelineEntry[], turnId: string | null, limit = MAX_REPLY_CHARS): string {
  const reply = extractTurnReply(entries, turnId);
  return reply.found ? truncateText(reply.text, limit) : "";
}

interface ScanResult {
  status: "ok" | "no_reply" | "missing";
  text: string;
  reason?: string;
  pagesRead: number;
}

function cancelledError() {
  return new Error("callback operation cancelled");
}

function withDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  now: () => number,
  signal: AbortSignal,
  timeoutMessage = "timeline read deadline exceeded",
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(cancelledError());
      return;
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      reject(new Error(timeoutMessage));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(cancelledError()));
    timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), remaining);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

/**
 * 从 tail 单页开始，需要时按 startCursor 向 before 有界分页，直到定位目标 turn 的最后助手正文，
 * 或确认目标 turn 已完整扫描且无助手正文。不会拉取全历史，也不保留 reasoning/tool/user 正文。
 */
async function scanTurnReply(
  timeline: ReturnType<PaseoApi["agents"]["ref"]>["timeline"],
  turnId: string,
  deadline: number,
  signal: AbortSignal,
  maxPages: number,
  now: () => number,
): Promise<ScanResult> {
  let sawTarget = false;
  let cursor: TimelineCursor | undefined;
  let pagesRead = 0;
  const visitedCursors = new Set<string>();
  const missing = (reason: string): ScanResult => ({ status: "missing", text: "", reason, pagesRead });
  const noReply = (): ScanResult => ({ status: "no_reply", text: "", reason: "no_assistant_message", pagesRead });

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    if (signal.aborted) throw cancelledError();
    let options: TimelineRefetchOptions;
    if (pageIndex === 0) options = { direction: "tail", limit: 1, wholeTurns: true };
    else if (cursor) options = { direction: "before", cursor, limit: 1, wholeTurns: true };
    else return missing("page_cursor_missing");
    const page = await withDeadline(timeline.refetch(options), deadline, now, signal);
    pagesRead += 1;
    if (page.reset || page.staleCursor || page.gap) throw new Error("timeline page cursor invalid");
    const entries = page.entries;
    const extracted = extractTurnReply(entries, turnId);
    if (extracted.found) return { status: "ok", text: extracted.text, pagesRead };

    const hasTarget = entries.some((entry) => entry.turnId === turnId);
    if (hasTarget) {
      sawTarget = true;
      // 同一页混入其他 turn 时只把更旧 turn 的条目当作“已越过目标 turn 起点”，
      // 更晚 turn 的条目不代表目标 turn 的较早分页已经读完。
      const earliestTargetSeq = Math.min(
        ...entries.filter((entry) => entry.turnId === turnId).map((entry) => entry.seqEnd),
      );
      const hasOlderTurn = entries.some((entry) =>
        typeof entry.turnId === "string" && entry.turnId !== turnId && entry.seqEnd < earliestTargetSeq,
      );
      if (hasOlderTurn) return noReply();
    } else if (sawTarget && entries.length > 0) {
      // 继续向旧页扫描后已越过目标 turn 起点，目标 turn 内没有助手正文。
      return noReply();
    }

    if (!page.hasOlder) return sawTarget ? noReply() : missing("turn_not_found");
    const nextCursor = page.startCursor;
    if (!nextCursor) return missing("page_cursor_missing");
    const cursorKey = `${nextCursor.epoch}:${nextCursor.seq}`;
    if (visitedCursors.has(cursorKey)) return missing("page_cursor_repeated");
    visitedCursors.add(cursorKey);
    cursor = nextCursor;
  }
  // 分页预算耗尽时不能断言“真的无回复”，只能标记为缺失。
  return missing("page_budget_exhausted");
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

interface ReadContext {
  paseo: PaseoApi;
  agentId: string;
  turnId: string | null;
  signal: AbortSignal;
  maxPages: number;
  retry: ResolvedRetry;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function readTurnReply(context: ReadContext): Promise<TurnReply> {
  const { paseo, agentId, turnId, signal, maxPages, retry, now, sleep } = context;
  if (!turnId) return { status: "missing", text: "", reason: "turn_id_missing" };
  const timeline = paseo.agents.ref(agentId).timeline;
  const deadline = now() + retry.deadlineMs;
  let lastResult: TurnReply | undefined;
  let lastError: unknown;
  let nextDelay = retry.initialDelayMs;

  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    if (signal.aborted) return { status: "read_error", text: "", reason: "cancelled" };
    if (attempt > 1 && now() >= deadline) break;
    try {
      const scan = await scanTurnReply(timeline, turnId, deadline, signal, maxPages, now);
      if (scan.status === "ok") return { status: "ok", text: scan.text };
      lastResult = { status: scan.status, text: "", reason: scan.reason };
      lastError = undefined;
    } catch (error) {
      if (signal.aborted) return { status: "read_error", text: "", reason: "cancelled" };
      lastError = error;
      console.error(
        `[paseo-profile-dispatch] 子 Agent ${agentId} turn ${turnId} 最终回复读取失败（第 ${attempt}/${retry.attempts} 次）`,
        error,
      );
    }
    if (attempt >= retry.attempts) break;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const delay = Math.min(nextDelay, retry.maxDelayMs, remaining);
    if (delay > 0) await sleep(delay, signal);
    if (signal.aborted) return { status: "read_error", text: "", reason: "cancelled" };
    nextDelay = Math.min(Math.max(nextDelay * 2, 1), retry.maxDelayMs);
  }

  if (lastError !== undefined) return { status: "read_error", text: "", reason: "read_failed" };
  return lastResult ?? { status: "missing", text: "", reason: "turn_not_found" };
}

async function sendWithRetry(
  send: () => Promise<void>,
  signal: AbortSignal,
  retry: ResolvedRetry,
  now: () => number,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<void> {
  const deadline = now() + retry.deadlineMs;
  let nextDelay = retry.initialDelayMs;
  let lastError: unknown;
  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    if (signal.aborted) throw new Error("send cancelled");
    if (attempt > 1 && now() >= deadline) break;
    try {
      // 超时/取消只释放本次等待、串行队列与去重，不宣称对端未收到：迟到的 RPC 仍可能实际送达，
      // 依赖前端 agent+turn/request 去重与后续显式重试，而不是超时后在同一轮盲目重发。
      await withDeadline(send(), deadline, now, signal, "callback send deadline exceeded; delivery status unknown");
      return;
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw error;
    }
    if (attempt >= retry.attempts) break;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const delay = Math.min(nextDelay, retry.maxDelayMs, remaining);
    if (delay > 0) await sleep(delay, signal);
    if (signal.aborted) throw new Error("send cancelled");
    nextDelay = Math.min(Math.max(nextDelay * 2, 1), retry.maxDelayMs);
  }
  throw lastError instanceof Error ? lastError : new Error("回调发送失败");
}

function callbackMessage(agent: PluginHookAgent, profileId: string, event: string, detail: Record<string, unknown>) {
  return "Paseo Profile 派发回调：\n" + JSON.stringify({
    version: 1,
    event,
    agentId: agent.id,
    title: agent.title,
    profileId,
    ...detail,
  }, null, 2);
}

const TURN_CALLBACK_INSTRUCTION = "请直接消费本回调，不要仅因收到回调而调用 get_status/get_activity；若同时收到 Paseo 内置子 Agent 完成通知，按 agentId+turnId 判定为重复事件并忽略，不要重复处理。仅当 replyStatus 非 ok 或 replyTruncated=true 时按 replyGuidance 做一次有界补读；正常完整结果无需额外查询。";

function readActivityCall(agentId: string): string {
  return `get_agent_activity({ agentId: ${JSON.stringify(agentId)}, limit: 200 })`;
}

const SUMMARY_NOTE = "最近活动摘要，无 turnId 参数且可能截断，不能当作精确全文接口";

function buildReplyGuidance(agentId: string, turnId: string | null, status: Exclude<ReplyStatus, "ok">): string {
  if (status === "no_reply") {
    return `已完整扫描目标 turn（agentId=${agentId}、turnId=${turnId}）但未找到助手正文回复（replyStatus=no_reply，已排除 reasoning、工具与空消息；可能是确实无回复、取消或仅工具执行）。如需复核，可仅针对该 agentId 调用一次 ${readActivityCall(agentId)} 获取${SUMMARY_NOTE}，在摘要中按 turnId=${turnId} 过滤确认一次；仍不可得则停止，不要轮询。`;
  }
  if (status === "read_error") {
    return `timeline 读取失败且已做有限重试（agentId=${agentId}、turnId=${turnId}，replyStatus=read_error）。如需补读，可仅针对该 agentId 调用一次 ${readActivityCall(agentId)} 获取${SUMMARY_NOTE}，在摘要中按 turnId=${turnId} 过滤 assistant_message 一次；仍不可得则停止，不要轮询。`;
  }
  if (!turnId) {
    return `未提供 turnId，无法定位目标 turn（agentId=${agentId}，replyStatus=missing）。如需补读，可仅针对 agentId=${agentId} 调用一次 ${readActivityCall(agentId)} 获取${SUMMARY_NOTE}；仍无法定位则停止，不要轮询。`;
  }
  return `在有限分页与有限重试内未读取到目标 turn（agentId=${agentId}、turnId=${turnId}，replyStatus=missing）。如需补读，可仅针对该 agentId 调用一次 ${readActivityCall(agentId)} 获取${SUMMARY_NOTE}，在摘要中按 turnId=${turnId} 过滤 assistant_message 一次；仍不可得则停止，不要循环重试。`;
}

export function buildTurnMessage(
  agent: PluginHookAgent,
  profileId: string,
  turnId: string | null,
  outcome: PluginTurnOutcome,
  reply: TurnReply,
  maxReplyChars = MAX_REPLY_CHARS,
): string {
  const status: ReplyStatus = reply.status === "ok" && !reply.text.trim() ? "no_reply" : reply.status;
  const rawText = status === "ok" ? reply.text : "";
  const originalLength = rawText.length;
  const replyTruncated = status === "ok" && originalLength > maxReplyChars;
  const needsRead = status !== "ok" || replyTruncated;
  const missingReason = reply.reason ?? (
    status === "no_reply" ? "no_assistant_message" : status === "read_error" ? "read_failed" : "turn_not_found"
  );
  return callbackMessage(agent, profileId, "turn.after", {
    turnId,
    outcome: outcome.kind,
    ...(outcome.kind === "failed" ? { error: truncateText(outcome.error.message, 1000), errorCode: outcome.error.code ?? null } : {}),
    ...(outcome.kind === "canceled" ? { reason: truncateText(outcome.reason, 1000) } : {}),
    replyStatus: status,
    ...(status === "ok"
      ? {
          finalReply: replyTruncated ? truncateText(rawText, maxReplyChars) : rawText,
          replyTruncated,
          originalLength,
        }
      : { replyReason: missingReason }),
    ...(needsRead
      ? {
          replyRead: {
            agentId: agent.id,
            turnId,
            via: "get_agent_activity.summary",
            maxReplyChars,
          },
          replyGuidance: status === "ok"
            ? `回复原始长度 ${originalLength} 字符，超过 ${maxReplyChars} 字符预算，已保留前 ${maxReplyChars} 字符（replyTruncated=true）。如需补读剩余内容，可仅针对 agentId=${agent.id} 调用一次 ${readActivityCall(agent.id)} 获取${SUMMARY_NOTE}，在摘要中按 turnId=${turnId} 过滤 assistant_message 一次；仍不可得则停止，不要轮询或读取其他 turn。`
            : buildReplyGuidance(agent.id, turnId, status),
        }
      : {}),
    instruction: TURN_CALLBACK_INSTRUCTION,
  });
}

type PermissionRequest = PluginHookEvents["agent.permission.before"]["request"];

export function buildPermissionMessage(agent: PluginHookAgent, profileId: string, request: PermissionRequest) {
  return callbackMessage(agent, profileId, "permission.before", {
    requestId: request.id,
    kind: request.kind,
    requestName: request.name,
    summary: truncateText([request.title, request.description,
      request.input ? JSON.stringify(request.input) : undefined].filter(Boolean).join("\n"), 1500),
    instruction: "子 Worker 触发权限请求，请直接处理本回调；若随后收到同一 requestId 的 Paseo 内置通知，按 agentId+requestId 忽略重复。请用 list_pending_permissions / respond_to_permission 查看并处理；不要轮询。",
  });
}

export function buildCloseMessage(agent: PluginHookAgent, profileId: string) {
  return callbackMessage(agent, profileId, "close.after", {
    summary: "子 Worker 已关闭，尚未成功回流 turn 最终状态。",
    instruction: "请直接消费本关闭回调；若同时收到同一 agentId 的 Paseo 内置关闭通知，按 agentId 忽略重复；不要轮询。",
  });
}

export function registerParentNotifications(server: PluginServerContext, options: ParentNotificationOptions = {}) {
  const turns = new BoundedKeys();
  const permissions = new BoundedKeys();
  const finalReports = new BoundedKeys(5000);
  const queues = new Map<string, Promise<void>>();
  const controllers = new Set<AbortController>();
  const maxReplyChars = Math.max(1, Math.floor(options.maxReplyChars ?? MAX_REPLY_CHARS));
  const maxTimelinePages = Math.max(1, Math.floor(options.maxTimelinePages ?? MAX_TIMELINE_PAGES));
  const retry = resolveRetry(options.retry);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  let disposed = false;

  // 同一 Agent 的观察钩子串行发送，防止 close 与尚在读取 timeline 的 turn 重复通知。
  async function safely(agentId: string, hookSignal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<void>) {
    if (disposed) return;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (hookSignal) {
      if (hookSignal.aborted) controller.abort();
      else hookSignal.addEventListener("abort", onAbort, { once: true });
    }
    controllers.add(controller);
    const release = () => {
      controllers.delete(controller);
      hookSignal?.removeEventListener("abort", onAbort);
    };
    const pending = (queues.get(agentId) ?? Promise.resolve())
      .then(async () => {
        if (disposed || controller.signal.aborted) return;
        await work(controller.signal);
      })
      .catch((error) => {
        if (!disposed && !controller.signal.aborted) {
          console.error(`[paseo-profile-dispatch] 子 Agent ${agentId} 回调失败`, error);
        }
      })
      .finally(release);
    queues.set(agentId, pending);
    await pending;
    if (queues.get(agentId) === pending) queues.delete(agentId);
  }

  const stopTurn = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
    await safely(agent.id, context.signal, async (signal) => {
      const subscription = getSubscription(agent);
      if (!subscription) return;
      const key = JSON.stringify([agent.id, turnId]);
      if (!turns.claim(key)) return;
      try {
        const reply = await readTurnReply({
          paseo: context.paseo, agentId: agent.id, turnId, signal,
          maxPages: maxTimelinePages, retry, now, sleep,
        });
        if (disposed || signal.aborted) {
          turns.delete(key);
          return;
        }
        await sendWithRetry(
          () => context.paseo.agents.ref(subscription.notifyParentId!).send(
            buildTurnMessage(agent, subscription.profileId, turnId, outcome, reply, maxReplyChars),
            { activeTurnBehavior: CALLBACK_DELIVERY },
          ),
          signal, retry, now, sleep,
        );
        finalReports.claim(agent.id);
      } catch (error) {
        turns.delete(key);
        throw error;
      }
    });
  });

  const stopPermission = server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    await safely(agent.id, context.signal, async (signal) => {
      const subscription = getSubscription(agent);
      if (!subscription) return;
      const key = JSON.stringify([agent.id, request.id]);
      if (!permissions.claim(key)) return;
      try {
        await sendWithRetry(
          () => context.paseo.agents.ref(subscription.notifyParentId!).send(
            buildPermissionMessage(agent, subscription.profileId, request), { activeTurnBehavior: CALLBACK_DELIVERY },
          ),
          signal, retry, now, sleep,
        );
      } catch (error) {
        permissions.delete(key);
        throw error;
      }
    });
  });

  const stopClose = server.addHook("agent.close.after", async ({ agent }, context) => {
    await safely(agent.id, context.signal, async (signal) => {
      const subscription = getSubscription(agent);
      if (!subscription || !finalReports.claim(agent.id)) return;
      try {
        await sendWithRetry(
          () => context.paseo.agents.ref(subscription.notifyParentId!).send(
            buildCloseMessage(agent, subscription.profileId), { activeTurnBehavior: CALLBACK_DELIVERY },
          ),
          signal, retry, now, sleep,
        );
      } catch (error) {
        finalReports.delete(agent.id);
        throw error;
      }
    });
  });

  return () => {
    disposed = true;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    stopTurn();
    stopPermission();
    stopClose();
    turns.clear();
    permissions.clear();
    finalReports.clear();
    queues.clear();
  };
}
