import { defineSettings } from "@getpaseo/plugin";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { z } from "zod";

export const dispatchSettingsSchema = z.object({
  disableTopLevelMagentSubagents: z.boolean().default(false),
  blockedModelPrefixes: z.array(z.string().trim().min(1).refine((prefix) => /[^/\s]/.test(prefix),
    "额度前缀不能只包含 /")).default(["restricted-vendor/", "quota-proxy/"]),
  maxActiveWorkers: z.number().int().min(0).default(4),
  blockWritableMainCheckout: z.boolean().default(true),
  enforceCrossFamilyReview: z.boolean().default(true),
  requirePlanForMultiWorker: z.boolean().default(true),
  injectLessons: z.boolean().default(true),
  enableAutoFallback: z.boolean().default(true),
  circuitBreakerThreshold: z.number().int().min(0).default(3),
  circuitBreakerCooldownMs: z.number().int().min(1000).default(10 * 60 * 1000),
  fallbackProfiles: z.record(z.string(), z.string()).default({ "deep-coder": "fast-coder" }),
});

export type DispatchSettings = z.output<typeof dispatchSettingsSchema>;

export const dispatchSettings = defineSettings({
  id: "dispatch",
  scope: "host",
  version: 1,
  schema: dispatchSettingsSchema,
});

export async function readDispatchSettings(
  settings: PluginSettings<typeof dispatchSettingsSchema>,
): Promise<DispatchSettings> {
  try {
    const state = await settings.read();
    if (state.status === "ready") return state.values;
    console.error("[paseo-profile-dispatch] 设置无效，使用默认值", state.error);
  } catch (error) {
    console.error("[paseo-profile-dispatch] 设置读取失败，使用默认值", error);
  }
  return dispatchSettingsSchema.parse({});
}

export async function readOpenSettings(
  readSettings: () => Promise<DispatchSettings>,
  timeoutMs = 2000,
): Promise<DispatchSettings> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readSettings(),
      new Promise<DispatchSettings>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[paseo-profile-dispatch] 会话设置读取超过 ${timeoutMs} 毫秒，使用默认值`);
          resolve(dispatchSettingsSchema.parse({}));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn("[paseo-profile-dispatch] 会话设置读取失败，使用默认值", error);
    return dispatchSettingsSchema.parse({});
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
