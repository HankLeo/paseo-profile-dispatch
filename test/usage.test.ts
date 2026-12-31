import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { PaseoAgentListOptions } from "@getpaseo/client";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { createProfileUsageStatsTool, defaultUsagePath, maxRecordedAgentIds, ProfileUsageStore,
  type ProfileUsageDocument, type ProfileUsageEntry } from "../server/usage";

const day = 86400000;
const current = Date.parse("2026-12-31T00:00:00Z");
const at = (daysAgo: number) => new Date(current - daysAgo * day).toISOString();
const profile = (id: string) => ({ id, name: id, provider: "codex" });
type Report = {
  staleDays: number; generatedAt: string; backfilledAt: string | null;
  configuredProfiles: (ProfileUsageEntry & { id: string; status: string; daysSinceLastUse: number | null })[];
  summary: { totalConfigured: number; activeCount: number; fallbackOnlyCount: number; staleCount: number; neverUsedCount: number;
    unusedCandidateIds: string[]; staleCandidateIds: string[] };
  removedProfiles: (ProfileUsageEntry & { id: string })[]; customProviders: { provider: string; count: number; lastUsedAt: string }[];
  backfillResult?: { scannedAgents: number; addedAgents: number; truncated: boolean };
};

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-usage-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ProfileUsageStore(join(directory, "usage", "profile-usage.json"), () => current);
  const tool = createProfileUsageStatsTool(store);
  const context = { paseo: { config: { get: async () => ({ config: { agentProfiles: ["active", "fallback", "stale", "never", "failed"].map(profile) } }) } } } as unknown as AgentToolContext;
  const execute = (input: unknown = {}) => tool.execute(input, context);
  const report = async (input: unknown = {}) => (await execute(input)).structuredContent as Report;
  return { directory, store, tool, context, execute, report };
}

test("report 四档、含仅失败记录的 stale 边界、LEFT JOIN、历史已删与 custom 高频排序", async (t) => {
  const h = await setup(t);
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "A", createdAt: at(29) });
  await h.store.record({ requestedProfileId: "active", actualProfileId: "fallback", agentId: "F", fallbackUsed: true, createdAt: at(100) });
  await h.store.record({ requestedProfileId: "stale", actualProfileId: "stale", agentId: "S", createdAt: at(30) });
  await h.store.record({ requestedProfileId: "failed", failedProfileIds: ["failed"], createdAt: at(30) });
  await h.store.record({ requestedProfileId: "removed", actualProfileId: "removed", agentId: "R", createdAt: at(1) });
  for (const [agentId, customProvider] of [["C1", "codex/gpt"], ["C2", "magent/glm"], ["C3", "codex/gpt"]]) {
    await h.store.record({ requestedProfileId: "custom", actualProfileId: "custom", agentId, customProvider, createdAt: at(0) });
  }
  const result = await h.report();
  assert.equal(result.staleDays, 30); assert.equal(result.generatedAt, at(0)); assert.equal(result.backfilledAt, null);
  assert.deepEqual(result.configuredProfiles.map(({ id, status }) => [id, status]),
    [["active", "active"], ["stale", "stale"], ["fallback", "fallback_only"], ["failed", "stale"], ["never", "never_used"]]);
  assert.deepEqual(result.summary, { totalConfigured: 5, activeCount: 1, fallbackOnlyCount: 1, staleCount: 2, neverUsedCount: 1,
    unusedCandidateIds: ["never"], staleCandidateIds: ["stale", "failed"] });
  assert.deepEqual(result.removedProfiles.map(({ id }) => id), ["removed"]);
  assert.deepEqual(result.customProviders, [{ provider: "codex/gpt", count: 2, lastUsedAt: at(0) }, { provider: "magent/glm", count: 1, lastUsedAt: at(0) }]);
  assert.equal("backfillResult" in result, false);
  const text = (await h.execute()).text!;
  for (const keyword of ["主力活跃", "兜底备胎", "零使用或长期闲置候选", "历史已删", "custom 高频", "codex/gpt（2 次）"]) assert.ok(text.includes(keyword));
  const longer = await h.report({ staleDays: 31 });
  assert.equal(longer.summary.activeCount, 3); assert.equal(longer.summary.staleCount, 0);
});

test("strict 入参默认值与 staleDays 边界，reset 必须显式确认且禁止回填", async (t) => {
  const h = await setup(t);
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "A" });
  for (const input of [{ extra: true }, { action: "unknown" }, { staleDays: 0 }, { staleDays: 366 }, { staleDays: 1.5 },
    { backfill: "true" }, { action: "reset" }, { action: "reset", confirmReset: false },
    { action: "reset", confirmReset: true, backfill: true }]) assert.equal((await h.execute(input)).isError, true);
  assert.equal((await h.store.read()).profiles.active.dispatchedCount, 1);
  for (const staleDays of [1, 365]) assert.equal((await h.execute({ staleDays })).isError, undefined);
  assert.match((await h.execute({ action: "reset" })).text!, /confirmReset: true/);
  const reset = await h.tool.execute({ action: "reset", confirmReset: true }, {} as AgentToolContext);
  assert.deepEqual(reset.structuredContent, { action: "reset" });
  assert.deepEqual(await h.store.read(), { version: 1, profiles: {}, customProviders: {}, recordedAgentIds: [], backfilledAt: null });
  assert.equal((await h.report()).summary.neverUsedCount, 5);
});

test("聚合按 ID 去重，时间最小/最大、最近五项目 MRU 与长度截断", async (t) => {
  const h = await setup(t);
  for (let index = 6; index >= 0; index--) {
    await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: `A${index}`,
      project: `project-${index}`, createdAt: at(index) });
  }
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "long", project: "字".repeat(200) });
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "repeat", project: "project-1" });
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "old", createdAt: at(10) });
  const data = await h.store.read();
  assert.equal(data.profiles.active.dispatchedCount, 10);
  assert.equal(data.profiles.active.firstUsedAt, at(10)); assert.equal(data.profiles.active.lastUsedAt, at(0));
  assert.deepEqual(data.profiles.active.recentProjects, ["project-1", "字".repeat(120), "project-0", "project-2", "project-3"]);
  await h.store.record({ requestedProfileId: "other", actualProfileId: "other", agentId: "repeat" });
  assert.deepEqual(await h.store.read(), data);
  await h.store.record({ requestedProfileId: "__proto__", actualProfileId: "__proto__", agentId: "safe" });
  assert.equal((await h.store.read()).profiles["__proto__"].dispatchedCount, 1);
});

test("跨 store 全路径并发锁、权限、原子落盘、失败清临时文件和释放锁", async (t) => {
  const h = await setup(t);
  const second = new ProfileUsageStore(join(dirname(h.store.usagePath), "..", "usage", "profile-usage.json"), h.store.now);
  await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? second : h.store).record({
    requestedProfileId: "active", actualProfileId: "active", agentId: `A${index}` })));
  assert.equal((await second.read()).profiles.active.dispatchedCount, 30);
  assert.equal((await stat(dirname(h.store.usagePath))).mode & 0o777, 0o700);
  assert.equal((await stat(h.store.usagePath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dirname(h.store.usagePath)), ["profile-usage.json"]);
  assert.equal(JSON.parse(await readFile(h.store.usagePath, "utf8")).version, 1);
  await assert.rejects(h.store.withLock(async () => { throw new Error("lock failure"); }), /lock failure/);
  await second.record({ requestedProfileId: "active", failedProfileIds: ["active"] });
  assert.equal((await h.store.read()).profiles.active.failureCount, 1);
  const invalid = new ProfileUsageStore(dirname(h.store.usagePath), h.store.now);
  await assert.rejects(invalid.withLock(() => invalid.write({ version: 1, profiles: {}, customProviders: {}, recordedAgentIds: [], backfilledAt: null })));
  assert.deepEqual(await readdir(h.directory), ["usage"]);
  for (const text of ["broken", JSON.stringify({ version: 99 })]) {
    await writeFile(h.store.usagePath, text); assert.equal((await h.execute()).isError, true);
  }
  assert.equal((await h.execute({ action: "reset", confirmReset: true })).isError, undefined);
});

function historicalAgent(id: string, profileId: string | null, daysAgo: number, patch: Record<string, unknown> = {}) {
  return { id, provider: "codex", model: "gpt", cwd: `/cwd/${id}`, workspaceId: null, createdAt: at(daysAgo),
    labels: profileId ? { "profile-dispatch.profile": profileId } : {}, metadata: {}, ...patch };
}
function backfillContext(h: Awaited<ReturnType<typeof setup>>, list: (options: PaseoAgentListOptions) => unknown): AgentToolContext {
  return { ...h.context, paseo: { ...h.context.paseo, agents: { list: async (options: PaseoAgentListOptions) => list(options) } } } as unknown as AgentToolContext;
}

test("历史回填分页、metadata 优先、fallback 还原、实时 ID 去重与重复回填严格幂等", async (t) => {
  const h = await setup(t);
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "live", project: "live-project", createdAt: at(0) });
  const older = historicalAgent("old", "active", 90, { workspaceId: "old-workspace" });
  const fallback = historicalAgent("fallback", "wrong", 5, { metadata: { profileDispatch: {
    profileId: "fallback", requestedProfileId: "active", fallbackUsed: true, createdAt: at(7),
  } }, workspaceId: "fallback-workspace" });
  const custom = historicalAgent("custom", null, 2, { metadata: { profileDispatch: { profileId: "custom", provider: "magent", model: "glm" } } });
  const live = historicalAgent("live", "active", 0);
  const manual = historicalAgent("manual", null, 1);
  const invalid = historicalAgent("invalid", "active", 1, { createdAt: "bad" });
  const calls: PaseoAgentListOptions[] = [];
  const context = backfillContext(h, (options) => { calls.push(options);
    return options.page?.cursor ? { entries: [older, custom, live].map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }
      : { entries: [fallback, manual, invalid].map((agent) => ({ agent })), pageInfo: { hasMore: true, nextCursor: "next" } };
  });
  const report = (await h.tool.execute({ backfill: true }, context)).structuredContent as Report;
  assert.deepEqual(calls, [{ includeBackground: true, filter: { includeArchived: true }, page: { limit: 200 } },
    { includeBackground: true, filter: { includeArchived: true }, page: { limit: 200, cursor: "next" } }]);
  assert.deepEqual(report.backfillResult, { scannedAgents: 6, addedAgents: 3, truncated: false });
  assert.equal(report.backfilledAt, at(0));
  const data = await h.store.read();
  assert.equal(data.profiles.active.requestedCount, 3); assert.equal(data.profiles.active.dispatchedCount, 2);
  assert.equal(data.profiles.active.firstUsedAt, at(90)); assert.equal(data.profiles.active.lastUsedAt, at(0));
  assert.equal(data.profiles.fallback.requestedCount, 0); assert.equal(data.profiles.fallback.fallbackUsedCount, 1);
  assert.equal(data.profiles.fallback.firstUsedAt, at(7));
  assert.deepEqual(data.profiles.fallback.recentProjects, ["fallback-workspace"]);
  assert.deepEqual(data.customProviders, { "magent/glm": { count: 1, lastUsedAt: at(2) } });
  assert.equal(data.profiles.wrong, undefined); assert.equal(data.profiles.manual, undefined);
  for (let index = 0; index < 2; index++) {
    const result = (await h.tool.execute({ backfill: true }, context)).structuredContent as Report;
    assert.deepEqual(result.backfillResult, { scannedAgents: 6, addedAgents: 0, truncated: false });
    assert.deepEqual(await h.store.read(), data);
  }
});

test("历史按时间升序构建 MRU，custom 旧 metadata 回退 agent provider/model/时间与 cwd", async (t) => {
  const h = await setup(t);
  const agents = Array.from({ length: 7 }, (_, index) => historicalAgent(`P${index}`, "active", index));
  agents.push(historicalAgent("custom", "custom", 1, { metadata: { profileDispatch: { createdAt: "invalid" } } }));
  agents.push(historicalAgent("custom-plain", "custom", 0, { metadata: { profileDispatch: { customProvider: "codex" } } }));
  const context = backfillContext(h, () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { hasMore: false } }));
  assert.equal((await h.tool.execute({ backfill: true }, context)).isError, undefined);
  const data = await h.store.read();
  assert.deepEqual(data.profiles.active.recentProjects, ["/cwd/P0", "/cwd/P1", "/cwd/P2", "/cwd/P3", "/cwd/P4"]);
  assert.equal(data.profiles.active.firstUsedAt, at(6)); assert.equal(data.profiles.active.lastUsedAt, at(0));
  assert.deepEqual(data.customProviders, { "codex/gpt": { count: 1, lastUsedAt: at(1) }, "codex": { count: 1, lastUsedAt: at(0) } });
});

test("回填游标防环/缺失与 50 页硬上限均标记 truncated，并保留已扫描结果", async (t) => {
  const h = await setup(t);
  for (const mode of ["loop", "missing", "limit"]) {
    await h.store.reset(); let calls = 0;
    const context = backfillContext(h, () => { calls++;
      return { entries: [{ agent: historicalAgent(`A${calls}`, "active", calls) }],
        pageInfo: { hasMore: true, nextCursor: mode === "loop" ? "same" : mode === "missing" ? null : `C${calls}` } };
    });
    const result = (await h.tool.execute({ backfill: true }, context)).structuredContent as Report;
    const expected = mode === "loop" ? 2 : mode === "missing" ? 1 : 50;
    assert.equal(calls, expected); assert.deepEqual(result.backfillResult, { scannedAgents: expected, addedAgents: expected, truncated: true });
  }
});

test("并行回填与实时记录共享去重锁，列表失败/取消不写入半份回填", async (t) => {
  const h = await setup(t); const second = new ProfileUsageStore(h.store.usagePath, h.store.now);
  const context = backfillContext(h, () => ({ entries: [{ agent: historicalAgent("same", "active", 0) }], pageInfo: { hasMore: false } }));
  await Promise.all([h.tool.execute({ backfill: true }, context), createProfileUsageStatsTool(second).execute({ backfill: true }, context),
    second.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "same" })]);
  const data = await h.store.read(); assert.equal(data.profiles.active.dispatchedCount, 1);
  const bad = backfillContext(h, () => { throw new Error("list unavailable"); });
  assert.match((await h.tool.execute({ backfill: true }, bad)).text!, /list unavailable/);
  const controller = new AbortController(); controller.abort();
  assert.match((await h.tool.execute({ backfill: true }, { ...context, signal: controller.signal })).text!, /取消/);
  assert.deepEqual(await h.store.read(), data);
});

test("5000 去重 ID 上限实时保留最新，回填容量满标记截断且重复回填不驱逐计数", async (t) => {
  const h = await setup(t);
  const data: ProfileUsageDocument = { version: 1, profiles: {}, customProviders: {}, backfilledAt: null,
    recordedAgentIds: Array.from({ length: maxRecordedAgentIds }, (_, index) => `A${index}`) };
  await h.store.withLock(() => h.store.write(data));
  await h.store.record({ requestedProfileId: "active", actualProfileId: "active", agentId: "new" });
  const stored = await h.store.read();
  assert.equal(stored.recordedAgentIds.length, maxRecordedAgentIds); assert.equal(stored.recordedAgentIds[0], "A1");
  assert.equal(stored.recordedAgentIds.at(-1), "new");
  const context = backfillContext(h, () => ({ entries: [{ agent: historicalAgent("unseen", "active", 1) },
    { agent: historicalAgent("new", "active", 0) }], pageInfo: { hasMore: false } }));
  for (let index = 0; index < 2; index++) {
    const result = (await h.tool.execute({ backfill: true }, context)).structuredContent as Report;
    assert.deepEqual(result.backfillResult, { scannedAgents: 2, addedAgents: 0, truncated: true });
    assert.equal((await h.store.read()).profiles.active.dispatchedCount, 1);
  }
});

test("默认路径复用 PASEO_HOME 的 ~ 展开规则", (t) => {
  const previous = process.env.PASEO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous; });
  for (const [value, root] of [["", join(homedir(), ".paseo")], ["~", homedir()], ["~/custom", join(homedir(), "custom")], ["/tmp/paseo", "/tmp/paseo"]]) {
    process.env.PASEO_HOME = value; assert.equal(defaultUsagePath(), join(root, "plugin-data", "paseo-profile-dispatch", "profile-usage.json"));
  }
});
