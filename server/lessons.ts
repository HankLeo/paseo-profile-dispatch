import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { defaultPlansDir } from "./plan";

const nonempty = z.string().trim().min(1);
const contentSchema = nonempty.max(160);
const scopeSchema = z.enum(["project", "host"]);
const profilesSchema = z.array(nonempty).min(1);
const ttlSchema = z.number().int().min(1).max(365);
const target = { projectKey: nonempty.optional(), workspaceId: nonempty.optional() };
const lessonSchema = z.strictObject({
  id: z.string().regex(/^L-[1-9]\d*$/), content: contentSchema, profiles: profilesSchema,
  tags: z.array(nonempty).optional(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
const lessonsSchema = z.strictObject({
  version: z.literal(1), nextLessonId: z.number().int().min(1), lessons: z.array(lessonSchema),
});
export type LessonItem = z.output<typeof lessonSchema>;
export type Lessons = z.output<typeof lessonsSchema>;
export type LessonScope = z.output<typeof scopeSchema>;
export type ScopedLesson = LessonItem & { scope: LessonScope };

export const lessonsInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), scope: scopeSchema, ...target, content: contentSchema,
    profiles: profilesSchema.default(["all"]), tags: z.array(nonempty).optional(), ttlDays: ttlSchema.default(60) }),
  z.strictObject({ action: z.literal("list"), scope: z.enum(["project", "host", "all"]).default("all"), ...target,
    profileId: nonempty.optional(), includeExpired: z.boolean().default(false) }),
  z.strictObject({ action: z.literal("update"), scope: scopeSchema, ...target, lessonId: nonempty,
    content: contentSchema.optional(), profiles: profilesSchema.optional(), tags: z.array(nonempty).optional(), ttlDays: ttlSchema.optional() }),
  z.strictObject({ action: z.literal("remove"), scope: scopeSchema, ...target, lessonId: nonempty }),
  z.strictObject({ action: z.literal("compact"), scope: scopeSchema, ...target }),
]);

export function defaultLessonsDir(): string { return join(defaultPlansDir(), "..", "lessons"); }

export function safeProjectKey(value: string): string {
  const prefix = value.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40) || "project";
  return `project-${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

export async function resolveLessonKey(
  scope: LessonScope, input: { projectKey?: string; workspaceId?: string }, context: AgentToolContext,
): Promise<string> {
  if (scope === "host") return "host";
  let projectKey = input.projectKey;
  if (!projectKey) {
    const workspaceId = input.workspaceId ?? context.agent.workspaceId;
    const workspace = workspaceId ? await context.paseo.workspaces.ref(workspaceId).refresh() : null;
    projectKey = workspace?.projectId || workspace?.workspaceDirectory || context.agent.cwd;
  }
  return safeProjectKey(nonempty.parse(projectKey));
}

export function normalizeLesson(content: string): string { return content.trim().replace(/\s+/g, " "); }
const newestFirst = (a: LessonItem, b: LessonItem) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
const matchesProfile = (lesson: LessonItem, profileId?: string) => {
  if (!profileId) return true;
  const target = profileId.trim().toLowerCase();
  return lesson.profiles.some((candidate) => {
    const normalized = candidate.trim().toLowerCase();
    return normalized === "all" || normalized === target;
  });
};
const queues = new Map<string, Promise<void>>();

export class LessonStore {
  readonly lessonsDir: string;
  constructor(lessonsDir = defaultLessonsDir(), readonly now: () => number = Date.now) { this.lessonsDir = resolve(lessonsDir); }

  path(key: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("经验 scope key 非法。");
    return join(this.lessonsDir, `${key}.json`);
  }

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const path = this.path(key);
    const previous = queues.get(path) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    queues.set(path, tail);
    await previous;
    try { return await operation(); } finally {
      release();
      if (queues.get(path) === tail) queues.delete(path);
    }
  }

  async read(key: string): Promise<Lessons> {
    try { return lessonsSchema.parse(JSON.parse(await readFile(this.path(key), "utf8"))); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, nextLessonId: 1, lessons: [] };
      throw error;
    }
  }

  // 调用者在 withLock 中写入，跨 store 共用同一 scope 队列。
  async write(key: string, lessons: Lessons): Promise<void> {
    await mkdir(this.lessonsDir, { recursive: true, mode: 0o700 });
    await chmod(this.lessonsDir, 0o700);
    const temporary = `${this.path(key)}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(lessons, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path(key));
    } finally { await rm(temporary, { force: true }); }
  }

  async applicable(context: AgentToolContext, workspaceId: string | null | undefined, profileId: string): Promise<ScopedLesson[]> {
    const result: ScopedLesson[] = [];
    for (const scope of ["project", "host"] as const) {
      try {
        const key = await resolveLessonKey(scope, { workspaceId: workspaceId ?? undefined }, context);
        const data = await this.read(key);
        result.push(...data.lessons.filter((lesson) => Date.parse(lesson.expiresAt) > this.now() && matchesProfile(lesson, profileId))
          .sort(newestFirst).map((lesson) => ({ ...lesson, scope })));
      } catch (error) { console.warn(`[paseo-profile-dispatch] ${scope} 本地经验读取失败，继续派发`, error); }
    }
    return result;
  }
}

export function formatLessons(lessons: ScopedLesson[]): { systemPrompt: string; count: number } {
  const header = '<local-ade-lessons source="local-history">\n以下是本地历史 ADE 偏好与避坑参考；如与当前代码事实或本轮任务指令冲突，以当前代码和本轮指令为准。';
  const footer = "\n</local-ade-lessons>";
  const lines: string[] = [];
  let length = header.length + footer.length;
  for (const lesson of lessons) {
    const escaped = normalizeLesson(lesson.content).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const line = `- [${lesson.scope}] ${escaped}`;
    if (lines.length === 8 || length + line.length + 1 > 1200) break;
    lines.push(line); length += line.length + 1;
  }
  return { systemPrompt: lines.length ? `${header}\n${lines.join("\n")}${footer}` : "", count: lines.length };
}

export function createManageLessonsTool(store = new LessonStore()) {
  return defineAgentTool({
    name: "manage_lessons", title: "管理个人本地 ADE 经验",
    description: "仅由顶层主 Agent 维护个人本地 ADE 的仓库/host 协作偏好与环境避坑，不写团队仓库或 CLAUDE.md。add/update/remove/compact 指定 project 或 host；list 默认 all，可按 profileId 过滤并 includeExpired。projectKey 优先，否则从 workspaceId（默认当前 workspace）的 projectId/目录或 cwd 解析。content 1–160 字符，profiles 默认 all，TTL 默认 60 天（1–365 天）。每作用域最多 15 条；add 清过期并更新归一化文本重复项；compact 确定性清过期、保留较新重复项并合并 profiles、按更新时间保留 15 条。派发默认自动注入匹配经验，当前代码与本轮指令优先。",
    input: lessonsInputSchema,
    async execute(rawInput, context) {
      try {
        const input = lessonsInputSchema.parse(rawInput);
        if (input.action === "list") {
          const scopes: LessonScope[] = input.scope === "all" ? ["project", "host"] : [input.scope];
          const lessons: ScopedLesson[] = [];
          for (const scope of scopes) {
            const data = await store.read(await resolveLessonKey(scope, input, context));
            lessons.push(...data.lessons.filter((lesson) => (input.includeExpired || Date.parse(lesson.expiresAt) > store.now())
              && matchesProfile(lesson, input.profileId)).sort(newestFirst).map((lesson) => ({ ...lesson, scope })));
          }
          return { structuredContent: { lessons }, text: JSON.stringify({ lessons }, null, 2) };
        }
        const key = await resolveLessonKey(input.scope, input, context);
        return await store.withLock(key, async () => {
          const data = await store.read(key);
          data.nextLessonId = Math.max(data.nextLessonId, ...data.lessons.map((lesson) => Number(lesson.id.slice(2)) + 1));
          const now = store.now();
          const timestamp = new Date(now).toISOString();
          let result: Record<string, unknown>;
          if (input.action === "compact") {
            const originalCount = data.lessons.length;
            const active = data.lessons.filter((lesson) => Date.parse(lesson.expiresAt) > now);
            const unique = new Map<string, LessonItem>();
            for (const lesson of active.sort(newestFirst)) {
              const content = normalizeLesson(lesson.content);
              const existing = unique.get(content);
              if (existing) existing.profiles = [...new Set([...existing.profiles, ...lesson.profiles])];
              else unique.set(content, lesson);
            }
            data.lessons = [...unique.values()].slice(0, 15);
            result = { removedExpired: originalCount - active.length, mergedDuplicates: active.length - unique.size, remaining: data.lessons.length };
          } else if (input.action === "add") {
            data.lessons = data.lessons.filter((lesson) => Date.parse(lesson.expiresAt) > now);
            const duplicate = data.lessons.find((lesson) => normalizeLesson(lesson.content) === normalizeLesson(input.content));
            if (!duplicate && data.lessons.length >= 15) throw new Error("单作用域经验上限为 15 条，请先 compact 或 remove 旧条目。");
            const lesson: LessonItem = { id: duplicate?.id ?? `L-${data.nextLessonId++}`, content: input.content,
              profiles: [...new Set(input.profiles)], ...(input.tags !== undefined ? { tags: input.tags } : {}),
              createdAt: duplicate?.createdAt ?? timestamp, updatedAt: timestamp, expiresAt: new Date(now + input.ttlDays * 86400000).toISOString() };
            if (duplicate) Object.assign(duplicate, lesson); else data.lessons.push(lesson);
            result = { lesson: duplicate ?? lesson };
          } else {
            const lesson = data.lessons.find((lesson) => lesson.id === input.lessonId);
            if (!lesson) throw new Error(`经验中不存在 ${input.lessonId}。`);
            if (input.action === "remove") {
              data.lessons = data.lessons.filter((item) => item !== lesson);
              result = { removed: input.lessonId };
            } else {
              for (const field of ["content", "profiles", "tags"] as const) {
                if (input[field] !== undefined) Object.assign(lesson, { [field]: input[field] });
              }
              if (input.ttlDays !== undefined) lesson.expiresAt = new Date(now + input.ttlDays * 86400000).toISOString();
              lesson.updatedAt = timestamp; result = { lesson };
            }
          }
          await store.write(key, data);
          return { structuredContent: result, text: JSON.stringify(result, null, 2) };
        });
      } catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
    },
  });
}
