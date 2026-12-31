import type { PaseoAgentCreateOptions, PaseoAgentHandle } from "@getpaseo/client";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { buildLaunch, dispatchInputSchema, resolveProfile } from "./profiles";
import {
  assertConcurrencyLimit, assertCrossModelFamily, assertQuotaAllowed, assertWorkspaceIsolation,
  dispatchCircuitBreaker, dispatchConcurrencyGuard, isReadOnlyProfile, needsCrossFamilyReview, selectReviewedWorker,
  type DispatchCircuitBreaker, type DispatchConcurrencyGuard, type GuardrailAgent,
} from "./guardrails";
import { dispatchSettingsSchema, readOpenSettings, type DispatchSettings } from "./settings";
import { assertPlanDispatch, PlanStore } from "./plan";

export function createProfileDispatchTool(
  readSettings: () => Promise<DispatchSettings> = async () => dispatchSettingsSchema.parse({}),
  circuitBreaker: DispatchCircuitBreaker = dispatchCircuitBreaker,
  concurrencyGuard: DispatchConcurrencyGuard = dispatchConcurrencyGuard,
  plans: PlanStore = new PlanStore(),
) {
  return defineAgentTool({
    name: "create_agent_from_profile",
    title: "按 Profile 派发子 Agent",
    description: "按 daemon 最新 agentProfiles 派发 Worker，保留权限、模型、思考、系统提示与 options。先用 list_profiles 阅读 notes 选人；具名 Profile 禁止 custom* 和 allowBlockedQuotaPrefix 覆盖。先检查 custom 稀缺额度（含 provider 祖先）与创建失败熔断，再检查活跃 Worker 上限（含 detached、串行派发、截断列表保守拦截）、主 checkout 可写隔离和审查跨模型家族。custom 需 customReason/customProvider；用户明确授权稀缺额度后才可传 allowBlockedQuotaPrefix: true 并在 customReason 说明；用户要求直接修改主 checkout 时传 allowMainCheckout: true。审查可用 reviewingAgentId 精确指定编码 Worker，确需同源时传 allowSameModelFamily: true；排查失败后可传 resetCircuitBreaker: true 或按提示切换降级 Profile。目标 workspace 已有 Plan 时必须传 ready/failed 且依赖全部 done 的 planTaskId；成功创建后自动 running、attempt+1 并记录 agentId/ownerProfile，回写失败只告警。同 workspace 已有未归档可写编码 Worker 时再次派发前默认要求 manage_plan init；单兵首个 Worker 和没有编码 Worker 的纯只读 scout/advisor 扇出放行。可显式 skipPlan: true 跳过；skipPlan: true 与 planTaskId 禁止同时传入，无 Plan 时也不能传 planTaskId。启用的逃生开关与 planTaskId 记录在 metadata 中。本工具仅负责创建，不注册自动回调；创建后需通知时立即调用原生 subscribe_agent({ agentId }) 建立持久化订阅（targetStatus 为 idle 时直接调 get_agent_activity 读取结果），再结束当前回合等待通知，不要轮询。",
    input: dispatchInputSchema,
    async execute(input, context) {
      try {
        input = dispatchInputSchema.parse(input);
        if (input.skipPlan && input.planTaskId) throw new Error("skipPlan: true 与 planTaskId 不能同时传入；请选择跳过 Plan 或关联任务。");
        return await concurrencyGuard.run(context.agent.id, async (created) => {
          const detached = input.detached ?? false;
          const targetWorkspaceId = input.workspaceId ?? context.agent.workspaceId;
          const circuitKey = `${targetWorkspaceId ?? context.agent.cwd}::${input.profileId}`;
          if (input.resetCircuitBreaker === true) circuitBreaker.reset(circuitKey);
          const settings = await readOpenSettings(readSettings);
          const dispatch = async () => {
            if (context.signal?.aborted) throw new Error("派发已取消。");
            const { config: daemonConfig } = await context.paseo.config.get();
            const profile = resolveProfile(input, daemonConfig);
            assertQuotaAllowed(input, profile, settings, daemonConfig);
            circuitBreaker.assertAllowed(circuitKey, input.profileId, settings, daemonConfig);
            if (settings.maxActiveWorkers > 0) {
              const active = await context.paseo.agents.list({ filter: {
                statuses: ["initializing", "running"], includeArchived: false,
              } });
              assertConcurrencyLimit([...created.values(), ...active.entries.map((entry) => entry.agent)],
                context.agent.id, settings, active.pageInfo?.hasMore);
            }
            if (settings.blockWritableMainCheckout && !input.allowMainCheckout
              && !isReadOnlyProfile(input.profileId, profile) && targetWorkspaceId) {
              const workspace = await context.paseo.workspaces.ref(targetWorkspaceId).refresh();
              assertWorkspaceIsolation(input, profile, workspace, settings);
            }
            if (needsCrossFamilyReview(input, settings)) {
              let worker: GuardrailAgent | undefined;
              if (input.reviewingAgentId !== undefined) {
                try {
                  const refreshed = await context.paseo.agents.ref(input.reviewingAgentId).refresh();
                  if (!refreshed) throw new Error("Agent 不存在");
                  worker = refreshed.agent;
                } catch (error) {
                  throw new Error(`找不到或无法读取被审查的编码 Worker ${input.reviewingAgentId}：${error instanceof Error ? error.message : String(error)}`);
                }
              } else if (targetWorkspaceId) {
                const workers = await context.paseo.agents.list({ filter: { workspaceId: targetWorkspaceId, includeArchived: false } });
                worker = selectReviewedWorker(workers.entries.map((entry) => entry.agent), context.agent.id, targetWorkspaceId, daemonConfig);
              }
              assertCrossModelFamily(input, profile, worker, daemonConfig, settings);
            }
            const { config, prompt, acpSystemPromptInjected } = buildLaunch(input.profileId, profile, input.initialPrompt, daemonConfig);
            const plan = targetWorkspaceId && !input.skipPlan ? await plans.read(targetWorkspaceId) : null;
            if (!plan && input.planTaskId) throw new Error("目标 workspace 尚无 Plan，不能传 planTaskId；请先调用 manage_plan init。");
            if (plan) assertPlanDispatch(plan, input.planTaskId);
            else if (targetWorkspaceId && settings.requirePlanForMultiWorker && !input.skipPlan) {
              const workers = await context.paseo.agents.list({ filter: { workspaceId: targetWorkspaceId, includeArchived: false } });
              const worker = selectReviewedWorker([...created.values(), ...workers.entries.map((entry) => entry.agent)],
                context.agent.id, targetWorkspaceId, daemonConfig);
              if (worker) throw new Error(`目标 workspace 已有未归档可写编码 Worker ${worker.id}，再次派发前必须调用 manage_plan({ action: "init", workspaceId: "${targetWorkspaceId}", ... }) 建立任务图，或显式传 skipPlan: true。`);
            }
            const overrides = Object.fromEntries(["allowBlockedQuotaPrefix", "allowMainCheckout", "allowSameModelFamily", "resetCircuitBreaker", "skipPlan"]
              .filter((key) => input[key as keyof typeof input] === true).map((key) => [key, true]));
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
                  ...(input.planTaskId ? { planTaskId: input.planTaskId } : {}),
                  ...(Object.keys(overrides).length ? { overrides } : {}),
                  ...(input.profileId === "custom" ? { customReason: input.customReason! } : {}),
                },
              },
              labels: { ...input.labels, "profile-dispatch.profile": input.profileId, "profile-dispatch.dispatcher": context.agent.id },
            };
            const workspaceAgents = targetWorkspaceId ? context.paseo.workspaces.ref(targetWorkspaceId).agents : undefined;
            let child: PaseoAgentHandle;
            try {
              child = workspaceAgents
                ? await workspaceAgents.create(options)
                : await context.paseo.agents.create({ cwd: context.agent.cwd, ...options });
            } catch (error) {
              if (context.signal?.aborted) throw error;
              throw new Error(circuitBreaker.recordFailure(circuitKey, error, input.profileId, settings, daemonConfig));
            }
            circuitBreaker.reset(circuitKey);
            created.set(child.id, { id: child.id, provider: profile.provider, title: input.title,
              labels: options.labels, status: child.status ?? "initializing", workspaceId: child.workspaceId ?? targetWorkspaceId ?? undefined,
              currentModeId: profile.modeId, options: profile.options });
            const warnings: string[] = [];
            if (plan && input.planTaskId) {
              const task = plan.tasks.find((task) => task.id === input.planTaskId)!;
              task.status = "running"; task.attempt++; task.agentId = child.id; task.ownerProfile = input.profileId;
              task.updatedAt = new Date().toISOString();
              try { await plans.write(plan); } catch (error) {
                const warning = `Agent ${child.id} 已创建，但 Plan 回写失败：${error instanceof Error ? error.message : String(error)}`;
                console.warn(`[paseo-profile-dispatch] ${warning}`); warnings.push(warning);
              }
            }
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
              ...(input.planTaskId ? { planTaskId: input.planTaskId } : {}),
              ...(warnings.length ? { warnings } : {}),
            };
            return {
              structuredContent: result,
              text: `${JSON.stringify(result, null, 2)}\n派发已完成（未自动订阅）。如需接收完成、异常、权限或关闭通知，请立即调用 Paseo 原生 subscribe_agent({ agentId: ${JSON.stringify(child.id)} }) 建立持久化订阅（若返回 targetStatus 为 idle 说明首轮已完成，直接调 get_agent_activity 读取结果），再结束当前回合等待通知，不要轮询。`,
            };
          };
          return targetWorkspaceId && !input.skipPlan ? plans.withLock(targetWorkspaceId, dispatch) : dispatch();
        }, context.signal);
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
