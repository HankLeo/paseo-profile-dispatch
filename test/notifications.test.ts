import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginHookContext, PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import { BoundedKeys, buildCloseMessage, buildPermissionMessage, buildTurnMessage, extractFinalReply, getSubscription, registerParentNotifications, truncateText } from "../server/notifications";

const agent: PluginHookAgent = {
  id: "child", workspaceId: "workspace", parentAgentId: "parent", provider: "magent", cwd: "/project",
  title: "只读 Worker", background: false,
  metadata: { profileDispatch: { version: 1, profileId: "reviewer", notifyParentId: "parent", detached: false, createdAt: "2026-12-27T00:00:00Z" } },
};
const request: PluginHookEvents["agent.permission.before"]["request"] = {
  id: "permission", provider: "magent", name: "exec", kind: "tool", title: "运行命令", description: "需要授权", input: { command: "npm test" },
};
const entries = [
  { turnId: "turn", seqEnd: 2, item: { type: "assistant_message" as const, text: "早期回复" } },
  { turnId: "turn", seqEnd: 3, item: { type: "reasoning" as const, text: "不可转发" } },
  { turnId: "turn", seqEnd: 4, item: { type: "assistant_message" as const, text: "最终回复" } },
  { turnId: "other", seqEnd: 5, item: { type: "assistant_message" as const, text: "其他 turn" } },
];

function parseMessage(message: string): Record<string, unknown> {
  return JSON.parse(message.slice(message.indexOf("\n") + 1));
}

function harness() {
  const handlers = new Map<string, (payload: unknown, context: PluginHookContext) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (payload: unknown, context: PluginHookContext) => Promise<void>) {
      handlers.set(name, handler);
      return () => { handlers.delete(name); };
    },
  } as unknown as PluginServerContext;
  const sent: { agentId: string; message: string; options: unknown }[] = [];
  let failSend = false;
  let failTimeline = false;
  let timelineReads = 0;
  let timelineGate: Promise<void> | undefined;
  const paseo = {
    agents: { ref: (agentId: string) => ({
      send: async (message: string, options: unknown) => {
        if (failSend) throw new Error("send failed");
        sent.push({ agentId, message, options });
      },
      timeline: { refetch: async (options: unknown) => {
        assert.equal(agentId, agent.id);
        assert.deepEqual(options, { direction: "tail", limit: 1, wholeTurns: true });
        timelineReads++;
        await timelineGate;
        if (failTimeline) throw new Error("timeline failed");
        return { entries };
      } },
    }) },
  } as unknown as PaseoApi;
  const cleanup = registerParentNotifications(server);
  return {
    sent, cleanup, handlers, timelineReads: () => timelineReads,
    setFailSend: (value: boolean) => { failSend = value; },
    setFailTimeline: (value: boolean) => { failTimeline = value; },
    setTimelineGate: (value: Promise<void>) => { timelineGate = value; },
    run: (name: string, payload: unknown) => handlers.get(name)!(payload, { paseo, signal: new AbortController().signal }),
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
  assert.equal(extractFinalReply(entries, "turn"), "最终回复");
  assert.equal(extractFinalReply([...entries].reverse(), "turn"), "最终回复");
  assert.equal(extractFinalReply(entries, null), "");
  assert.equal(extractFinalReply(entries, "missing"), "");
  assert.equal(truncateText("x".repeat(4000)).length, 3500);
  assert.equal(truncateText("x😀z", 3), "x…");
});

test("回调提供 completed/failed/canceled、回复、身份与权限处理指引", () => {
  const completed = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "completed" }, "x".repeat(5000)));
  assert.equal(completed.event, "turn.after");
  assert.equal(completed.agentId, "child");
  assert.equal(completed.title, agent.title);
  assert.equal(completed.profileId, "reviewer");
  assert.equal(completed.outcome, "completed");
  assert.equal((completed.finalReply as string).length, 3500);
  const failed = parseMessage(buildTurnMessage(agent, "reviewer", null, { kind: "failed", error: { message: "失败", code: "400" } }, ""));
  assert.equal(failed.error, "失败");
  assert.equal(failed.errorCode, "400");
  assert.match(failed.finalReply as string, /未取得/);
  const canceled = parseMessage(buildTurnMessage(agent, "reviewer", "turn", { kind: "canceled", reason: "用户停止" }, ""));
  assert.equal(canceled.reason, "用户停止");
  const permission = parseMessage(buildPermissionMessage(agent, "reviewer", request));
  assert.equal(permission.requestId, request.id);
  assert.match(permission.summary as string, /npm test/);
  assert.match(permission.instruction as string, /list_pending_permissions/);
  assert.match(permission.instruction as string, /respond_to_permission/);
  assert.equal(parseMessage(buildCloseMessage(agent, "reviewer")).event, "close.after");
});

test("turn 通知以 queue 发送，同 turn 去重，关闭不重复，后续 turn 仍回流", async () => {
  const h = harness();
  const turn = { agent, turnId: "turn", outcome: { kind: "completed" } };
  await Promise.all([h.run("agent.turn.after", turn), h.run("agent.turn.after", turn), h.run("agent.close.after", { agent })]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.timelineReads(), 1);
  assert.equal(h.sent[0].agentId, "parent");
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
  assert.equal(parseMessage(h.sent[0].message).finalReply, "最终回复");
  await h.run("agent.turn.after", { ...turn, turnId: "next" });
  assert.equal(h.sent.length, 2);
  h.cleanup();
  assert.equal(h.handlers.size, 0);
});

test("close 等待正在读取 timeline 的 turn，仅发一次完成回调", async () => {
  const h = harness();
  let release!: () => void;
  h.setTimelineGate(new Promise<void>((resolve) => { release = resolve; }));
  const turn = h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } });
  await Promise.resolve();
  const close = h.run("agent.close.after", { agent });
  release();
  await Promise.all([turn, close]);
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).event, "turn.after");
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

test("权限请求按 agent/request 去重；detach 后所有钩子静默", async () => {
  const h = harness();
  await Promise.all([h.run("agent.permission.before", { agent, request }), h.run("agent.permission.before", { agent, request })]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
  const detached = { ...agent, parentAgentId: null };
  await h.run("agent.permission.before", { agent: detached, request: { ...request, id: "new" } });
  await h.run("agent.turn.after", { agent: detached, turnId: "turn", outcome: { kind: "completed" } });
  await h.run("agent.close.after", { agent: detached });
  assert.equal(h.sent.length, 1);
  assert.equal(h.timelineReads(), 0);
});

test("未汇报最终状态时仅发一次 close；无 turnId 不读取 timeline", async () => {
  const h = harness();
  await Promise.all([h.run("agent.close.after", { agent }), h.run("agent.close.after", { agent })]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { activeTurnBehavior: "queue" });
  const nullTurn = harness();
  await nullTurn.run("agent.turn.after", { agent, turnId: null, outcome: { kind: "canceled", reason: "停止" } });
  assert.equal(nullTurn.timelineReads(), 0);
  assert.equal(parseMessage(nullTurn.sent[0].message).outcome, "canceled");
  await nullTurn.run("agent.close.after", { agent });
  assert.equal(nullTurn.sent.length, 1);
});

test("所有异常捕获并记录，timeline 失败仍回流 outcome，send 失败释放去重以便重试", async (t) => {
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const h = harness();
  h.setFailTimeline(true);
  await h.run("agent.turn.after", { agent, turnId: "turn", outcome: { kind: "failed", error: { message: "provider failed" } } });
  assert.equal(h.sent.length, 1);
  assert.equal(parseMessage(h.sent[0].message).outcome, "failed");
  assert.ok(logged.length > 0);
  for (const [hook, payload] of [
    ["agent.turn.after", { agent, turnId: "turn", outcome: { kind: "completed" } }],
    ["agent.permission.before", { agent, request }],
    ["agent.close.after", { agent }],
  ] as const) {
    const failed = harness();
    failed.setFailSend(true);
    await assert.doesNotReject(failed.run(hook, payload));
    assert.equal(failed.sent.length, 0);
    failed.setFailSend(false);
    await failed.run(hook, payload);
    assert.equal(failed.sent.length, 1);
  }
});
