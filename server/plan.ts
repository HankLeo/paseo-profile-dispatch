import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const nonempty = z.string().trim().min(1);
const kindSchema = z.enum(["impl", "verify", "review"]);
const statusSchema = z.enum(["pending", "ready", "running", "done", "failed"]);
const severitySchema = z.enum(["blocker", "major", "minor"]);
const feedbackStatusSchema = z.enum(["open", "fixed", "verified", "wontfix"]);
const taskInputSchema = z.strictObject({
  id: nonempty, title: nonempty, kind: kindSchema, deps: z.array(nonempty).default([]),
  ownerProfile: nonempty.optional(), maxReviewCycles: z.number().int().min(1).default(3),
});
const taskSchema = taskInputSchema.extend({
  agentId: nonempty.optional(), status: statusSchema, attempt: z.number().int().min(0),
  summary: z.string().optional(), updatedAt: z.string(),
});
const feedbackSchema = z.strictObject({
  id: nonempty, fromTaskId: nonempty, targetTaskId: nonempty, severity: severitySchema,
  location: z.string().optional(), detail: nonempty, status: feedbackStatusSchema,
  resolutionNote: z.string().optional(), createdAt: z.string(), updatedAt: z.string(),
});
const planSchema = z.strictObject({
  version: z.literal(1), workspaceId: nonempty, title: nonempty,
  tasks: z.array(taskSchema), feedback: z.array(feedbackSchema),
  nextFeedbackId: z.number().int().min(1),
});
export type Plan = z.output<typeof planSchema>;
export type PlanTask = Plan["tasks"][number];

export const planInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("init"), workspaceId: nonempty.optional(), title: nonempty,
    tasks: z.array(taskInputSchema).min(1), overwrite: z.boolean().optional() }),
  z.strictObject({ action: z.literal("get"), workspaceId: nonempty.optional() }),
  z.strictObject({ action: z.literal("update_task"), workspaceId: nonempty.optional(), taskId: nonempty,
    status: statusSchema.optional(), summary: z.string().optional(), agentId: nonempty.optional(), ownerProfile: nonempty.optional() }),
  z.strictObject({ action: z.literal("add_feedback"), workspaceId: nonempty.optional(),
    fromTaskId: nonempty, targetTaskId: nonempty, severity: severitySchema, location: z.string().optional(), detail: nonempty }),
  z.strictObject({ action: z.literal("resolve_feedback"), workspaceId: nonempty.optional(),
    feedbackId: nonempty, status: feedbackStatusSchema, note: z.string().optional() }),
  z.strictObject({ action: z.literal("clear"), workspaceId: nonempty.optional() }),
]);

// 可读前缀便于排查；完整 hash 保证规范化后的不同 ID 不会碰撞或穿越目录。
export function safeWorkspaceKey(value: string): string {
  const prefix = value.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "workspace";
  return `${prefix}-${createHash("sha256").update(value).digest("hex")}`;
}

export function defaultPlansDir(): string {
  const configured = process.env.PASEO_HOME || "~/.paseo";
  const home = configured === "~" ? homedir()
    : configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return join(home, "plugin-data", "paseo-profile-dispatch", "plans");
}

const queues = new Map<string, Promise<void>>();
export class PlanStore {
  readonly plansDir: string;
  constructor(plansDir = defaultPlansDir()) { this.plansDir = resolve(plansDir); }

  path(workspaceId: string): string { return join(this.plansDir, `${safeWorkspaceKey(workspaceId)}.json`); }

  async withLock<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const key = this.path(workspaceId);
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    queues.set(key, tail);
    await previous;
    try { return await operation(); } finally {
      release();
      if (queues.get(key) === tail) queues.delete(key);
    }
  }

  async read(workspaceId: string): Promise<Plan | null> {
    try {
      const plan = planSchema.parse(JSON.parse(await readFile(this.path(workspaceId), "utf8")));
      if (plan.workspaceId !== workspaceId) throw new Error("Plan workspaceId 不匹配。");
      return plan;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  // 调用者在 withLock 中写入；rename 保证读者只看到完整版本。
  async write(plan: Plan): Promise<void> {
    await mkdir(this.plansDir, { recursive: true, mode: 0o700 });
    await chmod(this.plansDir, 0o700);
    const temporary = `${this.path(plan.workspaceId)}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(plan, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path(plan.workspaceId));
    } finally { await rm(temporary, { force: true }); }
  }

  async clear(workspaceId: string): Promise<void> {
    await this.withLock(workspaceId, () => rm(this.path(workspaceId), { force: true }));
  }
}

export function openBlockingFeedback(plan: Plan) {
  return plan.feedback.filter((feedback) => feedback.status === "open" && feedback.severity !== "minor");
}

export const planSummaryKey = "profileDispatch.planSummary";

export function planSummary(plan: Plan) {
  const summary = { title: [...plan.title].slice(0, 80).join(""), total: plan.tasks.length,
    done: plan.tasks.filter((task) => task.status === "done").length,
    ready: plan.tasks.filter((task) => task.status === "ready").length,
    running: plan.tasks.filter((task) => task.status === "running").length,
    failed: plan.tasks.filter((task) => task.status === "failed").length,
    openBlocking: openBlockingFeedback(plan).length, updatedAt: new Date().toISOString() };
  // UTF-8 和 JSON 转义也计入预算，中文标题可能需少于 80 字符。
  const title = [...summary.title];
  while (Buffer.byteLength(JSON.stringify(summary)) >= 200 && title.length) {
    title.pop(); summary.title = title.join("");
  }
  return summary;
}

export async function syncPlanSummary(
  context: Pick<AgentToolContext, "paseo">, workspaceId: string, plan: Plan | null,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const write = context.paseo.workspaces.ref(workspaceId).setMetadata({ [planSummaryKey]: plan ? planSummary(plan) : null });
    void Promise.resolve(write).catch(() => {});
    await Promise.race([
      write,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Workspace Plan 摘要同步超时（2s）")), 2_000);
        timer.unref?.();
      }),
    ]);
  } catch (error) { console.warn("[paseo-profile-dispatch] Workspace Plan 摘要同步失败，继续执行", error); } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function planView(plan: Plan) {
  return { ...plan, exists: true, readyTaskIds: plan.tasks.filter((task) => task.status === "ready").map((task) => task.id),
    openBlockingFeedback: openBlockingFeedback(plan), incompleteTaskIds: plan.tasks.filter((task) => task.status !== "done").map((task) => task.id) };
}

function findTask(plan: Plan, taskId: string): PlanTask {
  const task = plan.tasks.find((task) => task.id === taskId);
  if (!task) throw new Error(`Plan 中不存在任务 ${taskId}。`);
  return task;
}

export function assertPlanDispatch(plan: Plan, taskId?: string): PlanTask {
  if (!taskId) throw new Error(`目标 workspace 已有 Plan，必须提供 planTaskId；当前 ready 任务：${planView(plan).readyTaskIds.join(", ") || "无"}。或显式传 skipPlan: true。`);
  const task = findTask(plan, taskId);
  const unmet = task.deps.filter((id) => findTask(plan, id).status !== "done");
  if (unmet.length) throw new Error(`任务 ${taskId} 的依赖尚未 done：${unmet.join(", ")}。`);
  if (task.status !== "ready" && task.status !== "failed") throw new Error(`任务 ${taskId} 状态为 ${task.status}，仅 ready 或 failed 可以派发。`);
  return task;
}

function validateDag(tasks: PlanTask[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error("任务 ID 必须唯一。");
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error(`任务依赖存在 DAG 环：${id}。`);
    if (visited.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error(`依赖指向未定义任务 ${id}。`);
    visiting.add(id);
    for (const dep of task.deps) visit(dep);
    visiting.delete(id);
    visited.add(id);
  }
  for (const task of tasks) visit(task.id);
}

export function createManagePlanTool(store = new PlanStore()) {
  return defineAgentTool({
    name: "manage_plan", title: "管理 workspace 任务图与审查反馈",
    description: "文件型轻量 DAG：init 先确认 workspace 存在，再建立 impl/verify/review 任务（依赖必须存在且无环，overwrite 才可覆盖）；get 查看 ready、未完成任务和未闭环 blocker/major；update_task 完成任务须依赖全部 done 且本任务发出的 open blocker/major 全闭环，再自动解锁下游；add_feedback 触发返工并失效所有已完成/待命的传递下游，提示 maxReviewCycles 上限；resolve_feedback 标记 open/fixed/verified/wontfix（误报结单）（fixed 后发回原审查复审）；clear 幂等清理。workspaceId 默认当前 workspace，必须有效非空。派发用 create_agent_from_profile 的 planTaskId 关联任务，成功后自动 running 并递增 attempt；仍由父 Agent 调用原生 subscribe_agent 接收通知，手工更新任务结果，无自动回调。",
    input: planInputSchema,
    async execute(input, context) {
      try {
        input = planInputSchema.parse(input);
        const workspaceId = nonempty.parse(input.workspaceId ?? context.agent.workspaceId);
        if (input.action === "clear") {
          await store.withLock(workspaceId, async () => {
            await rm(store.path(workspaceId), { force: true });
            await syncPlanSummary(context, workspaceId, null);
          });
          return { structuredContent: { action: "clear", workspaceId }, text: "Plan 已清理。" };
        }
        return await store.withLock(workspaceId, async () => {
          let plan = await store.read(workspaceId);
          const now = new Date().toISOString();
          if (input.action === "get") {
            const result = plan ? planView(plan) : { exists: false };
            return { structuredContent: result, text: JSON.stringify(result, null, 2) };
          }
          if (input.action === "init") {
            if (plan && !input.overwrite) throw new Error("已有未清理 Plan，需 overwrite: true 才可覆盖。");
            const tasks: PlanTask[] = input.tasks.map((task) => ({ ...task,
              status: task.deps.length ? "pending" : "ready", attempt: 0, updatedAt: now }));
            validateDag(tasks);
            const workspace = await context.paseo.workspaces.ref(workspaceId).refresh();
            if (!workspace) throw new Error(`目标 workspace ${workspaceId} 不存在，无法 init Plan；请确认 workspaceId。`);
            plan = { version: 1, workspaceId, title: input.title, tasks, feedback: [], nextFeedbackId: 1 };
            await store.write(plan);
            await syncPlanSummary(context, workspaceId, plan);
            return { structuredContent: planView(plan), text: JSON.stringify(planView(plan), null, 2) };
          }
          if (!plan) throw new Error("目标 workspace 尚无 Plan，请先 init。");
          const warnings: string[] = [];
          let extra: Record<string, unknown> = {};
          if (input.action === "update_task") {
            const task = findTask(plan, input.taskId);
            if (input.status === "done") {
              const blocking = openBlockingFeedback(plan).filter((feedback) => feedback.fromTaskId === task.id);
              if (blocking.length) throw new Error(`任务 ${task.id} 仍有未闭环反馈：${blocking.map((feedback) => feedback.id).join(", ")}，不能标为 done。`);
              const unmet = task.deps.filter((id) => findTask(plan!, id).status !== "done");
              if (unmet.length) throw new Error(`任务 ${task.id} 的依赖尚未 done：${unmet.join(", ")}，不能标为 done。`);
            }
            for (const key of ["status", "summary", "agentId", "ownerProfile"] as const) {
              const value = input[key];
              if (value !== undefined) Object.assign(task, { [key]: value });
            }
            task.updatedAt = now;
            const newlyReadyTaskIds: string[] = [];
            if (input.status === "done") for (const downstream of plan.tasks) {
              if (downstream.status === "pending" && downstream.deps.every((id) => findTask(plan!, id).status === "done")) {
                downstream.status = "ready"; downstream.updatedAt = now; newlyReadyTaskIds.push(downstream.id);
              }
            }
            extra = { newlyReadyTaskIds };
          } else if (input.action === "add_feedback") {
            const from = findTask(plan, input.fromTaskId);
            const target = findTask(plan, input.targetTaskId);
            plan.nextFeedbackId = Math.max(plan.nextFeedbackId, ...plan.feedback.map((feedback) => {
              const match = /^FB-(\d+)$/.exec(feedback.id); return match ? Number(match[1]) + 1 : 1;
            }));
            const feedback = { id: `FB-${plan.nextFeedbackId++}`, fromTaskId: from.id, targetTaskId: target.id,
              severity: input.severity, detail: input.detail, ...(input.location !== undefined ? { location: input.location } : {}),
              status: "open" as const, createdAt: now, updatedAt: now };
            plan.feedback.push(feedback);
            if (input.severity !== "minor") {
              target.status = "ready"; target.updatedAt = now;
              const affected = new Set<string>([target.id]);
              let size: number;
              do {
                size = affected.size;
                for (const task of plan.tasks) if (task.deps.some((id) => affected.has(id))) affected.add(task.id);
              } while (affected.size !== size);
              const downstream = plan.tasks.filter((task) => task.id !== target.id && affected.has(task.id)
                && ["done", "ready", "pending"].includes(task.status));
              for (const task of downstream) { task.status = "pending"; task.updatedAt = now; }
              if (from.id !== target.id) {
                from.status = from.deps.every((id) => findTask(plan!, id).status === "done") ? "ready" : "pending";
                from.updatedAt = now;
              }
              if (target.attempt >= target.maxReviewCycles) warnings.push(`任务 ${target.id} 已达返工上限 maxReviewCycles=${target.maxReviewCycles}（attempt=${target.attempt}），建议升级给用户或派发顾问。`);
            }
            extra = { feedback };
          } else if (input.action === "resolve_feedback") {
            const feedbackId = input.feedbackId;
            const feedback = plan.feedback.find((feedback) => feedback.id === feedbackId);
            if (!feedback) throw new Error(`不存在反馈 ${input.feedbackId}。`);
            feedback.status = input.status; feedback.updatedAt = now;
            if (input.note !== undefined) feedback.resolutionNote = input.note;
            const blocking = plan.feedback.filter((item) => item.targetTaskId === feedback.targetTaskId && item.severity !== "minor");
            const openBlockingCount = blocking.filter((item) => item.status === "open").length;
            if (blocking.length && openBlockingCount === 0) warnings.push(`目标任务 ${feedback.targetTaskId} 的阻断反馈均已 fixed/verified/wontfix，可以发回原审查任务复审。`);
            extra = { feedback, openBlockingCount };
          }
          await store.write(plan);
          await syncPlanSummary(context, workspaceId, plan);
          const result = { ...planView(plan), ...extra, warnings };
          return { structuredContent: result, text: JSON.stringify(result, null, 2) };
        });
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
