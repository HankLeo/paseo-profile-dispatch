import type { PaseoAgent, PaseoWorkspace } from "@getpaseo/client";
import { providerInheritanceChain, resolveProfile, type DispatchInput, type ProfileConfig, type ResolvedProfile } from "./profiles";
import type { DispatchSettings } from "./settings";

export type GuardrailAgent = Pick<PaseoAgent, "id" | "provider"> & Partial<Pick<PaseoAgent,
  "model" | "title" | "labels" | "status" | "archivedAt" | "workspaceId" | "updatedAt" | "createdAt" | "currentModeId" | "options"
>>;

function modelSelections(model: string): string[] {
  if (model.trim().startsWith("[")) {
    try {
      const parts: unknown = JSON.parse(model);
      if (Array.isArray(parts)) return parts.filter((part): part is string => typeof part === "string");
    } catch {
      // 非法 JSON 仍检查原始字符串。
    }
  }
  return [model];
}

export function assertQuotaAllowed(
  input: DispatchInput, profile: ResolvedProfile, settings: DispatchSettings,
  daemonConfig: ProfileConfig = { providers: {} },
): void {
  if (input.profileId !== "custom" || input.allowBlockedQuotaPrefix === true) return;
  const selections = [input.customProvider ?? "", `${profile.provider}/${profile.model ?? ""}`, profile.model ?? "",
    ...modelSelections(profile.model ?? ""), ...providerInheritanceChain(profile.provider, daemonConfig)];
  const candidates = selections.flatMap((selection) => {
    const normalized = selection.trim().toLowerCase();
    return [normalized, ...normalized.split(/[/",\[\]]/).map((part) => part.trim())];
  });
  const blockedPrefix = settings.blockedModelPrefixes.find((prefix) => {
    const normalized = prefix.trim().toLowerCase();
    const segment = normalized.replace(/[/]+$/, "");
    return candidates.some((candidate) => candidate.replace(/[/]+$/, "") === segment || candidate.includes(normalized));
  });
  if (blockedPrefix) {
    throw new Error(`custom 派发命中受限额度前缀 ${blockedPrefix}；只有用户明确授权后，才可传 allowBlockedQuotaPrefix: true，并在 customReason 中说明。`);
  }
}

export function assertConcurrencyLimit(
  agents: GuardrailAgent[], parentId: string, settings: DispatchSettings, hasMore = false,
): void {
  if (settings.maxActiveWorkers === 0) return;
  const active = [...new Map(agents.map((agent) => [agent.id, agent])).values()].filter((agent) =>
    (agent.labels?.["paseo.parent-agent-id"] === parentId || agent.labels?.["profile-dispatch.dispatcher"] === parentId)
    && (agent.status === "initializing" || agent.status === "running") && !agent.archivedAt);
  if (hasMore || active.length >= settings.maxActiveWorkers) {
    const details = active.map((agent) => `${agent.id} / ${agent.title ?? "无标题"} / ${agent.labels?.["profile-dispatch.profile"] ?? "未知 Profile"} / ${agent.status}`);
    throw new Error(`活跃 Worker 已达上限 ${settings.maxActiveWorkers}（当前 ${active.length}）。${hasMore ? "Agent 列表已截断（hasMore），无法确认完整活跃数量，保守按达到上限拦截。" : ""}请先等待完成或清理后再派发。\n${details.join("\n")}`);
  }
}

export class DispatchConcurrencyGuard {
  private readonly queues = new Map<string, {
    tail: Promise<void>; pending: number; created: Map<string, GuardrailAgent>;
  }>();

  async run<T>(
    parentId: string,
    operation: (created: Map<string, GuardrailAgent>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let queue = this.queues.get(parentId);
    if (!queue) {
      queue = { tail: Promise.resolve(), pending: 0, created: new Map() };
      this.queues.set(parentId, queue);
    }
    const previous = queue.tail;
    let release!: () => void;
    queue.tail = new Promise<void>((resolve) => { release = resolve; });
    queue.pending++;
    if (queue.pending > 1) await previous;
    try {
      if (signal?.aborted) throw new Error("派发已取消。");
      // 本批次成功创建但 SDK 列表尚未反映的 Worker 也占用名额。
      return await operation(queue.created);
    } finally {
      queue.pending--;
      release();
      if (queue.pending === 0) this.queues.delete(parentId);
    }
  }
}

export const dispatchConcurrencyGuard = new DispatchConcurrencyGuard();

export function isReadOnlyProfile(profileId: string, profile: ResolvedProfile): boolean {
  return ["plan", "read-only", "readonly", "read_only"].includes(profile.modeId?.toLowerCase() ?? "")
    || profile.options?.sandbox_mode === "read-only"
    || ["cr-reviewer", "scout", "architect", "deep-research"].includes(profileId)
    || profileId.startsWith("advisor-");
}

export function resolveFallbackProfile(
  requestedProfileId: string, requestedProfile: ResolvedProfile, settings: DispatchSettings, daemonConfig: ProfileConfig,
): { profileId: string; profile: ResolvedProfile } {
  const profileId = settings.fallbackProfiles[requestedProfileId];
  if (!profileId) throw new Error(`未配置 ${requestedProfileId} 的 fallbackProfiles。`);
  if (profileId === requestedProfileId || profileId === "custom") throw new Error("降级 Profile 必须是不同的具名 Profile，仅允许单跳降级。");
  const profile = resolveProfile({ profileId, title: "降级", initialPrompt: "降级" }, daemonConfig);
  if (isReadOnlyProfile(requestedProfileId, requestedProfile) !== isReadOnlyProfile(profileId, profile)) {
    throw new Error(`降级 Profile ${profileId} 与 ${requestedProfileId} 权限性质不同，禁止只读与可写之间切换。`);
  }
  return { profileId, profile };
}

export function assertWorkspaceIsolation(
  input: DispatchInput,
  profile: ResolvedProfile,
  workspace: Pick<PaseoWorkspace, "workspaceKind"> | null,
  settings: DispatchSettings,
): void {
  if (!settings.blockWritableMainCheckout || input.allowMainCheckout || isReadOnlyProfile(input.profileId, profile)) return;
  if (!workspace) {
    throw new Error("无法确认目标工作区类型；请确认 workspaceId 有效或先创建隔离 worktree，或用户明确要求直接修改时传 allowMainCheckout: true。");
  }
  if (["checkout", "local_checkout"].includes(workspace.workspaceKind)) {
    throw new Error('禁止在主 checkout 派发可写 Profile；请先用 create_workspace({ isolation: "worktree", mode: "branch-off", branchName: "feature/<描述>" }) 创建隔离 worktree，再传 workspaceId。用户明确要求直接在当前目录修改时，可传 allowMainCheckout: true。');
  }
}

export function detectModelFamily(provider: string, model?: string | null): string | null {
  const value = model?.trim().toLowerCase() ?? "";
  if (!value || value === "default") {
    if (provider.toLowerCase() === "codex") return "gpt";
    if (provider.toLowerCase() === "dsh") return "deepseek";
    return null;
  }
  const families = modelSelections(value).map((selection) => {
    const matches = [
      ["gpt", /gpt|(?:^|[^a-z0-9])o[134](?=$|[^a-z0-9])/],
      ["deepseek", /deepseek/], ["glm", /glm/], ["kimi", /kimi|moonshot/],
      ["gemini", /gemini/], ["claude", /claude/], ["minimax", /minimax/],
      ["longcat", /longcat/], ["qwen", /qwen/], ["grok", /grok/],
    ] as const;
    const detected = matches.filter(([, pattern]) => pattern.test(selection.toLowerCase())).map(([family]) => family);
    return detected.length === 1 ? detected[0] : null;
  });
  // DSH 数组可包含未知通道；只要已识别家族唯一就采用，冲突时不猜测。
  const recognized = [...new Set(families.filter((family) => family !== null))];
  return recognized.length === 1 ? recognized[0] : null;
}

export function needsCrossFamilyReview(input: DispatchInput, settings: DispatchSettings): boolean {
  return settings.enforceCrossFamilyReview && !input.allowSameModelFamily
    && (input.profileId === "cr-reviewer" || input.profileId.startsWith("advisor-") || input.reviewingAgentId !== undefined);
}

export function selectReviewedWorker(
  agents: GuardrailAgent[], parentId: string, workspaceId: string, daemonConfig: ProfileConfig,
): GuardrailAgent | undefined {
  return agents.filter((agent) => {
    const profileId = agent.labels?.["profile-dispatch.profile"];
    if (agent.archivedAt || agent.id === parentId || agent.workspaceId !== workspaceId || !profileId || profileId === "verifier") return false;
    const configured = daemonConfig.agentProfiles?.some((profile) => profile.id === profileId)
      ? resolveProfile({ profileId, title: "审查目标", initialPrompt: "审查目标" }, daemonConfig) : undefined;
    return !(configured && isReadOnlyProfile(profileId, configured)) && !isReadOnlyProfile(profileId, {
      provider: agent.provider, modeId: agent.currentModeId ?? undefined, options: agent.options,
    });
  }).sort((a, b) => {
    const timestamp = (agent: GuardrailAgent) => Date.parse(agent.updatedAt || agent.createdAt || "") || 0;
    return timestamp(b) - timestamp(a);
  })[0];
}

export function assertCrossModelFamily(
  input: DispatchInput, profile: ResolvedProfile, worker: GuardrailAgent | undefined,
  daemonConfig: ProfileConfig, settings: DispatchSettings, forceReview = false,
): void {
  if ((!needsCrossFamilyReview(input, settings) && !forceReview) || !worker) return;
  const reviewerFamily = detectModelFamily(profile.provider, profile.model);
  const workerFamily = detectModelFamily(worker.provider, worker.model);
  if (!reviewerFamily || !workerFamily || reviewerFamily !== workerFamily) return;
  const candidates = (daemonConfig.agentProfiles ?? []).filter((candidate) => candidate.id === "cr-reviewer" || candidate.id.startsWith("advisor-"))
    .flatMap((candidate) => {
      const resolved = resolveProfile({ profileId: candidate.id, title: "候选审查", initialPrompt: "候选审查" }, daemonConfig);
      const family = detectModelFamily(resolved.provider, resolved.model);
      return family && family !== workerFamily ? [`${candidate.id}（${candidate.name}，${family}；${candidate.notes?.slice(0, 160) ?? "无 notes"}）`] : [];
    });
  throw new Error(`审查 Profile ${input.profileId} 与编码 Worker ${worker.id}（Profile ${worker.labels?.["profile-dispatch.profile"] ?? "未知"}）同属 ${workerFamily} 模型家族。${candidates.length ? `推荐不同家族 Profile：${candidates.join("；")}。` : "当前没有已识别的不同家族审查/顾问 Profile。"}确需同源审查时可传 allowSameModelFamily: true。`);
}

interface CircuitState {
  consecutiveFailures: number;
  lastFailureAt: number;
  lastError: string;
}

function fallbackAdvice(profileId: string, settings: DispatchSettings, daemonConfig: ProfileConfig): string {
  const fallbackId = settings.fallbackProfiles[profileId];
  if (!fallbackId) return "";
  const fallback = daemonConfig.agentProfiles?.find((profile) => profile.id === fallbackId);
  return `建议切换到降级 Profile ${fallbackId}${fallback ? `（${fallback.name}；${fallback.notes?.slice(0, 160) ?? "无 notes"}）` : "（当前 daemon 未配置）"}。`;
}

export class DispatchCircuitBreaker {
  private readonly states = new Map<string, CircuitState>();

  constructor(private readonly now: () => number = Date.now) {}

  reset(key: string): void {
    this.states.delete(key);
  }

  assertAllowed(key: string, profileId: string, settings: DispatchSettings, daemonConfig: ProfileConfig): void {
    const state = this.states.get(key);
    if (!settings.circuitBreakerThreshold || !state || state.consecutiveFailures < settings.circuitBreakerThreshold) return;
    const remainingMs = settings.circuitBreakerCooldownMs - (this.now() - state.lastFailureAt);
    if (remainingMs <= 0) {
      this.reset(key);
      return;
    }
    throw new Error(`Profile ${profileId} 连续创建失败 ${state.consecutiveFailures} 次，已熔断；剩余冷却 ${Math.ceil(remainingMs / 1000)} 秒。最近报错：${state.lastError}。${fallbackAdvice(profileId, settings, daemonConfig)}排查后可传 resetCircuitBreaker: true。`);
  }

  recordFailure(key: string, error: unknown, profileId: string, settings: DispatchSettings, daemonConfig: ProfileConfig): string {
    const lastError = error instanceof Error ? error.message : String(error);
    const consecutiveFailures = (this.states.get(key)?.consecutiveFailures ?? 0) + 1;
    this.states.set(key, { consecutiveFailures, lastFailureAt: this.now(), lastError });
    return `${lastError}\n当前连续创建失败 ${consecutiveFailures} 次。${fallbackAdvice(profileId, settings, daemonConfig)}排查后可传 resetCircuitBreaker: true。`;
  }
}

// 所有顶层会话工具共享进程内状态，按 workspace/cwd 与 Profile 隔离。
export const dispatchCircuitBreaker = new DispatchCircuitBreaker();
