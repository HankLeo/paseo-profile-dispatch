`paseo-profile-dispatch` 是仅在 daemon 运行的 Paseo 插件，为支持插件工具的顶层 Agent 提供 `create_agent_from_profile`（按 Profile 派发）、`manage_plan`（轻量任务图与审查反馈）、`workspace_checkpoint`（宿主 ScopeCheck 与隐藏 Git Ref 检查点）、`manage_lessons`（个人本地 ADE 经验）和 `profile_usage_stats`（Profile 使用统计与减法报表）。仅使用 Node 内置模块和已有 SDK / `zod`，没有新增 npm 依赖。

每次派发通过 SDK 读取最新 daemon 配置中的 `agentProfiles` 与 provider 定义，保留 Profile 的模型、模式、思考选项、系统提示和 provider options。对直接或间接继承 ACP 的 provider（包括 `magent`、`dsh`），插件会将非空系统提示前置到本次初始任务中，同时保留配置字段；对原生支持系统提示的 provider（如 `codex`、`opencode`、`claude`）保持原始任务文本不变。

插件要求 Paseo 0.22.4 或更新版本，目标 provider 需要已配置且可用。工具仅操作当前宿主机，可指定已有 workspace，省略时使用父 Agent 的 workspace；派发没有 workspace 时使用父 Agent 的工作目录。经插件派发的 Worker（包括 detached Worker）以及 background 会话完全不注入这五个工具，且插件不修改 Worker 的原生子代理环境。

host 设置文档 `dispatch` 使用带默认值的对象 schema，兼容旧配置中的额外字段；三台 Paseo host（本机 Mac、线上 8C16G 沙箱、Hank's MacBook Pro）各自读取本机设置和 Profile，无需修改已有 Profile 的模型、权限或 provider options。

| 设置 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `disableTopLevelMagentSubagents` | `false` | 开启后，顶层 `magent` 使用 `GROK_SUBAGENTS=0`；Worker 不受影响。 |
| `blockedModelPrefixes` | `["restricted-vendor/", "quota-proxy/"]` | 字符串数组；每项 trim 后须非空且不能只包含 `/`。仅限制 `custom`，空数组关闭额度限制。 |
| `maxActiveWorkers` | `4` | 非负整数；限制同派发者的活跃 Worker（含 detached），`0` 关闭。 |
| `blockWritableMainCheckout` | `true` | 阻止在 `checkout`/`local_checkout` 派发可写 Profile，不依赖 projectKind。 |
| `enforceCrossFamilyReview` | `true` | 审查/顾问与被审编码 Worker 必须使用不同已识别模型家族。 |
| `requirePlanForMultiWorker` | `true` | 目标 workspace 已有未归档可写编码 Worker 时再次派发要求 Plan；首个 Worker 和没有编码 Worker 的纯只读侦察扇出放行。 |
| `injectLessons` | `true` | 派发自动注入未过期、匹配实际 Profile 的项目与 host 经验。 |
| `enableAutoFallback` | `true` | 具名 Profile 创建失败或已熔断时，最多单跳切换同权降级 Profile。 |
| `circuitBreakerThreshold` | `3` | 非负整数；连续创建失败达到阈值后熔断，`0` 关闭。 |
| `circuitBreakerCooldownMs` | `600000`（10 分钟） | 整数且至少 `1000`；熔断冷却期。 |
| `fallbackProfiles` | `{ "deep-coder": "fast-coder" }` | Profile ID 到降级 Profile ID 的映射；自动降级须通过同权、备选熔断、隔离和跨家族校验。 |

工具使用严格入参 schema，拒绝未知字段。基础入参为非空 `profileId`、1–60 字符的 `title`、非空 `initialPrompt`，可选非空 `workspaceId`、布尔 `detached` 与字符串业务 `labels`。用户标签不能覆盖 `paseo.*` 系统标签。

具名 Profile 不接受任何 `custom*` 覆盖参数，也禁止传入 `allowBlockedQuotaPrefix`（即使为 `false`）。`custom` 逃生舱要求非空且非纯空白的 `customReason` 与 `customProvider`；`customProvider` 支持纯 provider 或 `provider/model`，保留模型中的后续路径。可选覆盖项为 `customModeId`、`customThinkingOptionId`、`customSystemPrompt` 与 JSON 安全的 `customOptions`。

| 新增入参 | 约束与作用 |
| --- | --- |
| `allowBlockedQuotaPrefix?: boolean` | 仅 `custom` 可传；只有用户明确授权稀缺额度后才设为 `true`，并在 `customReason` 说明。 |
| `allowMainCheckout?: boolean` | 用户明确要求直接在当前 Git 主 checkout 修改时设为 `true`。 |
| `reviewingAgentId?: string` | 非空的被审编码 Worker ID；优先精确查询，找不到或读取失败明确报错。 |
| `allowSameModelFamily?: boolean` | 确需同源审查时设为 `true`，跳过跨家族检查。 |
| `resetCircuitBreaker?: boolean` | 设为 `true`，在派发检查前重置当前 scope 与 Profile 的失败记录。 |
| `autoFallback?: boolean` | 未传时跟随 host `enableAutoFallback`，`false` 关闭本次降级，`true` 显式开启；`custom` 永不自动降级。 |
| `planTaskId?: string` | 已有 Plan 时必填；任务须为 `ready` 或 `failed` 且依赖全部 `done`，成功创建后置 `running`、`attempt += 1`、写入 `agentId` 与 `ownerProfile`。 |
| `skipPlan?: boolean` | 显式跳过 Plan 关联及多 Worker 约束，写入 `metadata.profileDispatch.overrides`；`true` 时不能同时传 `planTaskId`。无 Plan 时传 `planTaskId` 也明确拒绝。 |

Agent 创建前执行五项硬护栏。设置与 Profile/额度解析后先检查熔断；禁用自动降级时熔断直接拒绝，启用时仍检查前置护栏并校验备选：

1. **稀缺额度**：仅检查未显式授权的 `custom`。同时匹配原始 `customProvider`、解析后的 `provider/model`、模型名、DSH JSON 数组中的每个字符串，以及 provider 的所有 `extends` 祖先（兼容 raw/SDK 配置并防环）；按大小写不敏感的路径段或子串匹配限制前缀，非法 JSON 仍检查原始字符串。具名 Profile 保持 host 已配置的额度选择。
2. **活跃 Worker 上限**：所有派发（含 `detached`）查询 `initializing`/`running` 且未归档的 Agent，按父级标签或 `profile-dispatch.dispatcher` 等于当前派发者 ID 二次过滤并按 ID 去重。数量达到上限时拒绝创建，列出每个活跃 Worker 的 ID、标题、Profile、状态；列表 `hasMore` 为 true 时保守按达到上限拦截，提示等待完成或清理。同派发者跨工具实例的调用按父 Agent ID 串行执行，本批次成功创建但 SDK 列表尚未反映的 Worker 也占用名额，防止并发调用突破上限；其他派发者使用独立队列，批次结束清理临时名额。
3. **workspace 隔离**：可写 Profile 的目标 workspace 若为 `checkout` 或 `local_checkout`，则拒绝创建，不依赖 `projectKind`。先用 `create_workspace({ isolation: "worktree", mode: "branch-off", branchName: "feature/<描述>" })` 创建隔离 worktree，再传 `workspaceId`；用户明确要求直接修改时可用 `allowMainCheckout`。`worktree`、`directory` 或没有目标 workspace 时放行；有目标 ID 但刷新返回 null（如工作区不存在或对插件不可见）时明确报错，提示确认 workspaceId、创建隔离 worktree 或按用户要求显式启用 `allowMainCheckout`。只读豁免包括忽略大小写的 `plan`/`read-only`/`readonly`/`read_only` 模式、`options.sandbox_mode === "read-only"`，以及 `cr-reviewer`、`scout`、`architect`、`deep-research` 和所有 `advisor-*` 角色。因此容器沙箱的 `advisor-gpt` 即使配置 `full-access` 也按角色豁免，权限配置保持原样。
4. **跨模型家族审查**：适用于 `cr-reviewer`、`advisor-*` 或显式传 `reviewingAgentId` 的派发。未指定 ID 时，在目标 workspace 的未归档编码 Worker 中排除父 Agent、无 Profile 标签、只读角色/模式及 `verifier`，取 `updatedAt || createdAt` 最新者。识别 `gpt`（含独立 `o1`/`o3`/`o4`）、`deepseek`、`glm`、`kimi`/`moonshot`、`gemini`、`claude`、`minimax`、`longcat`、`qwen`、`grok`，兼容 DSH JSON 数组（包括 `["channel-a","gateway-alt/vendor/deepseek-v3-fast"]` 的通道/模型格式：忽略未知通道，已识别家族去重后唯一即采用，零个或多个冲突家族返回未知）、多段路径 的 `vendor/.../gpt-5.1-pro` 多段路径和 `[1m]` 后缀。空/default 模型按 `codex → gpt`、`dsh → deepseek` 识别；未知、混合家族或没有编码目标时跳过。双方同属已识别家族时拒绝，按 daemon 最新配置推荐不同家族的审查/顾问 Profile；可显式用 `allowSameModelFamily` 放行。
5. **连续创建失败熔断**：所有工具实例共享进程内状态，按 `<workspaceId 或父 Agent cwd>::<profileId>` 隔离。只有实际 `agents.create` 抛错且调用未被用户中断（signal 未 aborted）才递增，前置参数、护栏或配置检查失败不计入；创建成功清零。达到阈值且仍在冷却期时不调用创建，返回次数、最近报错和剩余冷却秒数；冷却到期自动清零并允许重试。失败和熔断错误均按映射建议降级 Profile，存在时附名称与 notes 摘要，并提示排查后使用 `resetCircuitBreaker`。进程重启清空状态。

`create_agent_from_profile` 仅负责按 Profile 创建 Agent（默认绑定父级 `parent`，`detached: true` 时创建独立 Agent），不注册插件自研回调，返回结果中 `subscribed` 为 `false`。创建完成后如需接收完成、异常、权限请求或关闭通知，由父 Agent 调用 Paseo 原生 `subscribe_agent` 建立持久化订阅，其余生命周期、通知投递与结果读取均沿用 Paseo 原生逻辑。

创建期自动降级仅处理具名主 Profile 已在冷却期（未 reset）或实际 `agents.create` 抛错且 signal 未 aborted；参数、额度、并发、隔离、Plan 和跨家族前置错误均不触发。备选必须在本次刷新配置中存在、不同于主 Profile 且同为只读或同为可写，并未熔断；重新检查主 checkout 隔离及跨家族审查（保留原角色的审查要求）。仅尝试一次，不沿备选映射继续接力。成功使用备选全部配置与匹配经验，标签及 Plan `ownerProfile` 写实际 ID；返回和 `metadata.profileDispatch` 含 `fallbackUsed: true`、`requestedProfileId`、`fallbackReason`。校验失败保留原始报错并说明未降级原因，双创建失败分别记录熔断并返回两次错误。

`profile_usage_stats` 默认 `action: report`、`staleDays: 30`（整数 1–365）、`backfill: false`，严格拒绝未知入参。读取当前 `agentProfiles` 左连接本地聚合计数，按成功派发数、最近使用时间降序输出 `configuredProfiles`；状态按顺序判定：请求与派发均为零是 `never_used`，没有主动请求且成功派发全部为降级是 `fallback_only`，其余最近使用距今 ≥ staleDays（含仅失败记录）是 `stale`，否则 `active`。兜底备胎优先于闲置分类，避免误删。返回四档数量、`unusedCandidateIds`/`staleCandidateIds`、非 custom 的历史已删 `removedProfiles`、按次数排序的 `customProviders`，以及生成/回填时间；中文摘要提示主力、备胎、减法候选与 custom 高频选择，仅供决策，不修改配置。`action: reset` 必须显式 `confirmReset: true` 且不能 `backfill: true`，清零计数、去重 ID 和回填时间。

统计仅记录 `create_agent_from_profile` 的 Worker，不做 UI 手动会话弱匹配，无新回调。每次进入实际创建/降级的请求只累计一次主 Profile 的 `requestedCount`；成功累计实际 Profile 的 `dispatchedCount`，备选成功另加 `fallbackUsedCount`。实际主/备创建抛错分别加 `failureCount`，熔断直接降级不会重复记录主失败；前置校验/护栏拒绝和 aborted 不计数。记录请求、成功或失败的首次/最近时间及最近五个去重项目（每项最多 120 字符），复用已刷新的 workspace `projectId`/目录，否则用目标 workspace ID 或 cwd，不新增统计 RPC。custom 成功按完整 customProvider 累计次数并在派发 metadata 保留 provider/model。所有实时统计读写异常仅 console.warn，不改变派发结果。

`backfill: true` 按每页 200 扫描历史 Agent（含 archived 与 background），只接受 `profile-dispatch.profile` 标签或 `metadata.profileDispatch`；metadata 优先恢复实际/请求 Profile、fallbackUsed、createdAt（回退 Agent 时间）、custom provider/model，项目使用 workspaceId 或 cwd，按时间升序聚合。成功 Agent ID 与实时派发共享去重，重复回填严格幂等；不推断历史创建失败。游标防环/缺失、50 页上限和去重容量满均返回 `backfillResult.truncated: true`，同时给出 scannedAgents/addedAgents。

version 1 聚合 JSON 位于 `$PASEO_HOME/plugin-data/paseo-profile-dispatch/profile-usage.json`，复用 Plan 的 home 展开、目录 `0700`、文件 `0600`、`wx` 临时文件加 rename 原子落盘及全路径跨 store 进程内锁；不保存无限流水。`recordedAgentIds` 上限 5000，实时派发保留最新；回填容量满时不新增、不驱逐已有 ID，避免反复回填导致重复计数。超过实时 ID 保留窗口的更早历史无法与实时计数严格核对，容量满时应把截断报表作为有限窗口参考，或显式 reset 后重新回填。

`manage_lessons` 仅存个人本地 ADE 对仓库或当前 host 的协作偏好与环境避坑，由顶层主 Agent 维护，不进入团队仓库、不修改 `CLAUDE.md`。严格入参支持 `add/list/update/remove/compact`：写操作指定 `scope: project/host`，`list` 默认 `all` 并支持 `profileId` 与 `includeExpired`（默认 false）。项目键优先 `projectKey`，否则刷新 `workspaceId`（默认当前 workspace）取 `projectId`、`workspaceDirectory`，最后用 cwd；文件键使用安全前缀与 SHA-256 短哈希，host 键固定为 `host`。数据在 `$PASEO_HOME/plugin-data/paseo-profile-dispatch/lessons/<scope-key>.json`，复用 Plan 的 home 展开，目录 `0700`、文件 `0600`，临时文件加 rename 原子落盘与跨 store 的 scope 进程内锁。

经验为 version 1 JSON，包含 `lessons` 与永不复用的 `nextLessonId`。每项含 `L-N`、trim 后 1–160 字符 content、默认 `["all"]` 的 profiles、可选 tags、创建/更新时间和过期时间；TTL 默认 60 天，可设 1–365 天。add 先清过期，忽略首尾和连续空白的重复文本更新原项 profiles/tags/TTL；单作用域最多 15 条，超限提示 compact/remove。update 按 scope 与 lessonId 更新 content/profiles/tags/ttlDays，remove 删除指定项；compact 无 LLM，清过期、按归一化文本保留较新项并合并 profiles、按 updatedAt 保留最多 15 条，返回 removedExpired/mergedDuplicates/remaining。

派发默认读取项目及 host 未过期且 profiles 含 all 或实际 profileId 的经验，项目优先，同级 updatedAt 降序，最多 8 条且整个格式化块 ≤1200 字符，按整条截断。以 `<local-ade-lessons source="local-history">` 包裹并声明本轮指令和代码事实优先，内容转义边界；追加 Worker 系统提示尾部，ACP 随系统提示前置到 initialPrompt。读取异常仅告警，返回 `lessonsInjectedCount`（含 0）；关闭 injectLessons 可停用。

所有 Worker（含 detached）写入 `profile-dispatch.profile` 与 `profile-dispatch.dispatcher` 标签，均覆盖用户同名标签，派发者 ID 不可伪造。启用的逃生开关写入 `metadata.profileDispatch.overrides`（仅 true 项，无开启项时省略）；插件不修改 daemon 的 Profile 或 provider 配置。会话打开和每次派发均读取最新 host 设置；读取失败、无效或超过 2 秒会记录告警并使用完整默认设置。`createProfileDispatchTool()` 零参调用仍兼容，使用默认设置。

`manage_plan` 的所有 action 均要求非空 `workspaceId`（默认当前 workspace），使用严格入参 schema，拒绝未知字段：

| action | 入参与行为 |
| --- | --- |
| `init` | `title`、非空 `tasks`；每项含唯一 `id`、`title`、`kind: impl/verify/review`、可选 `deps`、`ownerProfile`、`maxReviewCycles`（默认 3）。所有依赖须存在且无环；通过宿主 refresh 确认 workspace 存在，避免拼错 ID 产生孤儿 Plan。已有 Plan 须显式 `overwrite: true`。无依赖任务为 `ready`，其余为 `pending`。 |
| `get` | 返回 Plan 及 `readyTaskIds`、`openBlockingFeedback`、`incompleteTaskIds`；无 Plan 返回 `{ exists: false }`。 |
| `update_task` | `taskId`，可更新 `status`、`summary`、`agentId`、`ownerProfile`。任何任务标 done 均须自身依赖全部 done，且该任务发出的 open blocker/major 已闭环（不限 review 类型）；否则拒绝并列出依赖/FB 编号。完成后自动解锁依赖全完成的 pending 下游并返回 `newlyReadyTaskIds`。 |
| `add_feedback` | `fromTaskId`、`targetTaskId`、`severity: blocker/major/minor`、`detail`、可选 `location`。编号单调递增 `FB-N`；blocker/major 将目标置 ready 返工，并失效所有传递下游中已完成或待命的任务：依赖全 done 置 ready，否则 pending。例如 impl → verify → review 打回 impl 时，verify/review 均回 pending，避免保留过期 done。来源依赖目标或其他未完成前置时等待复审。目标 attempt 达 maxReviewCycles 时返回明确升级告警。 |
| `resolve_feedback` | `feedbackId`、`status: open/fixed/verified/wontfix`、可选 `note`（存 resolutionNote）。wontfix 用于误报结单，不计入未闭环阻塞项。返回目标剩余 `openBlockingCount`，全部 fixed/verified/wontfix 后提示发回原审查复审。 |
| `clear` | 幂等删除该 workspace 的 Plan。 |

Plan 使用 `version: 1` JSON，存于 `$PASEO_HOME/plugin-data/paseo-profile-dispatch/plans/<safeWorkspaceId>.json`。`PASEO_HOME` 支持 `~` 与 `~/`，默认 `~/.paseo`；安全文件名带 workspace ID hash 避免规范化碰撞，目录权限 `0700`、文件 `0600`。临时文件加 rename 原子落盘，按 workspace 的进程内串行锁覆盖更新及派发校验/创建/回写，重启保留数据。派发成功但 Plan 回写失败只返回/记录告警，保留已创建 Agent 的真实结果。

init/update_task/add_feedback/resolve_feedback 成功落盘及派发成功回写 running 后，通过 Workspace 原生 `setMetadata` 同步 `metadata["profileDispatch.planSummary"]`，供 paseo-kanban 跨 Host 直接读取。摘要含 title/total/done/ready/running/failed/openBlocking/updatedAt，openBlocking 仅计 open blocker 与 major；标题最多 80 字符，并按 UTF-8 JSON 总体积 <200 字节进一步裁剪。clear 在同一 workspace 锁内清文件并将该 key 设 null。宿主缺少或不支持 setMetadata、同步异常均仅告警，不影响工具或已创建 Agent，无消息中转及新增回调。

已有 Plan 且未传 `skipPlan: true` 时，所有 Profile 均需 `planTaskId`；缺失会列出 ready 任务，pending/running/done 或未完成依赖会拒绝派发。没有 Plan 时，多 Worker 约束仅在目标 workspace 已存在未归档、非父级、非只读、非 verifier 的编码 Worker 时触发（包括 detached、idle 编码 Worker）；纯只读 scout/advisor 侦察在没有编码 Worker 时可并行派发。Plan 回写不代替订阅或完成判定：主 Agent 仍须原生 `subscribe_agent`，读取结果后用 `update_task`/反馈工具推进闭环。

`workspace.archive.before` 对未完成任务或 open blocker/major 返回 `plan-incomplete` 警告，沿用 Paseo 原生归档确认；无 Plan 或全部闭环不告警。Plan 读取异常或 JSON/schema 损坏返回 `plan-unreadable` 警告，不 reject Hook。`workspace.archive.after` 自动清理 Plan 文件。入口的命名/默认导出 `contribute` 严格符合 SDK 单参 `PluginServerContribution`，测试通过 `createPluginContribution({ plans })` 注入存储。没有 batch 聚合、插件回调或自研消息投递，100% 沿用原生 `subscribe_agent`。

`workspace_checkpoint` 使用严格 `z.strictObject` 入参：必填 `action: scope_check/keep/undo/list`，可选 `workspaceId`、`baseRef`、`allowedPaths`、`frozenPaths`、短备注 `note`（最多 500 字符）、`targetRef`。有 workspace 时刷新宿主记录并使用其目录，scope_check/list 无 workspace 可回退当前 cwd；keep 也支持无 workspace 的仓库根目录命名空间，同仓库不同子目录共享检查点。undo 仅允许宿主确认的 worktree；checkout/local_checkout/directory/未知类型一律拒绝。所有 Git 命令通过 SDK `execCommand`，使用 30 秒超时、取消 signal 与非交互 `GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS=true`；剥离外部 GIT_DIR/WORK_TREE/INDEX_FILE/COMMON_DIR/NAMESPACE/OBJECT_DIRECTORY/ALTERNATE_OBJECT_DIRECTORIES 环境变量，避免干扰目标仓库。非 Git 目录明确报错。

| action | 行为与结构化结果 |
| --- | --- |
| `scope_check` | baseRef 默认可解析的 workspace baseBranch，否则 HEAD。汇总 merge-base 到 HEAD 的提交变更、HEAD 到工作区的变更、独立 diff --cached 的暂存变更、非忽略未跟踪文件（暂存新文件后删除/工作区还原 HEAD 也不会漏检）；初始无提交仓库兼容 porcelain status。路径去重为 POSIX 相对路径，改名同时检查两端。返回 `{ ok, action, workspaceId, baseRef, changedFiles, frozenViolations, outsideAllowedViolations }`。任何冻结命中或非空 allowedPaths 未命中为 `ok: false`，这是正常检查结果，不设置 isError；执行异常才 isError。未传规则或空规则仅列出真实变更。 |
| `keep` | 临时独立 `GIT_INDEX_FILE` 执行 read-tree、add -A、write-tree、commit-tree、update-ref，存全部非忽略文件内容；不修改真实 index、HEAD、分支或共享 stash。在隐藏 commit 末尾记录 Branch: 分支名 trailer，与 note 分离。finally 清理临时索引，清理失败只告警，不掩盖快照结果。返回 `{ action, ref, commitSha, headSha, changedCount, note }`。缺 Git 用户配置时使用默认身份。 |
| `undo` | 仅允许 refresh 确认 workspaceKind 为 worktree。targetRef 必须是本 scope 现存 kept Ref，省略取最新 kept。任何修改前校验当前分支与 kept Branch trailer 一致（旧 Ref 无 trailer 时跳过分支检查），再通过 merge-base --is-ancestor 确认 kept parent 是 HEAD 祖先；切分支/rebase 导致检查失败时拒绝且不归档、不改工作区。随后先无损归档当前失败文件为 failed Ref，再 reset --hard 到 kept parent、clean -fd、read-tree --reset -u kept tree、reset --mixed 到 parent。保留 .gitignore 忽略项（不使用 -x），恢复后文件改动为未暂存状态。返回 `{ action, restoredRef, restoredHead, archivedFailedRef, diffCommand }`。恢复四步中途失败/被取消时，错误带 archivedFailedRef、可能处于中间状态的说明及重跑 undo 指引。没有 kept 或 parent HEAD 时拒绝且不动工作区。 |
| `list` | 列出当前 scope 全部 kept/failed Ref，按类型及数字序号排序，含 `ref`、`sha`、`committedAt`、`note` 与 `branch`（旧无 trailer Ref 不含 branch）。 |

范围 glob 零依赖支持 `*`、`**`、`?`、单层 `{a,b}`（例如 `**/*.{ts,tsx}`、`tests/**`），处理前导 `./`/`/`。尾部 `/` 按目录展开：`tests/` 等价于 `tests/**`，匹配 `tests/a.ts` 与 `tests/sub/b.ts`，不匹配 `tests-extra/a.ts`。单条 glob 最多 256 字符，编译正则前折叠连续 `**/**` 为单个 `**`，brace 使用正则 alternatives 避免展开组合爆炸。隐藏 Ref 使用 `refs/paseo/attempts/<safeWorkspaceKey>/kept-0001` 与 `failed-0001`，workspace ID 或 Git 根目录的安全 hash 防跨 workspace 冲突，for-each-ref 计算各类型递增序号。Ref 在共享 Git 仓库内持久保留，工作区归档只清 Plan。检查点保证 Git 所表示的文件内容与模式，不保留暂存/未暂存的原始分层；忽略文件不进入快照，回滚保留它们。
