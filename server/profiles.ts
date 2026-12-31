import type { PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import { z } from "zod";

export const dispatchInputSchema = z.strictObject({
  profileId: z.string().min(1),
  title: z.string().min(1).max(60),
  initialPrompt: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  planTaskId: z.string().trim().min(1).optional().describe("目标 Plan 中 ready/failed 且依赖全部 done 的任务 ID。"),
  skipPlan: z.boolean().optional().describe("显式跳过 Plan 关联与多 Worker 任务图检查，记录审计留痕。"),
  detached: z.boolean().optional().describe(
    "默认 false（绑定父级为子 Agent）；设 true 创建独立 Agent，无父级绑定与归档级联。",
  ),
  labels: z.record(z.string(), z.string()).optional(),
  customReason: z.string().min(1).optional(),
  customProvider: z.string().min(1).optional(),
  customModeId: z.string().optional(),
  customThinkingOptionId: z.string().optional(),
  customSystemPrompt: z.string().optional(),
  customOptions: z.record(z.string(), z.unknown()).optional(),
  allowBlockedQuotaPrefix: z.boolean().optional().describe(
    "仅 custom 可传；用户明确授权受限额度后设 true，并在 customReason 中说明。",
  ),
  allowMainCheckout: z.boolean().optional().describe(
    "用户明确要求直接修改当前 Git 主 checkout 时设 true。",
  ),
  reviewingAgentId: z.string().min(1).optional(),
  allowSameModelFamily: z.boolean().optional().describe(
    "确需同模型家族审查时设 true，跳过跨家族校验。",
  ),
  resetCircuitBreaker: z.boolean().optional().describe(
    "排查创建失败后设 true，重置当前 workspace/cwd 与 Profile 的熔断状态。",
  ),
  autoFallback: z.boolean().optional().describe("创建失败或已熔断时仅单跳切换同权降级 Profile；默认跟随 host enableAutoFallback，false 显式关闭。"),
});

export type DispatchInput = z.output<typeof dispatchInputSchema>;
export type DaemonConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
export type Profile = NonNullable<DaemonConfig["agentProfiles"]>[number];
type ProviderDefinition = { extends?: unknown };
export type ProfileConfig = Pick<DaemonConfig, "agentProfiles" | "providers"> & {
  agents?: { providers?: Record<string, ProviderDefinition> };
};

export interface ResolvedProfile {
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  options?: Record<string, unknown>;
}

export function parseProvider(selection: string): { provider: string; model?: string } {
  const separator = selection.indexOf("/");
  const provider = (separator < 0 ? selection : selection.slice(0, separator)).trim();
  const model = separator < 0 ? undefined : selection.slice(separator + 1).trim();
  if (!provider || model === "") throw new Error("provider 必须为 provider/model 或非空的纯 provider。");
  return { provider, model };
}

export function formatProfiles(profiles: Profile[]): string {
  if (profiles.length === 0) return "当前没有可用 Profile。";
  return "当前可用 Profile：\n" + profiles.map((profile) => JSON.stringify({
    id: profile.id,
    name: profile.name,
    provider: profile.model ? `${profile.provider}/${profile.model}` : profile.provider,
    modeId: profile.modeId ?? null,
    notes: profile.notes ?? "",
  })).join("\n");
}

export function resolveProfile(
  input: DispatchInput,
  daemonConfig: ProfileConfig,
): ResolvedProfile {
  const reservedLabels = Object.keys(input.labels ?? {}).filter((key) => key.startsWith("paseo."));
  if (reservedLabels.length) throw new Error(`禁止覆盖 paseo.* 系统标签：${reservedLabels.join(", ")}`);
  if (input.profileId !== "custom") {
    const customFields = Object.keys(input).filter((key) => key.startsWith("custom") || key === "allowBlockedQuotaPrefix");
    if (customFields.length) throw new Error(`具名 Profile 禁止混用 custom 覆盖参数：${customFields.join(", ")}`);
    const profiles = daemonConfig.agentProfiles ?? [];
    const profile = profiles.find((profile) => profile.id === input.profileId);
    if (!profile) throw new Error(`找不到 Profile ${JSON.stringify(input.profileId)}。\n${formatProfiles(profiles)}`);
    return {
      ...parseProvider(profile.provider),
      ...(profile.model !== undefined ? { model: profile.model } : {}),
      modeId: profile.modeId,
      thinkingOptionId: profile.thinkingOptionId,
      systemPrompt: profile.systemPrompt,
      options: profile.featureValues ? { ...profile.featureValues, ...profile.options } : profile.options,
    };
  }
  if (!input.customReason?.trim() || !input.customProvider?.trim()) {
    throw new Error("custom 逃生舱必须提供非空 customReason 和 customProvider。");
  }
  return {
    ...parseProvider(input.customProvider),
    modeId: input.customModeId,
    thinkingOptionId: input.customThinkingOptionId,
    systemPrompt: input.customSystemPrompt,
    options: input.customOptions,
  };
}

export function providerInheritanceChain(provider: string, daemonConfig: ProfileConfig): string[] {
  // config.get() 在 0.22.4 将 agents.providers 展平为 providers。
  const seen = new Set<string>();
  let current = provider;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = daemonConfig.agents?.providers?.[current]?.extends
      ?? daemonConfig.providers?.[current]?.extends;
    if (typeof parent !== "string" || !parent.trim()) break;
    current = parent.trim();
  }
  return [...seen];
}

export function isAcpProvider(provider: string, daemonConfig: ProfileConfig): boolean {
  return providerInheritanceChain(provider, daemonConfig).some((ancestor) => ["acp", "magent", "dsh"].includes(ancestor));
}

export function buildLaunch(profileId: string, profile: ResolvedProfile, initialPrompt: string, daemonConfig: ProfileConfig, lessonsPrompt = "") {
  if (lessonsPrompt) profile = { ...profile, systemPrompt: [profile.systemPrompt, lessonsPrompt].filter(Boolean).join("\n\n") };
  const acpSystemPromptInjected = isAcpProvider(profile.provider, daemonConfig) && Boolean(profile.systemPrompt?.trim());
  const escapedId = profileId.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const prompt = acpSystemPromptInjected
    ? `<profile-system-prompt profile="${escapedId}">\n${profile.systemPrompt!.trim()}\n</profile-system-prompt>\n\n${initialPrompt}`
    : initialPrompt;
  const config: PaseoAgentConfig = {
    // SDK 要求 provider/model；daemon 将 default 还原为未指定模型。
    provider: `${profile.provider}/${profile.model || "default"}`,
    ...(profile.modeId !== undefined ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId !== undefined ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(profile.systemPrompt !== undefined ? { systemPrompt: profile.systemPrompt } : {}),
    ...(profile.options !== undefined ? { options: z.record(z.string(), z.json()).parse(profile.options) } : {}),
  };
  return { config, prompt, acpSystemPromptInjected };
}
