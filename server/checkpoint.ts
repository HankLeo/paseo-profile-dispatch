import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { defineAgentTool, execCommand } from "@getpaseo/plugin/server";
import { z } from "zod";
import { safeWorkspaceKey } from "./plan";

const nonempty = z.string().trim().min(1);
const scopeGlobSchema = nonempty.max(256);
export const checkpointInputSchema = z.strictObject({
  action: z.enum(["scope_check", "keep", "undo", "list"]), workspaceId: nonempty.optional(),
  baseRef: nonempty.optional(), allowedPaths: z.array(scopeGlobSchema).optional(), frozenPaths: z.array(scopeGlobSchema).optional(),
  note: z.string().max(500).optional(), targetRef: nonempty.optional(),
});

export function normalizeScopePath(path: string): string {
  return posix.normalize(path.replace(/^(?:\.\/|\/)+/, "")).replace(/\/$/, "");
}

// POSIX glob 不跨层的 * / ?、可跨零层的 **/，以及单层 brace alternatives。
export function matchesScopeGlob(path: string, glob: string): boolean {
  if (glob.length > 256) throw new Error("单条 scope glob 长度不能超过 256。");
  const directory = glob.endsWith("/");
  const normalizedPath = normalizeScopePath(glob);
  const normalized = directory ? (normalizedPath === "." ? "**" : `${normalizedPath}/**`) : normalizedPath;
  return new RegExp(`^${compileScopeGlob(normalized)}$`).test(normalizeScopePath(path));
}

function compileScopeGlob(glob: string): string {
  // 折叠相邻 globstar 避免等价 **/** 产生多层回溯；brace 直接编译为
  // alternatives，不枚举多个 brace 的笛卡尔积。
  const normalized = glob.replace(/(^|\/)\*{2,}(?:\/\*{2,})+/g, "$1**");
  let pattern = "";
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];
    if (char === "{") {
      const end = normalized.indexOf("}", index + 1);
      const choices = end >= 0 ? normalized.slice(index + 1, end) : "{";
      if (end >= 0 && !choices.includes("{")) {
        pattern += `(?:${choices.split(",").map(compileScopeGlob).join("|")})`; index = end;
      } else pattern += "\\{";
    } else if (char === "*" && normalized[index + 1] === "*") {
      while (normalized[index + 1] === "*") index++;
      if (normalized[index + 1] === "/") { pattern += "(?:.*/)?"; index++; } else pattern += ".*";
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  return pattern;
}

function parseCheckpointMessage(message: string) {
  const trailer = /\n\nBranch: ([^\r\n]+)\n?$/.exec(message);
  const body = trailer ? message.slice(0, trailer.index) : message;
  return { branch: trailer?.[1], note: body.split("\n").slice(2).join("\n").trimEnd() };
}

const checkpointQueues = new Map<string, Promise<void>>();
async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = checkpointQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  checkpointQueues.set(key, tail);
  await previous;
  try { return await operation(); } finally {
    release();
    if (checkpointQueues.get(key) === tail) checkpointQueues.delete(key);
  }
}

export function createWorkspaceCheckpointTool(runner: typeof execCommand = execCommand, removeTemporaryDir: typeof rm = rm) {
  return defineAgentTool({
    name: "workspace_checkpoint", title: "宿主 ScopeCheck 与 Git 检查点",
    description: "宿主权威 Git 范围检查与隐藏 Ref 存档。scope_check 汇总 baseRef（默认 workspace baseBranch 或 HEAD）以来提交、暂存/未暂存和非忽略未跟踪文件，按 allowedPaths/frozenPaths POSIX glob（单条最多 256 字符，tests/ 匹配该目录全部后代）检出违规（ok:false 为正常检查结果）；未传规则时列出真实变更。keep 用独立临时索引保存文件内容到 refs/paseo/attempts/<scope>/kept-NNNN，不修改真实索引或 stash。keep 在隐藏 commit trailer 记录 Branch；undo 仅允许已确认的 worktree，修改前校验 kept 分支与 parent 祖先关系，先存 failed-NNNN 再恢复指定/最新 kept 的 HEAD 和文件内容，保留忽略文件；恢复后改动为未暂存状态，中途失败/取消提示 archivedFailedRef 和重跑指引。list 列出 scope 的 kept/failed Ref、SHA、时间和备注。workspaceId 默认当前 workspace；scope_check/list 可回退 cwd。隐藏 Ref 在共享 Git 仓库中持久保存，通知继续使用原生 subscribe_agent，无自动回调。",
    input: checkpointInputSchema,
    async execute(input, context) {
      try {
        input = checkpointInputSchema.parse(input);
        const workspaceId = input.workspaceId ?? context.agent.workspaceId ?? undefined;
        const workspace = workspaceId ? await context.paseo.workspaces.ref(workspaceId).refresh() : null;
        if (workspaceId && !workspace) throw new Error(`无法确认目标 workspace ${workspaceId}。`);
        if (input.action === "undo" && (!workspaceId || !workspace
          || workspace.workspaceKind !== "worktree")) {
          throw new Error("undo 拒绝主 checkout 或非 worktree/无法确认类型的 workspace；必须提供有效的 worktree workspaceId。");
        }
        if (workspace && !workspace.workspaceDirectory) throw new Error("目标 workspace 没有有效的 workspaceDirectory，无法安全操作 Git。");
        const cwd = workspace?.workspaceDirectory || context.agent.cwd;
        const git = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
          const inherited = { ...process.env };
          for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
            "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete inherited[key];
          return (await runner("git", args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
            signal: context.signal, env: { ...inherited, ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true" } })).stdout;
        };
        try {
          if ((await git(["rev-parse", "--is-inside-work-tree"])).trim() !== "true") throw new Error("not inside work tree");
        } catch (error) {
          if (context.signal?.aborted) throw error;
          throw new Error(`目标目录不是 Git 工作区：${cwd}。`);
        }
        const root = (await git(["rev-parse", "--show-toplevel"])).trim();
        // git add/read-tree 必须覆盖整个 repository，而非 cwd 的子目录。
        const rootGit = async (args: string[], env: NodeJS.ProcessEnv = {}) => git(["-C", root, ...args], env);
        const namespace = `refs/paseo/attempts/${safeWorkspaceKey(workspaceId ? `workspace:${workspaceId}` : `cwd:${root}`)}/`;
        return await serialized(namespace, async () => {
          const resolveCommit = async (ref: string): Promise<string | null> => {
            try { return (await rootGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim(); }
            catch (error) { if (context.signal?.aborted) throw error; return null; }
          };
          const headSha = await resolveCommit("HEAD");
          const changedFiles = async (baseRef?: string): Promise<string[]> => {
            const files: string[] = [];
            if (headSha && baseRef) {
              const baseSha = await resolveCommit(baseRef);
              if (baseSha && baseSha !== headSha) {
                const mergeBase = (await rootGit(["merge-base", baseSha, headSha])).trim();
                files.push(...(await rootGit(["diff", "--no-renames", "--name-only", "-z", `${mergeBase}..${headSha}`])).split("\0"));
              }
            }
            if (headSha) {
              files.push(...(await rootGit(["diff", "--no-renames", "--name-only", "-z", "HEAD"])).split("\0"));
              files.push(...(await rootGit(["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD"])).split("\0"));
            } else {
              const entries = (await rootGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
              for (let index = 0; index < entries.length; index++) {
                const entry = entries[index];
                if (!entry) continue;
                files.push(entry.slice(3));
                if (/[RC]/.test(entry.slice(0, 2))) files.push(entries[++index]);
              }
            }
            files.push(...(await rootGit(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0"));
            return [...new Set(files.filter(Boolean).map(normalizeScopePath))].sort();
          };
          const refs = async () => {
            const names = (await rootGit(["for-each-ref", "--format=%(refname)", namespace])).trim().split("\n").filter(Boolean);
            return names.filter((name) => /^(kept|failed)-\d{4,}$/.test(name.slice(namespace.length)));
          };
          const snapshot = async (kind: "kept" | "failed", note?: string) => {
            const count = (await changedFiles()).length;
            const temporaryDir = await mkdtemp(join(tmpdir(), "paseo-checkpoint-"));
            const env = { GIT_INDEX_FILE: join(temporaryDir, "index"),
              GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "Paseo", GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "paseo@localhost",
              GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "Paseo", GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "paseo@localhost" };
            try {
              if (headSha) await rootGit(["read-tree", headSha], env);
              await rootGit(["add", "-A"], env);
              const treeSha = (await rootGit(["write-tree"], env)).trim();
              const branch = (await rootGit(headSha ? ["rev-parse", "--abbrev-ref", "HEAD"] : ["symbolic-ref", "--short", "HEAD"])).trim();
              const commitSha = (await rootGit(["commit-tree", treeSha, ...(headSha ? ["-p", headSha] : []),
                "-m", `Paseo ${kind} checkpoint${note ? `\n\n${note}` : ""}\n\nBranch: ${branch}`], env)).trim();
              const sequence = Math.max(0, ...(await refs()).filter((ref) => ref.startsWith(`${namespace}${kind}-`))
                .map((ref) => Number(ref.slice(ref.lastIndexOf("-") + 1)))) + 1;
              const ref = `${namespace}${kind}-${String(sequence).padStart(4, "0")}`;
              await rootGit(["update-ref", ref, commitSha, ""]);
              return { ref, commitSha, headSha, changedCount: count, note: note ?? "" };
            } finally {
              try { await removeTemporaryDir(temporaryDir, { recursive: true, force: true }); } catch (error) {
                console.warn(`[paseo-profile-dispatch] 临时索引目录清理失败：${temporaryDir}`, error);
              }
            }
          };
          let result: Record<string, unknown>;
          if (input.action === "scope_check") {
            let baseRef = input.baseRef;
            if (!baseRef) baseRef = workspace?.baseBranch && await resolveCommit(workspace.baseBranch) ? workspace.baseBranch : "HEAD";
            if (input.baseRef && !await resolveCommit(input.baseRef)) throw new Error(`无法解析 baseRef ${input.baseRef}。`);
            const files = await changedFiles(baseRef);
            const frozenViolations = files.filter((path) => input.frozenPaths?.some((glob) => matchesScopeGlob(path, glob)));
            const outsideAllowedViolations = input.allowedPaths?.length
              ? files.filter((path) => !input.allowedPaths!.some((glob) => matchesScopeGlob(path, glob))) : [];
            result = { ok: frozenViolations.length === 0 && outsideAllowedViolations.length === 0,
              action: input.action, workspaceId: workspaceId ?? null, baseRef, changedFiles: files, frozenViolations, outsideAllowedViolations };
          } else if (input.action === "keep") {
            result = { action: input.action, ...await snapshot("kept", input.note) };
          } else if (input.action === "undo") {
            const available = (await refs()).filter((ref) => ref.startsWith(`${namespace}kept-`))
              .sort((left, right) => Number(left.slice(left.lastIndexOf("-") + 1)) - Number(right.slice(right.lastIndexOf("-") + 1)));
            const target = input.targetRef ?? available.at(-1);
            if (input.targetRef && (!input.targetRef.startsWith(`${namespace}kept-`)
              || !/^kept-\d{4,}$/.test(input.targetRef.slice(namespace.length)))) throw new Error("非法 targetRef，必须是当前 workspace 的 kept Ref。");
            if (!target || !available.includes(target) || !await resolveCommit(target)) throw new Error("没有可用的 kept 检查点，工作区未修改。");
            const parent = await resolveCommit(`${target}^`);
            if (!parent) throw new Error("kept 检查点没有 parent HEAD（初始无 commit 仓库），无法 undo；工作区未修改。");
            const message = await rootGit(["show", "-s", "--format=%B", target]);
            const keptBranch = parseCheckpointMessage(message.trimEnd()).branch;
            const currentBranch = (await rootGit(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
            if (keptBranch && currentBranch !== keptBranch) throw new Error(`undo 分支不一致（kept=${keptBranch}，当前=${currentBranch}），可能已切分支或 rebase，工作区未被修改。`);
            try { await rootGit(["merge-base", "--is-ancestor", parent, "HEAD"]); } catch (error) {
              if (context.signal?.aborted) throw error;
              throw new Error(`undo 无法确认 kept parent 是当前 HEAD 的祖先，可能已切分支或 rebase，工作区未被修改：${error instanceof Error ? error.message : String(error)}`);
            }
            const tree = (await rootGit(["rev-parse", "--verify", "--end-of-options", `${target}^{tree}`])).trim();
            const archived = await snapshot("failed", input.note);
            try {
              await rootGit(["reset", "--hard", parent]);
              await rootGit(["clean", "-fd"]);
              await rootGit(["read-tree", "--reset", "-u", tree]);
              await rootGit(["reset", "--mixed", parent]);
            } catch (error) {
              throw new Error(`undo 恢复失败：${error instanceof Error ? error.message : String(error)}。archivedFailedRef: ${archived.ref}；工作区可能处于中间状态。失败现场已归档，可用 git diff ${target} ${archived.ref} 复盘；排除错误或取消原因后，可重跑 workspace_checkpoint({ action: "undo", workspaceId: ${JSON.stringify(workspaceId)}, targetRef: ${JSON.stringify(target)} }) 恢复。`);
            }
            result = { action: input.action, restoredRef: target, restoredHead: parent, archivedFailedRef: archived.ref,
              diffCommand: `git diff ${target} ${archived.ref}` };
          } else {
            const entries = [];
            for (const ref of (await refs()).sort((left, right) => left.split("-").slice(0, -1).join("-").localeCompare(right.split("-").slice(0, -1).join("-"))
              || Number(left.slice(left.lastIndexOf("-") + 1)) - Number(right.slice(right.lastIndexOf("-") + 1)))) {
              const sha = await resolveCommit(ref);
              const committedAt = (await rootGit(["show", "-s", "--format=%cI", ref])).trim();
              const message = (await rootGit(["show", "-s", "--format=%B", ref])).trimEnd();
              entries.push({ ref, sha, committedAt, ...parseCheckpointMessage(message) });
            }
            result = { action: input.action, workspaceId: workspaceId ?? null, refs: entries };
          }
          return { structuredContent: result, text: JSON.stringify(result, null, 2) };
        });
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
