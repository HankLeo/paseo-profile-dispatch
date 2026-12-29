import type { PaseoAgentCreateOptions } from "@getpaseo/client";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { buildLaunch, dispatchInputSchema, resolveProfile } from "./profiles";

export function createProfileDispatchTool() {
  return defineAgentTool({
    name: "create_agent_from_profile",
    title: "按 Profile 派发子 Agent",
    description: "按 daemon 最新 agentProfiles 派发 Worker，保留 Profile 的权限、模型、思考、系统提示与 options 配置。先用 list_profiles 阅读 notes 选人；具名 Profile 禁止 custom 覆盖；仅在现有 Profile 无法满足需求时使用 custom 并提供原因。本工具仅负责创建，不注册自动回调；创建后如需接收完成、异常、权限或关闭通知，请立即调用 Paseo 原生 subscribe_agent({ agentId }) 建立持久化订阅（若返回 targetStatus 为 idle 说明首轮已完成，直接调 get_agent_activity 读取结果），再结束当前回合等待通知，不要轮询。",
    input: dispatchInputSchema,
    async execute(input, context) {
      try {
        const detached = input.detached ?? false;
        const { config: daemonConfig } = await context.paseo.config.get();
        const profile = resolveProfile(input, daemonConfig);
        const targetWorkspaceId = input.workspaceId ?? context.agent.workspaceId;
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
          subscribed: false,
        };
        return {
          structuredContent: result,
          text: `${JSON.stringify(result, null, 2)}\n派发已完成（未自动订阅）。如需接收完成、异常、权限或关闭通知，请立即调用 Paseo 原生 subscribe_agent({ agentId: ${JSON.stringify(child.id)} }) 建立持久化订阅（若返回 targetStatus 为 idle 说明首轮已完成，直接调 get_agent_activity 读取结果），再结束当前回合等待通知，不要轮询。`,
        };
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
