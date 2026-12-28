import type { PaseoAgentCreateOptions } from "@getpaseo/client";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { CALLBACK_DELIVERY } from "./notifications";
import { assertQuotaAllowed, buildLaunch, dispatchInputSchema, resolveProfile } from "./profiles";
import type { DispatchSettings } from "./settings";

export function createProfileDispatchTool(readSettings: () => Promise<DispatchSettings>) {
  return defineAgentTool({
    name: "create_agent_from_profile",
    title: "按 Profile 派发子 Agent",
    description: "按 daemon 最新 agentProfiles 派发 Worker，保留 Profile 的权限、模型、思考与系统提示配置。先用 list_profiles 阅读 notes 选人；具名 Profile 禁止 custom 覆盖。仅在现有 Profile 无法满足需求时使用 custom，并提供原因；受限额度须用户明确授权。默认绑定父级并注册插件回调（queue 投递，非 durable subscription；list_agent_subscriptions 可为 0，send_agent_prompt 返回的 subscribed 可为 false）。回调注册后请结束当前回合等待回调，不要轮询。收到回调后直接消费；若同时收到 Paseo 内置子 Agent 通知，按 agentId+turnId/requestId 视为重复事件忽略，不要重复处理或例行补查。subscribe: false 或 detached: true 时不注册插件回调；如需 durable 通知请调用 subscribe_agent，并避免与插件回调双通道重复通知。detached: true 禁止同时传 subscribe: true。",
    input: dispatchInputSchema,
    async execute(input, context) {
      try {
        const detached = input.detached ?? false;
        if (detached && input.subscribe === true) {
          return {
            isError: true,
            text: "detached 子 Agent 无父级绑定，无法注册插件回调；若需插件回调请设 detached: false。若需 durable 订阅通知，可先以 detached: true 创建后再调用 subscribe_agent。",
          };
        }
        const callbackRegistered = !detached && (input.subscribe ?? true);
        const { config: daemonConfig } = await context.paseo.config.get();
        const settings = await readSettings();
        const profile = resolveProfile(input, daemonConfig, settings);
        const targetWorkspaceId = input.workspaceId ?? context.agent.workspaceId;
        if (input.profileId === "custom" && (!profile.model || profile.model === "default")) {
          const workspace = targetWorkspaceId
            ? await context.paseo.workspaces.ref(targetWorkspaceId).refresh()
            : null;
          if (targetWorkspaceId && !workspace) throw new Error(`找不到 workspace ${targetWorkspaceId}。`);
          const cwd = workspace?.workspaceDirectory ?? context.agent.cwd;
          const catalog = await context.paseo.providers.listModels(profile.provider, { cwd });
          if (catalog.error) throw new Error(`无法检查 custom 默认模型：${catalog.error}`);
          const models = catalog.models ?? [];
          const defaultModel = (models.find((model) => model.isDefault) ?? models[0])?.id;
          if (defaultModel) {
            profile.model = defaultModel;
            assertQuotaAllowed(input, profile, settings);
          } else if (settings.blockedModelPrefixes.length && input.allowBlockedQuotaPrefix !== true) {
            throw new Error("无法确认 custom 默认模型的额度前缀，请显式提供 customProvider: provider/model。");
          }
        }
        const { config, prompt, acpSystemPromptInjected } = buildLaunch(input.profileId, profile, input.initialPrompt, daemonConfig);
        const options: Omit<PaseoAgentCreateOptions, "cwd"> = {
          config,
          title: input.title,
          prompt,
          ...(!detached ? { parent: context.agent.id } : {}),
          metadata: {
            profileDispatch: {
              version: 1,
              profileId: input.profileId,
              notifyParentId: callbackRegistered ? context.agent.id : null,
              detached,
              createdAt: new Date().toISOString(),
              ...(input.profileId === "custom" ? { customReason: input.customReason! } : {}),
            },
          },
          labels: { ...input.labels, "profile-dispatch.profile": input.profileId },
        };
        const child = targetWorkspaceId
          ? await context.paseo.workspaces.ref(targetWorkspaceId).agents.create(options)
          : await context.paseo.agents.create({ cwd: context.agent.cwd, ...options });
        const result = {
          agentId: child.id,
          workspaceId: child.workspaceId ?? targetWorkspaceId,
          profileId: input.profileId,
          provider: profile.provider,
          model: profile.model ?? null,
          modeId: profile.modeId ?? null,
          thinkingOptionId: profile.thinkingOptionId ?? null,
          acpSystemPromptInjected,
          detached,
          callbackRegistered,
          callbackDelivery: callbackRegistered ? CALLBACK_DELIVERY : null,
          subscribed: callbackRegistered,
        };
        return {
          structuredContent: result,
          text: `${JSON.stringify(result, null, 2)}\n派发已完成。${callbackRegistered
            ? `已注册插件回调（${CALLBACK_DELIVERY} 投递，非 durable subscription；不会出现在 list_agent_subscriptions 中，send_agent_prompt 也可能返回 subscribed: false）。请结束当前回合等待回调，不要轮询。收到回调后直接消费；若同时收到 Paseo 内置子 Agent 通知，按 agentId+turnId/requestId 视为重复事件忽略，正常完整结果无需再查。`
            : "未注册插件回调；如需 durable 通知请调用 subscribe_agent，并避免与插件回调双通道重复通知，不要轮询。"}`,
        };
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
