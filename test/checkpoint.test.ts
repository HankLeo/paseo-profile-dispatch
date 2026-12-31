import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execCommand, type AgentToolContext } from "@getpaseo/plugin/server";
import { checkpointInputSchema, createWorkspaceCheckpointTool, matchesScopeGlob } from "../server/checkpoint";

async function setup(t: { after(fn: () => Promise<void>): void }, initialCommit = true) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-checkpoint-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await execCommand("git", args, { cwd: dir, timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@localhost", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@localhost" } })).stdout.trim();
  await git("init", "-b", "main");
  if (initialCommit) {
    await writeFile(join(dir, ".gitignore"), "node_modules/\n");
    await writeFile(join(dir, "file.txt"), "original\n");
    await git("add", "."); await git("commit", "-m", "initial");
  }
  let workspaceKind = "worktree"; let exists = true; let baseBranch = "main";
  const context = { agent: { workspaceId: "workspace", cwd: "/wrong-directory" }, signal: new AbortController().signal,
    paseo: { workspaces: { ref: () => ({ refresh: async () => exists ? { workspaceKind, workspaceDirectory: dir, baseBranch } : null }) } } } as unknown as AgentToolContext;
  const tool = createWorkspaceCheckpointTool();
  const execute = (input: unknown) => tool.execute(input, context);
  return { dir, git, context, tool, execute, setKind: (value: string) => { workspaceKind = value; },
    setExists: (value: boolean) => { exists = value; }, setBase: (value: string) => { baseBranch = value; } };
}

test("POSIX glob 支持 *、**、?、brace 与路径规范化", () => {
  for (const [path, glob, expected] of [
    ["src/a.ts", "src/*.ts", true], ["src/deep/a.ts", "src/*.ts", false],
    ["src/a.ts", "src/**/*.ts", true], ["src/deep/a.ts", "src/**/*.ts", true],
    ["src/a.ts", "**/*.{ts,tsx}", true], ["a.tsx", "**/*.{ts,tsx}", true],
    ["src/a.ts", "src/?.ts", true], ["src/aa.ts", "src/?.ts", false],
    ["tests/a/b", "./tests/**/", true], ["./tests/a", "/./tests/**", true],
    ["a+b[1].ts", "a+b[1].ts", true], ["axb1.ts", "a+b[1].ts", false],
    ["a\\b", "a\\b", true], ["test/a", "tests/**", false],
    ["tests/a.ts", "tests/", true], ["tests/sub/b.ts", "tests/", true], ["tests-extra/a.ts", "tests/", false],
    ["tests/a.ts", "./tests/", true], ["tests/sub/b.ts", "/tests/", true],
    ["tests/sub/a.ts", "tests/**/**/**/a.ts", true], ["tests/sub/a.ts", "tests/**/**/**/b.ts", false],
    ["tests/sub/a.ts", "{tests,src}/**/*.{ts,tsx}", true],
  ] as const) assert.equal(matchesScopeGlob(path, glob), expected, `${path} ~ ${glob}`);
  assert.equal(checkpointInputSchema.safeParse({ action: "keep", extra: true }).success, false);
  assert.equal(checkpointInputSchema.safeParse({ action: "scope_check", frozenPaths: ["x".repeat(257)] }).success, false);
  assert.throws(() => matchesScopeGlob("a", "x".repeat(257)), /256/);
  assert.equal(matchesScopeGlob("a/".repeat(1000) + "no.ts", "**/".repeat(70) + "yes.ts"), false);
});

test("真实 Git scope_check 汇总 baseRef 提交、暂存/未暂存、未跟踪与冻结/允许违规", async (t) => {
  const h = await setup(t);
  await h.git("checkout", "-b", "feature");
  await mkdir(join(h.dir, "src")); await mkdir(join(h.dir, "tests"));
  await writeFile(join(h.dir, "src/committed.ts"), "committed"); await h.git("add", "."); await h.git("commit", "-m", "feature");
  await writeFile(join(h.dir, "file.txt"), "modified"); await h.git("add", "file.txt");
  await writeFile(join(h.dir, "file.txt"), "modified again");
  await writeFile(join(h.dir, "tests/new test.ts"), "test");
  await writeFile(join(h.dir, "src/untracked.ts"), "new");
  await mkdir(join(h.dir, "node_modules")); await writeFile(join(h.dir, "node_modules/ignored"), "keep");
  const result = await h.execute({ action: "scope_check", allowedPaths: ["./src/**", "tests/"], frozenPaths: ["/tests/"] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { ok: false, action: "scope_check", workspaceId: "workspace", baseRef: "main",
    changedFiles: ["file.txt", "src/committed.ts", "src/untracked.ts", "tests/new test.ts"],
    frozenViolations: ["tests/new test.ts"], outsideAllowedViolations: ["file.txt"] });
  const head = await h.execute({ action: "scope_check", baseRef: "HEAD" });
  assert.deepEqual((head.structuredContent as { changedFiles: string[] }).changedFiles, ["file.txt", "src/untracked.ts", "tests/new test.ts"]);
  assert.equal((head.structuredContent as { ok: boolean }).ok, true);
  h.setBase("missing");
  assert.equal((await h.execute({ action: "scope_check" })).isError, undefined);
  assert.equal((await h.execute({ action: "scope_check", baseRef: "missing" })).isError, true);
  // rename 两端都计入，不能借改名绕过冻结/允许范围。
  await h.git("mv", "src/committed.ts", "src/renamed.ts");
  const renamed = await h.execute({ action: "scope_check", frozenPaths: ["src/committed.ts"] });
  assert.deepEqual((renamed.structuredContent as { frozenViolations: string[] }).frozenViolations, ["src/committed.ts"]);
});

test("keep 不动真实索引/stash；坏提交后 undo 逐字节恢复，保留忽略文件并可复盘 failed Ref", async (t) => {
  const h = await setup(t); const head = await h.git("rev-parse", "HEAD");
  await writeFile(join(h.dir, "file.txt"), "staged version\n"); await h.git("add", "file.txt");
  const keptBytes = Buffer.from([0, 255, 1, 13, 10, 80]); await writeFile(join(h.dir, "file.txt"), keptBytes);
  await writeFile(join(h.dir, "untracked.txt"), "new kept\n");
  await mkdir(join(h.dir, "node_modules")); await writeFile(join(h.dir, "node_modules/ignored"), "keep ignored");
  const indexPath = await h.git("rev-parse", "--git-path", "index");
  const indexBefore = await readFile(join(h.dir, indexPath)); const stashBefore = await h.git("stash", "list");
  const kept = await h.execute({ action: "keep", note: "good attempt" });
  assert.equal(kept.isError, undefined, kept.text);
  const good = kept.structuredContent as { ref: string; headSha: string; changedCount: number };
  assert.match(good.ref, /kept-0001$/); assert.equal(good.headSha, head); assert.equal(good.changedCount, 2);
  assert.deepEqual(await readFile(join(h.dir, indexPath)), indexBefore); assert.equal(await h.git("stash", "list"), stashBefore);
  await writeFile(join(h.dir, "file.txt"), "bad commit\n"); await h.git("add", "."); await h.git("commit", "-m", "bad");
  await writeFile(join(h.dir, "file.txt"), "failed dirty\n"); await writeFile(join(h.dir, "garbage.txt"), "failed garbage\n");
  const undo = await h.execute({ action: "undo", note: "failed attempt" });
  assert.equal(undo.isError, undefined, undo.text);
  const restored = undo.structuredContent as { restoredRef: string; restoredHead: string; archivedFailedRef: string; diffCommand: string };
  assert.equal(restored.restoredRef, good.ref); assert.equal(restored.restoredHead, head);
  assert.equal(await h.git("rev-parse", "HEAD"), head); assert.deepEqual(await readFile(join(h.dir, "file.txt")), keptBytes);
  assert.equal(await readFile(join(h.dir, "untracked.txt"), "utf8"), "new kept\n");
  await assert.rejects(readFile(join(h.dir, "garbage.txt")), { code: "ENOENT" });
  assert.equal(await readFile(join(h.dir, "node_modules/ignored"), "utf8"), "keep ignored");
  assert.equal(await h.git("diff", "--cached", "--name-only"), "");
  assert.match(restored.archivedFailedRef, /failed-0001$/);
  assert.equal(await h.git("show", `${restored.archivedFailedRef}:garbage.txt`), "failed garbage");
  assert.equal(await h.git("show", `${restored.archivedFailedRef}:file.txt`), "failed dirty");
  assert.match(await h.git("diff", "--name-only", good.ref, restored.archivedFailedRef), /file.txt.*garbage.txt/s);
  assert.equal(restored.diffCommand, `git diff ${good.ref} ${restored.archivedFailedRef}`);
  const second = await h.execute({ action: "keep", note: "second" }); assert.match((second.structuredContent as { ref: string }).ref, /kept-0002$/);
  const listed = await h.execute({ action: "list" });
  const entries = (listed.structuredContent as { refs: { ref: string; sha: string; note: string; committedAt: string }[] }).refs;
  assert.equal(entries.length, 3); assert.deepEqual(entries.map((entry) => entry.note), ["failed attempt", "good attempt", "second"]);
  assert.ok(entries.every((entry) => /^[a-f0-9]{40}$/.test(entry.sha) && !Number.isNaN(Date.parse(entry.committedAt))));
});

test("undo 主 checkout/未知类型拒绝，非法/跨 workspace targetRef/无 kept 不改动现场", async (t) => {
  const h = await setup(t); await writeFile(join(h.dir, "file.txt"), "dirty");
  const before = await h.git("status", "--porcelain");
  assert.match((await h.execute({ action: "undo" })).text!, /没有可用/);
  const kept = await h.execute({ action: "keep" }); const ref = (kept.structuredContent as { ref: string }).ref;
  for (const kind of ["checkout", "local_checkout", "directory", "unknown"]) { h.setKind(kind); assert.match((await h.execute({ action: "undo" })).text!, /拒绝主 checkout/); }
  h.setKind("worktree"); h.setExists(false); assert.equal((await h.execute({ action: "undo" })).isError, true); h.setExists(true);
  for (const targetRef of ["HEAD", `${ref}^`, `${ref}/../../HEAD`, ref.replace("kept-0001", "failed-0001"), ref.replace("kept-0001", "kept-9999")]) {
    assert.equal((await h.execute({ action: "undo", targetRef })).isError, true);
  }
  assert.equal((await h.execute({ action: "undo", workspaceId: "different", targetRef: ref })).isError, true);
  assert.equal(await h.git("status", "--porcelain"), before);
  assert.equal((await h.git("for-each-ref", "--format=%(refname)", "refs/paseo/attempts")).split("\n").length, 1);
  assert.equal((await h.execute({ action: "undo", targetRef: ref })).isError, undefined);
});

test("初始无 commit 仓库和 cwd fallback，非 Git 明确报错", async (t) => {
  const h = await setup(t, false); await mkdir(join(h.dir, "dir"));
  await writeFile(join(h.dir, "dir/a.txt"), "new"); await h.git("add", "."); await writeFile(join(h.dir, "b.txt"), "untracked");
  const result = await h.execute({ action: "scope_check", allowedPaths: ["dir/**"] });
  assert.deepEqual((result.structuredContent as { changedFiles: string[] }).changedFiles, ["b.txt", "dir/a.txt"]);
  assert.equal((await h.execute({ action: "keep" })).isError, undefined);
  assert.match((await h.execute({ action: "undo" })).text!, /没有 parent HEAD/);
  const fallback = { ...h.context, agent: { ...h.context.agent, workspaceId: null, cwd: h.dir } };
  assert.equal((await h.tool.execute({ action: "scope_check" }, fallback)).isError, undefined);
  assert.deepEqual((await h.tool.execute({ action: "list" }, fallback)).structuredContent, { action: "list", workspaceId: null, refs: [] });
  assert.match((await h.tool.execute({ action: "undo" }, fallback)).text!, /拒绝主 checkout/);
  const nonGit = await mkdtemp(join(tmpdir(), "paseo-nongit-")); t.after(() => rm(nonGit, { recursive: true, force: true }));
  assert.match((await h.tool.execute({ action: "scope_check" }, { ...fallback, agent: { ...fallback.agent, cwd: nonGit } })).text!, /不是 Git 工作区/);
});

test("runner 注入统一非交互 env/timeout/signal，异常清理临时索引，keep 序号并发单调", async (t) => {
  const h = await setup(t); let indexPath: string | undefined;
  const runner: typeof execCommand = async (command, args, options) => {
    assert.equal(command, "git"); assert.equal(options?.env?.GIT_TERMINAL_PROMPT, "0"); assert.equal(options?.env?.GIT_ASKPASS, "true");
    assert.equal(options?.timeout, 30_000); assert.equal(options?.signal, h.context.signal);
    if (args.includes("write-tree")) { indexPath = options?.env?.GIT_INDEX_FILE; throw new Error("snapshot failed"); }
    return execCommand(command, args, options);
  };
  assert.match((await createWorkspaceCheckpointTool(runner).execute({ action: "keep" }, h.context)).text!, /snapshot failed/);
  assert.ok(indexPath); await assert.rejects(readFile(indexPath), { code: "ENOENT" });
  const results = await Promise.all([h.execute({ action: "keep" }), createWorkspaceCheckpointTool().execute({ action: "keep" }, h.context)]);
  assert.ok(results.every((result) => !result.isError));
  assert.deepEqual(results.map((result) => (result.structuredContent as { ref: string }).ref.slice(-4)).sort(), ["0001", "0002"]);
});

test("keep 记录分支；切分支后 undo 拒绝且不改写 other 的分支、索引和文件", async (t) => {
  const h = await setup(t);
  const kept = await h.execute({ action: "keep", note: "keep note\n\nBranch: forged" });
  const ref = (kept.structuredContent as { ref: string }).ref;
  assert.match(await h.git("show", "-s", "--format=%B", ref), /Branch: main$/);
  const entries = (await h.execute({ action: "list" })).structuredContent as { refs: { branch: string; note: string }[] };
  assert.equal(entries.refs[0].branch, "main"); assert.equal(entries.refs[0].note, "keep note\n\nBranch: forged");
  await h.git("checkout", "-b", "other"); await writeFile(join(h.dir, "file.txt"), "other branch");
  await h.git("add", "."); await h.git("commit", "-m", "other");
  const head = await h.git("rev-parse", "other"); await writeFile(join(h.dir, "dirty.txt"), "dirty");
  const status = await h.git("status", "--porcelain"); const index = await readFile(join(h.dir, ".git/index"));
  const result = await h.execute({ action: "undo" });
  assert.equal(result.isError, true); assert.match(result.text!, /分支不一致.*切分支或 rebase.*未被修改/);
  assert.equal(await h.git("rev-parse", "other"), head); assert.equal(await h.git("rev-parse", "--abbrev-ref", "HEAD"), "other");
  assert.equal(await h.git("status", "--porcelain"), status); assert.deepEqual(await readFile(join(h.dir, ".git/index")), index);
  assert.equal(await readFile(join(h.dir, "file.txt"), "utf8"), "other branch");
  assert.equal((await h.git("for-each-ref", "--format=%(refname)", "refs/paseo/attempts")).split("\n").length, 1);
});

test("同分支改写历史后 undo 拒绝非祖先 parent，旧无 trailer 检查点仍受祖先保护", async (t) => {
  const h = await setup(t);
  await writeFile(join(h.dir, "file.txt"), "before keep"); await h.git("add", "."); await h.git("commit", "-m", "before keep");
  const kept = await h.execute({ action: "keep" }); const ref = (kept.structuredContent as { ref: string }).ref;
  await h.git("reset", "--hard", "HEAD^");
  await writeFile(join(h.dir, "file.txt"), "rebased"); await h.git("add", "."); await h.git("commit", "-m", "rebased");
  const head = await h.git("rev-parse", "HEAD");
  assert.match((await h.execute({ action: "undo" })).text!, /祖先.*rebase.*未被修改/);
  assert.equal(await h.git("rev-parse", "HEAD"), head);
  assert.equal((await h.git("for-each-ref", "--format=%(refname)", "refs/paseo/attempts")).split("\n").length, 1);
  // 去掉 trailer 的旧版本 Ref 在相同 parent 的后代分支上仍兼容。
  const parent = await h.git("rev-parse", `${ref}^`); const tree = await h.git("rev-parse", `${ref}^{tree}`);
  const legacy = await h.git("commit-tree", tree, "-p", parent, "-m", "Paseo kept checkpoint\n\nlegacy");
  await h.git("update-ref", ref, legacy);
  assert.match((await h.execute({ action: "undo" })).text!, /祖先/);
  await h.git("reset", "--hard", parent);
  assert.equal((await h.execute({ action: "undo" })).isError, undefined);
});

test("scope_check 检出仅暂存变更：新文件删除及工作区还原 HEAD", async (t) => {
  const h = await setup(t);
  await writeFile(join(h.dir, "staged.txt"), "staged"); await h.git("add", "staged.txt"); await rm(join(h.dir, "staged.txt"));
  await writeFile(join(h.dir, "file.txt"), "staged edit"); await h.git("add", "file.txt"); await writeFile(join(h.dir, "file.txt"), "original\n");
  const result = await h.execute({ action: "scope_check", frozenPaths: ["*.txt"] });
  assert.deepEqual((result.structuredContent as { changedFiles: string[] }).changedFiles, ["file.txt", "staged.txt"]);
  assert.equal((result.structuredContent as { ok: boolean }).ok, false);
});

test("无 workspace 时同仓库不同子目录共享隐藏 Ref namespace", async (t) => {
  const h = await setup(t); await mkdir(join(h.dir, "nested/deep"), { recursive: true });
  const fallback = (cwd: string) => ({ ...h.context, agent: { ...h.context.agent, workspaceId: null, cwd } });
  const first = await h.tool.execute({ action: "keep" }, fallback(h.dir));
  const second = await h.tool.execute({ action: "keep" }, fallback(join(h.dir, "nested/deep")));
  const ref = (first.structuredContent as { ref: string }).ref;
  assert.equal((second.structuredContent as { ref: string }).ref, ref.replace("0001", "0002"));
  const listed = await h.tool.execute({ action: "list" }, fallback(join(h.dir, "nested")));
  assert.equal((listed.structuredContent as { refs: unknown[] }).refs.length, 2);
});

test("undo 四步任一步失败或取消，错误携带失败 Ref 与可重跑恢复指引", async (t) => {
  const h = await setup(t); await h.execute({ action: "keep" });
  const steps = ["reset --hard", "clean -fd", "read-tree --reset", "reset --mixed"];
  for (const [index, step] of steps.entries()) {
    await writeFile(join(h.dir, "file.txt"), `failed ${index}`); await writeFile(join(h.dir, "garbage.txt"), "garbage");
    const controller = new AbortController();
    const runner: typeof execCommand = async (command, args, options) => {
      if (args.includes(step.split(" ")[0]) && args.includes(step.split(" ")[1])) {
        if (index === 3) controller.abort();
        throw new Error(index === 3 ? "cancelled" : "injected failure");
      }
      return execCommand(command, args, options);
    };
    const result = await createWorkspaceCheckpointTool(runner).execute({ action: "undo" }, { ...h.context, signal: controller.signal });
    assert.equal(result.isError, true); assert.match(result.text!, /archivedFailedRef: refs.*failed-.*中间状态.*重跑 workspace_checkpoint/s);
    const failedRef = /archivedFailedRef: ([^；]+)/.exec(result.text!)![1];
    assert.equal(await h.git("show", `${failedRef}:file.txt`), `failed ${index}`);
    assert.equal((await h.execute({ action: "undo" })).isError, undefined);
  }
});

test("清理临时索引失败只告警，不掩盖成功快照；外部 Git 环境变量被剥离", async (t) => {
  const h = await setup(t); const warnings: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const keys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
  const previous = keys.map((key) => process.env[key]);
  t.after(() => keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; }));
  for (const key of keys) process.env[key] = "/invalid-external-env";
  const runner: typeof execCommand = async (command, args, options) => {
    for (const key of keys) if (key !== "GIT_INDEX_FILE" || !args.some((arg) => ["read-tree", "add", "write-tree", "commit-tree"].includes(arg))) {
      assert.equal(options?.env?.[key], undefined, key);
    }
    return execCommand(command, args, options);
  };
  const remove: typeof rm = async (path) => { t.after(() => rm(path, { recursive: true, force: true })); throw new Error("cleanup denied"); };
  const result = await createWorkspaceCheckpointTool(runner, remove).execute({ action: "keep" }, h.context);
  assert.equal(result.isError, undefined, result.text); assert.equal(warnings.length, 1);
  assert.match((result.structuredContent as { ref: string }).ref, /kept-0001$/);
});
