import type { PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import type { DispatchSettings } from "./settings";

export const dispatchInputSchema = z.strictObject({
  profileId: z.string().min(1),
  title: z.string().min(1).max(60),
  initialPrompt: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  detached: z.boolean().optional().describe(
    "默认 false。设 true 时不绑定父级且不注册插件回调（插件回调为 queue 投递、非 durable subscription）；detached: true 时不可传 subscribe: true。",
  ),
  subscribe: z.boolean().optional().describe(
    "默认 true（未 detached 时生效）：注册插件回调，以 queue 投递给父 Agent，非 durable subscription；需要 durable 通知请改用 subscribe_agent。detached: true 时不可传 subscribe: true。",
  ),
  labels: z.record(z.string(), z.string()).optional(),
  customReason: z.string().min(1).optional(),
  customProvider: z.string().min(1).optional(),
  customModeId: z.string().optional(),
  customThinkingOptionId: z.string().optional(),
  customSystemPrompt: z.string().optional(),
  customOptions: z.record(z.string(), z.unknown()).optional(),
  allowBlockedQuotaPrefix: z.boolean().optional(),
});

export type DispatchInput = z.output<typeof dispatchInputSchema>;
export type DaemonConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];
export type Profile = NonNullable<DaemonConfig["agentProfiles"]>[number];
type ProviderDefinition = { extends?: unknown };
type ProfileConfig = Pick<DaemonConfig, "agentProfiles" | "providers"> & {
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

export function assertQuotaAllowed(
  input: DispatchInput,
  profile: ResolvedProfile,
  settings: DispatchSettings,
): void {
  if (input.profileId !== "custom" || input.allowBlockedQuotaPrefix === true) return;
  const selections = [input.customProvider?.trim() ?? "", `${profile.provider}/${profile.model ?? ""}`, profile.model ?? ""];
  if (profile.model?.trim().startsWith("[")) {
    try {
      const parts: unknown = JSON.parse(profile.model);
      if (Array.isArray(parts)) selections.push(...parts.filter((part): part is string => typeof part === "string"));
    } catch {
      // 非法 JSON 仍检查原始字符串，避免跳过额度限制。
    }
  }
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

export function resolveProfile(
  input: DispatchInput,
  daemonConfig: ProfileConfig,
  settings: DispatchSettings,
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
  const profile: ResolvedProfile = {
    ...parseProvider(input.customProvider),
    modeId: input.customModeId,
    thinkingOptionId: input.customThinkingOptionId,
    systemPrompt: input.customSystemPrompt,
    options: input.customOptions,
  };
  assertQuotaAllowed(input, profile, settings);
  return profile;
}

export function isAcpProvider(provider: string, daemonConfig: ProfileConfig): boolean {
  // config.get() 在 0.22.4 将 agents.providers 展平为 providers。
  const seen = new Set<string>();
  let current = provider;
  while (!seen.has(current)) {
    if (["acp", "magent", "dsh"].includes(current)) return true;
    seen.add(current);
    const parent = daemonConfig.agents?.providers?.[current]?.extends
      ?? daemonConfig.providers?.[current]?.extends;
    if (typeof parent !== "string" || !parent.trim()) return false;
    current = parent.trim();
  }
  return false;
}

export function buildLaunch(profileId: string, profile: ResolvedProfile, initialPrompt: string, daemonConfig: ProfileConfig) {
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
