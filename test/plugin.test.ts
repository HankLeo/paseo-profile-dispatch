import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { dispatchSettingsSchema } from "../server/settings";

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
  assert.deepEqual([...hooks.keys()], ["agent.open.before"]);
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

test("入口注入的派发工具读取实时 host 护栏设置，未缓存打开时的值", async () => {
  let reads = 0;
  let blockedModelPrefixes: string[] = [];
  let open!: (payload: PluginHookPayload<"agent.open.before">) => Promise<PluginHookResult<"agent.open.before">>;
  const server = {
    registerSettings: () => ({ read: async () => {
      reads++;
      return { status: "ready", revision: String(reads), values: dispatchSettingsSchema.parse({ blockedModelPrefixes, maxActiveWorkers: 0 }) };
    } }),
    addHook: (_name: string, handler: typeof open) => { open = handler; return () => {}; },
  } as unknown as PluginServerContext;
  const cleanup = contribute(server);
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
