import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { assertQuotaAllowed, buildLaunch, dispatchInputSchema, formatProfiles, isAcpProvider, parseProvider, resolveProfile } from "../server/profiles";
import { isWorker, prepareAgentOpen } from "../server/opening";
import { dispatchSettingsSchema, readDispatchSettings, readOpenSettings } from "../server/settings";

const settings = dispatchSettingsSchema.parse({});
const input = { profileId: "reviewer", title: "审查", initialPrompt: "请审查" };
const profile = {
  id: "reviewer", name: "只读审查", provider: "magent", model: "glm/model",
  modeId: "plan", thinkingOptionId: "max", systemPrompt: "  严禁写入  ",
  options: { auto_accept: true }, notes: "只读审查专用",
};
const config = { agentProfiles: [profile], providers: {} };

test("严格校验输入必填字段、长度、类型与未知字段", () => {
  assert.equal(dispatchInputSchema.safeParse(input).success, true);
  for (const patch of [{ profileId: "" }, { title: "x".repeat(61) }, { initialPrompt: "" },
    { workspaceId: "" }, { detached: "false" }, { labels: { tag: 1 } }, { features: {} }]) {
    assert.equal(dispatchInputSchema.safeParse({ ...input, ...patch }).success, false);
  }
  assert.equal(dispatchInputSchema.safeParse({ ...input, customOptions: { nested: { allowed: true } } }).success, true);
});

test("detached 与 subscribe 参数级说明区分插件回调与 durable subscription", () => {
  const { detached, subscribe } = dispatchInputSchema.shape;
  assert.match(detached.description ?? "", /默认 false/);
  assert.match(detached.description ?? "", /插件回调.*queue 投递.*非 durable subscription/);
  assert.match(detached.description ?? "", /detached: true 时不可传 subscribe: true/);
  assert.match(subscribe.description ?? "", /默认 true/);
  assert.match(subscribe.description ?? "", /插件回调.*queue 投递.*非 durable subscription/);
  assert.match(subscribe.description ?? "", /subscribe_agent/);
  assert.match(subscribe.description ?? "", /detached: true 时不可传 subscribe: true/);
});

test("解析 Profile 精确保留模型、只读模式、思考、系统提示与 options", () => {
  assert.deepEqual(resolveProfile(input, config, settings), {
    provider: "magent", model: "glm/model", modeId: "plan", thinkingOptionId: "max",
    systemPrompt: "  严禁写入  ", options: { auto_accept: true },
  });
  const legacy = { ...profile, featureValues: { auto_accept: false, legacy: true } };
  assert.deepEqual(resolveProfile(input, { ...config, agentProfiles: [legacy] }, settings).options, {
    auto_accept: true, legacy: true,
  });
});

test("未知 Profile 报错提供完整实时列表，空列表明确提示", () => {
  assert.throws(() => resolveProfile({ ...input, profileId: "missing" }, config, settings), (error: Error) => {
    for (const expected of ["reviewer", "只读审查", "magent/glm/model", "plan", "只读审查专用"]) {
      assert.ok(error.message.includes(expected));
    }
    return true;
  });
  assert.match(formatProfiles([]), /没有可用 Profile/);
});

test("具名 Profile 拒绝每一种 custom 覆盖和额度开关（包含空值与 false）", () => {
  for (const patch of [
    { customReason: "覆盖" }, { customProvider: "codex/model" }, { customModeId: "" },
    { customThinkingOptionId: "" }, { customSystemPrompt: "" }, { customOptions: {} },
    { allowBlockedQuotaPrefix: false }, { allowBlockedQuotaPrefix: true },
  ]) {
    assert.throws(() => resolveProfile(dispatchInputSchema.parse({ ...input, ...patch }), config, settings), /禁止混用 custom/);
  }
});

test("用户标签不可覆盖 paseo.*，普通标签可用", () => {
  assert.throws(() => resolveProfile({ ...input, labels: { "paseo.parent-agent-id": "spoof" } }, config, settings), /系统标签/);
  assert.doesNotThrow(() => resolveProfile({ ...input, labels: { task: "review" } }, config, settings));
});

test("custom 要求有效原因和 provider；可保留 slash 模型、纯 provider 和自定义设置", () => {
  const custom = { ...input, profileId: "custom", customReason: "现有 Profile 不适合", customProvider: "codex/vendor/model" };
  for (const patch of [{ customReason: undefined }, { customProvider: undefined }, { customReason: "  " }]) {
    assert.throws(() => resolveProfile({ ...custom, ...patch }, config, settings), /必须提供/);
  }
  const resolved = resolveProfile({ ...custom, customModeId: "read-only", customOptions: { approval_policy: "never" } }, config, settings);
  assert.equal(resolved.model, "vendor/model");
  assert.equal(resolved.modeId, "read-only");
  assert.deepEqual(resolved.options, { approval_policy: "never" });
  assert.deepEqual(parseProvider("codex"), { provider: "codex", model: undefined });
  for (const invalid of ["", "/model", "codex/"]) assert.throws(() => parseProvider(invalid), /provider/);
});

test("custom 同时检查 model 与完整 provider 前缀，仅显式 true 或配置关闭可放行", () => {
  const custom = { ...input, profileId: "custom", customReason: "用户授权" };
  for (const customProvider of ["codex/restricted-vendor/gpt", "magent/quota-proxy/gpt", "restricted-vendor/gpt", "quota-proxy/gpt"]) {
    for (const allowBlockedQuotaPrefix of [undefined, false]) {
      assert.throws(() => resolveProfile({ ...custom, customProvider, allowBlockedQuotaPrefix }, config, settings), /受限额度前缀/);
    }
    assert.doesNotThrow(() => resolveProfile({ ...custom, customProvider, allowBlockedQuotaPrefix: true }, config, settings));
  }
  assert.doesNotThrow(() => resolveProfile({ ...custom, customProvider: "codex/gateway-ide/gpt" }, config, settings));
  assert.doesNotThrow(() => resolveProfile({ ...custom, customProvider: "codex/quota-proxy/gpt" }, config, { ...settings, blockedModelPrefixes: [] }));
  assert.throws(() => assertQuotaAllowed(custom, { provider: "codex", model: "quota-proxy/default" }, settings), /受限额度/);
});

test("custom 展开 DSH JSON 字符串数组，包含转义前缀或非法 JSON 仍拦截", () => {
  const custom = { ...input, profileId: "custom", customReason: "额度检查" };
  const escapedModel = '["channel-b","sub' + String.raw`\u0032` + 'api/gpt"]';
  for (const model of ['["channel-b","quota-proxy/gpt"]',
    '["restricted-vendor/gpt","channel-b"]', escapedModel, '["group","quota-proxy/gpt"']) {
    assert.throws(() => resolveProfile({ ...custom, customProvider: `dsh/${model}` }, config, settings), /受限额度前缀/);
  }
  assert.doesNotThrow(() => resolveProfile({ ...custom, customProvider: 'dsh/["channel-b","gateway-main/deepseek"]' }, config, settings));
});

test("custom 大小写、路径中段和独立受限段均拦截，配置前缀也归一化", () => {
  const custom = { ...input, profileId: "custom", customReason: "额度检查" };
  for (const customProvider of ["codex/Quota-Proxy/gpt", "codex/RESTRICTED-VENDOR/gpt",
    "dsh/gateway-main/quota-proxy/gpt", "codex/vendor/restricted-vendor/gpt", "codex/quota-proxy"]) {
    assert.throws(() => resolveProfile({ ...custom, customProvider }, config, settings), /受限额度前缀/);
  }
  assert.throws(() => resolveProfile({ ...custom, customProvider: "codex/vendor/quota-proxy/gpt" }, config,
    { ...settings, blockedModelPrefixes: ["Quota-Proxy/"] }), /受限额度前缀/);
  assert.doesNotThrow(() => resolveProfile({ ...custom, customProvider: "codex/vendor/quota-proxy-compatible" }, config, settings));
});

test("ACP 判断兼容已知 Harness、raw agents.providers 与 SDK 展平 providers", () => {
  assert.equal(isAcpProvider("magent", config), true);
  assert.equal(isAcpProvider("dsh", config), true);
  assert.equal(isAcpProvider("custom-acp", { ...config, agents: { providers: { "custom-acp": { extends: "acp" } } } }), true);
  assert.equal(isAcpProvider("custom-acp", { ...config, providers: { "custom-acp": { extends: "acp" } } }), true);
  assert.equal(isAcpProvider("codex", config), false);
  assert.equal(isAcpProvider("claude", config), false);
});

test("ACP 沿间接继承链解析，兼容 magent/dsh、混合结构并安全终止环", () => {
  for (const base of ["acp", "magent", "dsh"]) {
    const inherited = { ...config, providers: { child: { extends: "middle" }, middle: { extends: base } } };
    assert.equal(isAcpProvider("child", inherited), true);
    const launch = buildLaunch("custom", { provider: "child", systemPrompt: "只读" }, "任务", inherited);
    assert.equal(launch.acpSystemPromptInjected, true);
    assert.match(launch.prompt, /只读/);
  }
  assert.equal(isAcpProvider("child", { ...config, agents: { providers: { child: { extends: "middle" } } },
    providers: { middle: { extends: "dsh" } } }), true);
  const invalidProviders: Record<string, { extends: unknown }>[] = [
    { child: { extends: "child" } },
    { child: { extends: "middle" }, middle: { extends: "child" } },
    { child: { extends: "codex" } },
    { child: { extends: 42 } },
  ];
  for (const providers of invalidProviders) assert.equal(isAcpProvider("child", { ...config, providers }), false);
});

test("ACP 前置非空系统提示同时保留 config；非 ACP 保持原始 prompt", () => {
  const resolved = resolveProfile(input, config, settings);
  const launch = buildLaunch("reviewer", resolved, input.initialPrompt, config);
  assert.equal(launch.prompt, '<profile-system-prompt profile="reviewer">\n严禁写入\n</profile-system-prompt>\n\n请审查');
  assert.equal(launch.config.systemPrompt, profile.systemPrompt);
  assert.equal(launch.config.provider, "magent/glm/model");
  assert.deepEqual(launch.config.options, { auto_accept: true });
  assert.equal(launch.acpSystemPromptInjected, true);
  for (const provider of ["codex", "claude"]) {
    const nonAcp = buildLaunch("reviewer", { ...resolved, provider }, input.initialPrompt, config);
    assert.equal(nonAcp.prompt, input.initialPrompt);
    assert.equal(nonAcp.acpSystemPromptInjected, false);
    assert.equal(nonAcp.config.systemPrompt, profile.systemPrompt);
  }
  assert.equal(buildLaunch("reviewer", { ...resolved, systemPrompt: " " }, input.initialPrompt, config).acpSystemPromptInjected, false);
  assert.equal(buildLaunch("custom", { provider: "codex" }, "task", config).config.provider, "codex/default");
  assert.throws(() => buildLaunch("custom", { provider: "codex", options: { invalid: () => {} } }, "task", config));
});

test("开关默认关闭，后台与 Worker 不注入工具且完全不修改环境", () => {
  const request: PluginSessionOpenRequest = {
    agentId: "root", workspaceId: "workspace", provider: "magent", cwd: "/project", reason: "create",
    purpose: "interactive", title: "root", background: false, labels: {}, metadata: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    tools: [], env: { GROK_SUBAGENTS: "1", OTHER: "keep" }, mcpServers: {},
  };
  const tool: AgentToolDefinition = { name: "create_agent_from_profile", description: "dispatch", input: dispatchInputSchema, execute: () => ({ text: "ok" }) };
  const original = structuredClone(request);
  const topLevel = prepareAgentOpen(request, settings, tool)!;
  assert.equal(topLevel.env, request.env);
  assert.deepEqual(topLevel.tools, [tool]);
  assert.equal(settings.disableTopLevelMagentSubagents, false);
  assert.deepEqual(settings.blockedModelPrefixes, ["restricted-vendor/", "quota-proxy/"]);
  const enabled = { ...settings, disableTopLevelMagentSubagents: true };
  assert.deepEqual(prepareAgentOpen(request, enabled, tool)!.env, { GROK_SUBAGENTS: "0", OTHER: "keep" });
  assert.equal(prepareAgentOpen({ ...request, provider: "codex" }, enabled, tool)!.env, request.env);
  assert.deepEqual(prepareAgentOpen({ ...request, capabilities: { ...request.capabilities, tools: false } }, enabled, tool)!.tools, []);
  const worker = { ...request, labels: { "paseo.parent-agent-id": "parent" } };
  assert.equal(isWorker(worker), true);
  assert.equal(prepareAgentOpen(worker, enabled, tool), undefined);
  const detachedWorker = { ...request, metadata: { profileDispatch: { profileId: "reviewer", detached: true } } };
  const detachedOriginal = structuredClone(detachedWorker);
  assert.equal(isWorker(detachedWorker), true);
  assert.equal(prepareAgentOpen(detachedWorker, enabled, tool), undefined);
  assert.deepEqual(detachedWorker, detachedOriginal);
  assert.equal(prepareAgentOpen({ ...request, background: true }, enabled, tool), undefined);
  assert.deepEqual(request, original);
});

test("会话设置超时回退默认值并告警，迟到的失败安全消费", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  let reject!: (error: Error) => void;
  const pending = new Promise<ReturnType<typeof dispatchSettingsSchema.parse>>((_resolve, rejectRead) => { reject = rejectRead; });
  let settled = false;
  const read = readOpenSettings(() => pending).then((values) => { settled = true; return values; });
  t.mock.timers.tick(1999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await read, settings);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /超过 2000 毫秒/);
  reject(new Error("迟到的读取失败"));
  await Promise.resolve();
  assert.equal(warnings.length, 1);
});

test("会话设置及时返回保留真实值且清理超时计时器", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let warnings = 0;
  t.mock.method(console, "warn", () => { warnings++; });
  const configured = { ...settings, disableTopLevelMagentSubagents: true };
  assert.deepEqual(await readOpenSettings(async () => configured), configured);
  t.mock.timers.tick(2000);
  assert.equal(warnings, 0);
  assert.deepEqual(await readOpenSettings(async () => { throw new Error("读取失败"); }), settings);
  assert.equal(warnings, 1);
  t.mock.timers.tick(2000);
  assert.equal(warnings, 1);
});

test("settings 每次读取实时值，无效设置回退默认值", async (t) => {
  let reads = 0;
  const state = {
    read: async () => ({ status: "ready" as const, revision: String(++reads), values: { ...settings, disableTopLevelMagentSubagents: reads > 1 } }),
    subscribe: () => () => {},
  };
  assert.equal((await readDispatchSettings(state)).disableTopLevelMagentSubagents, false);
  assert.equal((await readDispatchSettings(state)).disableTopLevelMagentSubagents, true);
  let errors = 0;
  t.mock.method(console, "error", () => { errors++; });
  const invalid = { ...state, read: async () => ({ status: "invalid" as const, revision: "1", error: "invalid" }) };
  assert.deepEqual(await readDispatchSettings(invalid), settings);
  const failed = { ...state, read: async () => { throw new Error("read failed"); } };
  assert.deepEqual(await readDispatchSettings(failed), settings);
  assert.equal(errors, 2);
});
