import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentToolContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute, { createPluginContribution, contribute as namedContribute } from "../index.server";
import { dispatchSettingsSchema } from "../server/settings";
import { createManagePlanTool, PlanStore } from "../server/plan";
import { LessonStore } from "../server/lessons";
import { ProfileUsageStore } from "../server/usage";

test("入口注册 host 设置与 agent.open.before 钩子，Worker 不读取设置，清理移除钩子", async () => {
  let reads = 0;
  let registration: unknown;
  const hooks = new Map<string, (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>>();
  const server = {
    registerSettings(definition: unknown) {
      registration = definition;
      return { read: async () => {
        reads++;
        return { status: "ready", revision: "1", values: dispatchSettingsSchema.parse({ disableTopLevelMagentSubagents: true }) };
      } };
    },
    addHook(name: string, handler: (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>) {
      hooks.set(name, handler);
      return () => { hooks.delete(name); };
    },
  } as unknown as PluginServerContext;
  const cleanup = contribute(server);
  assert.deepEqual([...hooks.keys()], ["agent.open.before", "workspace.archive.before", "workspace.archive.after"]);
  assert.equal((registration as { scope: string }).scope, "host");
  const request: PluginSessionOpenRequest = {
    agentId: "root", workspaceId: "workspace", provider: "magent", cwd: "/project", reason: "create",
    purpose: "interactive", title: "root", background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: { GROK_SUBAGENTS: "1" }, mcpServers: {},
  };
  const open = hooks.get("agent.open.before")!;
  assert.equal(await open({ request: { ...request, background: true } }), undefined);
  assert.equal(await open({ request: { ...request, labels: { "paseo.parent-agent-id": "parent" } } }), undefined);
  assert.equal(await open({ request: { ...request, metadata: { profileDispatch: { detached: true, profileId: "reviewer" } } } }), undefined);
  assert.equal(reads, 0);
  const opened = await open({ request });
  assert.equal(opened?.env.GROK_SUBAGENTS, "0");
  assert.equal(opened?.tools[0].name, "create_agent_from_profile");
  assert.deepEqual(opened?.tools.map((tool) => tool.name), ["create_agent_from_profile", "manage_plan", "workspace_checkpoint", "manage_lessons", "profile_usage_stats"]);
  assert.equal(reads, 1);
  assert.equal(request.env.GROK_SUBAGENTS, "1");
  cleanup();
  assert.equal(hooks.size, 0);
});

test("入口在设置 IPC 挂起两秒后继续打开顶层 Agent，默认保留原生子代理", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  let open!: (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>;
  const server = {
    registerSettings: () => ({ read: () => new Promise(() => {}) }),
    addHook(name: string, handler: typeof open) {
      if (name === "agent.open.before") open = handler;
      return () => {};
    },
  } as unknown as PluginServerContext;
  const cleanup = contribute(server);
  const request: PluginSessionOpenRequest = {
    agentId: "root", workspaceId: "workspace", provider: "magent", cwd: "/project", reason: "create",
    purpose: "interactive", title: "root", background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: { GROK_SUBAGENTS: "1" }, mcpServers: {},
  };
  const opened = open({ request });
  t.mock.timers.tick(2000);
  const result = await opened;
  assert.equal(result?.env, request.env);
  assert.equal(result?.tools[0].name, "create_agent_from_profile");
  assert.equal(warnings.length, 1);
  cleanup();
});

test("入口注入的派发工具读取实时 host 护栏设置，未缓存打开时的值", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-settings-")); t.after(() => rm(dir, { recursive: true, force: true }));
  let reads = 0;
  let blockedModelPrefixes: string[] = [];
  let open!: (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>;
  const server = {
    registerSettings: () => ({ read: async () => {
      reads++;
      return { status: "ready", revision: String(reads), values: dispatchSettingsSchema.parse({ blockedModelPrefixes, maxActiveWorkers: 0 }) };
    } }),
    addHook: (name: string, handler: typeof open) => { if (name === "agent.open.before") open = handler; return () => {}; },
  } as unknown as PluginServerContext;
  const cleanup = createPluginContribution({ usage: new ProfileUsageStore(join(dir, "profile-usage.json")) })(server);
  const request: PluginSessionOpenRequest = {
    agentId: "root", workspaceId: "workspace", provider: "magent", cwd: "/project", reason: "create",
    purpose: "interactive", title: "root", background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: {}, mcpServers: {},
  };
  const opened = await open({ request });
  let creates = 0;
  const context = {
    agent: { id: "root", workspaceId: null, cwd: "/plugin-settings" },
    paseo: {
      config: { get: async () => ({ config: { agentProfiles: [], providers: {} } }) },
      agents: { create: async () => { creates++; return { id: "child" }; } },
    },
  } as unknown as AgentToolContext;
  const input = { profileId: "custom", title: "编码", initialPrompt: "实现", customProvider: "codex/quota-proxy/gpt", customReason: "任务" };
  const tool = opened!.tools[0];
  assert.equal((await tool.execute(input, context)).isError, undefined);
  blockedModelPrefixes = ["quota-proxy/"];
  const blocked = await tool.execute(input, context);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text!, /受限额度/);
  assert.equal(reads, 3);
  assert.equal(creates, 1);
  cleanup();
});

test("workspace 归档预检未完成/阻断反馈告警，完成闭环放行，归档后幂等清理 Plan", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = new PlanStore(dir); const manage = createManagePlanTool(plans);
  const hooks = new Map<string, (payload: unknown) => Promise<unknown>>();
  const server = { registerSettings: () => ({ read: async () => ({ status: "ready", values: dispatchSettingsSchema.parse({}) }) }),
    addHook: (name: string, handler: (payload: unknown) => Promise<unknown>) => { hooks.set(name, handler); return () => { hooks.delete(name); }; },
  } as unknown as PluginServerContext;
  const cleanup = createPluginContribution({ plans })(server); t.after(cleanup);
  const before = async () => await hooks.get("workspace.archive.before")!({ workspace: { id: "workspace" } }) as { warnings: { code: string; message: string }[] };
  const after = () => hooks.get("workspace.archive.after")!({ workspace: { id: "workspace" } });
  assert.deepEqual(await before(), { warnings: [] });
  const context = { agent: { workspaceId: "workspace" }, paseo: { workspaces: { ref: () => ({
    refresh: async () => ({ id: "workspace" }), setMetadata: async () => {},
  }) } } } as unknown as AgentToolContext;
  await manage.execute({ action: "init", title: "交付", tasks: [
    { id: "I", title: "实现", kind: "impl" }, { id: "R", title: "审查", kind: "review", deps: ["I"] },
  ] }, context);
  assert.equal((await before()).warnings[0].code, "plan-incomplete");
  assert.match((await before()).warnings[0].message, /I, R/);
  await manage.execute({ action: "update_task", taskId: "I", status: "done" }, context);
  await manage.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "major", detail: "返工" }, context);
  assert.match((await before()).warnings[0].message, /FB-1/);
  // 独立验证 open 反馈告警（即使任务状态被外部改成全部 done）。
  await plans.withLock("workspace", async () => { const plan = (await plans.read("workspace"))!;
    for (const task of plan.tasks) task.status = "done"; await plans.write(plan); });
  assert.equal((await before()).warnings.length, 1);
  await manage.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "verified" }, context);
  assert.deepEqual(await before(), { warnings: [] });
  await after(); assert.equal(await plans.read("workspace"), null); await after();
  assert.deepEqual(await before(), { warnings: [] });
});

test("contribution 单参 SDK 签名，归档 Plan 读取异常/损坏返回 plan-unreadable 警告", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-unreadable-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plans = new PlanStore(dir);
  assert.equal(namedContribute, contribute); assert.equal(contribute.length, 1);
  const contribution = createPluginContribution({ plans }); assert.equal(contribution.length, 1);
  const hooks = new Map<string, (payload: unknown) => Promise<unknown>>();
  const server = { registerSettings: () => ({}),
    addHook: (name: string, handler: (payload: unknown) => Promise<unknown>) => { hooks.set(name, handler); return () => { hooks.delete(name); }; },
  } as unknown as PluginServerContext;
  const cleanup = contribution(server); t.after(cleanup);
  const before = async () => await hooks.get("workspace.archive.before")!({ workspace: { id: "workspace" } }) as { warnings: { code: string; message: string }[] };
  for (const content of ["invalid json", JSON.stringify({ version: 99 })]) {
    await writeFile(plans.path("workspace"), content);
    const result = await before(); assert.equal(result.warnings[0].code, "plan-unreadable");
    assert.match(result.warnings[0].message, /无法读取.*workspace.*无法确认.*检查 Plan/s);
  }
  t.mock.method(plans, "read", async () => { throw new Error("permission denied"); });
  assert.match((await before()).warnings[0].message, /permission denied/);
});

test("入口五工具共享 lessons/usage 存储，默认派发注入经验，保留已有工具且尊重 tools capability", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-lessons-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const lessons = new LessonStore(join(dir, "lessons")); const plans = new PlanStore(join(dir, "plans"));
  const usage = new ProfileUsageStore(join(dir, "profile-usage.json"));
  let open!: (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>;
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: dispatchSettingsSchema.parse({ maxActiveWorkers: 0 }) }) }),
    addHook(name: string, handler: typeof open) { if (name === "agent.open.before") open = handler; return () => {}; },
  } as unknown as PluginServerContext;
  const cleanup = createPluginContribution({ plans, lessons, usage })(server); t.after(cleanup);
  const request: PluginSessionOpenRequest = {
    agentId: "root", workspaceId: "workspace", provider: "codex", cwd: "/project", reason: "create",
    purpose: "interactive", title: "root", background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: {}, mcpServers: {},
  };
  const opened = (await open({ request }))!;
  assert.equal(opened.tools.length, 5);
  const existing = opened.tools[0];
  const preserved = (await open({ request: { ...request, tools: [existing] } }))!;
  assert.equal(preserved.tools.length, 6); assert.equal(preserved.tools[0], existing);
  const noTools = (await open({ request: { ...request, tools: [existing], capabilities: { ...request.capabilities, tools: false } } }))!;
  assert.deepEqual(noTools.tools, [existing]);
  let systemPrompt: string | undefined;
  const context = { agent: { id: "root", workspaceId: "workspace", cwd: "/project" }, paseo: {
    config: { get: async () => ({ config: { agentProfiles: [{ id: "scout", name: "Scout", provider: "codex", modeId: "plan" }], providers: {} } }) },
    agents: { list: async () => ({ entries: [] }) },
    workspaces: { ref: () => ({ refresh: async () => ({ id: "workspace", projectId: "project" }),
      agents: { create: async (options: { config: { systemPrompt?: string } }) => { systemPrompt = options.config.systemPrompt; return { id: "child" }; } },
    }) },
  } } as unknown as AgentToolContext;
  assert.equal((await opened.tools[3].execute({ action: "add", scope: "project", content: "use npm ci" }, context)).isError, undefined);
  const result = await opened.tools[0].execute({ profileId: "scout", title: "Scout", initialPrompt: "inspect" }, context);
  assert.equal(result.isError, undefined); assert.equal((result.structuredContent as Record<string, unknown>).lessonsInjectedCount, 1);
  assert.ok(systemPrompt!.includes("- [project] use npm ci"));
  const report = await opened.tools[4].execute({}, context);
  assert.equal(report.isError, undefined);
  assert.equal((report.structuredContent as { configuredProfiles: { dispatchedCount: number }[] }).configuredProfiles[0].dispatchedCount, 1);
  assert.equal((await usage.read()).recordedAgentIds[0], "child");
});
