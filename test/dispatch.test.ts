import assert from "node:assert/strict";
import { test } from "node:test";
import type { PaseoAgentCreateOptions, PaseoApi } from "@getpaseo/client";
import { createPaseoApi } from "@getpaseo/client";
import type { AgentToolContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import { createProfileDispatchTool } from "../server/dispatch";
import { dispatchSettingsSchema } from "../server/settings";

const settings = dispatchSettingsSchema.parse({});
const parent: PluginHookAgent = {
  id: "parent", workspaceId: "current-workspace", parentAgentId: null, provider: "codex",
  cwd: "/project", title: "父 Agent", background: false, metadata: {},
};
const input = { profileId: "reviewer", title: "审查", initialPrompt: "请审查" };
const reviewer = {
  id: "reviewer", name: "审查", provider: "magent", model: "glm", modeId: "plan",
  thinkingOptionId: "max", options: { auto_accept: true }, systemPrompt: "只读", notes: "审查专用",
};

function harness(agent: PluginHookAgent = parent) {
  let profiles = [reviewer];
  let getCalls = 0;
  let defaultModels = [{ id: "safe/default", isDefault: true }];
  let modelError: string | undefined;
  let createError = false;
  const creations: { workspaceId: string | null; options: Omit<PaseoAgentCreateOptions, "cwd"> & { cwd?: string } }[] = [];
  const modelQueries: { provider: string; cwd: string }[] = [];
  async function create(workspaceId: string | null, options: Omit<PaseoAgentCreateOptions, "cwd">) {
    if (createError) throw new Error("create failed");
    creations.push({ workspaceId, options });
    return { id: `child-${creations.length}`, workspaceId: workspaceId ?? "generated-workspace" };
  }
  const paseo = {
    config: { get: async () => { getCalls++; return { config: { agentProfiles: profiles, providers: {} } }; } },
    workspaces: { ref: (workspaceId: string) => ({
      agents: { create: (options: Omit<PaseoAgentCreateOptions, "cwd">) => create(workspaceId, options) },
      refresh: async () => ({ workspaceDirectory: `/workspaces/${workspaceId}` }),
    }) },
    agents: { create: (options: PaseoAgentCreateOptions) => create(null, options) },
    providers: { listModels: async (provider: string, options: { cwd: string }) => {
      modelQueries.push({ provider, cwd: options.cwd });
      return { models: defaultModels, error: modelError };
    } },
  } as unknown as PaseoApi;
  const context = { agent, paseo, signal: new AbortController().signal } as AgentToolContext;
  const tool = createProfileDispatchTool(async () => settings);
  return {
    tool, context, creations, modelQueries, getCalls: () => getCalls,
    setProfiles: (value: typeof profiles) => { profiles = value; },
    setModels: (value: typeof defaultModels) => { defaultModels = value; },
    setModelError: (value: string) => { modelError = value; },
    failCreate: () => { createError = true; },
  };
}

test("工具映射 Profile，默认保留父子关系、workspace、回调及业务标签", async () => {
  const h = harness();
  const result = await h.tool.execute({ ...input, labels: { task: "review", "profile-dispatch.profile": "spoof" } }, h.context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    agentId: "child-1", workspaceId: "current-workspace", profileId: "reviewer", provider: "magent",
    model: "glm", modeId: "plan", thinkingOptionId: "max", acpSystemPromptInjected: true,
    detached: false, callbackRegistered: true, callbackDelivery: "queue", subscribed: true,
  });
  const { options, workspaceId } = h.creations[0];
  assert.equal(workspaceId, "current-workspace");
  assert.equal(options.parent, "parent");
  assert.equal("cwd" in options, false);
  assert.deepEqual(options.config, { provider: "magent/glm", modeId: "plan", thinkingOptionId: "max", systemPrompt: "只读", options: { auto_accept: true } });
  assert.match(options.prompt!, /<profile-system-prompt profile="reviewer">\n只读/);
  assert.deepEqual(options.labels, { task: "review", "profile-dispatch.profile": "reviewer" });
  const metadata = options.metadata!.profileDispatch as Record<string, unknown>;
  assert.equal(metadata.version, 1);
  assert.equal(metadata.notifyParentId, "parent");
  assert.equal(metadata.detached, false);
  assert.equal(metadata.profileId, "reviewer");
  assert.ok(!Number.isNaN(Date.parse(metadata.createdAt as string)));
  assert.match(result.text!, /已注册插件回调/);
  assert.match(result.text!, /queue 投递/);
  assert.match(result.text!, /非 durable subscription/);
  assert.match(result.text!, /list_agent_subscriptions/);
  assert.match(result.text!, /subscribed: false/);
  assert.match(result.text!, /结束当前回合等待回调，不要轮询/);
});

test("每次派发刷新 daemon 配置；未知 Profile 返回最新列表，不创建 Agent", async () => {
  const h = harness();
  await h.tool.execute(input, h.context);
  h.setProfiles([{ ...reviewer, model: "updated", modeId: "read-only" }]);
  await h.tool.execute(input, h.context);
  assert.equal(h.creations[1].options.config.provider, "magent/updated");
  assert.equal(h.creations[1].options.config.modeId, "read-only");
  h.setProfiles([{ ...reviewer, id: "replacement", notes: "最新 notes" }]);
  const missing = await h.tool.execute(input, h.context);
  assert.equal(missing.isError, true);
  assert.match(missing.text!, /replacement/);
  assert.match(missing.text!, /最新 notes/);
  assert.equal(h.creations.length, 2);
  assert.equal(h.getCalls(), 3);
});

test("显式 workspace 优先；无 workspace 使用父 Agent cwd fallback", async () => {
  const h = harness();
  await h.tool.execute({ ...input, workspaceId: "explicit" }, h.context);
  assert.equal(h.creations[0].workspaceId, "explicit");
  const fallback = harness({ ...parent, workspaceId: null });
  const result = await fallback.tool.execute(input, fallback.context);
  assert.equal(fallback.creations[0].workspaceId, null);
  assert.equal(fallback.creations[0].options.cwd, parent.cwd);
  assert.equal((result.structuredContent as { workspaceId: string }).workspaceId, "generated-workspace");
});

test("默认开启、subscribe:false 与 detached 的插件回调状态、queue 投递和兼容字段准确", async () => {
  for (const [detached, subscribe, expected] of [[false, undefined, true], [false, true, true], [true, undefined, false], [false, false, false], [true, false, false]] as const) {
    const h = harness();
    const result = await h.tool.execute({ ...input, detached, ...(subscribe !== undefined ? { subscribe } : {}) }, h.context);
    const options = h.creations[0].options;
    assert.equal("parent" in options, !detached);
    assert.equal((options.metadata!.profileDispatch as Record<string, unknown>).notifyParentId, expected ? parent.id : null);
    const structured = result.structuredContent as {
      callbackRegistered: boolean;
      callbackDelivery: string | null;
      subscribed: boolean;
    };
    assert.equal(structured.callbackRegistered, expected);
    assert.equal(structured.callbackDelivery, expected ? "queue" : null);
    assert.equal(structured.subscribed, expected);
    if (expected) {
      assert.match(result.text!, /已注册插件回调/);
      assert.match(result.text!, /queue 投递/);
      assert.match(result.text!, /结束当前回合等待回调/);
      assert.match(result.text!, /不要轮询/);
      assert.doesNotMatch(result.text!, /已订阅父级回调/);
    } else {
      assert.match(result.text!, /未注册插件回调/);
      assert.match(result.text!, /如需 durable 通知请调用 subscribe_agent/);
      assert.match(result.text!, /不要轮询/);
      assert.doesNotMatch(result.text!, /结束当前回合/);
      assert.doesNotMatch(result.text!, /已订阅父级回调/);
    }
  }
});

test("detached 与显式 subscribe: true 冲突时拒绝派发，不读取配置或创建子 Agent", async () => {
  const h = harness();
  const result = await h.tool.execute({ ...input, detached: true, subscribe: true }, h.context);
  assert.equal(result.isError, true);
  assert.match(result.text!, /detached 子 Agent 无父级绑定，无法注册插件回调/);
  assert.match(result.text!, /detached: false/);
  assert.match(result.text!, /durable 订阅通知/);
  assert.match(result.text!, /subscribe_agent/);
  assert.equal(h.getCalls(), 0);
  assert.equal(h.creations.length, 0);
  assert.equal(result.structuredContent, undefined);
});

test("工具描述区分插件回调与 durable subscription 并指导等待或改用 subscribe_agent", () => {
  const h = harness();
  assert.match(h.tool.description, /插件回调/);
  assert.match(h.tool.description, /非 durable subscription/);
  assert.match(h.tool.description, /list_agent_subscriptions/);
  assert.match(h.tool.description, /subscribed 可为 false/);
  assert.match(h.tool.description, /结束当前回合等待回调/);
  assert.match(h.tool.description, /subscribe: false 或 detached: true 时不注册插件回调/);
  assert.match(h.tool.description, /subscribe_agent/);
  assert.match(h.tool.description, /双通道重复通知/);
});

test("具名 Profile 覆盖和系统标签攻击在创建前返回 isError", async () => {
  const h = harness();
  for (const patch of [{ customModeId: "always_approve" }, { customOptions: { auto_accept: true } },
    { allowBlockedQuotaPrefix: true }, { labels: { "paseo.parent-agent-id": "spoof" } }]) {
    const result = await h.tool.execute({ ...input, ...patch }, h.context);
    assert.equal(result.isError, true);
  }
  assert.equal(h.creations.length, 0);
});

test("custom 额度拒绝、显式授权与原因 metadata", async () => {
  const h = harness();
  const custom = { ...input, profileId: "custom", customReason: "用户明确要求此模型", customProvider: "codex/quota-proxy/gpt", customOptions: { approval_policy: "never" } };
  assert.equal((await h.tool.execute(custom, h.context)).isError, true);
  assert.equal(h.creations.length, 0);
  const result = await h.tool.execute({ ...custom, allowBlockedQuotaPrefix: true }, h.context);
  assert.equal(result.isError, undefined);
  assert.equal((h.creations[0].options.metadata!.profileDispatch as Record<string, unknown>).customReason, custom.customReason);
  assert.deepEqual(h.creations[0].options.config.options, { approval_policy: "never" });
  assert.equal(h.creations[0].options.prompt, input.initialPrompt);
});

test("custom 额度拒绝 DSH 数组、大小写与中段路径绕过，显式授权后才可派发", async () => {
  const custom = { ...input, profileId: "custom", customReason: "用户明确要求此模型" };
  for (const customProvider of ['dsh/["channel-b","quota-proxy/gpt"]', "codex/Quota-Proxy/gpt", "codex/gateway-main/quota-proxy/gpt"]) {
    const h = harness();
    const blocked = await h.tool.execute({ ...custom, customProvider }, h.context);
    assert.equal(blocked.isError, true);
    assert.match(blocked.text!, /受限额度前缀/);
    assert.equal(h.creations.length, 0);
    assert.equal((await h.tool.execute({ ...custom, customProvider, allowBlockedQuotaPrefix: true }, h.context)).isError, undefined);
  }
});

test("纯 provider 检查默认模型后创建，拒绝受限、未知与目录读取失败", async () => {
  const custom = { ...input, profileId: "custom", customReason: "使用默认模型", customProvider: "codex" };
  const h = harness();
  const result = await h.tool.execute(custom, h.context);
  assert.equal(result.isError, undefined);
  assert.equal(h.creations[0].options.config.provider, "codex/safe/default");
  assert.deepEqual(h.modelQueries, [{ provider: "codex", cwd: "/workspaces/current-workspace" }]);
  for (const customProvider of ["codex", "codex/default"]) {
    const blocked = harness();
    blocked.setModels([{ id: "quota-proxy/default", isDefault: true }]);
    assert.equal((await blocked.tool.execute({ ...custom, customProvider }, blocked.context)).isError, true);
    assert.equal(blocked.creations.length, 0);
  }
  const unknown = harness();
  unknown.setModels([]);
  assert.match((await unknown.tool.execute(custom, unknown.context)).text!, /无法确认/);
  const failed = harness();
  failed.setModelError("catalog failed");
  assert.match((await failed.tool.execute(custom, failed.context)).text!, /catalog failed/);
});

test("创建失败安全返回 isError，不假报派发成功", async () => {
  const h = harness();
  h.failCreate();
  const result = await h.tool.execute(input, h.context);
  assert.deepEqual(result, { isError: true, text: "create failed" });
});

test("真实 SDK 将 config.options 发送为协议 providerOptions，拆分 provider/model 并传递 callerAgentId", async () => {
  const sdkInput: Record<string, unknown>[] = [];
  const daemon = {
    getLastServerInfoMessage: () => ({ serverId: "host" }),
    getDaemonConfig: async () => ({ config: { agentProfiles: [reviewer], providers: {} } }),
    findWorkspace: async (id: string) => ({ id, workspaceDirectory: "/actual-workspace" }),
    createAgent: async (options: Record<string, unknown>) => {
      sdkInput.push(options);
      return { id: "sdk-child", workspaceId: "current-workspace" };
    },
  };
  const paseo = createPaseoApi(daemon as unknown as Parameters<typeof createPaseoApi>[0]);
  const h = harness();
  const result = await h.tool.execute(input, { ...h.context, paseo });
  assert.equal(result.isError, undefined, result.text);
  const sent = sdkInput[0];
  assert.equal(CreateAgentRequestMessageSchema.safeParse({ type: "create_agent_request", requestId: "test-request", ...sent }).success, true);
  const config = sent.config as Record<string, unknown>;
  assert.equal(config.provider, "magent");
  assert.equal(config.model, "glm");
  assert.equal(config.cwd, "/actual-workspace");
  assert.equal(config.modeId, "plan");
  assert.deepEqual(config.providerOptions, { auto_accept: true });
  for (const invalid of ["options", "features", "controls"]) assert.equal(invalid in config, false);
  assert.equal(sent.workspaceId, "current-workspace");
  assert.equal(sent.callerAgentId, parent.id);
  assert.equal((sent.labels as Record<string, string>)["profile-dispatch.profile"], input.profileId);
  assert.match(sent.initialPrompt as string, /profile-system-prompt/);
});
