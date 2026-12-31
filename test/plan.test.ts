import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { createManagePlanTool, defaultPlansDir, planSummary, planSummaryKey, PlanStore, safeWorkspaceKey } from "../server/plan";

const context = { agent: { workspaceId: "workspace" }, paseo: { workspaces: { ref: () => ({
  refresh: async () => ({ id: "workspace" }), setMetadata: async () => {},
}) } } } as unknown as AgentToolContext;
const tasks = [{ id: "I", title: "实现", kind: "impl" },
  { id: "V", title: "验证", kind: "verify", deps: ["I"] },
  { id: "R", title: "审查", kind: "review", deps: ["I", "V"] }];

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plan-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PlanStore(join(dir, "plans"));
  const tool = createManagePlanTool(store);
  const execute = async (input: unknown) => tool.execute(input, context);
  const init = () => execute({ action: "init", title: "任务图", tasks });
  return { dir, store, tool, execute, init };
}

test("Plan init 校验唯一 ID、依赖与 DAG 环，严格入参及防误覆盖", async (t) => {
  const h = await setup(t);
  assert.deepEqual((await h.execute({ action: "get" })).structuredContent, { exists: false });
  for (const patch of [{ tasks: [] }, { tasks: [{ ...tasks[0], id: "  " }] },
    { tasks: [tasks[0], tasks[0]] }, { tasks: [{ ...tasks[0], deps: ["missing"] }] },
    { tasks: [{ ...tasks[0], deps: ["I"] }] },
    { tasks: [{ ...tasks[0], deps: ["V"] }, tasks[1]] },
    { tasks: [{ ...tasks[0], unexpected: true }] }, { unexpected: true }]) {
    assert.equal((await h.execute({ action: "init", title: "x", tasks, ...patch })).isError, true);
    assert.equal(await h.store.read("workspace"), null);
  }
  const result = await h.init();
  assert.equal(result.isError, undefined);
  const plan = await h.store.read("workspace");
  assert.deepEqual(plan!.tasks.map((task) => [task.id, task.status, task.attempt, task.maxReviewCycles]),
    [["I", "ready", 0, 3], ["V", "pending", 0, 3], ["R", "pending", 0, 3]]);
  assert.match((await h.init()).text!, /overwrite/);
  assert.equal((await h.execute({ action: "init", title: "覆盖", tasks, overwrite: true })).isError, undefined);
  assert.equal((await h.tool.execute({ action: "get" }, { agent: { workspaceId: null } } as AgentToolContext)).isError, true);
});

test("update_task 完成解锁下游，审查 open blocker/major 防呆，minor 不阻断", async (t) => {
  const h = await setup(t); await h.init();
  assert.equal((await h.execute({ action: "update_task", taskId: "missing", status: "done" })).isError, true);
  const done = await h.execute({ action: "update_task", taskId: "I", status: "done", summary: "完成", agentId: "child", ownerProfile: "deep-coder" });
  assert.deepEqual((done.structuredContent as { newlyReadyTaskIds: string[] }).newlyReadyTaskIds, ["V"]);
  await h.execute({ action: "update_task", taskId: "V", status: "done" });
  for (const severity of ["blocker", "major"]) {
    await h.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity, detail: "有问题" });
  }
  const blocked = await h.execute({ action: "update_task", taskId: "R", status: "done" });
  assert.equal(blocked.isError, true); assert.match(blocked.text!, /FB-1, FB-2/);
  assert.equal((await h.store.read("workspace"))!.tasks[2].status, "pending");
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "fixed" });
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-2", status: "verified" });
  await h.execute({ action: "update_task", taskId: "I", status: "done" });
  await h.execute({ action: "update_task", taskId: "V", status: "done" });
  await h.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "minor", detail: "建议" });
  assert.equal((await h.execute({ action: "update_task", taskId: "R", status: "done" })).isError, undefined);
});

test("反馈返工、复审等待、超上限告警、resolve 与单调编号", async (t) => {
  const h = await setup(t); await h.init();
  for (const task of tasks) await h.execute({ action: "update_task", taskId: task.id, status: "done" });
  await h.store.withLock("workspace", async () => {
    const plan = (await h.store.read("workspace"))!; plan.tasks[0].attempt = 3; await h.store.write(plan);
  });
  assert.equal((await h.execute({ action: "add_feedback", fromTaskId: "missing", targetTaskId: "I", severity: "major", detail: "x" })).isError, true);
  const added = await h.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "blocker", location: "src/a:1", detail: "修复" });
  assert.match(added.text!, /返工上限.*升级给用户或派发顾问/);
  let plan = (await h.store.read("workspace"))!;
  assert.equal(plan.tasks[0].status, "ready"); assert.equal(plan.tasks[2].status, "pending");
  const get = (await h.execute({ action: "get" })).structuredContent as { readyTaskIds: string[]; incompleteTaskIds: string[]; openBlockingFeedback: unknown[] };
  assert.deepEqual(get.readyTaskIds, ["I"]); assert.deepEqual(get.incompleteTaskIds, ["I", "V", "R"]); assert.equal(get.openBlockingFeedback.length, 1);
  await h.execute({ action: "add_feedback", fromTaskId: "V", targetTaskId: "R", severity: "major", detail: "再审" });
  // V 的前置依赖 I 仍在返工（非 done），因此 V 保持 pending 而非误标 ready。
  plan = (await h.store.read("workspace"))!; assert.equal(plan.tasks[1].status, "pending");
  assert.equal((await h.execute({ action: "resolve_feedback", feedbackId: "FB-0", status: "fixed" })).isError, true);
  const resolved = await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "fixed", note: "已修复" });
  assert.equal((resolved.structuredContent as { openBlockingCount: number }).openBlockingCount, 0);
  assert.match(resolved.text!, /发回原审查任务复审/);
  assert.equal((await h.store.read("workspace"))!.feedback[0].resolutionNote, "已修复");
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "open" });
  assert.equal((await h.store.read("workspace"))!.feedback[0].status, "open");
  // 即使已有反馈被外部删除，持久化计数器也不复用编号。
  await h.store.withLock("workspace", async () => { const plan = (await h.store.read("workspace"))!; plan.feedback = []; await h.store.write(plan); });
  await h.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "minor", detail: "建议" });
  assert.equal((await h.store.read("workspace"))!.feedback[0].id, "FB-3");
});

test("原子落盘、权限、重启持久化、同 workspace 跨 store 并发锁及 clear", async (t) => {
  const h = await setup(t); await h.init();
  const second = new PlanStore(h.store.plansDir); const tool = createManagePlanTool(second);
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    (index % 2 ? tool : h.tool).execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "minor", detail: String(index) }, context)));
  assert.ok(results.every((result) => !result.isError));
  assert.deepEqual((await second.read("workspace"))!.feedback.map((feedback) => feedback.id),
    Array.from({ length: 20 }, (_, index) => `FB-${index + 1}`));
  assert.equal((await stat(h.store.plansDir)).mode & 0o777, 0o700);
  assert.equal((await stat(h.store.path("workspace"))).mode & 0o777, 0o600);
  assert.equal((await readdir(h.store.plansDir)).length, 1);
  assert.equal(JSON.parse(await readFile(h.store.path("workspace"), "utf8")).version, 1);
  await h.execute({ action: "clear" }); await h.execute({ action: "clear" });
  assert.deepEqual((await h.execute({ action: "get" })).structuredContent, { exists: false });
  assert.equal((await readdir(h.store.plansDir)).length, 0);
});

test("PASEO_HOME 展开与 workspace key 安全且无规范化碰撞", (t) => {
  t.mock.method(process, "cwd", () => "/unrelated");
  const previous = process.env.PASEO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous; });
  for (const [value, root] of [["", join(homedir(), ".paseo")], ["~", homedir()], ["~/custom", join(homedir(), "custom")], ["/tmp/paseo", "/tmp/paseo"]]) {
    process.env.PASEO_HOME = value; assert.equal(defaultPlansDir(), join(root, "plugin-data", "paseo-profile-dispatch", "plans"));
  }
  assert.notEqual(safeWorkspaceKey("../a"), safeWorkspaceKey("---a"));
  assert.match(safeWorkspaceKey("../a.lock@{x}"), /^[a-zA-Z0-9_-]+$/);
});

test("init 确认 workspace 存在，null/查询异常不生成或覆盖 Plan", async (t) => {
  const h = await setup(t);
  for (const refresh of [async () => null, async () => { throw new Error("workspace unavailable"); }]) {
    const invalid = { ...context, paseo: { workspaces: { ref: () => ({ refresh }) } } } as unknown as AgentToolContext;
    const result = await h.tool.execute({ action: "init", title: "x", tasks }, invalid);
    assert.equal(result.isError, true); assert.equal(await h.store.read("workspace"), null);
  }
  await h.init(); const before = await readFile(h.store.path("workspace"));
  const missing = { ...context, paseo: { workspaces: { ref: () => ({ refresh: async () => null }) } } } as unknown as AgentToolContext;
  assert.equal((await h.tool.execute({ action: "init", title: "x", tasks, overwrite: true }, missing)).isError, true);
  assert.deepEqual(await readFile(h.store.path("workspace")), before);
});

test("所有任务 done 校验自身依赖；任何 kind 发出的 open blocker/major 均阻断完成", async (t) => {
  const h = await setup(t); await h.init();
  const before = await readFile(h.store.path("workspace"));
  assert.match((await h.execute({ action: "update_task", taskId: "V", status: "done" })).text!, /依赖尚未 done：I/);
  assert.match((await h.execute({ action: "update_task", taskId: "R", status: "done" })).text!, /依赖尚未 done：I, V/);
  assert.deepEqual(await readFile(h.store.path("workspace")), before);
  await h.execute({ action: "add_feedback", fromTaskId: "I", targetTaskId: "V", severity: "blocker", detail: "实现发出阻断" });
  assert.match((await h.execute({ action: "update_task", taskId: "I", status: "done" })).text!, /FB-1/);
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "wontfix", note: "误报" });
  assert.equal((await h.execute({ action: "update_task", taskId: "I", status: "done" })).isError, undefined);
  await h.execute({ action: "add_feedback", fromTaskId: "V", targetTaskId: "R", severity: "major", detail: "验证发出阻断" });
  assert.match((await h.execute({ action: "update_task", taskId: "V", status: "done" })).text!, /FB-2/);
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-2", status: "wontfix" });
  assert.equal((await h.execute({ action: "update_task", taskId: "V", status: "done" })).isError, undefined);
});

test("反馈打回 impl 时失效所有传递下游，反序 tasks 不留过期 done，重新完成逐层解锁", async (t) => {
  const h = await setup(t);
  const chain = [{ id: "R", title: "审查", kind: "review", deps: ["V"] },
    { id: "V", title: "验证", kind: "verify", deps: ["I"] },
    { id: "I", title: "实现", kind: "impl" }, { id: "A", title: "独立", kind: "verify" },
    { id: "D", title: "审查后任务", kind: "impl", deps: ["R"] }];
  assert.equal((await h.execute({ action: "init", title: "chain", tasks: chain })).isError, undefined);
  for (const taskId of ["I", "V", "R", "A"]) assert.equal((await h.execute({ action: "update_task", taskId, status: "done" })).isError, undefined);
  const result = await h.execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "major", detail: "返工" });
  assert.equal(result.isError, undefined);
  assert.deepEqual((await h.store.read("workspace"))!.tasks.map((task) => [task.id, task.status]),
    [["R", "pending"], ["V", "pending"], ["I", "ready"], ["A", "done"], ["D", "pending"]]);
  await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "fixed" });
  const impl = await h.execute({ action: "update_task", taskId: "I", status: "done" });
  assert.deepEqual((impl.structuredContent as { newlyReadyTaskIds: string[] }).newlyReadyTaskIds, ["V"]);
  const verify = await h.execute({ action: "update_task", taskId: "V", status: "done" });
  assert.deepEqual((verify.structuredContent as { newlyReadyTaskIds: string[] }).newlyReadyTaskIds, ["R"]);
  assert.equal((await h.execute({ action: "update_task", taskId: "R", status: "done" })).isError, undefined);
  assert.equal((await h.store.read("workspace"))!.tasks[4].status, "ready");
});

test("wontfix 持久化、解除阻断，重新 open 恢复闭环阻断", async (t) => {
  const h = await setup(t); await h.init();
  await h.execute({ action: "add_feedback", fromTaskId: "I", targetTaskId: "V", severity: "major", detail: "误报" });
  const resolved = await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "wontfix", note: "确认误报" });
  assert.equal((resolved.structuredContent as { openBlockingCount: number }).openBlockingCount, 0);
  assert.deepEqual((resolved.structuredContent as { openBlockingFeedback: unknown[] }).openBlockingFeedback, []);
  const restarted = (await new PlanStore(h.store.plansDir).read("workspace"))!;
  assert.equal(restarted.feedback[0].status, "wontfix"); assert.equal(restarted.feedback[0].resolutionNote, "确认误报");
  assert.equal((await h.execute({ action: "update_task", taskId: "I", status: "done" })).isError, undefined);
  const reopened = await h.execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "open" });
  assert.equal((reopened.structuredContent as { openBlockingCount: number }).openBlockingCount, 1);
  assert.match((await h.execute({ action: "update_task", taskId: "I", status: "done" })).text!, /FB-1/);
});

test("所有 Plan 写入同步原生 metadata 统计，get 不写、clear 置 null，标题和摘要限长", async (t) => {
  const h = await setup(t);
  const patches: { id: string; patch: Record<string, unknown> }[] = [];
  const patched = { ...context, paseo: { workspaces: { ref: (id: string) => ({
    refresh: async () => ({ id }), setMetadata: async (patch: Record<string, unknown>) => { patches.push({ id, patch }); },
  }) } } } as unknown as AgentToolContext;
  const execute = (input: Record<string, unknown>) => h.tool.execute({ workspaceId: "target", ...input }, patched);
  assert.equal((await execute({ action: "init", title: "任务\"😀".repeat(80), tasks })).isError, undefined);
  const latest = () => patches.at(-1)!.patch[planSummaryKey] as ReturnType<typeof planSummary>;
  assert.deepEqual(Object.keys(latest()), ["title", "total", "done", "ready", "running", "failed", "openBlocking", "updatedAt"]);
  assert.equal(latest().total, 3); assert.equal(latest().ready, 1); assert.equal(latest().done, 0);
  assert.equal(latest().running, 0); assert.equal(latest().failed, 0); assert.equal(latest().openBlocking, 0);
  assert.ok([...latest().title].length <= 80); assert.ok(Buffer.byteLength(JSON.stringify(latest())) < 200);
  assert.ok(!Number.isNaN(Date.parse(latest().updatedAt)));
  await execute({ action: "update_task", taskId: "I", status: "running" }); assert.equal(latest().running, 1);
  await execute({ action: "update_task", taskId: "I", status: "failed" }); assert.equal(latest().failed, 1);
  await execute({ action: "update_task", taskId: "I", status: "done" });
  assert.equal(latest().done, 1); assert.equal(latest().ready, 1); assert.equal(latest().failed, 0);
  await execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "blocker", detail: "返工" });
  assert.equal(latest().openBlocking, 1); assert.equal(latest().done, 0);
  await execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "major", detail: "返工" });
  assert.equal(latest().openBlocking, 2);
  await execute({ action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "minor", detail: "建议" });
  assert.equal(latest().openBlocking, 2);
  await execute({ action: "resolve_feedback", feedbackId: "FB-1", status: "verified" }); assert.equal(latest().openBlocking, 1);
  const beforeGet = patches.length; await execute({ action: "get" }); assert.equal(patches.length, beforeGet);
  await execute({ action: "clear" }); assert.deepEqual(patches.at(-1), { id: "target", patch: { [planSummaryKey]: null } });
  assert.equal(await h.store.read("target"), null); assert.ok(patches.every((item) => item.id === "target"));
  const short = await h.init(); assert.equal(short.isError, undefined);
  const summary = planSummary((await h.store.read("workspace"))!); assert.equal(summary.title, "任务图");
});

test("metadata API 缺失/抛错仅告警，所有 Plan action 仍落盘和 clear", async (t) => {
  const h = await setup(t);
  const warnings: unknown[] = []; t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  for (const setMetadata of [undefined, async () => { throw new Error("unsupported metadata"); }]) {
    const patched = { ...context, paseo: { workspaces: { ref: () => ({ refresh: async () => ({ id: "workspace" }), setMetadata }) } } } as unknown as AgentToolContext;
    for (const input of [{ action: "init", title: "任务图", tasks },
      { action: "update_task", taskId: "I", status: "done" },
      { action: "add_feedback", fromTaskId: "R", targetTaskId: "I", severity: "major", detail: "返工" },
      { action: "resolve_feedback", feedbackId: "FB-1", status: "wontfix" }, { action: "clear" }]) {
      assert.equal((await h.tool.execute(input, patched)).isError, undefined);
    }
    assert.equal(await h.store.read("workspace"), null);
  }
  assert.equal(warnings.length, 10);
});
