import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { defaultPlansDir } from "./plan";
import type { Profile } from "./profiles";

const count = z.number().int().min(0);
const timestamp = z.iso.datetime();
const entrySchema = z.strictObject({
  requestedCount: count, dispatchedCount: count, fallbackUsedCount: count, failureCount: count,
  firstUsedAt: timestamp.nullable(), lastUsedAt: timestamp.nullable(),
  recentProjects: z.array(z.string().max(120)).max(5),
});
export const maxRecordedAgentIds = 5000;
const documentSchema = z.strictObject({
  version: z.literal(1), profiles: z.record(z.string(), entrySchema),
  customProviders: z.record(z.string(), z.strictObject({ count, lastUsedAt: timestamp })),
  recordedAgentIds: z.array(z.string()).max(maxRecordedAgentIds), backfilledAt: timestamp.nullable(),
});
export type ProfileUsageEntry = z.output<typeof entrySchema>;
export type ProfileUsageDocument = z.output<typeof documentSchema>;
export interface ProfileUsageRecord {
  requestedProfileId: string; actualProfileId?: string; agentId?: string; fallbackUsed?: boolean;
  failedProfileIds?: string[]; project?: string; customProvider?: string; createdAt?: string;
}

export const usageInputSchema = z.strictObject({
  action: z.enum(["report", "reset"]).default("report"),
  staleDays: z.number().int().min(1).max(365).default(30),
  backfill: z.boolean().default(false), confirmReset: z.boolean().optional(),
}).superRefine((input, context) => {
  if (input.action === "reset" && input.backfill) context.addIssue({ code: "custom", message: "reset 不允许 backfill: true。" });
  if (input.action === "reset" && input.confirmReset !== true) context.addIssue({ code: "custom", message: "清零必须显式传 confirmReset: true。" });
});

export function defaultUsagePath(): string { return join(defaultPlansDir(), "..", "profile-usage.json"); }
const emptyDocument = (): ProfileUsageDocument => ({ version: 1, profiles: {}, customProviders: {}, recordedAgentIds: [], backfilledAt: null });
const emptyEntry = (): ProfileUsageEntry => ({ requestedCount: 0, dispatchedCount: 0, fallbackUsedCount: 0,
  failureCount: 0, firstUsedAt: null, lastUsedAt: null, recentProjects: [] });
const queues = new Map<string, Promise<void>>();

function touch(entry: ProfileUsageEntry, at: string, project?: string): void {
  const newest = !entry.lastUsedAt || at >= entry.lastUsedAt;
  if (!entry.firstUsedAt || at < entry.firstUsedAt) entry.firstUsedAt = at;
  if (newest) entry.lastUsedAt = at;
  const key = project?.trim().slice(0, 120);
  if (key) {
    if (newest) entry.recentProjects = [key, ...entry.recentProjects.filter((value) => value !== key)].slice(0, 5);
    else if (!entry.recentProjects.includes(key)) entry.recentProjects = [...entry.recentProjects, key].slice(0, 5);
  }
}

function addRecord(data: ProfileUsageDocument, record: ProfileUsageRecord, at: string, seen?: Set<string>): boolean {
  if (record.agentId && (seen ? seen.has(record.agentId) : data.recordedAgentIds.includes(record.agentId))) return false;
  const entry = (id: string) => {
    if (!Object.hasOwn(data.profiles, id)) Object.defineProperty(data.profiles, id, { value: emptyEntry(), enumerable: true, writable: true, configurable: true });
    const value = data.profiles[id]; touch(value, at, record.project); return value;
  };
  entry(record.requestedProfileId).requestedCount++;
  for (const id of new Set(record.failedProfileIds ?? [])) entry(id).failureCount++;
  if (record.agentId && record.actualProfileId) {
    const actual = entry(record.actualProfileId); actual.dispatchedCount++;
    if (record.fallbackUsed) actual.fallbackUsedCount++;
    if (record.actualProfileId === "custom" && record.customProvider) {
      const previous = Object.hasOwn(data.customProviders, record.customProvider) ? data.customProviders[record.customProvider] : undefined;
      Object.defineProperty(data.customProviders, record.customProvider, { enumerable: true, writable: true, configurable: true,
        value: { count: (previous?.count ?? 0) + 1, lastUsedAt: previous && previous.lastUsedAt > at ? previous.lastUsedAt : at } });
    }
    if (seen) seen.add(record.agentId);
    else {
      data.recordedAgentIds.push(record.agentId);
      if (data.recordedAgentIds.length > maxRecordedAgentIds) data.recordedAgentIds = data.recordedAgentIds.slice(-maxRecordedAgentIds);
    }
  }
  return true;
}

export class ProfileUsageStore {
  readonly usagePath: string;
  constructor(usagePath = defaultUsagePath(), readonly now: () => number = Date.now) { this.usagePath = resolve(usagePath); }

  async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(this.usagePath) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    queues.set(this.usagePath, tail);
    await previous;
    try { return await operation(); } finally {
      release(); if (queues.get(this.usagePath) === tail) queues.delete(this.usagePath);
    }
  }

  async read(): Promise<ProfileUsageDocument> {
    try {
      const raw = JSON.parse(await readFile(this.usagePath, "utf8"));
      const data = documentSchema.parse(raw);
      // z.record 忽略 __proto__；JSON 自有键用 defineProperty 安全保留。
      for (const [target, source, schema] of [[data.profiles, raw.profiles, entrySchema],
        [data.customProviders, raw.customProviders, documentSchema.shape.customProviders.valueType]] as const) {
        if (Object.hasOwn(source, "__proto__")) Object.defineProperty(target, "__proto__", {
          value: schema.parse(source["__proto__"]), enumerable: true, writable: true, configurable: true,
        });
      }
      return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyDocument();
      throw new Error(`统计文件损坏（${error instanceof Error ? error.message : String(error)}），可执行 profile_usage_stats({ action: "reset", confirmReset: true }) 重建。`);
    }
  }

  // 调用者持有全路径锁；读者只会看到 rename 前后的完整文件。
  async write(data: ProfileUsageDocument): Promise<void> {
    const directory = dirname(this.usagePath);
    await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(directory, 0o700);
    const temporary = `${this.usagePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.usagePath);
    } finally { await rm(temporary, { force: true }); }
  }

  async record(record: ProfileUsageRecord): Promise<void> {
    await this.withLock(async () => {
      const data = await this.read();
      if (addRecord(data, record, new Date(record.createdAt ?? this.now()).toISOString())) await this.write(data);
    });
  }

  async reset(): Promise<void> { await this.withLock(() => this.write(emptyDocument())); }

  async backfill(context: AgentToolContext) {
    // 扫描前先校验统计文件可读，避免文件损坏时白跑分页 RPC。
    await this.read();
    const records: ProfileUsageRecord[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined; let scannedAgents = 0; let truncated = false;
    for (let page = 0; page < 50; page++) {
      if (context.signal?.aborted) throw new Error("历史回填已取消。");
      const result = await context.paseo.agents.list({ includeBackground: true, filter: { includeArchived: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      scannedAgents += result.entries.length;
      for (const { agent } of result.entries) {
        const metadata = agent.metadata?.profileDispatch;
        const audit = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
        const profileId = typeof audit.profileId === "string" && audit.profileId ? audit.profileId : agent.labels?.["profile-dispatch.profile"];
        if (!profileId) continue;
        const createdAt = typeof audit.createdAt === "string" && Number.isFinite(Date.parse(audit.createdAt)) ? audit.createdAt : agent.createdAt;
        if (!createdAt || !Number.isFinite(Date.parse(createdAt))) continue;
        const requestedProfileId = typeof audit.requestedProfileId === "string" && audit.requestedProfileId ? audit.requestedProfileId : profileId;
        const provider = typeof audit.customProvider === "string" ? audit.customProvider : typeof audit.provider === "string" ? audit.provider : agent.provider;
        const model = typeof audit.model === "string" ? audit.model : agent.model;
        const customProvider = typeof audit.customProvider === "string" ? audit.customProvider
          : model && !provider.includes("/") ? `${provider}/${model}` : provider;
        records.push({ agentId: agent.id, actualProfileId: profileId, requestedProfileId, fallbackUsed: audit.fallbackUsed === true,
          createdAt: new Date(createdAt).toISOString(), project: agent.workspaceId || agent.cwd,
          ...(profileId === "custom" && customProvider ? { customProvider } : {}) });
      }
      if (!result.pageInfo?.hasMore) break;
      const next = result.pageInfo.nextCursor;
      if (!next || cursors.has(next) || page === 49) { truncated = true; break; }
      cursors.add(next); cursor = next;
    }
    records.sort((a, b) => a.createdAt!.localeCompare(b.createdAt!));
    let addedAgents = 0;
    await this.withLock(async () => {
      if (context.signal?.aborted) throw new Error("历史回填已取消。");
      const data = await this.read();
      const seen = new Set(data.recordedAgentIds);
      for (const record of records) {
        if (seen.has(record.agentId!)) continue;
        // 回填不驱逐去重 ID；容量满时停止新增，保证再次扫描不会重计被驱逐的实时历史。
        if (seen.size >= maxRecordedAgentIds) { truncated = true; continue; }
        if (addRecord(data, record, record.createdAt!, seen)) addedAgents++;
      }
      data.recordedAgentIds = [...seen].slice(-maxRecordedAgentIds);
      data.backfilledAt = new Date(this.now()).toISOString(); await this.write(data);
    });
    return { scannedAgents, addedAgents, truncated };
  }
}

export type ProfileUsageStatus = "never_used" | "fallback_only" | "stale" | "active";
function usageView(profile: Pick<Profile, "id" | "name" | "provider" | "model">, entry: ProfileUsageEntry, now: number, staleDays: number) {
  const daysSinceLastUse = entry.lastUsedAt ? Math.max(0, Math.floor((now - Date.parse(entry.lastUsedAt)) / 86400000)) : null;
  const status: ProfileUsageStatus = entry.dispatchedCount === 0 && entry.requestedCount === 0 ? "never_used"
    : entry.dispatchedCount > 0 && entry.fallbackUsedCount === entry.dispatchedCount && entry.requestedCount === 0 ? "fallback_only"
    : daysSinceLastUse === null || daysSinceLastUse >= staleDays ? "stale" : "active";
  return { ...profile, ...entry, daysSinceLastUse, status };
}
const byUsage = (a: ProfileUsageEntry, b: ProfileUsageEntry) => b.dispatchedCount - a.dispatchedCount
  || (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? "");

export function createProfileUsageStatsTool(store = new ProfileUsageStore()) {
  return defineAgentTool({
    name: "profile_usage_stats", title: "Profile 使用统计与减法报表",
    description: "默认 report：对当前 agentProfiles 左连接本地聚合统计，区分主力活跃、兜底备胎、零使用/长期闲置候选及历史已删 Profile，提示 custom 高频选择。staleDays 默认 30（1–365）。仅统计 create_agent_from_profile 创建的 Worker，不匹配 UI 手动会话，无自动回调。backfill: true 分页扫描带派发标签/metadata 的历史（含 archived 与 background），按 agentId 去重，最多 50 页/5000 个去重 ID，截断会明确返回 truncated；不推断历史创建失败。reset 必须显式 confirmReset: true，且禁止 backfill: true；清零后可重新回填。报表仅给出候选，不修改 Profile 配置。",
    input: usageInputSchema,
    async execute(input, context) {
      try {
        input = usageInputSchema.parse(input);
        if (input.action === "reset") { await store.reset(); return { structuredContent: { action: "reset" }, text: "Profile 使用统计已清零。" }; }
        const { config } = await context.paseo.config.get();
        const backfillResult = input.backfill ? await store.backfill(context) : undefined;
        const data = await store.read(); const now = store.now();
        const configuredProfiles = (config.agentProfiles ?? []).map(({ id, name, provider, model }) =>
          usageView({ id, name, provider, model }, Object.hasOwn(data.profiles, id) ? data.profiles[id] : emptyEntry(), now, input.staleDays)).sort(byUsage);
        const ids = new Set(configuredProfiles.map((profile) => profile.id));
        const removedProfiles = Object.entries(data.profiles).filter(([id]) => id !== "custom" && !ids.has(id))
          .map(([id, entry]) => ({ id, ...entry })).sort(byUsage);
        const customProviders = Object.entries(data.customProviders).map(([provider, entry]) => ({ provider, ...entry }))
          .sort((a, b) => b.count - a.count || b.lastUsedAt.localeCompare(a.lastUsedAt));
        const group = (status: ProfileUsageStatus) => configuredProfiles.filter((profile) => profile.status === status);
        const summary = { totalConfigured: configuredProfiles.length, activeCount: group("active").length, fallbackOnlyCount: group("fallback_only").length,
          staleCount: group("stale").length, neverUsedCount: group("never_used").length,
          unusedCandidateIds: group("never_used").map((profile) => profile.id), staleCandidateIds: group("stale").map((profile) => profile.id) };
        const names = (profiles: { id: string }[]) => profiles.map((profile) => profile.id).join("、") || "无";
        const activeSucceeded = group("active").filter((profile) => profile.dispatchedCount > 0);
        const requestedOnly = group("active").filter((profile) => profile.dispatchedCount === 0);
        const fallbackLabel = (profiles: ReturnType<typeof group>) =>
          profiles.map((profile) => profile.daysSinceLastUse !== null && profile.daysSinceLastUse >= input.staleDays
            ? `${profile.id}（最近 ${profile.daysSinceLastUse} 天未使用）` : profile.id).join("、") || "无";
        const result = { staleDays: input.staleDays, generatedAt: new Date(now).toISOString(), backfilledAt: data.backfilledAt,
          configuredProfiles, summary, removedProfiles, customProviders, ...(backfillResult ? { backfillResult } : {}) };
        return { structuredContent: result, text: `主力活跃：${names(activeSucceeded)}。${requestedOnly.length ? `\n仅请求未成功（建议排查）：${names(requestedOnly)}。` : ""}\n兜底备胎（建议保留）：${fallbackLabel(group("fallback_only"))}。\n零使用或长期闲置候选：零使用 ${names(group("never_used"))}；闲置 ≥${input.staleDays} 天 ${names(group("stale"))}。\n历史已删：${names(removedProfiles)}。\ncustom 高频：${customProviders.slice(0, 5).map((entry) => `${entry.provider}（${entry.count} 次）`).join("、") || "无"}。${backfillResult ? `\n历史回填：扫描 ${backfillResult.scannedAgents}，新增 ${backfillResult.addedAgents}${backfillResult.truncated ? "，已截断" : ""}。` : ""}` };
      } catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
    },
  });
}
