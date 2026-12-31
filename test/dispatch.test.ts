import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoAgentCreateOptions, PaseoAgentListOptions, PaseoApi } from "@getpaseo/client";
import { createPaseoApi } from "@getpaseo/client";
import type { AgentToolContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import { createProfileDispatchTool } from "../server/dispatch";
import { DispatchCircuitBreaker, DispatchConcurrencyGuard, type GuardrailAgent } from "../server/guardrails";
import type { Profile } from "../server/profiles";
import { dispatchSettingsSchema, type DispatchSettings } from "../server/settings";
import { createManagePlanTool, PlanStore } from "../server/plan";
import { createManageLessonsTool, LessonStore } from "../server/lessons";
import { ProfileUsageStore } from "../server/usage";

const parent: PluginHookAgent = {
  id: "parent", workspaceId: "current-workspace", parentAgentId: null, provider: "codex",
  cwd: "/project", title: "父 Agent", background: false, metadata: {},
};
const input = { profileId: "reviewer", title: "审查", initialPrompt: "请审查" };
const reviewer = {
  id: "reviewer", name: "审查", provider: "magent", model: "glm", modeId: "plan",
  thinkingOptionId: "max", options: { auto_accept: true }, systemPrompt: "只读", notes: "审查专用",
};

function harness(agent: PluginHookAgent = parent, now: () => number = Date.now, plans?: PlanStore, lessons?: LessonStore, usage?: ProfileUsageStore) {
  let profiles: Profile[] = [reviewer];
  let settings = dispatchSettingsSchema.parse({ requirePlanForMultiWorker: false, enableAutoFallback: false, injectLessons: false });
  let getCalls = 0;
  let createError = false;
  let createHook: ((options: Omit<PaseoAgentCreateOptions, "cwd">) => void) | undefined;
  let createCalls = 0;
  let hasMore = false;
  let providers: Record<string, { extends: string }> = {};
  let agents: GuardrailAgent[] = [];
  let workspace: { projectKind: "git" | "directory" | "non_git" | null; workspaceKind: "checkout" | "local_checkout" | "worktree" | "directory"; projectId?: string; workspaceDirectory?: string } | null = {
    projectKind: "git", workspaceKind: "worktree",
  };
  const listCalls: PaseoAgentListOptions[] = [];
  const refreshCalls: string[] = [];
  const agentRefreshCalls: string[] = [];
  const creations: { workspaceId: string | null; options: Omit<PaseoAgentCreateOptions, "cwd"> & { cwd?: string } }[] = [];
  const attempts: Omit<PaseoAgentCreateOptions, "cwd">[] = [];
  const metadataPatches: { workspaceId: string; patch: Record<string, unknown> }[] = [];
  async function create(workspaceId: string | null, options: Omit<PaseoAgentCreateOptions, "cwd">) {
    createCalls++;
    attempts.push(options);
    createHook?.(options);
    if (createError) throw new Error("create failed");
    creations.push({ workspaceId, options });
    return { id: `child-${creations.length}`, workspaceId: workspaceId ?? "generated-workspace" };
  }
  const paseo = {
    config: { get: async () => { getCalls++; return { config: { agentProfiles: profiles, providers } }; } },
    workspaces: { ref: (workspaceId: string) => ({
      agents: { create: (options: Omit<PaseoAgentCreateOptions, "cwd">) => create(workspaceId, options) },
      refresh: async () => { refreshCalls.push(workspaceId); return workspace; },
      setMetadata: async (patch: Record<string, unknown>) => { metadataPatches.push({ workspaceId, patch }); },
    }) },
    agents: {
      create: (options: PaseoAgentCreateOptions) => create(null, options),
      list: async (options: PaseoAgentListOptions) => {
        listCalls.push(options);
        return { entries: agents.map((agent) => ({ agent, project: null })), pageInfo: { hasMore } };
      },
      ref: (id: string) => ({ refresh: async () => {
        agentRefreshCalls.push(id);
        const agent = agents.find((agent) => agent.id === id);
        return agent ? { agent, project: null } : null;
      } }),
    },
  } as unknown as PaseoApi;
  const context = { agent, paseo, signal: new AbortController().signal } as AgentToolContext;
  const breaker = new DispatchCircuitBreaker(now);
  const concurrencyGuard = new DispatchConcurrencyGuard();
  // 原有测试不写入真实 host 的统计；统计集成用临时 store 显式注入。
  const usageStore = usage ?? Object.assign(new ProfileUsageStore("/tmp/paseo-profile-dispatch-noop-usage.json"), { record: async () => {} });
  const tool = createProfileDispatchTool(async () => settings, breaker, concurrencyGuard, plans, lessons, usageStore);
  return {
    tool, context, creations, attempts, metadataPatches, listCalls, refreshCalls, agentRefreshCalls, breaker, concurrencyGuard, usageStore,
    getCalls: () => getCalls, createCalls: () => createCalls,
    setProfiles: (value: typeof profiles) => { profiles = value; },
    setSettings: (value: Partial<DispatchSettings>) => { settings = dispatchSettingsSchema.parse({ ...settings, ...value }); },
    setAgents: (value: GuardrailAgent[]) => { agents = value; },
    setHasMore: (value: boolean) => { hasMore = value; },
    setProviders: (value: typeof providers) => { providers = value; },
    setWorkspace: (value: typeof workspace) => { workspace = value; },
    failCreate: (value = true) => { createError = value; },
    onCreate: (hook: typeof createHook) => { createHook = hook; },
  };
}

test("工具映射 Profile，默认保留父子关系、workspace 及业务标签，并指引调用原生 subscribe_agent", async () => {
  const h = harness();
  const result = await h.tool.execute({ ...input, labels: { task: "review", "profile-dispatch.profile": "spoof", "profile-dispatch.dispatcher": "spoof" } }, h.context);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    agentId: "child-1", workspaceId: "current-workspace", profileId: "reviewer", provider: "magent",
    model: "glm", modeId: "plan", thinkingOptionId: "max", acpSystemPromptInjected: true,
    detached: false, subscribed: false, lessonsInjectedCount: 0,
  });
  const { options, workspaceId } = h.creations[0];
  assert.equal(workspaceId, "current-workspace");
  assert.equal(options.parent, "parent");
  assert.equal("cwd" in options, false);
  assert.deepEqual(options.config, { provider: "magent/glm", modeId: "plan", thinkingOptionId: "max", systemPrompt: "只读", options: { auto_accept: true } });
  assert.match(options.prompt!, /<profile-system-prompt profile="reviewer">\n只读/);
  assert.deepEqual(options.labels, { task: "review", "profile-dispatch.profile": "reviewer", "profile-dispatch.dispatcher": parent.id });
  const metadata = options.metadata!.profileDispatch as Record<string, unknown>;
  assert.equal(metadata.version, 1);
  assert.equal("notifyParentId" in metadata, false);
  assert.equal(metadata.detached, false);
  assert.equal(metadata.profileId, "reviewer");
  assert.equal("overrides" in metadata, false);
  assert.ok(!Number.isNaN(Date.parse(metadata.createdAt as string)));
  assert.match(result.text!, /未自动订阅/);
  assert.match(result.text!, /subscribe_agent/);
  assert.match(result.text!, /不要轮询/);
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

test("detached 开关控制父子绑定，返回值统一声明 subscribed: false", async () => {
  for (const detached of [false, true]) {
    const h = harness();
    const result = await h.tool.execute({ ...input, detached }, h.context);
    assert.equal(result.isError, undefined);
    const options = h.creations[0].options;
    assert.equal("parent" in options, !detached);
    assert.equal(options.labels?.["profile-dispatch.dispatcher"], parent.id);
    const structured = result.structuredContent as { detached: boolean; subscribed: boolean };
    assert.equal(structured.detached, detached);
    assert.equal(structured.subscribed, false);
    assert.match(result.text!, /subscribe_agent/);
  }
});

test("工具描述明确仅负责创建，通知走 Paseo 原生 subscribe_agent", () => {
  const h = harness();
  assert.match(h.tool.description, /仅负责创建/);
  assert.match(h.tool.description, /subscribe_agent/);
  assert.doesNotMatch(h.tool.description, /插件回调/);
});

test("具名 Profile 覆盖和系统标签攻击在创建前返回 isError", async () => {
  const h = harness();
  for (const patch of [{ customModeId: "always_approve" }, { customOptions: { auto_accept: true } },
    { labels: { "paseo.parent-agent-id": "spoof" } }]) {
    const result = await h.tool.execute({ ...input, ...patch }, h.context);
    assert.equal(result.isError, true);
  }
  assert.equal(h.creations.length, 0);
});

test("custom 额度逃生舱支持授权 provider 与原因 metadata", async () => {
  const h = harness();
  const custom = {
    ...input, profileId: "custom", customReason: "使用指定模型",
    customProvider: "codex/quota-proxy/gpt", customOptions: { approval_policy: "never" }, allowBlockedQuotaPrefix: true,
  };
  const result = await h.tool.execute(custom, h.context);
  assert.equal(result.isError, undefined);
  assert.equal((h.creations[0].options.metadata!.profileDispatch as Record<string, unknown>).customReason, custom.customReason);
  assert.equal(h.creations[0].options.config.provider, "codex/quota-proxy/gpt");
  assert.deepEqual(h.creations[0].options.config.options, { approval_policy: "never" });
  assert.equal(h.creations[0].options.prompt, input.initialPrompt);
});

test("custom 纯 provider 直接按 provider/default 创建", async () => {
  const h = harness();
  const result = await h.tool.execute({ ...input, profileId: "custom", customReason: "默认模型", customProvider: "codex" }, h.context);
  assert.equal(result.isError, undefined);
  assert.equal(h.creations[0].options.config.provider, "codex/default");
});

test("创建失败安全返回 isError，不假报派发成功", async () => {
  const h = harness();
  h.failCreate();
  const result = await h.tool.execute(input, h.context);
  assert.equal(result.isError, true);
  assert.match(result.text!, /create failed/);
  assert.match(result.text!, /连续创建失败 1 次/);
});

test("真实 SDK 将 config.options 发送为协议 providerOptions，拆分 provider/model 并传递 callerAgentId", async () => {
  const sdkInput: Record<string, unknown>[] = [];
  const daemon = {
    getLastServerInfoMessage: () => ({ serverId: "host" }),
    getDaemonConfig: async () => ({ config: { agentProfiles: [reviewer], providers: {} } }),
    fetchAgents: async () => ({ entries: [], pageInfo: {} }),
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

const coder: Profile = { id: "deep-coder", name: "深度编码", provider: "dsh", model: '["deepseek-v3"]', modeId: "full-access" };
const fastCoder: Profile = { id: "fast-coder", name: "快速编码", provider: "codex", model: "gpt-5.1", notes: "故障时降级" };
const advisor: Profile = { id: "advisor-gpt", name: "GPT 顾问", provider: "codex", model: "vendor/gateway-ide/ide/gpt-5.1-pro[1m]", modeId: "full-access" };
const crReviewer: Profile = { id: "cr-reviewer", name: "独立审查", provider: "magent", model: "glm-4", notes: "只读独立 CR" };
const coderInput = { ...input, profileId: "deep-coder", title: "编码", initialPrompt: "实现" };

function worker(id: string, patch: Partial<GuardrailAgent> = {}): GuardrailAgent {
  return {
    id, provider: "codex", model: "gpt-5.1", title: `编码 ${id}`, status: "running", archivedAt: null,
    workspaceId: parent.workspaceId!, createdAt: "2026-12-30T10:00:00Z", updatedAt: "2026-12-30T10:00:00Z",
    labels: { "paseo.parent-agent-id": parent.id, "profile-dispatch.profile": "fast-coder" }, ...patch,
  };
}

test("额度护栏在任何 SDK 列表或创建前拦截 custom，具名额度 Profile 放行", async () => {
  const h = harness();
  h.setSettings({ blockedModelPrefixes: ["restricted-vendor/", "quota-proxy/"] });
  const custom = { ...input, profileId: "custom", customReason: "任务", customProvider: "codex/vendor/QUOTA-PROXY/gpt" };
  for (const allowBlockedQuotaPrefix of [undefined, false]) {
    const result = await h.tool.execute({ ...custom, allowBlockedQuotaPrefix }, h.context);
    assert.equal(result.isError, true);
    assert.match(result.text!, /受限额度.*用户明确授权.*customReason/);
  }
  assert.equal(h.listCalls.length, 0);
  assert.equal(h.createCalls(), 0);
  assert.equal((await h.tool.execute({ ...custom, allowBlockedQuotaPrefix: true }, h.context)).isError, undefined);
  h.setSettings({ blockedModelPrefixes: [] });
  assert.equal((await h.tool.execute(custom, h.context)).isError, undefined);
  h.setProfiles([{ ...coder, provider: "restricted-vendor", model: "quota-proxy/gpt" }]);
  h.setSettings({ blockedModelPrefixes: ["restricted-vendor/", "quota-proxy/"] });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
});

test("活跃 Worker 二次过滤并在达到上限时列出详情，detached 同样检查，0 关闭", async () => {
  const h = harness();
  const active = [worker("a"), worker("b", { status: "initializing" }), worker("c"), worker("d")];
  const excluded = [worker("idle", { status: "idle" }), worker("error", { status: "error" }),
    worker("closed", { status: "closed" }), worker("archived", { archivedAt: "2026-12-31" }),
    worker("foreign", { labels: { "paseo.parent-agent-id": "other" } }), worker("unlabeled", { labels: undefined })];
  h.setAgents([...active.slice(0, 3), ...excluded]);
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
  h.setAgents([...active, ...excluded]);
  const blocked = await h.tool.execute(input, h.context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /上限 4（当前 4）.*等待完成或清理/);
  for (const agent of active) assert.ok(blocked.text!.includes(`${agent.id} / ${agent.title} / fast-coder / ${agent.status}`));
  for (const agent of excluded) assert.ok(!blocked.text!.includes(`${agent.id} /`));
  assert.deepEqual(h.listCalls[0], { filter: { statuses: ["initializing", "running"], includeArchived: false } });
  assert.equal(h.createCalls(), 1);
  assert.equal(h.refreshCalls.length, 0);
  assert.equal((await h.tool.execute({ ...input, detached: true }, h.context)).isError, true);
  assert.equal(h.listCalls.length, 3);
  h.setSettings({ maxActiveWorkers: 0 });
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
  assert.equal(h.listCalls.length, 3);
});

test("可写 Profile 拦截两种 Git 主 checkout，显式放行、host 关闭及安全 workspace 放行", async () => {
  const h = harness();
  h.setProfiles([coder]);
  for (const workspaceKind of ["checkout", "local_checkout"] as const) {
    h.setWorkspace({ projectKind: null, workspaceKind });
    const result = await h.tool.execute({ ...coderInput, allowMainCheckout: false }, h.context);
    assert.equal(result.isError, true);
    assert.match(result.text!, /create_workspace.*worktree.*branch-off.*feature\/<描述>.*workspaceId.*allowMainCheckout: true/);
  }
  assert.equal(h.createCalls(), 0);
  assert.deepEqual(h.refreshCalls, ["current-workspace", "current-workspace"]);
  assert.equal((await h.tool.execute({ ...coderInput, allowMainCheckout: true }, h.context)).isError, undefined);
  assert.equal(h.refreshCalls.length, 2);
  h.setSettings({ blockWritableMainCheckout: false });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  assert.equal(h.refreshCalls.length, 2);
  h.setSettings({ blockWritableMainCheckout: true });
  for (const workspace of [
    { projectKind: "git", workspaceKind: "worktree" }, { projectKind: "git", workspaceKind: "directory" },
    { projectKind: "directory", workspaceKind: "directory" }, { projectKind: "non_git", workspaceKind: "worktree" },
  ] as const) {
    h.setWorkspace(workspace);
    assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  }
  for (const projectKind of ["git", "directory", "non_git", null] as const) {
    h.setWorkspace({ projectKind, workspaceKind: "checkout" });
    assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  }
  h.setWorkspace(null);
  const unknown = await h.tool.execute(coderInput, h.context);
  assert.equal(unknown.isError, true);
  assert.match(unknown.text!, /无法确认目标工作区类型.*workspaceId 有效.*隔离 worktree.*allowMainCheckout: true/);
  assert.equal((await h.tool.execute({ ...coderInput, allowMainCheckout: true }, h.context)).isError, undefined);
  assert.equal((await h.tool.execute({ ...coderInput, profileId: "custom", customProvider: "codex", customReason: "只读", customModeId: "read_only" }, h.context)).isError, undefined);
  const noWorkspace = harness({ ...parent, workspaceId: null });
  noWorkspace.setProfiles([coder]);
  assert.equal((await noWorkspace.tool.execute(coderInput, noWorkspace.context)).isError, undefined);
  assert.equal(noWorkspace.refreshCalls.length, 0);
});

test("主 checkout 只读角色/权限豁免保持所有 host 配置，线上 advisor-gpt full-access 不刷新 workspace", async () => {
  const h = harness();
  h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" });
  const readonly = [advisor, crReviewer, ...["scout", "architect", "deep-research"].map((id) => ({ ...coder, id })),
    { ...coder, id: "plan-profile", modeId: "PLAN" }, { ...coder, id: "readonly-profile", modeId: "Readonly" },
    { ...coder, id: "sandbox-profile", options: { sandbox_mode: "read-only" } }];
  h.setProfiles(readonly);
  for (const profile of readonly) {
    assert.equal((await h.tool.execute({ ...input, profileId: profile.id }, h.context)).isError, undefined, profile.id);
  }
  assert.equal(h.refreshCalls.length, 0);
  assert.equal(h.creations[0].options.config.modeId, "full-access");
  assert.equal(h.creations[0].options.config.provider, "codex/vendor/gateway-ide/ide/gpt-5.1-pro[1m]");
});

test("跨家族自动定位最新未归档编码 Worker，排除父级、只读角色、verifier 与其他 workspace", async () => {
  const h = harness();
  h.setSettings({ maxActiveWorkers: 20 });
  h.setProfiles([coder, fastCoder, advisor, crReviewer, { ...coder, id: "readonly-coder", modeId: "plan" }]);
  const newest = worker("newest", { status: "idle", updatedAt: "2026-12-31T10:00:00Z" });
  const excluded = [worker(parent.id), worker("archived", { archivedAt: "2026-12-31" }),
    worker("other-ws", { workspaceId: "other" }), worker("unlabeled", { labels: {} }),
    ...["advisor-gpt", "scout", "cr-reviewer", "architect", "deep-research", "verifier", "readonly-coder"].map((id) => worker(id, {
      labels: { "profile-dispatch.profile": id },
    })), worker("readonly-mode", { currentModeId: "read-only" }),
    worker("readonly-options", { options: { sandbox_mode: "read-only" } })];
  const old = worker("old", { provider: "dsh", model: '["DeepSeek-v3"]', updatedAt: "2026-12-29T10:00:00Z" });
  h.setAgents([old, newest, ...excluded.map((agent) => ({ ...agent, updatedAt: "2027-01-01T10:00:00Z" }))]);
  const result = await h.tool.execute({ ...input, profileId: advisor.id }, h.context);
  assert.equal(result.isError, true);
  assert.match(result.text!, /advisor-gpt.*newest.*fast-coder.*gpt 模型家族.*cr-reviewer.*glm.*只读独立 CR.*allowSameModelFamily: true/);
  assert.deepEqual(h.listCalls[1], { filter: { workspaceId: "current-workspace", includeArchived: false } });
  assert.equal(h.createCalls(), 0);
  assert.equal(h.refreshCalls.length, 0);
  h.setAgents([old, ...excluded]);
  assert.equal((await h.tool.execute({ ...input, profileId: advisor.id }, h.context)).isError, undefined);
  h.setAgents([worker("created-latest", { updatedAt: undefined, createdAt: "2026-12-31T11:00:00Z" }), old]);
  assert.equal((await h.tool.execute({ ...input, profileId: advisor.id }, h.context)).isError, true);
});

test("reviewingAgentId 精确指定 Worker；同源、未知、无目标及显式/host 逃生舱", async () => {
  const h = harness();
  h.setProfiles([coder, advisor, crReviewer, { ...crReviewer, id: "advisor-glm", provider: "magent/GLM-4", model: undefined },
    { ...advisor, id: "advisor-unknown", model: "opaque-model" }]);
  h.setSettings({ maxActiveWorkers: 0 });
  h.setAgents([worker("exact", { workspaceId: "other", status: "idle" }),
    worker("deepseek", { provider: "dsh", model: '["DeepSeek-v3"]' }), worker("unknown", { model: "opaque" })]);
  const reviewInput = { ...input, profileId: advisor.id, reviewingAgentId: "exact" };
  const blocked = await h.tool.execute(reviewInput, h.context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /exact.*gpt 模型家族/);
  assert.deepEqual(h.agentRefreshCalls, ["exact"]);
  assert.equal(h.listCalls.length, 0);
  const missing = await h.tool.execute({ ...reviewInput, reviewingAgentId: "missing" }, h.context);
  assert.equal(missing.isError, true);
  assert.match(missing.text!, /找不到.*missing/);
  for (const patch of [{ reviewingAgentId: "deepseek" }, { reviewingAgentId: "unknown" },
    { profileId: "advisor-unknown" }, { allowSameModelFamily: true }, { reviewingAgentId: "missing", allowSameModelFamily: true }]) {
    assert.equal((await h.tool.execute({ ...reviewInput, ...patch }, h.context)).isError, undefined);
  }
  h.setSettings({ enforceCrossFamilyReview: false });
  const refreshes = h.agentRefreshCalls.length;
  assert.equal((await h.tool.execute(reviewInput, h.context)).isError, undefined);
  assert.equal(h.agentRefreshCalls.length, refreshes);
  h.setSettings({ enforceCrossFamilyReview: true });
  h.setAgents([]);
  assert.equal((await h.tool.execute({ ...input, profileId: advisor.id }, h.context)).isError, undefined);
  const fallback = harness({ ...parent, workspaceId: null });
  fallback.setProfiles([advisor]);
  fallback.setSettings({ maxActiveWorkers: 0 });
  assert.equal((await fallback.tool.execute({ ...input, profileId: advisor.id }, fallback.context)).isError, undefined);
  assert.equal(fallback.listCalls.length, 0);
});

test("非审查角色显式 reviewingAgentId 也校验同源，CR 无候选说明，普通编码不触发校验", async () => {
  const h = harness();
  h.setProfiles([{ ...coder, provider: "dsh", model: '["DeepSeek-v3"]' }, { ...crReviewer, provider: "dsh", model: undefined }]);
  h.setAgents([worker("dsh", { provider: "dsh", model: null })]);
  const blocked = await h.tool.execute({ ...coderInput, reviewingAgentId: "dsh" }, h.context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /deepseek 模型家族.*没有.*不同家族/);
  assert.equal((await h.tool.execute({ ...input, profileId: crReviewer.id }, h.context)).isError, true);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  assert.equal(h.creations[0].options.config.provider, 'dsh/["DeepSeek-v3"]');
});

test("连续创建失败达到阈值熔断，附最新降级 Profile 建议，成功清零及 reset 显式恢复", async () => {
  const h = harness();
  h.setProfiles([coder, fastCoder]);
  h.failCreate();
  for (let count = 1; count <= 3; count++) {
    const failed = await h.tool.execute(coderInput, h.context);
    assert.equal(failed.isError, true);
    assert.match(failed.text!, new RegExp(`连续创建失败 ${count} 次`));
    assert.match(failed.text!, /fast-coder.*快速编码.*故障时降级/);
  }
  h.setProfiles([coder, { ...fastCoder, notes: "最新降级 notes" }]);
  const blocked = await h.tool.execute(coderInput, h.context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /失败 3 次.*熔断.*600 秒.*create failed.*最新降级 notes.*resetCircuitBreaker/);
  assert.equal(h.createCalls(), 3);
  h.failCreate(false);
  assert.equal((await h.tool.execute({ ...coderInput, resetCircuitBreaker: true }, h.context)).isError, undefined);
  h.failCreate();
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /失败 1 次/);
  h.failCreate(false);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  h.failCreate();
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /失败 1 次/);
});

test("熔断冷却自动恢复、阈值 0 关闭，workspace、Profile 和无 workspace cwd scope 隔离", async () => {
  let now = 0;
  const h = harness({ ...parent, workspaceId: null }, () => now);
  h.setProfiles([coder, fastCoder]);
  h.setSettings({ circuitBreakerThreshold: 1, circuitBreakerCooldownMs: 1000 });
  h.failCreate();
  await h.tool.execute(coderInput, h.context);
  const blocked = await h.tool.execute(coderInput, h.context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /熔断.*1 秒/);
  assert.equal(h.createCalls(), 1);
  for (const [patch, context] of [
    [{ workspaceId: "different" }, h.context], [{ profileId: "fast-coder" }, h.context],
    [{}, { ...h.context, agent: { ...h.context.agent, cwd: "/other" } }],
  ] as const) {
    assert.match((await h.tool.execute({ ...coderInput, ...patch }, context)).text!, /失败 1 次/);
  }
  now = 999;
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /熔断/);
  now = 1000;
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /失败 1 次/);
  h.setSettings({ circuitBreakerThreshold: 0 });
  for (let count = 2; count <= 4; count++) {
    assert.match((await h.tool.execute(coderInput, h.context)).text!, new RegExp(`失败 ${count} 次`));
  }
  assert.equal(h.createCalls(), 8);
});

test("前置参数、quota、并发、workspace、跨家族或配置失败均不计入熔断", async () => {
  const h = harness();
  h.setProfiles([coder, advisor]);
  h.setSettings({ circuitBreakerThreshold: 1 });
  for (const patch of [{ customOptions: {} }, { allowBlockedQuotaPrefix: false },
    { labels: { "paseo.parent-agent-id": "attack" } }, { initialPrompt: "" }]) {
    assert.equal((await h.tool.execute({ ...coderInput, ...patch }, h.context)).isError, true);
  }
  h.setAgents([worker("a"), worker("b"), worker("c"), worker("d")]);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  h.setAgents([]);
  h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  h.setWorkspace({ projectKind: "git", workspaceKind: "worktree" });
  h.setAgents([worker("same")]);
  const asReview = { ...input, profileId: advisor.id, reviewingAgentId: "same" };
  assert.equal((await h.tool.execute(asReview, h.context)).isError, true);
  h.setAgents([]);
  h.setProfiles([{ ...coder, options: { invalid: () => {} } }, advisor]);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  h.setProfiles([coder, advisor]);
  h.setSettings({ blockedModelPrefixes: ["quota-proxy/"] });
  const custom = { ...input, profileId: "custom", customProvider: "codex/quota-proxy/gpt", customReason: "原因" };
  assert.equal((await h.tool.execute(custom, h.context)).isError, true);
  h.failCreate();
  for (const request of [coderInput, { ...asReview, allowSameModelFamily: true }, { ...custom, allowBlockedQuotaPrefix: true }]) {
    const result = await h.tool.execute(request, h.context);
    assert.match(result.text!, /失败 1 次/);
    assert.doesNotMatch(result.text!, /已熔断/);
  }
  assert.equal(h.createCalls(), 3);
});

test("派发每次读取实时 host 设置；读取异常/两秒超时回退完整默认护栏", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  const h = harness();
  h.setProfiles([coder]);
  h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" });
  const tool = createProfileDispatchTool(() => new Promise(() => {}), h.breaker, h.concurrencyGuard);
  const pending = tool.execute(coderInput, h.context);
  t.mock.timers.tick(1999);
  assert.equal(h.getCalls(), 0);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.text!, /主 checkout/);
  assert.equal(warnings.length, 1);
  const failing = createProfileDispatchTool(async () => { throw new Error("IPC failed"); }, h.breaker, h.concurrencyGuard);
  assert.match((await failing.execute(coderInput, h.context)).text!, /主 checkout/);
  assert.equal(warnings.length, 2);
  assert.match((await createProfileDispatchTool(undefined, h.breaker, h.concurrencyGuard).execute(coderInput, h.context)).text!, /主 checkout/);
  h.setWorkspace({ projectKind: "git", workspaceKind: "worktree" });
  const custom = { ...input, profileId: "custom", customProvider: "codex/quota-proxy/gpt", customReason: "原因" };
  h.setSettings({ blockedModelPrefixes: [] });
  assert.equal((await h.tool.execute(custom, h.context)).isError, undefined);
  h.setSettings({ blockedModelPrefixes: ["quota-proxy/"] });
  assert.equal((await h.tool.execute(custom, h.context)).isError, true);
});

test("不同工具实例共享注入的熔断，同 scope 不受父 Agent ID 或 detached 影响", async () => {
  const h = harness({ ...parent, workspaceId: "shared-circuit-test" });
  h.setProfiles([coder, fastCoder]);
  h.failCreate();
  const readSettings = async () => dispatchSettingsSchema.parse({ circuitBreakerThreshold: 1, enableAutoFallback: false, injectLessons: false });
  const first = createProfileDispatchTool(readSettings, h.breaker, h.concurrencyGuard, undefined, undefined, h.usageStore);
  const second = createProfileDispatchTool(readSettings, h.breaker, h.concurrencyGuard, undefined, undefined, h.usageStore);
  assert.match((await first.execute(coderInput, h.context)).text!, /失败 1 次/);
  const blocked = await second.execute({ ...coderInput, detached: true }, {
    ...h.context, agent: { ...h.context.agent, id: "another-parent" },
  });
  assert.match(blocked.text!, /已熔断/);
  assert.equal(h.createCalls(), 1);
  h.failCreate(false);
  assert.equal((await second.execute({ ...coderInput, resetCircuitBreaker: true }, h.context)).isError, undefined);
  assert.equal((await first.execute(coderInput, h.context)).isError, undefined);
});

test("SDK 前置查询抛错安全返回且不计入熔断，实际 create 抛非 Error 仍计数", async () => {
  const h = harness();
  h.setProfiles([coder, advisor]);
  h.setSettings({ circuitBreakerThreshold: 1 });
  const configFailure = { ...h.context, paseo: { ...h.context.paseo,
    config: { get: async () => { throw new Error("config failed"); } },
  } } as unknown as AgentToolContext;
  const listFailure = { ...h.context, paseo: { ...h.context.paseo, agents: { ...h.context.paseo.agents,
    list: async () => { throw new Error("list failed"); },
  } } } as unknown as AgentToolContext;
  const workspaceFailure = { ...h.context, paseo: { ...h.context.paseo, workspaces: { ref: () => ({
    refresh: async () => { throw new Error("workspace failed"); },
  }) } } } as unknown as AgentToolContext;
  const agentFailure = { ...h.context, paseo: { ...h.context.paseo, agents: { ...h.context.paseo.agents,
    ref: () => ({ refresh: async () => { throw new Error("agent missing"); } }),
  } } } as unknown as AgentToolContext;
  for (const context of [configFailure, listFailure, workspaceFailure]) {
    const result = await h.tool.execute(coderInput, context);
    assert.equal(result.isError, true);
    assert.match(result.text!, /failed/);
    assert.doesNotMatch(result.text!, /连续创建失败/);
  }
  const reviewerInput = { ...input, profileId: advisor.id, reviewingAgentId: "missing" };
  assert.match((await h.tool.execute(reviewerInput, agentFailure)).text!, /找不到或无法读取.*missing.*agent missing/);
  h.setSettings({ maxActiveWorkers: 0 });
  assert.match((await h.tool.execute({ ...input, profileId: advisor.id }, listFailure)).text!, /list failed/);
  assert.equal(h.createCalls(), 0);
  h.failCreate();
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /失败 1 次/);
  assert.match((await h.tool.execute({ ...reviewerInput, allowSameModelFamily: true }, h.context)).text!, /失败 1 次/);
  const nonError = harness({ ...parent, workspaceId: null });
  const context = { ...nonError.context, paseo: { ...nonError.context.paseo,
    agents: { ...nonError.context.paseo.agents, create: async () => { throw "provider offline"; } },
  } } as unknown as AgentToolContext;
  const result = await nonError.tool.execute(input, context);
  assert.equal(result.isError, true);
  assert.match(result.text!, /provider offline\n当前连续创建失败 1 次/);
});

test("并发上限按父级或 dispatcher 标签去重，截断列表保守拦截 detached 且不触发熔断", async () => {
  const h = harness();
  h.setSettings({ maxActiveWorkers: 2, circuitBreakerThreshold: 1 });
  const dispatched = worker("detached", { labels: { "profile-dispatch.dispatcher": parent.id, "profile-dispatch.profile": "reviewer" } });
  const both = worker("both", { labels: { "paseo.parent-agent-id": parent.id, "profile-dispatch.dispatcher": parent.id } });
  h.setAgents([dispatched, dispatched, worker("other", { labels: { "profile-dispatch.dispatcher": "other" } }),
    worker("archived", { archivedAt: "now", labels: dispatched.labels }),
    worker("idle", { status: "idle", labels: dispatched.labels })]);
  assert.equal((await h.tool.execute({ ...input, detached: true }, h.context)).isError, undefined);
  h.setAgents([dispatched, both, both]);
  assert.match((await h.tool.execute(input, h.context)).text!, /上限 2（当前 2）/);
  h.setAgents([]);
  h.setHasMore(true);
  const truncated = await h.tool.execute({ ...input, detached: true }, h.context);
  assert.equal(truncated.isError, true);
  assert.match(truncated.text!, /列表已截断.*hasMore.*保守.*等待完成或清理/);
  assert.equal(h.createCalls(), 1);
  h.setHasMore(false);
  h.failCreate();
  assert.match((await h.tool.execute(input, h.context)).text!, /失败 1 次/);
  h.setSettings({ maxActiveWorkers: 0, circuitBreakerThreshold: 0 });
  h.setHasMore(true);
  h.failCreate(false);
  assert.equal((await h.tool.execute({ ...input, detached: true }, h.context)).isError, undefined);
});

test("同派发者跨工具实例串行检查，在途创建/列表延迟不会突破上限，按父 ID 隔离", async () => {
  const h = harness();
  h.setSettings({ maxActiveWorkers: 1 });
  let started!: () => void;
  let release!: () => void;
  const creating = new Promise<void>((resolve) => { started = resolve; });
  const blockedCreate = new Promise<void>((resolve) => { release = resolve; });
  let creates = 0;
  const context = { ...h.context, paseo: { ...h.context.paseo, workspaces: { ref: () => ({
    agents: { create: async () => { creates++; started(); await blockedCreate; return { id: "delayed-child" }; } },
  }) } } } as unknown as AgentToolContext;
  const secondTool = createProfileDispatchTool(async () => dispatchSettingsSchema.parse({ maxActiveWorkers: 1, requirePlanForMultiWorker: false }), h.breaker, h.concurrencyGuard, undefined, undefined, h.usageStore);
  const first = h.tool.execute({ ...input, detached: true }, context);
  const second = secondTool.execute({ ...input, detached: true, workspaceId: "another-workspace" }, context);
  await creating;
  assert.equal(h.listCalls.length, 1);
  assert.equal(creates, 1);
  // 其他 workspace 的父 Agent 无需等待当前 workspace 的 Plan 锁或父级队列。
  assert.equal((await secondTool.execute(input, { ...h.context, agent: { ...parent, id: "other-parent", workspaceId: "other-workspace" } })).isError, undefined);
  release();
  assert.equal((await first).isError, undefined);
  const denied = await second;
  assert.equal(denied.isError, true);
  assert.match(denied.text!, /上限 1（当前 1）.*等待完成/s);
  assert.match(denied.text!, /delayed-child.*reviewer.*initializing/s);
  assert.equal(creates, 1);
  assert.equal(h.listCalls.length, 3);
  // 批次结束释放队列和临时名额，后续以 SDK 列表为准。
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
});

test("串行队列创建失败释放名额，已返回 idle 的 Worker 不占名额，0 关闭上限", async () => {
  const h = harness();
  h.setSettings({ maxActiveWorkers: 1 });
  let attempts = 0;
  const context = { ...h.context, paseo: { ...h.context.paseo, workspaces: { ref: () => ({
    agents: { create: async () => {
      if (++attempts === 1) throw new Error("temporary failure");
      return { id: `idle-${attempts}`, status: "idle" };
    } },
  }) } } } as unknown as AgentToolContext;
  const results = await Promise.all([h.tool.execute(input, context), h.tool.execute(input, context), h.tool.execute(input, context)]);
  assert.match(results[0].text!, /temporary failure.*失败 1 次/s);
  assert.equal(results[1].isError, undefined);
  assert.equal(results[2].isError, undefined);
  assert.equal(attempts, 3);
  h.setSettings({ maxActiveWorkers: 0 });
  const unbounded = await Promise.all([h.tool.execute(input, h.context), h.tool.execute({ ...input, detached: true }, h.context)]);
  assert.ok(unbounded.every((result) => result.isError === undefined));
});

test("SDK 已返回成功创建者时去重计数，且最新 idle 状态释放本批次临时名额", async () => {
  const h = harness();
  h.setSettings({ maxActiveWorkers: 2 });
  let creates = 0;
  const context = { ...h.context, paseo: { ...h.context.paseo, workspaces: { ref: () => ({
    agents: { create: async () => {
      creates++;
      h.setAgents([worker("created", { status: creates === 1 ? "running" : "idle",
        labels: { "profile-dispatch.dispatcher": parent.id } })]);
      return { id: "created", status: "running" };
    } },
  }) } } } as unknown as AgentToolContext;
  const results = await Promise.all([h.tool.execute(input, context), h.tool.execute(input, context)]);
  assert.ok(results.every((result) => result.isError === undefined));
  assert.equal(creates, 2);
  const singleSlot = harness();
  singleSlot.setSettings({ maxActiveWorkers: 1 });
  let idleCreates = 0;
  const idleContext = { ...singleSlot.context, paseo: { ...singleSlot.context.paseo, workspaces: { ref: () => ({
    agents: { create: async () => {
      idleCreates++;
      singleSlot.setAgents([worker("finished", { status: "idle", labels: { "profile-dispatch.dispatcher": parent.id } })]);
      return { id: "finished", status: "running" };
    } },
  }) } } } as unknown as AgentToolContext;
  const idleResults = await Promise.all([singleSlot.tool.execute(input, idleContext), singleSlot.tool.execute(input, idleContext)]);
  assert.ok(idleResults.every((result) => result.isError === undefined));
  assert.equal(idleCreates, 2);
});

test("DSH 真实两段数组模型触发跨家族校验，未知通道不会屏蔽 deepseek", async () => {
  const h = harness();
  const model = '["channel-a","gateway-alt/vendor/deepseek-v3-fast"]';
  h.setProfiles([{ ...crReviewer, provider: "dsh", model }]);
  h.setAgents([worker("deepseek", { provider: "dsh", model, status: "idle" })]);
  const result = await h.tool.execute({ ...input, profileId: "cr-reviewer", reviewingAgentId: "deepseek" }, h.context);
  assert.equal(result.isError, true);
  assert.match(result.text!, /deepseek 模型家族/);
  assert.equal(h.createCalls(), 0);
});

test("custom provider 继承受限额度前缀，显式授权放行且不改变模型", async () => {
  const h = harness();
  h.setSettings({ blockedModelPrefixes: ["quota-proxy/"] });
  h.setProviders({ child: { extends: "middle" }, middle: { extends: "quota-proxy" }, "quota-proxy": { extends: "child" } });
  const custom = { ...input, profileId: "custom", customReason: "指定模型", customProvider: "child/gpt" };
  assert.match((await h.tool.execute(custom, h.context)).text!, /受限额度前缀 quota-proxy/);
  assert.equal(h.listCalls.length, 0);
  assert.equal((await h.tool.execute({ ...custom, allowBlockedQuotaPrefix: true }, h.context)).isError, undefined);
  assert.equal(h.creations[0].options.config.provider, "child/gpt");
});

test("create 用户中断不递增失败计数且队列释放，已有失败记录保留", async () => {
  const h = harness({ ...parent, workspaceId: null });
  h.setSettings({ circuitBreakerThreshold: 3 });
  h.failCreate();
  assert.match((await h.tool.execute(input, h.context)).text!, /失败 1 次/);
  const controller = new AbortController();
  const aborted = { ...h.context, signal: controller.signal, paseo: { ...h.context.paseo,
    agents: { ...h.context.paseo.agents, create: async () => { controller.abort(); throw new Error("cancelled"); } },
  } } as unknown as AgentToolContext;
  assert.deepEqual(await h.tool.execute(input, aborted), { isError: true, text: "cancelled" });
  assert.match((await h.tool.execute(input, h.context)).text!, /失败 2 次/);
  h.failCreate(false);
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
});

test("熔断优先于列表、workspace 和审查 refresh 网络调用", async () => {
  const h = harness();
  h.setSettings({ enableAutoFallback: false });
  h.setProfiles([coder, advisor]);
  h.setSettings({ circuitBreakerThreshold: 1 });
  h.failCreate();
  const asReviewer = { ...input, profileId: advisor.id, reviewingAgentId: "target" };
  await h.tool.execute(coderInput, h.context);
  await h.tool.execute({ ...asReviewer, allowSameModelFamily: true }, h.context);
  const calls = [h.listCalls.length, h.refreshCalls.length, h.agentRefreshCalls.length, h.createCalls()];
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /已熔断/);
  assert.match((await h.tool.execute(asReviewer, h.context)).text!, /已熔断/);
  assert.deepEqual([h.listCalls.length, h.refreshCalls.length, h.agentRefreshCalls.length, h.createCalls()], calls);
});

test("metadata 审计只记录启用的逃生项，false 和未传开关不写入", async () => {
  const h = harness();
  const overrides = { allowBlockedQuotaPrefix: true, allowMainCheckout: true, allowSameModelFamily: true, resetCircuitBreaker: true };
  assert.equal((await h.tool.execute({ ...input, profileId: "custom", customProvider: "codex/quota-proxy/gpt", customReason: "用户授权", ...overrides }, h.context)).isError, undefined);
  assert.deepEqual((h.creations[0].options.metadata!.profileDispatch as Record<string, unknown>).overrides, overrides);
  assert.equal((await h.tool.execute({ ...input, allowMainCheckout: true, allowSameModelFamily: false, resetCircuitBreaker: false }, h.context)).isError, undefined);
  assert.deepEqual((h.creations[1].options.metadata!.profileDispatch as Record<string, unknown>).overrides, { allowMainCheckout: true });
  assert.equal((await h.tool.execute({ ...input, allowMainCheckout: false, allowSameModelFamily: false, resetCircuitBreaker: false }, h.context)).isError, undefined);
  assert.equal("overrides" in (h.creations[2].options.metadata!.profileDispatch as Record<string, unknown>), false);
});

async function planHarness(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-dispatch-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = new PlanStore(dir); const h = harness(parent, Date.now, plans);
  const manage = createManagePlanTool(plans);
  const init = () => manage.execute({ action: "init", title: "交付", tasks: [
    { id: "I", title: "编码", kind: "impl" }, { id: "R", title: "审查", kind: "review", deps: ["I"] },
  ] }, h.context);
  return { ...h, plans, manage, init };
}

test("已有 Plan 必须提供 ready/failed planTaskId，校验依赖与任务状态，成功后 running 回写和 metadata", async (t) => {
  const h = await planHarness(t); h.setProfiles([coder, reviewer]); await h.init();
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /planTaskId.*ready 任务：I/);
  assert.match((await h.tool.execute({ ...coderInput, planTaskId: "missing" }, h.context)).text!, /不存在任务/);
  assert.match((await h.tool.execute({ ...input, planTaskId: "R" }, h.context)).text!, /依赖尚未 done：I/);
  assert.equal(h.createCalls(), 0);
  const created = await h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context);
  assert.equal(created.isError, undefined, created.text);
  assert.equal((created.structuredContent as { planTaskId: string }).planTaskId, "I");
  const task = (await h.plans.read(parent.workspaceId!))!.tasks[0];
  assert.equal(task.status, "running"); assert.equal(task.attempt, 1); assert.equal(task.agentId, "child-1"); assert.equal(task.ownerProfile, coder.id);
  assert.equal((h.creations[0].options.metadata!.profileDispatch as Record<string, unknown>).planTaskId, "I");
  assert.match((await h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context)).text!, /running/);
  await h.manage.execute({ action: "update_task", taskId: "I", status: "failed" }, h.context);
  assert.equal((await h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context)).isError, undefined);
  assert.equal((await h.plans.read(parent.workspaceId!))!.tasks[0].attempt, 2);
  await h.manage.execute({ action: "update_task", taskId: "I", status: "done" }, h.context);
  assert.match((await h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context)).text!, /done/);
  assert.equal((await h.tool.execute({ ...input, planTaskId: "R" }, h.context)).isError, undefined);
  await h.manage.execute({ action: "update_task", taskId: "R", status: "pending" }, h.context);
  assert.match((await h.tool.execute({ ...input, planTaskId: "R" }, h.context)).text!, /pending/);
});

test("Plan create 失败不改状态，成功后回写失败只告警，skipPlan 放行并审计且不回写", async (t) => {
  const h = await planHarness(t); await h.init(); h.failCreate();
  assert.equal((await h.tool.execute({ ...input, planTaskId: "I" }, h.context)).isError, true);
  assert.equal((await h.plans.read(parent.workspaceId!))!.tasks[0].attempt, 0); h.failCreate(false);
  t.mock.method(console, "warn", () => {});
  const original = h.plans.write.bind(h.plans); h.plans.write = async () => { throw new Error("disk unavailable"); };
  const created = await h.tool.execute({ ...input, planTaskId: "I" }, h.context);
  assert.equal(created.isError, undefined); assert.match(created.text!, /已创建.*Plan 回写失败.*disk unavailable/);
  assert.equal(h.creations.length, 1); h.plans.write = original;
  const conflict = await h.tool.execute({ ...input, skipPlan: true, planTaskId: "R" }, h.context);
  assert.equal(conflict.isError, true); assert.match(conflict.text!, /不能同时/); assert.equal(h.creations.length, 1);
  const skipped = await h.tool.execute({ ...input, skipPlan: true }, h.context);
  assert.equal(skipped.isError, undefined);
  assert.deepEqual((h.creations[1].options.metadata!.profileDispatch as Record<string, unknown>).overrides, { skipPlan: true });
  assert.equal((await h.plans.read(parent.workspaceId!))!.tasks[1].status, "pending");
});

test("requirePlan 默认单兵/纯只读侦察放行，有编码 Worker 后第二角色拦截，skipPlan/host 关闭可逃生", async (t) => {
  const h = await planHarness(t); h.setSettings({ requirePlanForMultiWorker: true });
  const scout: Profile = { id: "scout", name: "侦察", provider: "codex", modeId: "plan" };
  h.setProfiles([coder, scout, advisor, reviewer]);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  h.setAgents([worker("scout", { labels: { "profile-dispatch.profile": "scout" }, status: "idle" }),
    worker("advisor", { labels: { "profile-dispatch.profile": "advisor-gpt" } })]);
  const scouts = await Promise.all(Array.from({ length: 3 }, () => h.tool.execute({ ...input, profileId: "scout" }, h.context)));
  assert.ok(scouts.every((result) => !result.isError));
  assert.equal((await h.tool.execute({ ...input, profileId: "advisor-gpt" }, h.context)).isError, undefined);
  h.setAgents([worker("coding", { status: "idle" })]);
  for (const request of [coderInput, input, { ...input, profileId: "scout" }, { ...input, profileId: "advisor-gpt", allowSameModelFamily: true }]) {
    assert.match((await h.tool.execute(request, h.context)).text!, /manage_plan.*skipPlan/);
  }
  assert.equal((await h.tool.execute({ ...input, skipPlan: true }, h.context)).isError, undefined);
  assert.deepEqual((h.creations.at(-1)!.options.metadata!.profileDispatch as Record<string, unknown>).overrides, { skipPlan: true });
  h.setSettings({ requirePlanForMultiWorker: false });
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
  h.setSettings({ requirePlanForMultiWorker: true });
  h.setAgents([worker(parent.id), worker("archived", { archivedAt: "now" }), worker("foreign", { workspaceId: "foreign" }),
    worker("verify", { labels: { "profile-dispatch.profile": "verifier" } }),
    worker("readonly", { currentModeId: "read-only" }), worker("unlabeled", { labels: {} })]);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  const fallback = { ...h.context, agent: { ...parent, workspaceId: null } };
  assert.equal((await h.tool.execute(coderInput, fallback)).isError, undefined);
});

test("同 workspace Plan 派发跨父级串行，防止同一任务重复创建；并发第二可写 Worker 不能绕过任务图", async (t) => {
  const h = await planHarness(t); h.setProfiles([coder]); await h.init();
  const results = await Promise.all([h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context),
    h.tool.execute({ ...coderInput, planTaskId: "I" }, { ...h.context, agent: { ...parent, id: "other-parent" } })]);
  assert.equal(results.filter((result) => !result.isError).length, 1); assert.equal(h.creations.length, 1);
  await h.plans.clear(parent.workspaceId!); h.setSettings({ requirePlanForMultiWorker: true });
  const pair = await Promise.all([h.tool.execute(coderInput, h.context), h.tool.execute(coderInput, h.context)]);
  assert.equal(pair[0].isError, undefined); assert.match(pair[1].text!, /manage_plan/);
});

test("等待 workspace Plan 锁期间取消，释放后不创建 Worker", async (t) => {
  const h = await planHarness(t);
  let locked!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { locked = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const holder = h.plans.withLock(parent.workspaceId!, async () => { locked(); await wait; });
  await started;
  const controller = new AbortController();
  const pending = h.tool.execute(input, { ...h.context, signal: controller.signal });
  controller.abort(); release(); await holder;
  assert.match((await pending).text!, /派发已取消/); assert.equal(h.createCalls(), 0);
});

test("无 Plan 传 planTaskId 明确拒绝，skipPlan 与 planTaskId 冲突在创建前拦截", async (t) => {
  const h = await planHarness(t);
  assert.match((await h.tool.execute({ ...input, planTaskId: "I" }, h.context)).text!, /尚无 Plan.*不能传 planTaskId/);
  assert.match((await h.tool.execute({ ...input, skipPlan: true, planTaskId: "I" }, h.context)).text!, /不能同时/);
  assert.match((await h.tool.execute({ ...input, planTaskId: "I" }, { ...h.context, agent: { ...parent, workspaceId: null } })).text!, /尚无 Plan/);
  assert.equal(h.createCalls(), 0);
});

test("创建失败自动单跳降级，完整备选配置/labels/metadata/Plan 和摘要记录实际 Profile", async (t) => {
  const h = await planHarness(t); await h.init();
  const fallback = { ...fastCoder, modeId: "full-access", thinkingOptionId: "max",
    systemPrompt: "fallback system", options: { sandbox_mode: "workspace-write" }, featureValues: { auto_accept: true } };
  h.setProfiles([coder, fallback]); h.setSettings({ enableAutoFallback: true });
  h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("primary unavailable"); });
  const result = await h.tool.execute({ ...coderInput, planTaskId: "I" }, h.context);
  assert.equal(result.isError, undefined, result.text);
  const data = result.structuredContent as Record<string, unknown>;
  assert.equal(data.profileId, "fast-coder"); assert.equal(data.requestedProfileId, "deep-coder");
  assert.equal(data.fallbackUsed, true); assert.match(data.fallbackReason as string, /primary unavailable/);
  assert.equal(data.subscribed, false); assert.equal(h.createCalls(), 2);
  const options = h.creations[0].options;
  assert.deepEqual(options.config, { provider: "codex/gpt-5.1", modeId: "full-access", thinkingOptionId: "max",
    systemPrompt: "fallback system", options: { auto_accept: true, sandbox_mode: "workspace-write" } });
  assert.equal(options.labels?.["profile-dispatch.profile"], "fast-coder");
  const audit = options.metadata!.profileDispatch as Record<string, unknown>;
  assert.equal(audit.profileId, "fast-coder"); assert.equal(audit.requestedProfileId, "deep-coder");
  assert.equal(audit.fallbackUsed, true); assert.equal(audit.fallbackReason, data.fallbackReason);
  const plan = (await h.plans.read(parent.workspaceId!))!;
  assert.equal(plan.tasks[0].ownerProfile, "fast-coder"); assert.equal(plan.tasks[0].status, "running");
  assert.equal(plan.tasks[0].attempt, 1); assert.equal(plan.tasks[0].agentId, data.agentId);
  const summary = h.metadataPatches.at(-1)!;
  assert.equal(summary.workspaceId, parent.workspaceId);
  assert.equal((summary.patch["profileDispatch.planSummary"] as Record<string, unknown>).running, 1);
  assert.equal((summary.patch["profileDispatch.planSummary"] as Record<string, unknown>).ready, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(summary.patch["profileDispatch.planSummary"])) < 200);
  assert.throws(() => h.breaker.assertAllowed(`${parent.workspaceId}::deep-coder`, coder.id,
    dispatchSettingsSchema.parse({ circuitBreakerThreshold: 1 }), { agentProfiles: [coder, fallback], providers: {} }), /primary unavailable/);
});

test("主 Profile 已熔断直接降级，reset 显式重试主 Profile，成功清零备选 key", async () => {
  const h = harness(); h.setProfiles([coder, fastCoder]);
  h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1 });
  h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("primary unavailable"); });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  const second = await h.tool.execute(coderInput, h.context);
  assert.equal(second.isError, undefined); assert.equal(h.createCalls(), 3);
  assert.match((second.structuredContent as Record<string, unknown>).fallbackReason as string, /已熔断/);
  assert.deepEqual(h.attempts.map((options) => options.labels?.["profile-dispatch.profile"]), ["deep-coder", "fast-coder", "fast-coder"]);
  h.onCreate(undefined);
  const reset = await h.tool.execute({ ...coderInput, resetCircuitBreaker: true }, h.context);
  assert.equal((reset.structuredContent as Record<string, unknown>).profileId, "deep-coder");
  assert.equal((reset.structuredContent as Record<string, unknown>).fallbackUsed, undefined);
  assert.doesNotThrow(() => h.breaker.assertAllowed(`${parent.workspaceId}::fast-coder`, fastCoder.id,
    dispatchSettingsSchema.parse({ circuitBreakerThreshold: 1 }), { agentProfiles: [coder, fastCoder], providers: {} }));
});

test("自动降级同权拦截只读↔可写，映射缺失/自身/custom/不存在和备选熔断均拒绝", async () => {
  for (const [requested, fallback] of [[coder, crReviewer], [crReviewer, fastCoder]] as const) {
    const h = harness(); h.setProfiles([requested, fallback]); h.failCreate();
    h.setSettings({ enableAutoFallback: true, fallbackProfiles: { [requested.id]: fallback.id } });
    const result = await h.tool.execute({ ...input, profileId: requested.id }, h.context);
    assert.match(result.text!, /create failed.*未自动降级.*权限性质不同.*只读.*可写/s);
    assert.equal(h.createCalls(), 1);
  }
  for (const [fallbackId, expected] of [[undefined, /未配置/], ["deep-coder", /不同.*单跳/],
    ["custom", /具名.*单跳/], ["missing", /找不到 Profile/]] as const) {
    const h = harness(); h.setProfiles([coder, fastCoder]); h.failCreate();
    h.setSettings({ enableAutoFallback: true, fallbackProfiles: fallbackId ? { [coder.id]: fallbackId } : {} });
    const result = await h.tool.execute(coderInput, h.context);
    assert.match(result.text!, /create failed/); assert.match(result.text!, /未自动降级/);
    assert.match(result.text!, expected); assert.equal(h.createCalls(), 1);
  }
  const h = harness(); h.setProfiles([coder, fastCoder]); h.failCreate();
  h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1 });
  await h.tool.execute({ ...coderInput, profileId: fastCoder.id, autoFallback: false }, h.context);
  const blocked = await h.tool.execute(coderInput, h.context);
  assert.match(blocked.text!, /未自动降级.*fast-coder.*已熔断/s); assert.equal(h.createCalls(), 2);
});

test("备选审查重跑跨家族校验，原审查角色降级为普通只读 ID 也保留审查要求", async () => {
  const h = harness();
  const fallback = { ...fastCoder, id: "readonly-fallback", modeId: "plan" };
  h.setProfiles([crReviewer, fallback, fastCoder]); h.setAgents([worker("coding", { status: "idle" })]); h.failCreate();
  h.setSettings({ enableAutoFallback: true, fallbackProfiles: { [crReviewer.id]: fallback.id } });
  const result = await h.tool.execute({ ...input, profileId: crReviewer.id }, h.context);
  assert.match(result.text!, /create failed.*未自动降级.*readonly-fallback.*coding.*gpt 模型家族/s);
  assert.equal(h.createCalls(), 1);
  const allowed = await h.tool.execute({ ...input, profileId: crReviewer.id, allowSameModelFamily: true }, h.context);
  assert.match(allowed.text!, /备选 Profile readonly-fallback 创建失败/); assert.equal(h.createCalls(), 3);
});

test("备选重跑主 checkout 隔离检查，原主失败后宿主变为 checkout 不继续创建", async () => {
  const h = harness(); h.setProfiles([coder, fastCoder]); h.setSettings({ enableAutoFallback: true });
  h.onCreate(() => { h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" }); throw new Error("primary failed"); });
  const result = await h.tool.execute(coderInput, h.context);
  assert.match(result.text!, /primary failed.*未自动降级.*主 checkout/s); assert.equal(h.createCalls(), 1);
});

test("主备双失败分别计熔断，A→B→A 仅单跳，无第三次创建", async () => {
  const h = harness(); h.setProfiles([coder, fastCoder]);
  h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1, fallbackProfiles: { [coder.id]: fastCoder.id, [fastCoder.id]: coder.id } });
  h.onCreate((options) => { throw new Error(`${options.labels?.["profile-dispatch.profile"]} unavailable`); });
  const failed = await h.tool.execute(coderInput, h.context);
  assert.match(failed.text!, /主 Profile deep-coder 失败.*deep-coder unavailable.*备选 Profile fast-coder 创建失败.*fast-coder unavailable.*单跳/s);
  assert.equal(h.createCalls(), 2); assert.equal(h.creations.length, 0);
  const blocked = await h.tool.execute(coderInput, h.context);
  assert.match(blocked.text!, /deep-coder.*已熔断.*未自动降级.*fast-coder.*已熔断/s); assert.equal(h.createCalls(), 2);
});

test("autoFallback/host 开关关闭、显式开启覆盖 host，custom 永不降级", async () => {
  for (const patch of [{ host: true, autoFallback: false }, { host: false, autoFallback: undefined }]) {
    const h = harness(); h.setProfiles([coder, fastCoder]); h.failCreate();
    h.setSettings({ enableAutoFallback: patch.host });
    assert.match((await h.tool.execute({ ...coderInput, autoFallback: patch.autoFallback }, h.context)).text!, /未自动降级.*已关闭/);
    assert.equal(h.createCalls(), 1);
  }
  const h = harness(); h.setProfiles([coder, fastCoder]); h.setSettings({ enableAutoFallback: false });
  h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("failed"); });
  assert.equal((await h.tool.execute({ ...coderInput, autoFallback: true }, h.context)).isError, undefined);
  h.failCreate(); h.setSettings({ enableAutoFallback: true, fallbackProfiles: { custom: fastCoder.id } });
  const custom = await h.tool.execute({ ...input, profileId: "custom", customProvider: "codex", customReason: "task", autoFallback: true }, h.context);
  assert.match(custom.text!, /未自动降级.*custom 不自动降级/); assert.equal(h.createCalls(), 3);
});

test("创建中用户取消不降级也不记熔断，前置护栏/参数/Plan 失败不降级", async (t) => {
  const h = harness(); h.setProfiles([coder, fastCoder]); h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1 });
  const controller = new AbortController();
  h.onCreate(() => { controller.abort(); throw new Error("cancelled by user"); });
  assert.deepEqual(await h.tool.execute(coderInput, { ...h.context, signal: controller.signal }), { isError: true, text: "cancelled by user" });
  assert.equal(h.createCalls(), 1); h.onCreate(undefined);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  assert.equal(h.attempts.at(-1)!.labels?.["profile-dispatch.profile"], coder.id);
  for (const patch of [{ initialPrompt: "" }, { customOptions: {} }, { autoFallback: "true" }, { skipPlan: true, planTaskId: "I" }]) {
    assert.equal((await h.tool.execute({ ...coderInput, ...patch }, h.context)).isError, true);
  }
  h.setAgents([worker("a"), worker("b"), worker("c"), worker("d")]);
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /上限/); h.setAgents([]);
  h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" });
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /主 checkout/);
  h.setWorkspace({ projectKind: "git", workspaceKind: "worktree" });
  h.setProfiles([{ ...coder, options: { invalid: () => {} } }, fastCoder]);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  h.setProfiles([coder, fastCoder, advisor]); h.setAgents([worker("same")]);
  assert.match((await h.tool.execute({ ...input, profileId: advisor.id }, h.context)).text!, /gpt 模型家族/);
  assert.equal(h.createCalls(), 2);
  const p = await planHarness(t); p.setProfiles([coder, fastCoder]); p.setSettings({ enableAutoFallback: true }); await p.init();
  assert.equal((await p.tool.execute(coderInput, p.context)).isError, true);
  assert.equal((await p.tool.execute({ ...coderInput, planTaskId: "R" }, p.context)).isError, true);
  assert.equal(p.createCalls(), 0);
});

test("派发 lessons 项目优先且匹配实际备选 profile，ACP/非 ACP 注入、host 关闭及读取错误兼容", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-dispatch-lessons-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const lessons = new LessonStore(dir); const manage = createManageLessonsTool(lessons);
  for (const acp of [false, true]) {
    const h = harness(parent, Date.now, undefined, lessons);
    const fallback = { ...fastCoder, provider: acp ? "magent" : "codex", systemPrompt: "base system" };
    h.setProfiles([coder, fallback]); h.setSettings({ enableAutoFallback: true, injectLessons: true });
    h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("primary failed"); });
    for (const request of [{ content: "project-rule", profiles: [fastCoder.id], scope: "project" },
      { content: "host-rule", profiles: ["all"], scope: "host" }, { content: "primary-only", profiles: [coder.id], scope: "host" }]) {
      assert.equal((await manage.execute({ action: "add", ...request }, h.context)).isError, undefined);
    }
    const result = await h.tool.execute(coderInput, h.context); assert.equal(result.isError, undefined);
    assert.equal((result.structuredContent as Record<string, unknown>).lessonsInjectedCount, 2);
    const options = h.creations[0].options;
    assert.ok(options.config.systemPrompt!.startsWith("base system\n\n<local-ade-lessons"));
    assert.ok(options.config.systemPrompt!.includes("- [project] project-rule\n- [host] host-rule"));
    assert.doesNotMatch(options.config.systemPrompt!, /primary-only/);
    assert.equal((result.structuredContent as Record<string, unknown>).acpSystemPromptInjected, acp);
    if (acp) assert.match(options.prompt!, /profile-system-prompt.*local-ade-lessons.*实现/s);
    else assert.equal(options.prompt, coderInput.initialPrompt);
    h.setSettings({ injectLessons: false });
    const disabled = await h.tool.execute({ ...coderInput, profileId: fallback.id }, h.context);
    assert.equal((disabled.structuredContent as Record<string, unknown>).lessonsInjectedCount, 0);
    assert.equal(h.creations.at(-1)!.options.config.systemPrompt, "base system");
  }
  const warnings: unknown[] = []; t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  t.mock.method(lessons, "applicable", async () => { throw new Error("lessons unavailable"); });
  const h = harness(parent, Date.now, undefined, lessons); h.setSettings({ injectLessons: true });
  const result = await h.tool.execute(input, h.context);
  assert.equal(result.isError, undefined); assert.equal((result.structuredContent as Record<string, unknown>).lessonsInjectedCount, 0);
  assert.equal(warnings.length, 1);
});

test("成功 Plan 回写时摘要 API 失败仍返回创建结果，不支持 setMetadata 的 host 同样兼容", async (t) => {
  const h = await planHarness(t); await h.init();
  const warnings: unknown[] = []; t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  for (const setMetadata of [undefined, async () => { throw new Error("metadata unavailable"); }]) {
    await h.manage.execute({ action: "update_task", taskId: "I", status: "failed" }, h.context);
    const ref = h.context.paseo.workspaces.ref.bind(h.context.paseo.workspaces);
    const patched = { ...h.context, paseo: { ...h.context.paseo, workspaces: { ref: (id: string) => ({ ...ref(id), setMetadata }) } } } as unknown as AgentToolContext;
    const result = await h.tool.execute({ ...input, planTaskId: "I" }, patched);
    assert.equal(result.isError, undefined); assert.equal((await h.plans.read(parent.workspaceId!))!.tasks[0].status, "running");
  }
  assert.equal(warnings.length, 2);
});

async function usageHarness(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-dispatch-usage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const usage = new ProfileUsageStore(join(directory, "profile-usage.json"), () => Date.parse("2026-12-01T00:00:00Z"));
  const h = harness(parent, usage.now, undefined, undefined, usage);
  return { ...h, usage };
}

test("实时使用统计：主 Profile 成功、自定义 provider/model、复用 workspace 与 cwd，不增加 RPC", async (t) => {
  const h = await usageHarness(t);
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
  let data = await h.usage.read();
  assert.deepEqual(data.profiles.reviewer, { requestedCount: 1, dispatchedCount: 1, fallbackUsedCount: 0, failureCount: 0,
    firstUsedAt: "2026-12-01T00:00:00.000Z", lastUsedAt: "2026-12-01T00:00:00.000Z", recentProjects: [parent.workspaceId] });
  assert.equal(h.refreshCalls.length, 0); assert.equal(h.getCalls(), 1); assert.equal(h.listCalls.length, 1);
  h.setProfiles([coder]);
  h.setWorkspace({ projectKind: "git", workspaceKind: "worktree", projectId: "project-id", workspaceDirectory: "/worktree" });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  assert.deepEqual((await h.usage.read()).profiles[coder.id].recentProjects, ["project-id"]);
  assert.equal(h.refreshCalls.length, 1);
  const fallback = { ...h.context, agent: { ...parent, workspaceId: null } };
  assert.equal((await h.tool.execute({ ...input, profileId: "custom", customProvider: "codex/gpt-5.1", customReason: "task" }, fallback)).isError, undefined);
  data = await h.usage.read();
  assert.equal(data.profiles.custom.requestedCount, 1); assert.equal(data.profiles.custom.dispatchedCount, 1);
  assert.deepEqual(data.profiles.custom.recentProjects, [parent.cwd]);
  assert.deepEqual(data.customProviders, { "codex/gpt-5.1": { count: 1, lastUsedAt: "2026-12-01T00:00:00.000Z" } });
  assert.deepEqual(data.recordedAgentIds, ["child-1", "child-2", "child-3"]);
  const audit = h.creations.at(-1)!.options.metadata!.profileDispatch as Record<string, unknown>;
  assert.equal(audit.customProvider, "codex/gpt-5.1"); assert.equal(audit.provider, "codex"); assert.equal(audit.model, "gpt-5.1");
});

test("实时使用统计：实际主失败降级与熔断直接降级，每个主请求只计一次", async (t) => {
  const h = await usageHarness(t); h.setProfiles([coder, fastCoder]);
  h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1 });
  h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("primary failed"); });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  const data = await h.usage.read();
  assert.equal(data.profiles[coder.id].requestedCount, 2); assert.equal(data.profiles[coder.id].failureCount, 1);
  assert.equal(data.profiles[coder.id].dispatchedCount, 0);
  assert.equal(data.profiles[fastCoder.id].dispatchedCount, 2); assert.equal(data.profiles[fastCoder.id].fallbackUsedCount, 2);
  assert.equal(data.profiles[fastCoder.id].requestedCount, 0); assert.equal(data.profiles[fastCoder.id].failureCount, 0);
  assert.equal(h.createCalls(), 3); assert.deepEqual(data.recordedAgentIds, ["child-1", "child-2"]);
});

test("实时使用统计：主备双失败分别计 failure，前置熔断拒绝不重复计数", async (t) => {
  const h = await usageHarness(t); h.setProfiles([coder, fastCoder]); h.failCreate();
  h.setSettings({ enableAutoFallback: true, circuitBreakerThreshold: 1 });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  const data = await h.usage.read();
  assert.equal(data.profiles[coder.id].requestedCount, 1); assert.equal(data.profiles[coder.id].failureCount, 1);
  assert.equal(data.profiles[fastCoder.id].requestedCount, 0); assert.equal(data.profiles[fastCoder.id].failureCount, 1);
  assert.equal(data.profiles[fastCoder.id].dispatchedCount, 0); assert.deepEqual(data.recordedAgentIds, []);
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  assert.deepEqual(await h.usage.read(), data);
});

test("实时使用统计：关闭降级的创建失败与主失败后备选护栏拒绝仍记录真实主失败", async (t) => {
  const h = await usageHarness(t); h.setProfiles([coder, fastCoder]); h.failCreate();
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, true);
  assert.equal((await h.usage.read()).profiles[coder.id].failureCount, 1);
  h.setSettings({ enableAutoFallback: true });
  h.onCreate(() => { h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" }); throw new Error("primary failed"); });
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /主 checkout/);
  const data = await h.usage.read();
  assert.equal(data.profiles[coder.id].requestedCount, 2); assert.equal(data.profiles[coder.id].failureCount, 2);
  assert.equal(data.profiles[fastCoder.id], undefined);
});

test("实时使用统计：schema、未知 Profile、额度、并发、隔离、跨家族、Plan 及 aborted 均不计", async (t) => {
  const h = await usageHarness(t); h.setProfiles([coder, advisor]);
  h.setSettings({ blockedModelPrefixes: ["quota-proxy/"] });
  for (const request of [{ ...coderInput, unknown: true }, { ...coderInput, profileId: "missing" },
    { ...coderInput, profileId: "custom", customProvider: "codex/quota-proxy/gpt", customReason: "task" },
    { ...coderInput, skipPlan: true, planTaskId: "I" }, { ...coderInput, planTaskId: "I" }]) {
    assert.equal((await h.tool.execute(request, h.context)).isError, true);
  }
  h.setAgents([worker("a"), worker("b"), worker("c"), worker("d")]);
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /上限/); h.setAgents([]);
  h.setWorkspace({ projectKind: "git", workspaceKind: "checkout" });
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /主 checkout/);
  h.setWorkspace({ projectKind: "git", workspaceKind: "worktree" }); h.setAgents([worker("same")]);
  assert.match((await h.tool.execute({ ...input, profileId: advisor.id }, h.context)).text!, /gpt 模型家族/); h.setAgents([]);
  const controller = new AbortController(); controller.abort();
  assert.equal((await h.tool.execute(coderInput, { ...h.context, signal: controller.signal })).isError, true);
  const during = new AbortController();
  h.onCreate(() => { during.abort(); throw new Error("cancelled"); });
  assert.equal((await h.tool.execute(coderInput, { ...h.context, signal: during.signal })).isError, true);
  assert.deepEqual((await h.usage.read()).profiles, {});
  const plan = await planHarness(t);
  const tool = createProfileDispatchTool(undefined, undefined, undefined, plan.plans, undefined, h.usage);
  await plan.init();
  for (const request of [coderInput, { ...coderInput, planTaskId: "R" }]) assert.equal((await tool.execute(request, plan.context)).isError, true);
  assert.deepEqual((await h.usage.read()).profiles, {});
});

test("使用统计落盘失败仅告警，主成功/备成功/创建失败保持原派发结果", async (t) => {
  const h = await usageHarness(t);
  const warnings: unknown[] = []; t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  t.mock.method(h.usage, "write", async () => { throw new Error("usage disk unavailable"); });
  assert.equal((await h.tool.execute(input, h.context)).isError, undefined);
  h.setProfiles([coder, fastCoder]); h.setSettings({ enableAutoFallback: true });
  h.onCreate((options) => { if (options.labels?.["profile-dispatch.profile"] === coder.id) throw new Error("primary failed"); });
  assert.equal((await h.tool.execute(coderInput, h.context)).isError, undefined);
  h.failCreate(); h.onCreate(undefined);
  assert.match((await h.tool.execute(coderInput, h.context)).text!, /备选 Profile.*创建失败/);
  assert.equal(warnings.length, 3); assert.equal(h.creations.length, 2);
});
