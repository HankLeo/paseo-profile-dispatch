import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { buildLaunch, dispatchInputSchema, formatProfiles, isAcpProvider, parseProvider, providerInheritanceChain, resolveProfile } from "../server/profiles";
import { isWorker, prepareAgentOpen } from "../server/opening";
import { dispatchSettingsSchema, readDispatchSettings, readOpenSettings } from "../server/settings";
import { assertQuotaAllowed, detectModelFamily, DispatchCircuitBreaker, isReadOnlyProfile } from "../server/guardrails";

const settings = dispatchSettingsSchema.parse({});
const input = { profileId: "reviewer", title: "审查", initialPrompt: "请审查" };
const profile = {
  id: "reviewer", name: "只读审查", provider: "magent", model: "glm/model",
  modeId: "plan", thinkingOptionId: "max", systemPrompt: "  严禁写入  ",
  options: { auto_accept: true }, notes: "只读审查专用",
};
const config = { agentProfiles: [profile], providers: {} };

test("autoFallback 严格布尔，lessons 追加系统提示末尾并随 ACP 前置", () => {
  assert.equal(dispatchInputSchema.safeParse({ ...input, autoFallback: false }).success, true);
  assert.equal(dispatchInputSchema.safeParse({ ...input, autoFallback: "true" }).success, false);
  const lessons = '<local-ade-lessons source="local-history">\n- [host] use npm ci\n</local-ade-lessons>';
  for (const provider of ["magent", "codex"]) {
    const resolved = { provider, systemPrompt: "base" };
    const launch = buildLaunch("worker", resolved, "task", config, lessons);
    assert.equal(launch.config.systemPrompt, `base\n\n${lessons}`);
    if (provider === "magent") assert.match(launch.prompt, /base.*local-ade-lessons.*task/s);
    else assert.equal(launch.prompt, "task");
    assert.equal(resolved.systemPrompt, "base");
    assert.equal(buildLaunch("worker", { provider }, "task", config, lessons).config.systemPrompt, lessons);
  }
});

test("host 护栏设置完整默认值、关闭开关和校验边界，允许旧额外字段", () => {
  assert.deepEqual(settings, {
    disableTopLevelMagentSubagents: false, blockedModelPrefixes: [],
    maxActiveWorkers: 4, blockWritableMainCheckout: true, enforceCrossFamilyReview: true,
    requirePlanForMultiWorker: true, injectLessons: true, enableAutoFallback: true,
    circuitBreakerThreshold: 3, circuitBreakerCooldownMs: 600000, fallbackProfiles: { "deep-coder": "fast-coder" },
  });
  assert.deepEqual(dispatchSettingsSchema.parse({ legacyField: true }), settings);
  const disabled = { blockedModelPrefixes: [], maxActiveWorkers: 0, blockWritableMainCheckout: false,
    enforceCrossFamilyReview: false, requirePlanForMultiWorker: false, injectLessons: false, enableAutoFallback: false,
    circuitBreakerThreshold: 0, circuitBreakerCooldownMs: 1000, fallbackProfiles: {} };
  assert.deepEqual(dispatchSettingsSchema.parse(disabled), { ...settings, ...disabled });
  for (const patch of [{ blockedModelPrefixes: [""] }, { blockedModelPrefixes: "quota-proxy/" },
    { blockedModelPrefixes: ["   "] }, { blockedModelPrefixes: [" / "] }, { blockedModelPrefixes: ["///"] }, { blockedModelPrefixes: ["/ /"] },
    { maxActiveWorkers: -1 }, { maxActiveWorkers: 1.5 }, { circuitBreakerThreshold: -1 },
    { circuitBreakerThreshold: 1.5 }, { circuitBreakerCooldownMs: 999 }, { circuitBreakerCooldownMs: 1000.5 },
    { fallbackProfiles: { coder: 1 } }, { blockWritableMainCheckout: "true" }, { enforceCrossFamilyReview: 1 }, { requirePlanForMultiWorker: "true" },
    { injectLessons: "true" }, { enableAutoFallback: 1 }]) {
    assert.equal(dispatchSettingsSchema.safeParse(patch).success, false);
  }
  assert.deepEqual(dispatchSettingsSchema.parse({ blockedModelPrefixes: [" quota-proxy/ "] }).blockedModelPrefixes, ["quota-proxy/"]);
});

test("稀缺额度大小写、路径段、子串、DSH JSON 与非法 JSON 均拦截，具名和显式授权豁免", () => {
  const quotaSettings = { ...settings, blockedModelPrefixes: ["restricted-vendor/", "quota-proxy/"] };
  const custom = { ...input, profileId: "custom", customReason: "任务", customProvider: "codex/gpt" };
  const resolved = { provider: "codex", model: "gpt" };
  for (const customProvider of ["RESTRICTED-VENDOR/gpt", "codex/vendor/Quota-Proxy/gpt", "codex/quota-proxy",
    "codex/prefix-quota-proxy/gpt"]) {
    assert.throws(() => assertQuotaAllowed({ ...custom, customProvider }, resolved, quotaSettings), /用户明确授权.*allowBlockedQuotaPrefix: true.*customReason/);
  }
  for (const model of ['["gpt", "Restricted-Vendor/gpt"]', '["quota-proxy', 'vendor/QUOTA-PROXY/gpt',
    String.raw`["gpt", "quota-proxy\u002fgpt", 12]`]) {
    assert.throws(() => assertQuotaAllowed(custom, { provider: "dsh", model }, quotaSettings), /受限额度/);
  }
  assert.throws(() => assertQuotaAllowed(custom, { provider: "quota-proxy", model: "gpt" }, quotaSettings), /quota-proxy/);
  for (const patch of [{ allowBlockedQuotaPrefix: true }, { profileId: "deep-coder" }]) {
    assert.doesNotThrow(() => assertQuotaAllowed({ ...custom, ...patch }, { provider: "codex", model: "quota-proxy/gpt" }, quotaSettings));
  }
  for (const model of [undefined, "gpt", '["deepseek", 1]', '["gpt', "quota-proxyish/gpt"]) {
    assert.doesNotThrow(() => assertQuotaAllowed(custom, { provider: "dsh", model }, quotaSettings));
  }
  assert.doesNotThrow(() => assertQuotaAllowed(custom, { provider: "quota-proxy" }, settings));
  assert.throws(() => assertQuotaAllowed(custom, { provider: "codex", model: "vendor/limited/gpt" },
    { ...settings, blockedModelPrefixes: ["LIMITED/"] }), /LIMITED/);
});

test("只读按模式、sandbox 或角色识别，容器沙箱 advisor-gpt full-access 仍豁免", () => {
  for (const modeId of ["plan", "PLAN", "Read-Only", "READONLY", "READ_ONLY"]) {
    assert.equal(isReadOnlyProfile("custom", { provider: "codex", modeId }), true);
  }
  assert.equal(isReadOnlyProfile("custom", { provider: "codex", options: { sandbox_mode: "read-only" } }), true);
  for (const profileId of ["cr-reviewer", "scout", "architect", "deep-research", "advisor-gpt", "advisor-glm"]) {
    assert.equal(isReadOnlyProfile(profileId, { provider: "codex", modeId: "full-access" }), true);
  }
  for (const profileId of ["fast-coder", "deep-coder", "verifier", "custom", "advisor"]) {
    assert.equal(isReadOnlyProfile(profileId, { provider: "codex", options: { sandbox_mode: "workspace-write" } }), false);
  }
});

test("额度继承链兼容 raw/SDK/混合结构、防环与无效 extends，授权和具名仍豁免", () => {
  const quotaSettings = { ...settings, blockedModelPrefixes: ["restricted-vendor/", "quota-proxy/"] };
  const custom = { ...input, profileId: "custom", customProvider: "child/gpt", customReason: "任务" };
  const resolved = { provider: "child", model: "gpt" };
  const mixed = { ...config, agents: { providers: { child: { extends: "middle" } } },
    providers: { middle: { extends: "quota-proxy" }, "quota-proxy": { extends: "child" } } };
  assert.deepEqual(providerInheritanceChain("child", mixed), ["child", "middle", "quota-proxy"]);
  for (const daemon of [mixed,
    { ...config, providers: { child: { extends: "middle" }, middle: { extends: "Restricted-Vendor" } } },
    { ...config, agents: { providers: { child: { extends: " QUOTA-PROXY " } } } },
  ]) {
    assert.throws(() => assertQuotaAllowed(custom, resolved, quotaSettings, daemon), /受限额度/);
    assert.doesNotThrow(() => assertQuotaAllowed({ ...custom, allowBlockedQuotaPrefix: true }, resolved, quotaSettings, daemon));
    assert.doesNotThrow(() => assertQuotaAllowed({ ...custom, profileId: "deep-coder" }, resolved, quotaSettings, daemon));
  }
  const invalidProviders: Record<string, { extends: unknown }>[] = [
    { child: { extends: "child" } }, { child: { extends: "middle" }, middle: { extends: "child" } },
    { child: { extends: 1 } }, { child: { extends: " " } },
  ];
  for (const providers of invalidProviders) {
    assert.doesNotThrow(() => assertQuotaAllowed(custom, resolved, settings, { ...config, agents: { providers } }));
  }
});

test("模型家族覆盖三台 host 的多段路径、后缀、DSH JSON、默认值及未知边界", () => {
  const cases: [string, string | null | undefined, string | null][] = [
    ["codex", "vendor/gateway-ide/ide/gpt-5.1-pro", "gpt"],
    ["magent", "vendor/GPT-5.1[1m]", "gpt"], ["claude", "CLAUDE-opus[1m]", "claude"],
    ["dsh", '["vendor/DeepSeek-v3", "deepseek-v3-fast"]', "deepseek"],
    ["magent", "GLM-4", "glm"], ["magent", "Kimi-k2", "kimi"], ["magent", "moonshot/k2", "kimi"],
    ["magent", "gemini-3", "gemini"], ["magent", "MiniMax-m2", "minimax"],
    ["magent", "LongCat-flash", "longcat"], ["magent", "Qwen3", "qwen"], ["magent", "grok-4", "grok"],
    ["codex", "o1", "gpt"], ["codex", "vendor/o3-mini", "gpt"], ["codex", "o4[1m]", "gpt"],
    ["codex", "foo1", null], ["codex", "o3foo", null], ["codex", "o4plus", null],
    ["CODEX", null, "gpt"], ["codex", "DEFAULT", "gpt"], ["DSH", undefined, "deepseek"],
    ["dsh", "default", "deepseek"], ["magent", "default", null], ["magent", "", null],
    ["codex", "unrecognized", null], ["dsh", "[]", null], ["dsh", '["gpt", "claude"]', null],
    ["dsh", '["deepseek", "unknown"]', "deepseek"], ["dsh", '["deepseek', "deepseek"],
    ["dsh", '["channel-a","gateway-alt/vendor/deepseek-v3-fast"]', "deepseek"],
    ["dsh", '["channel-a", "unknown"]', null], ["dsh", '["unknown", "gpt", "claude"]', null],
    ["dsh", String.raw`["\u0047PT-6.1"]`, "gpt"],
  ];
  for (const [provider, model, expected] of cases) {
    assert.equal(detectModelFamily(provider, model), expected, JSON.stringify({ provider, model }));
  }
});

test("熔断纯状态支持阈值、冷却边界、重置、scope 隔离和降级 notes 摘要", () => {
  let now = 0;
  const breaker = new DispatchCircuitBreaker(() => now);
  const daemon = { providers: {}, agentProfiles: [{ ...profile, id: "fast-coder", name: "快速编码", notes: "x".repeat(200) }] };
  const key = "workspace::deep-coder";
  for (let count = 1; count <= 3; count++) {
    assert.doesNotThrow(() => breaker.assertAllowed(key, "deep-coder", settings, daemon));
    const message = breaker.recordFailure(key, "provider unavailable", "deep-coder", settings, daemon);
    assert.match(message, new RegExp(`连续创建失败 ${count} 次`));
    assert.match(message, /fast-coder.*快速编码/);
    assert.equal(message.includes("x".repeat(161)), false);
  }
  assert.throws(() => breaker.assertAllowed(key, "deep-coder", settings, daemon), /失败 3 次.*熔断.*600 秒.*provider unavailable.*resetCircuitBreaker/);
  assert.doesNotThrow(() => breaker.assertAllowed("other::deep-coder", "deep-coder", settings, daemon));
  assert.doesNotThrow(() => breaker.assertAllowed(key, "deep-coder", { ...settings, circuitBreakerThreshold: 0 }, daemon));
  now = 599999;
  assert.throws(() => breaker.assertAllowed(key, "deep-coder", settings, daemon), /1 秒/);
  now = 600000;
  assert.doesNotThrow(() => breaker.assertAllowed(key, "deep-coder", settings, daemon));
  assert.match(breaker.recordFailure(key, new Error("retry"), "deep-coder", settings, daemon), /失败 1 次/);
  breaker.reset(key);
  assert.match(breaker.recordFailure(key, "retry", "deep-coder", settings, { providers: {}, agentProfiles: [] }), /失败 1 次.*fast-coder.*未配置/);
  assert.doesNotMatch(breaker.recordFailure("custom", "retry", "custom", settings, daemon), /降级 Profile/);
});

test("严格校验输入必填字段、长度、类型与未知字段", () => {
  assert.equal(dispatchInputSchema.safeParse(input).success, true);
  for (const patch of [{ profileId: "" }, { title: "x".repeat(61) }, { initialPrompt: "" },
    { workspaceId: "" }, { detached: "false" }, { labels: { tag: 1 } }, { features: {} },
    { subscribe: true }, { allowBlockedQuotaPrefix: "true" }, { allowMainCheckout: 1 },
    { reviewingAgentId: "" }, { allowSameModelFamily: "false" }, { resetCircuitBreaker: 0 }, { planTaskId: "  " }, { skipPlan: "true" }]) {
    assert.equal(dispatchInputSchema.safeParse({ ...input, ...patch }).success, false);
  }
  assert.equal(dispatchInputSchema.safeParse({ ...input, customOptions: { nested: { allowed: true } } }).success, true);
  assert.equal(dispatchInputSchema.safeParse({ ...input, allowBlockedQuotaPrefix: false, allowMainCheckout: true,
    reviewingAgentId: "coder", allowSameModelFamily: false, resetCircuitBreaker: true }).success, true);
});

test("解析 Profile 精确保留模型、只读模式、思考、系统提示与 options", () => {
  assert.deepEqual(resolveProfile(input, config), {
    provider: "magent", model: "glm/model", modeId: "plan", thinkingOptionId: "max",
    systemPrompt: "  严禁写入  ", options: { auto_accept: true },
  });
  const legacy = { ...profile, featureValues: { auto_accept: false, legacy: true } };
  assert.deepEqual(resolveProfile(input, { ...config, agentProfiles: [legacy] }).options, {
    auto_accept: true, legacy: true,
  });
});

test("未知 Profile 报错提供完整实时列表，空列表明确提示", () => {
  assert.throws(() => resolveProfile({ ...input, profileId: "missing" }, config), (error: Error) => {
    for (const expected of ["reviewer", "只读审查", "magent/glm/model", "plan", "只读审查专用"]) {
      assert.ok(error.message.includes(expected));
    }
    return true;
  });
  assert.match(formatProfiles([]), /没有可用 Profile/);
});

test("具名 Profile 拒绝每一种 custom 覆盖（包含空值）", () => {
  for (const patch of [
    { customReason: "覆盖" }, { customProvider: "codex/model" }, { customModeId: "" },
    { customThinkingOptionId: "" }, { customSystemPrompt: "" }, { customOptions: {} },
    { allowBlockedQuotaPrefix: true }, { allowBlockedQuotaPrefix: false },
  ]) {
    assert.throws(() => resolveProfile(dispatchInputSchema.parse({ ...input, ...patch }), config), /禁止混用 custom/);
  }
});

test("用户标签不可覆盖 paseo.*，普通标签可用", () => {
  assert.throws(() => resolveProfile({ ...input, labels: { "paseo.parent-agent-id": "spoof" } }, config), /系统标签/);
  assert.doesNotThrow(() => resolveProfile({ ...input, labels: { task: "review" } }, config));
});

test("custom 要求有效原因和 provider；可保留 slash 模型、纯 provider 和自定义设置", () => {
  const custom = { ...input, profileId: "custom", customReason: "现有 Profile 不适合", customProvider: "codex/vendor/model" };
  for (const patch of [{ customReason: undefined }, { customProvider: undefined }, { customReason: "  " }]) {
    assert.throws(() => resolveProfile({ ...custom, ...patch }, config), /必须提供/);
  }
  const resolved = resolveProfile({ ...custom, customModeId: "read-only", customOptions: { approval_policy: "never" } }, config);
  assert.equal(resolved.model, "vendor/model");
  assert.equal(resolved.modeId, "read-only");
  assert.deepEqual(resolved.options, { approval_policy: "never" });
  assert.deepEqual(parseProvider("codex"), { provider: "codex", model: undefined });
  for (const invalid of ["", "/model", "codex/"]) assert.throws(() => parseProvider(invalid), /provider/);
});

test("ACP 判断兼容已知 Harness、raw agents.providers 与 SDK 展平 providers", () => {
  assert.equal(isAcpProvider("magent", config), true);
  assert.equal(isAcpProvider("dsh", config), true);
  assert.equal(isAcpProvider("custom-acp", { ...config, agents: { providers: { "custom-acp": { extends: "acp" } } } }), true);
  assert.equal(isAcpProvider("custom-acp", { ...config, providers: { "custom-acp": { extends: "acp" } } }), true);
  assert.equal(isAcpProvider("codex", config), false);
  assert.equal(isAcpProvider("opencode", config), false);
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
  const resolved = resolveProfile(input, config);
  const launch = buildLaunch("reviewer", resolved, input.initialPrompt, config);
  assert.equal(launch.prompt, '<profile-system-prompt profile="reviewer">\n严禁写入\n</profile-system-prompt>\n\n请审查');
  assert.equal(launch.config.systemPrompt, profile.systemPrompt);
  assert.equal(launch.config.provider, "magent/glm/model");
  assert.deepEqual(launch.config.options, { auto_accept: true });
  assert.equal(launch.acpSystemPromptInjected, true);
  for (const provider of ["codex", "opencode", "claude"]) {
    const nonAcp = buildLaunch("reviewer", { ...resolved, provider }, input.initialPrompt, config);
    assert.equal(nonAcp.prompt, input.initialPrompt);
    assert.equal(nonAcp.acpSystemPromptInjected, false);
    assert.equal(nonAcp.config.systemPrompt, profile.systemPrompt);
  }
  assert.equal(buildLaunch("reviewer", { ...resolved, systemPrompt: " " }, input.initialPrompt, config).acpSystemPromptInjected, false);
  assert.equal(buildLaunch("custom", { provider: "codex" }, "task", config).config.provider, "codex/default");
  assert.throws(() => buildLaunch("custom", { provider: "codex", options: { invalid: () => {} } }, "task", config));
});

test("子代理开关默认关闭，兼容旧设置额外键，后台与 Worker 不注入工具且完全不修改环境", () => {
  assert.deepEqual(dispatchSettingsSchema.parse({ legacySetting: true, blockedModelPrefixes: ["quota-proxy/"] }),
    { ...settings, blockedModelPrefixes: ["quota-proxy/"] });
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
