import type { PluginServerContribution } from "@getpaseo/plugin/server";
import { createProfileDispatchTool } from "./server/dispatch";
import { createWorkspaceCheckpointTool } from "./server/checkpoint";
import { createManagePlanTool, openBlockingFeedback, PlanStore } from "./server/plan";
import { isWorker, prepareAgentOpen } from "./server/opening";
import { dispatchSettings, readDispatchSettings, readOpenSettings } from "./server/settings";
import { createManageLessonsTool, LessonStore } from "./server/lessons";
import { createProfileUsageStatsTool, ProfileUsageStore } from "./server/usage";

export function createPluginContribution(options?: { plans?: PlanStore; lessons?: LessonStore; usage?: ProfileUsageStore }): PluginServerContribution {
  return (server) => {
    const plans = options?.plans ?? new PlanStore();
    const lessons = options?.lessons ?? new LessonStore();
    const usage = options?.usage ?? new ProfileUsageStore();
    const settings = server.registerSettings(dispatchSettings);
    const readSettings = () => readDispatchSettings(settings);
    const tools = [createProfileDispatchTool(readSettings, undefined, undefined, plans, lessons, usage),
      createManagePlanTool(plans), createWorkspaceCheckpointTool(), createManageLessonsTool(lessons), createProfileUsageStatsTool(usage)];
    const stopOpen = server.addHook("agent.open.before", async ({ request }) => {
      if (request.background) return;
      if (isWorker(request)) return;
      return prepareAgentOpen(request, await readOpenSettings(readSettings), tools);
    });
    const stopArchiveBefore = server.addHook("workspace.archive.before", async ({ workspace }) => {
      try {
        const plan = await plans.read(workspace.id);
        if (!plan) return { warnings: [] };
        const incomplete = plan.tasks.filter((task) => task.status !== "done").map((task) => task.id);
        const blocking = openBlockingFeedback(plan).map((feedback) => feedback.id);
        return { warnings: incomplete.length || blocking.length ? [{ code: "plan-incomplete",
          message: `任务图尚未闭环：未完成任务 ${incomplete.join(", ") || "无"}；open blocker/major 反馈 ${blocking.join(", ") || "无"}。` }] : [] };
      } catch (error) {
        return { warnings: [{ code: "plan-unreadable", message: `无法读取 workspace ${workspace.id} 的任务图，无法确认是否闭环：${error instanceof Error ? error.message : String(error)}。请检查 Plan 文件后再归档。` }] };
      }
    });
    const stopArchiveAfter = server.addHook("workspace.archive.after", async ({ workspace }) => {
      await plans.clear(workspace.id);
    });
    return () => {
      stopOpen();
      stopArchiveBefore();
      stopArchiveAfter();
    };
  };
}

export const contribute: PluginServerContribution = createPluginContribution();
export default contribute;
