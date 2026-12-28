import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginHookContext, PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BoundedKeys,
  MAX_REPLY_CHARS,
  buildCloseMessage,
  buildPermissionMessage,
  buildTurnMessage,
  extractFinalReply,
  extractTurnReply,
  getSubscription,
  registerParentNotifications,
  truncateText,
} from "../server/notifications";
import type { ParentNotificationOptions, TimelineEntry } from "../server/notifications";

const agent: PluginHookAgent = {
  id: "child", workspaceId: "workspace", parentAgentId: "parent", provider: "magent", cwd: "/project",
  title: "只读 Worker", background: false,
  metadata: { profileDispatch: { version: 1, profileId: "reviewer", notifyParentId: "parent", detached: false, createdAt: "2026-12-27T00:00:00Z" } },
};
const request: PluginHookEvents["agent.permission.before"]["request"] = {
  id: "permission", provider: "magent", name: "exec", kind: "tool", title: "运行命令", description: "需要授权", input: { command: "npm test" },
};

interface TimelinePageResponse {
  entries: TimelineEntry[];
  startCursor?: { epoch: string; seq: number } | null;
  hasOlder?: boolean;
  reset?: boolean;
  staleCursor?: boolean;
  gap?: boolean;
}

function cursor(seq: number) {
  return { epoch: "epoch-1", seq };
}

function entry(turnId: string | null, seqEnd: number, item: Record<string, unknown>): TimelineEntry {
  return { turnId: turnId ?? undefined, seqEnd, item: item as TimelineEntry["item"] };
}

function page(entries: TimelineEntry[], options: Omit<TimelinePageResponse, "entries"> = {}): TimelinePageResponse {
  return { entries, startCursor: null, hasOlder: false, ...options };
}

function parseMessage(message: string): Record<string, unknown> {
  return JSON.parse(message.slice(message.indexOf("\n") + 1));
}

type TimelineSource = TimelinePageResponse[] | ((options: unknown, call: number) => TimelinePageResponse | Promise<TimelinePageResponse>);

interface HarnessInput {
  pages?: TimelineSource;
  notification?: ParentNotificationOptions;
}

function harness(input: HarnessInput = {}) {
  const handlers = new Map<string, (payload: unknown, context: PluginHookContext) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (payload: unknown, context: PluginHookContext) => Promise<void>) {
      handlers.set(name, handler);
      return () => { handlers.delete(name); };
    },
  } as unknown as PluginServerContext;
  const sent: { agentId: string; message: string; options: unknown }[] = [];
  const timelineOptions: unknown[] = [];
  const timelineAgents: string[] = [];
  const sleepCalls: number[] = [];
  const pages = input.pages;
  const customSleep = input.notification?.sleep;
  let timelineReads = 0;
  let sendAttempts = 0;
  let failSend = false;
  let failSendsRemaining = 0;
  let hangSendsRemaining = 0;
  let sendStarted: (() => void) | undefined;
  let failTimeline = false;
  let timelineGate: Promise<void> | undefined;

  const notificationOptions: ParentNotificationOptions = {
    ...input.notification,
    sleep: async (ms, signal) => {
      sleepCalls.push(ms);
      if (customSleep) await customSleep(ms, signal);
    },
  };

  const paseo = {
    agents: { ref: (agentId: string) => ({
      send: async (message: string, sendOptions: unknown) => {
        sendAttempts += 1;
        sendStarted?.();
        if (hangSendsRemaining > 0) {
          hangSendsRemaining -= 1;
          return await new Promise<void>(() => {});
        }
        if (failSend || failSendsRemaining > 0) {
          if (failSendsRemaining > 0) failSendsRemaining -= 1;
          throw new Error("send failed");
        }
        sent.push({ agentId, message, options: sendOptions });
      },
      timeline: { refetch: async (refetchOptions: unknown) => {
        timelineAgents.push(agentId);
        timelineOptions.push(refetchOptions);
        const call = timelineReads++;
        await timelineGate;
        if (failTimeline) throw new Error("timeline failed");
        if (typeof pages === "function") return await pages(refetchOptions, call);
        if (Array.isArray(pages)) return pages[call] ?? page([]);
        return page([]);
      } },
    }) },
  } as unknown as PaseoApi;

  const cleanup = registerParentNotifications(server, notificationOptions);
  return {
    sent, handlers, cleanup, timelineOptions, timelineAgents, sleepCalls,
    timelineReads: () => timelineReads,
    sendAttempts: () => sendAttempts,
    setFailSend: (value: boolean) => { failSend = value; },
    failNextSends: (count: number) => { failSendsRemaining = count; },
    hangNextSends: (count: number) => { hangSendsRemaining = count; },
    setSendStarted: (callback: (() => void) | undefined) => { sendStarted = callback; },
    setFailTimeline: (value: boolean) => { failTimeline = value; },
    setTimelineGate: (value: Promise<void>) => { timelineGate = value; },
    run: (name: string, payload: unknown, signal?: AbortSignal) => handlers.get(name)!(payload, { paseo, signal: signal ?? new AbortController().signal }),
  };
}

test("仅有效 metadata 且仍保留父子关系时回流", () => {
  assert.equal(getSubscription(agent)?.profileId, "reviewer");
  const candidates: PluginHookAgent[] = [
    { ...agent, parentAgentId: null }, { ...agent, parentAgentId: "other" },
    { ...agent, metadata: {} }, { ...agent, metadata: { profileDispatch: { notifyParentId: "parent" } } },
    { ...agent, metadata: { profileDispatch: { ...(agent.metadata.profileDispatch as object), notifyParentId: null } } },
  ];
  for (const candidate of candidates) assert.equal(getSubscription(candidate), null);
});

test("有界去重隔离 Agent/turn，超过 500 条逐出旧条目，失败可释放", () => {
  const keys = new BoundedKeys();
  assert.equal(keys.claim(JSON.stringify(["a", "turn"])), true);
  assert.equal(keys.claim(JSON.stringify(["a", "turn"])), false);
  assert.equal(keys.claim(JSON.stringify(["b", "turn"])), true);
  for (let index = 0; index < 500; index++) keys.claim(String(index));
  assert.equal(keys.size, 500);
  assert.equal(keys.has(JSON.stringify(["a", "turn"])), false);
  assert.equal(keys.has("499"), true);
  keys.delete("499");
  assert.equal(keys.claim("499"), true);
  keys.clear();
  assert.equal(keys.size, 0);
  assert.throws(() => new BoundedKeys(0));
});

test("最终回复只取目标 turn 的最后助手文本，安全截断且不夹带推理", () => {
  const entries: TimelineEntry[] = [
    entry("turn", 2, { type: "assistant_message", text: "早期回复" }),
    entry("turn", 3, { type: "reasoning", text: "不可转发" }),
    entry("turn", 4, { type: "tool_call", callId: "call", name: "exec", status: "completed" }),
    entry("turn", 5, { type: "user_message", text: "用户输入" }),
    entry("turn", 6, { type: "assistant_message", text: "   " }),
    entry("turn", 7, { type: "assistant_message", text: "最终回复" }),
    entry("other", 8, { type: "assistant_message", text: "其他 turn" }),
  ];
  assert.deepEqual(extractTurnReply(entries, "turn"), { found: true, text: "最终回复" });
  assert.deepEqual(extractTurnReply([...entries].reverse(), "turn"), { found: true, text: "最终回复" });
  assert.deepEqual(extractTurnReply(entries, null), { found: false, text: "" });
  assert.deepEqual(extractTurnReply(entries, "missing"), { found: false, text: "" });
  assert.equal(extractFinalReply(entries, "turn"), "最终回复");
  assert.equal(extractFinalReply([entry("turn", 1, { type: "assistant_message", text: "x".repeat(4000) })], "turn").length, MAX_REPLY_CHARS);
  assert.equal(truncateText("x".repeat(4000)).length, 3500);
  assert.equal(truncateText("x😀z", 3), "x…");
});

test("回调载荷提供 replyStatus/截断字段/有界摘要续读指引与权限处理指引", () => {
  const completed = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "completed" }, { status: "ok", text: "x".repeat(5000) }));
  assert.equal(completed.event, "turn.after");
  assert.equal(completed.agentId, "child");
  assert.equal(completed.title, agent.title);
  assert.equal(completed.profileId, "reviewer");
  assert.equal(completed.outcome, "completed");
  assert.equal(completed.replyStatus, "ok");
  assert.equal((completed.finalReply as string).length, 3500);
  assert.equal(completed.replyTruncated, true);
  assert.equal(completed.originalLength, 5000);
  assert.deepEqual(completed.replyRead, { agentId: "child", turnId: "turn", via: "get_agent_activity.summary", maxReplyChars: MAX_REPLY_CHARS });
  assert.match(completed.replyGuidance as string, /agentId=child/);
  assert.match(completed.replyGuidance as string, /turnId=turn/);
  assert.match(completed.replyGuidance as string, /最近活动摘要/);
  assert.match(completed.replyGuidance as string, /无 turnId 参数且可能截断/);
  assert.match(completed.replyGuidance as string, /不能当作精确全文接口/);
  assert.match(completed.replyGuidance as string, /仍不可得则停止/);
  assert.match(completed.instruction as string, /直接消费/);
  assert.match(completed.instruction as string, /agentId\+turnId/);
  assert.match(completed.instruction as string, /忽略/);
  assert.match(completed.instruction as string, /无需额外查询/);

  const full = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "completed" }, { status: "ok", text: "完整" }));
  assert.equal(full.replyTruncated, false);
  assert.equal(full.originalLength, 2);
  assert.equal("replyRead" in full, false);
  assert.equal("replyGuidance" in full, false);

  const failed = parseMessage(buildTurnMessage(agent, "reviewer", null, { kind: "failed", error: { message: "失败", code: "400" } }, { status: "missing", text: "", reason: "turn_id_missing" }));
  assert.equal(failed.error, "失败");
  assert.equal(failed.errorCode, "400");
  assert.equal(failed.replyStatus, "missing");
  assert.equal(failed.replyReason, "turn_id_missing");
  assert.equal("finalReply" in failed, false);
  assert.match(failed.replyGuidance as string, /get_agent_activity/);
  assert.match(failed.replyGuidance as string, /最近活动摘要/);
  assert.match(failed.replyGuidance as string, /仍无法定位则停止/);

  const canceled = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "canceled", reason: "用户停止" }, { status: "no_reply", text: "", reason: "no_assistant_message" }));
  assert.equal(canceled.reason, "用户停止");
  assert.equal(canceled.replyStatus, "no_reply");
  assert.match(canceled.replyGuidance as string, /replyStatus=no_reply/);
  assert.match(canceled.replyGuidance as string, /get_agent_activity/);
  assert.match(canceled.replyGuidance as string, /最近活动摘要/);
  assert.match(canceled.replyGuidance as string, /仍不可得则停止/);

  const emptyOk = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "completed" }, { status: "ok", text: "   " }));
  assert.equal(emptyOk.replyStatus, "no_reply");
  assert.equal(emptyOk.replyReason, "no_assistant_message");

  const permission = parseMessage(buildPermissionMessage(agent, "reviewer", request));
  assert.equal(permission.requestId, request.id);
  assert.match(permission.summary as string, /npm test/);
  assert.match(permission.instruction as string, /list_pending_permissions/);
  assert.match(permission.instruction as string, /respond_to_permission/);
  assert.match(permission.instruction as string, /requestId/);
  assert.match(permission.instruction as string, /忽略重复/);

  const close = parseMessage(buildCloseMessage(agent, "reviewer"));
  assert.equal(close.event, "close.after");
  assert.match(close.instruction as string, /agentId/);
  assert.match(close.instruction as string, /忽略重复/);
});

test("首读单次提取目标 turn 最后助手正文，同 turn 并发去重且以 queue 发送", async () => {
  const h = harness({
    pages: [page([
      entry("turn", 2, { type: "assistant_message", text: "早期回复" }),
      entry("turn", 3, { type: "reasoning", text: "不可转发推理" }),
      entry("turn", 4, { type: "tool_call", callId: "call", name: "exec", status: "completed" }),
      entry("turn", 5, { type: "assistant_message", text: "最终回复" }),
      entry("other", 6, { type: "assistant_message", text: "其他 turn" }),
    ])],
  });
  const turn = { agent, turnId: "turn", outcome: { kind: "completed" } };
  await Promise.all([h.run("agent.turn.after", turn), h.run("agent.turn.after", turn)]);
  assert.equal(h.timelineReads(), 1);
  assert.deepEqual(h.timelineOptions, [{ direction: "tail", limit: 1, wholeTurns: true }]);
  assert.deepEqual(h.timelineAgents, ["child"]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].agentId, "parent");
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.event, "turn.after");
  assert.equal(message.agentId, "child");
  assert.equal(message.profileId, "reviewer");
  assert.equal(message.turnId, "turn");
  assert.equal(message.outcome, "completed");
  assert.equal(message.replyStatus, "ok");
  assert.equal(message.finalReply, "最终回复");
  assert.equal(message.replyTruncated, false);
  assert.equal(message.originalLength, "最终回复".length);
  assert.equal("replyRead" in message, false);
  assert.equal("replyGuidance" in message, false);
  assert.doesNotMatch(h.sent[0].message, /不可转发推理|其他 turn|用户输入/);
});

test("下一 turn 领先时按 startCursor 向前分页，只取目标 turn 的最终回复", async () => {
  const h = harness({
    pages: [
      page([
        entry("next", 20, { type: "user_message", text: "下一 turn 输入" }),
        entry("next", 21, { type: "assistant_message", text: "下一 turn 回复" }),
      ], { startCursor: cursor(19), hasOlder: true }),
      page([
        entry("turn", 8, { type: "assistant_message", text: "旧回复" }),
        entry("turn", 9, { type: "reasoning", text: "推理内容" }),
        entry("turn", 10, { type: "assistant_message", text: "目标最终回复" }),
      ], { startCursor: cursor(7), hasOlder: true }),
    ],
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  assert.deepEqual(h.timelineOptions[0], { direction: "tail", limit: 1, wholeTurns: true });
  assert.deepEqual(h.timelineOptions[1], { direction: "before", cursor: cursor(19), limit: 1, wholeTurns: true });
  assert.equal(h.sent.length, 1);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.finalReply, "目标最终回复");
  assert.doesNotMatch(h.sent[0].message, /下一 turn 回复/);
});

test("目标 turn 跨页时继续向 before 读取最后助手正文", async () => {
  const h = harness({
    pages: [
      page([
        entry("turn", 30, { type: "reasoning", text: "后半段推理" }),
        entry("turn", 31, { type: "tool_call", callId: "call-2", name: "exec", status: "completed" }),
      ], { startCursor: cursor(29), hasOlder: true }),
      page([
        entry("turn", 20, { type: "assistant_message", text: "较早助手回复" }),
        entry("turn", 25, { type: "assistant_message", text: "跨页最终助手回复" }),
        entry("turn", 26, { type: "reasoning", text: "后续推理" }),
      ], { startCursor: cursor(19), hasOlder: true }),
    ],
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  assert.deepEqual(h.timelineOptions[1], { direction: "before", cursor: cursor(29), limit: 1, wholeTurns: true });
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.finalReply, "跨页最终助手回复");
  assert.equal(message.replyStatus, "ok");
});

test("目标 turn 跨页且同页混有更新 turn 时不被误判为无回复", async () => {
  const h = harness({
    pages: [
      page([
        entry("turn", 13, { type: "tool_call", callId: "call-3", name: "exec", status: "completed" }),
        entry("next", 21, { type: "assistant_message", text: "下一 turn 的回复" }),
      ], { startCursor: cursor(12), hasOlder: true }),
      page([
        entry("turn", 10, { type: "assistant_message", text: "目标跨页最终回复" }),
        entry("turn", 11, { type: "reasoning", text: "后续推理" }),
      ], { startCursor: cursor(9), hasOlder: false }),
    ],
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.replyStatus, "ok");
  assert.equal(message.finalReply, "目标跨页最终回复");
});

test("完整扫描目标 turn 无助手正文时 no_reply 有限退出并给出有界摘要补读指引", async () => {
  const h = harness({
    pages: (_options, call) => {
      const step = call % 3;
      if (step === 0) return page([entry("turn", 9, { type: "reasoning", text: "只有推理" })], { startCursor: cursor(8), hasOlder: true });
      if (step === 1) return page([entry("turn", 7, { type: "user_message", text: "任务输入" }), entry("turn", 8, { type: "assistant_message", text: "   " })], { startCursor: cursor(6), hasOlder: true });
      return page([entry("older", 5, { type: "assistant_message", text: "更早 turn" })], { hasOlder: false });
    },
    notification: { maxTimelinePages: 4, retry: { attempts: 2, deadlineMs: 10000, initialDelayMs: 7, maxDelayMs: 9 } },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 6);
  assert.deepEqual(h.sleepCalls, [7]);
  assert.equal(h.sent.length, 1);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.replyStatus, "no_reply");
  assert.equal(message.replyReason, "no_assistant_message");
  assert.equal("finalReply" in message, false);
  assert.deepEqual(message.replyRead, { agentId: "child", turnId: "turn", via: "get_agent_activity.summary", maxReplyChars: MAX_REPLY_CHARS });
  assert.match(message.replyGuidance as string, /agentId=child/);
  assert.match(message.replyGuidance as string, /turnId=turn/);
  assert.match(message.replyGuidance as string, /replyStatus=no_reply/);
  assert.match(message.replyGuidance as string, /get_agent_activity/);
  assert.match(message.replyGuidance as string, /最近活动摘要/);
  assert.match(message.replyGuidance as string, /可能截断/);
  assert.match(message.replyGuidance as string, /仍不可得则停止/);
  assert.match(message.replyGuidance as string, /不要轮询/);
});

test("分页预算有界：超过 maxTimelinePages 返回 missing，不拉全历史", async () => {
  const h = harness({
    pages: (_options, call) => page(
      [entry("turn", call * 10 + 5, { type: "reasoning", text: "持续推理" })],
      { startCursor: cursor(call * 10 + 1), hasOlder: true },
    ),
    notification: { maxTimelinePages: 3, retry: { attempts: 1, deadlineMs: 10000, initialDelayMs: 1, maxDelayMs: 1 } },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 3);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.replyStatus, "missing");
  assert.equal(message.replyReason, "page_budget_exhausted");
  assert.equal("finalReply" in message, false);
  assert.match(message.replyGuidance as string, /agentId=child/);
  assert.match(message.replyGuidance as string, /turnId=turn/);
  assert.match(message.replyGuidance as string, /replyStatus=missing/);
});

test("assistant_message 延迟落库：有限重试成功后只发送一次完整正文，不先发占位", async () => {
  const h = harness({
    pages: [
      page([entry("turn", 1, { type: "reasoning", text: "推理先落库" })]),
      page([entry("turn", 2, { type: "assistant_message", text: "延迟成功的最终回复" })]),
    ],
    notification: { retry: { attempts: 3, deadlineMs: 10000, initialDelayMs: 5, maxDelayMs: 10 } },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  assert.deepEqual(h.sleepCalls, [5]);
  assert.equal(h.sent.length, 1);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.replyStatus, "ok");
  assert.equal(message.finalReply, "延迟成功的最终回复");
  assert.equal(message.replyTruncated, false);
});

test("可注入 clock/backoff：deadline 到期后停止重试，不等待真实时间", async () => {
  let fakeNow = 0;
  const h = harness({
    pages: [page([entry("turn", 1, { type: "reasoning", text: "只有推理" })])],
    notification: {
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms * 10; },
      retry: { attempts: 5, deadlineMs: 20, initialDelayMs: 15, maxDelayMs: 100 },
    },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 1);
  assert.deepEqual(h.sleepCalls, [15]);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).replyStatus, "no_reply");
});

test("timeline 读取异常有限重试后返回 read_error，并仍回流 failed outcome", async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const h = harness({
    pages: () => { throw new Error("boom"); },
    notification: { retry: { attempts: 2, deadlineMs: 10000, initialDelayMs: 3, maxDelayMs: 3 } },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "failed", error: { message: "provider failed", code: "E1" } } });
  assert.equal(h.timelineReads(), 2);
  assert.deepEqual(h.sleepCalls, [3]);
  assert.equal(h.sent.length, 1);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.outcome, "failed");
  assert.equal(message.error, "provider failed");
  assert.equal(message.errorCode, "E1");
  assert.equal(message.replyStatus, "read_error");
  assert.equal(message.replyReason, "read_failed");
  assert.equal("finalReply" in message, false);
  assert.match(message.replyGuidance as string, /agentId=child/);
  assert.match(message.replyGuidance as string, /turnId=turn/);
  assert.match(message.replyGuidance as string, /replyStatus=read_error/);
  assert.match(message.replyGuidance as string, /get_agent_activity/);
  assert.match(message.replyGuidance as string, /最近活动摘要/);
  assert.match(message.replyGuidance as string, /仍不可得则停止/);
  assert.ok(logged.length >= 2);
});

test("首次读取异常后有限重试恢复，只发送一次完整回复", async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  let calls = 0;
  const h = harness({
    pages: () => {
      calls += 1;
      if (calls === 1) throw new Error("transient");
      return page([entry("turn", 1, { type: "assistant_message", text: "恢复后的最终回复" })]);
    },
    notification: { retry: { attempts: 2, deadlineMs: 10000, initialDelayMs: 4, maxDelayMs: 4 } },
  });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  assert.deepEqual(h.sleepCalls, [4]);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).finalReply, "恢复后的最终回复");
  assert.equal(logged.length, 1);
});

test("长回复显式截断并给出有界摘要续读指引；正常完整结果无需再查", async () => {
  const longText = "x".repeat(5000);
  const h = harness({ pages: [page([entry("turn", 1, { type: "assistant_message", text: longText })])] });
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.replyStatus, "ok");
  assert.equal(message.replyTruncated, true);
  assert.equal(message.originalLength, 5000);
  assert.equal((message.finalReply as string).length, MAX_REPLY_CHARS);
  assert.deepEqual(message.replyRead, { agentId: "child", turnId: "turn", via: "get_agent_activity.summary", maxReplyChars: MAX_REPLY_CHARS });
  assert.match(message.replyGuidance as string, /agentId=child/);
  assert.match(message.replyGuidance as string, /turnId=turn/);
  assert.match(message.replyGuidance as string, /get_agent_activity/);
  assert.match(message.replyGuidance as string, /最近活动摘要/);
  assert.match(message.replyGuidance as string, /仍不可得则停止/);

  const custom = harness({
    pages: [page([entry("turn", 1, { type: "assistant_message", text: longText })])],
    notification: { maxReplyChars: 100 },
  });
  await custom.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  const customMessage = parseMessage(custom.sent[0].message);
  assert.equal((customMessage.finalReply as string).length, 100);
  assert.equal(customMessage.originalLength, 5000);
  assert.equal((customMessage.replyRead as Record<string, unknown>).maxReplyChars, 100);

  const short = harness({ pages: [page([entry("turn", 1, { type: "assistant_message", text: "完整短回复" })])] });
  await short.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  const shortMessage = parseMessage(short.sent[0].message);
  assert.equal(shortMessage.replyStatus, "ok");
  assert.equal(shortMessage.finalReply, "完整短回复");
  assert.equal(shortMessage.replyTruncated, false);
  assert.equal(shortMessage.originalLength, 5);
  assert.equal("replyRead" in shortMessage, false);
  assert.equal("replyGuidance" in shortMessage, false);
});

test("多 turn 同时触发各自按目标 turn 取回；已汇报后的 close 不重复", async () => {
  const latestPage = page([
    entry("turn-2", 20, { type: "user_message", text: "第二轮" }),
    entry("turn-2", 21, { type: "assistant_message", text: "回复2" }),
  ], { startCursor: cursor(19), hasOlder: true });
  const olderPage = page([
    entry("turn-1", 10, { type: "user_message", text: "第一轮" }),
    entry("turn-1", 11, { type: "assistant_message", text: "回复1" }),
  ], { startCursor: cursor(9), hasOlder: false });
  const h = harness({
    pages: (fetchOptions) => (fetchOptions as { direction?: string }).direction === "before" ? olderPage : latestPage,
  });
  await Promise.all([
    h.run("agent.turn.after", { agent, turnId: "turn-1", outcome: { kind: "completed" } }),
    h.run("agent.turn.after", { agent, turnId: "turn-2", outcome: { kind: "completed" } }),
  ]);
  assert.equal(h.timelineReads(), 3);
  assert.equal(h.sent.length, 2);
  const byTurn = new Map(h.sent.map((item) => {
    const parsed = parseMessage(item.message);
    return [parsed.turnId as string, parsed];
  }));
  assert.equal(byTurn.get("turn-1")?.finalReply, "回复1");
  assert.equal(byTurn.get("turn-2")?.finalReply, "回复2");
  await h.run("agent.close.after", { agent });
  assert.equal(h.sent.length, 2);
});

test("close 等待正在读取 timeline 的 turn，仅发一次 turn 回调", async () => {
  const h = harness({ pages: [page([entry("turn", 1, { type: "assistant_message", text: "最终回复" })])] });
  let release!: () => void;
  h.setTimelineGate(new Promise<void>((resolve) => { release = resolve; }));
  const turn = h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  await Promise.resolve();
  const close = h.run("agent.close.after", { agent });
  release();
  await Promise.all([turn, close]);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).event, "turn.after");
  assert.equal(parseMessage(h.sent[0].message).finalReply, "最终回复");
});

test("未汇报最终状态时仅发一次 close；close 先到也不误抑制后续 turn", async () => {
  const h = harness({ pages: [page([entry("turn-late", 1, { type: "assistant_message", text: "后续 turn 回复" })])] });
  await Promise.all([h.run("agent.close.after", { agent }), h.run("agent.close.after", { agent })]);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).event, "close.after");
  await h.run("agent.turn.after", { agent, turnId: "turn-late", outcome: { kind: "completed" } });
  assert.equal(h.sent.length, 2);
  const turnMessage = parseMessage(h.sent[1].message);
  assert.equal(turnMessage.event, "turn.after");
  assert.equal(turnMessage.turnId, "turn-late");
  assert.equal(turnMessage.finalReply, "后续 turn 回复");
});

test("超过原 500 条完成记录后，早期 Worker 的 close 仍不会重复通知", async () => {
  const h = harness();
  await h.run("agent.turn.after", { agent, turnId: null, outcome: { kind: "completed" } });
  for (let index = 0; index < 500; index++) {
    await h.run("agent.close.after", { agent: { ...agent, id: `other-${index}` } });
  }
  assert.equal(h.sent.length, 501);
  await h.run("agent.close.after", { agent });
  assert.equal(h.sent.length, 501);
  h.cleanup();
});

test("权限请求按 agent/request 去重；detached 与 subscribe:false 静默", async () => {
  const h = harness();
  await Promise.all([h.run("agent.permission.before", { agent, request }), h.run("agent.permission.before", { agent, request })]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
  const permission = parseMessage(h.sent[0].message);
  assert.equal(permission.requestId, request.id);
  assert.match(permission.instruction as string, /requestId/);
  assert.match(permission.instruction as string, /忽略重复/);
  const detached = { ...agent, parentAgentId: null };
  await h.run("agent.permission.before", { agent: detached, request: { ...request, id: "new" } });
  await h.run("agent.turn.after", { agent: detached, turnId: "turn", outcome: { kind: "completed" } });
  await h.run("agent.close.after", { agent: detached });
  const unsubscribed = {
    ...agent,
    metadata: { profileDispatch: { ...(agent.metadata.profileDispatch as object), notifyParentId: null } },
  };
  await h.run("agent.permission.before", { agent: unsubscribed, request: { ...request, id: "new-2" } });
  await h.run("agent.turn.after", { agent: unsubscribed, turnId: "turn", outcome: { kind: "completed" } });
  await h.run("agent.close.after", { agent: unsubscribed });
  assert.equal(h.sent.length, 1);
  assert.equal(h.timelineReads(), 0);
});

test("无 turnId 不读取 timeline，显式返回 missing 引导；turn 后 close 不重复", async () => {
  const h = harness();
  await h.run("agent.turn.after", { agent, turnId: null, outcome: { kind: "canceled", reason: "停止" } });
  assert.equal(h.timelineReads(), 0);
  assert.equal(h.sent.length, 1);
  const message = parseMessage(h.sent[0].message);
  assert.equal(message.outcome, "canceled");
  assert.equal(message.reason, "停止");
  assert.equal(message.replyStatus, "missing");
  assert.equal(message.replyReason, "turn_id_missing");
  assert.equal("finalReply" in message, false);
  assert.deepEqual(message.replyRead, { agentId: "child", turnId: null, via: "get_agent_activity.summary", maxReplyChars: MAX_REPLY_CHARS });
  assert.match(message.replyGuidance as string, /agentId=child/);
  assert.match(message.replyGuidance as string, /get_agent_activity/);
  assert.match(message.replyGuidance as string, /最近活动摘要/);
  assert.match(message.replyGuidance as string, /仍无法定位则停止/);
  await h.run("agent.close.after", { agent });
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
});

test("发送失败有限重试一次成功且不重读 timeline；持续失败释放去重后可重试", async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const retryH = harness({
    pages: () => page([entry("turn", 1, { type: "assistant_message", text: "最终回复" })]),
    notification: { retry: { attempts: 2, deadlineMs: 10000, initialDelayMs: 5, maxDelayMs: 5 } },
  });
  retryH.failNextSends(1);
  await retryH.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(retryH.sent.length, 1);
  assert.equal(parseMessage(retryH.sent[0].message).finalReply, "最终回复");
  assert.equal(retryH.timelineReads(), 1);
  assert.equal(retryH.sendAttempts(), 2);
  assert.deepEqual(retryH.sleepCalls, [5]);
  assert.equal(logged.length, 0);

  for (const [hook, payload] of [
    ["agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } }],
    ["agent.permission.before", { agent, request }],
    ["agent.close.after", { agent }],
  ] as const) {
    const failed = harness({
      pages: () => page([entry("turn", 1, { type: "assistant_message", text: "最终回复" })]),
      notification: { retry: { attempts: 2, deadlineMs: 10000, initialDelayMs: 5, maxDelayMs: 5 } },
    });
    failed.setFailSend(true);
    await assert.doesNotReject(failed.run(hook, payload));
    assert.equal(failed.sent.length, 0);
    assert.equal(failed.sendAttempts(), 2);
    failed.setFailSend(false);
    await failed.run(hook, payload);
    assert.equal(failed.sent.length, 1);
  }
  assert.ok(logged.length >= 3);
});

test("悬挂 send 在 deadline 后释放串行队列与去重，超时日志不宣称未送达", async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const h = harness({
    pages: () => page([entry("turn", 1, { type: "assistant_message", text: "最终回复" })]),
    notification: { retry: { attempts: 2, deadlineMs: 25, initialDelayMs: 5, maxDelayMs: 5 } },
  });
  h.hangNextSends(1);
  const turn = h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  const close = h.run("agent.close.after", { agent });
  await Promise.all([turn, close]);
  assert.equal(h.timelineReads(), 1);
  assert.equal(h.sendAttempts(), 2);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).event, "close.after");
  assert.ok(logged.length >= 1);
  const timeoutLog = logged.flat().map((value) => String(value)).join(" ");
  assert.match(timeoutLog, /deadline exceeded/);
  assert.match(timeoutLog, /delivery status unknown/);
  assert.doesNotMatch(timeoutLog, /not delivered|未送达/);
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  assert.equal(h.timelineReads(), 2);
  assert.equal(h.sent.length, 2);
  assert.equal(parseMessage(h.sent[1].message).event, "turn.after");
});

test("cleanup 取消悬挂 send 等待并释放队列，不再发送", async () => {
  let sendStarted!: () => void;
  const sendStartedPromise = new Promise<void>((resolve) => { sendStarted = resolve; });
  const h = harness({
    pages: () => page([entry("turn", 1, { type: "assistant_message", text: "最终回复" })]),
    notification: { retry: { attempts: 3, deadlineMs: 10000, initialDelayMs: 5, maxDelayMs: 5 } },
  });
  h.hangNextSends(1);
  h.setSendStarted(sendStarted);
  const run = h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  await sendStartedPromise;
  h.cleanup();
  await run;
  assert.equal(h.handlers.size, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.sendAttempts(), 1);
});

test("cleanup 取消进行中的读取与重试等待，不再发送并清空钩子", async () => {
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const pendingRead = harness({
    pages: async () => {
      started();
      return await new Promise<TimelinePageResponse>(() => {});
    },
  });
  const pendingRun = pendingRead.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  await startedPromise;
  pendingRead.cleanup();
  await pendingRun;
  assert.equal(pendingRead.handlers.size, 0);
  assert.equal(pendingRead.sent.length, 0);
  assert.equal(pendingRead.timelineReads(), 1);

  let sleepStarted!: () => void;
  const sleepStartedPromise = new Promise<void>((resolve) => { sleepStarted = resolve; });
  let sleepAborted = false;
  const retrying = harness({
    pages: [page([entry("turn", 1, { type: "reasoning", text: "只有推理" })])],
    notification: {
      retry: { attempts: 3, deadlineMs: 10000, initialDelayMs: 5, maxDelayMs: 5 },
      sleep: (_ms, signal) => new Promise<void>((resolve) => {
        sleepStarted();
        if (signal?.aborted) {
          sleepAborted = true;
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => {
          sleepAborted = true;
          resolve();
        }, { once: true });
      }),
    },
  });
  const retryRun = retrying.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  await sleepStartedPromise;
  retrying.cleanup();
  await retryRun;
  assert.equal(sleepAborted, true);
  assert.equal(retrying.timelineReads(), 1);
  assert.equal(retrying.sent.length, 0);
});
