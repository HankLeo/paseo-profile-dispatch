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

export function truncateText(text: string, limit = 3500): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

type Timeline = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
type TimelineEntry = Pick<Timeline["entries"][number], "turnId" | "seqEnd" | "item">;

export function extractFinalReply(entries: TimelineEntry[], turnId: string | null): string {
  if (!turnId) return "";
  let finalReply = "";
  let lastSequence = -Infinity;
  for (const entry of entries) {
    if (entry.turnId === turnId && entry.item.type === "assistant_message"
      && entry.item.text.trim() && entry.seqEnd >= lastSequence) {
      finalReply = entry.item.text;
      lastSequence = entry.seqEnd;
    }
  }
  return truncateText(finalReply);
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

export function buildTurnMessage(agent: PluginHookAgent, profileId: string, turnId: string | null, outcome: PluginTurnOutcome, reply: string) {
  return callbackMessage(agent, profileId, "turn.after", {
    turnId,
    outcome: outcome.kind,
    ...(outcome.kind === "failed" ? { error: truncateText(outcome.error.message, 1000), errorCode: outcome.error.code ?? null } : {}),
    ...(outcome.kind === "canceled" ? { reason: truncateText(outcome.reason, 1000) } : {}),
    finalReply: reply ? truncateText(reply) : "未取得该 turn 的助手最终回复；可能无回复或已有更新的 turn。",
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
    instruction: "子 Worker 触发权限请求，请用 list_pending_permissions / respond_to_permission 查看并处理；不要轮询。",
  });
}

export function buildCloseMessage(agent: PluginHookAgent, profileId: string) {
  return callbackMessage(agent, profileId, "close.after", {
    summary: "子 Worker 已关闭，尚未成功回流 turn 最终状态。",
  });
}

export function registerParentNotifications(server: PluginServerContext) {
  const turns = new BoundedKeys();
  const permissions = new BoundedKeys();
  const finalReports = new BoundedKeys(5000);
  const queues = new Map<string, Promise<void>>();

  // 同一 Agent 的观察钩子串行发送，防止 close 与尚在读取 timeline 的 turn 重复通知。
  async function safely(agentId: string, work: () => Promise<void>) {
    const pending = (queues.get(agentId) ?? Promise.resolve()).then(work).catch((error) => {
      console.error(`[paseo-profile-dispatch] 子 Agent ${agentId} 回调失败`, error);
    });
    queues.set(agentId, pending);
    await pending;
    if (queues.get(agentId) === pending) queues.delete(agentId);
  }

  const stopTurn = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    await safely(agent.id, async () => {
      const subscription = getSubscription(agent);
      if (!subscription) return;
      const key = JSON.stringify([agent.id, turnId]);
      if (!turns.claim(key)) return;
      try {
        let reply = "";
        if (turnId) {
          try {
            const timeline = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
            reply = extractFinalReply(timeline.entries, turnId);
          } catch (error) {
            console.error(`[paseo-profile-dispatch] 子 Agent ${agent.id} 最终回复读取失败`, error);
          }
        }
        await paseo.agents.ref(subscription.notifyParentId!).send(
          buildTurnMessage(agent, subscription.profileId, turnId, outcome, reply),
          { activeTurnBehavior: CALLBACK_DELIVERY },
        );
        finalReports.claim(agent.id);
      } catch (error) {
        turns.delete(key);
        throw error;
      }
    });
  });

  const stopPermission = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    await safely(agent.id, async () => {
      const subscription = getSubscription(agent);
      if (!subscription) return;
      const key = JSON.stringify([agent.id, request.id]);
      if (!permissions.claim(key)) return;
      try {
        await paseo.agents.ref(subscription.notifyParentId!).send(
          buildPermissionMessage(agent, subscription.profileId, request), { activeTurnBehavior: CALLBACK_DELIVERY },
        );
      } catch (error) {
        permissions.delete(key);
        throw error;
      }
    });
  });

  const stopClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    await safely(agent.id, async () => {
      const subscription = getSubscription(agent);
      if (!subscription || !finalReports.claim(agent.id)) return;
      try {
        await paseo.agents.ref(subscription.notifyParentId!).send(
          buildCloseMessage(agent, subscription.profileId), { activeTurnBehavior: CALLBACK_DELIVERY },
        );
      } catch (error) {
        finalReports.delete(agent.id);
        throw error;
      }
    });
  });

  return () => {
    stopTurn();
    stopPermission();
    stopClose();
    turns.clear();
    permissions.clear();
    finalReports.clear();
    queues.clear();
  };
}
