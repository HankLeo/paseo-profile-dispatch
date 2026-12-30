`paseo-profile-dispatch` 是仅在 daemon 运行的 Paseo 插件，为支持插件工具的顶层 Agent 提供 `create_agent_from_profile`，按 daemon 配置的 `agentProfiles` 派发 Worker。

每次派发通过 SDK 读取最新 daemon 配置中的 `agentProfiles` 与 provider 定义，保留 Profile 的模型、模式、思考选项、系统提示和 provider options。对直接或间接继承 ACP 的 provider（包括 `magent`、`dsh`），插件会将非空系统提示前置到本次初始任务中，同时保留配置字段；对原生支持系统提示的 provider（如 `codex`、`opencode`、`claude`）保持原始任务文本不变。

插件要求 Paseo 0.22.4 或更新版本，目标 provider 需要已配置且可用。工具仅操作当前宿主机，可指定已有 workspace，省略时使用父 Agent 的 workspace；没有 workspace 时使用父 Agent 的工作目录。经插件派发的 Worker（包括 detached Worker）不会获得本插件的派发工具，且插件不修改其原生子代理环境。

host 设置文档 `dispatch` 使用带默认值的对象 schema，兼容旧配置中的额外字段；三台 Paseo host（本机 Mac、线上 8C16G 沙箱、Hank's MacBook Pro）各自读取本机设置和 Profile，无需修改已有 Profile 的模型、权限或 provider options。

| 设置 | 默认值 | 约束与作用 |
| --- | --- | --- |
| `disableTopLevelMagentSubagents` | `false` | 开启后，顶层 `magent` 使用 `GROK_SUBAGENTS=0`；Worker 不受影响。 |
| `blockedModelPrefixes` | `["restricted-vendor/", "quota-proxy/"]` | 字符串数组；每项 trim 后须非空且不能只包含 `/`。仅限制 `custom`，空数组关闭额度限制。 |
| `maxActiveWorkers` | `4` | 非负整数；限制同派发者的活跃 Worker（含 detached），`0` 关闭。 |
| `blockWritableMainCheckout` | `true` | 阻止在 `checkout`/`local_checkout` 派发可写 Profile，不依赖 projectKind。 |
| `enforceCrossFamilyReview` | `true` | 审查/顾问与被审编码 Worker 必须使用不同已识别模型家族。 |
| `circuitBreakerThreshold` | `3` | 非负整数；连续创建失败达到阈值后熔断，`0` 关闭。 |
| `circuitBreakerCooldownMs` | `600000`（10 分钟） | 整数且至少 `1000`；熔断冷却期。 |
| `fallbackProfiles` | `{ "deep-coder": "fast-coder" }` | Profile ID 到降级 Profile ID 的映射；仅建议切换，不自动创建降级 Agent。 |

工具使用严格入参 schema，拒绝未知字段。基础入参为非空 `profileId`、1–60 字符的 `title`、非空 `initialPrompt`，可选非空 `workspaceId`、布尔 `detached` 与字符串业务 `labels`。用户标签不能覆盖 `paseo.*` 系统标签。

具名 Profile 不接受任何 `custom*` 覆盖参数，也禁止传入 `allowBlockedQuotaPrefix`（即使为 `false`）。`custom` 逃生舱要求非空且非纯空白的 `customReason` 与 `customProvider`；`customProvider` 支持纯 provider 或 `provider/model`，保留模型中的后续路径。可选覆盖项为 `customModeId`、`customThinkingOptionId`、`customSystemPrompt` 与 JSON 安全的 `customOptions`。

| 新增入参 | 约束与作用 |
| --- | --- |
| `allowBlockedQuotaPrefix?: boolean` | 仅 `custom` 可传；只有用户明确授权稀缺额度后才设为 `true`，并在 `customReason` 说明。 |
| `allowMainCheckout?: boolean` | 用户明确要求直接在当前 Git 主 checkout 修改时设为 `true`。 |
| `reviewingAgentId?: string` | 非空的被审编码 Worker ID；优先精确查询，找不到或读取失败明确报错。 |
| `allowSameModelFamily?: boolean` | 确需同源审查时设为 `true`，跳过跨家族检查。 |
| `resetCircuitBreaker?: boolean` | 设为 `true`，在派发检查前重置当前 scope 与 Profile 的失败记录。 |

Agent 创建前执行五项硬护栏。设置与 Profile/额度解析后先检查熔断，再进行列表、workspace 和审查目标查询，熔断时避免额外 SDK 网络请求：

1. **稀缺额度**：仅检查未显式授权的 `custom`。同时匹配原始 `customProvider`、解析后的 `provider/model`、模型名、DSH JSON 数组中的每个字符串，以及 provider 的所有 `extends` 祖先（兼容 raw/SDK 配置并防环）；按大小写不敏感的路径段或子串匹配限制前缀，非法 JSON 仍检查原始字符串。具名 Profile 保持 host 已配置的额度选择。
2. **活跃 Worker 上限**：所有派发（含 `detached`）查询 `initializing`/`running` 且未归档的 Agent，按父级标签或 `profile-dispatch.dispatcher` 等于当前派发者 ID 二次过滤并按 ID 去重。数量达到上限时拒绝创建，列出每个活跃 Worker 的 ID、标题、Profile、状态；列表 `hasMore` 为 true 时保守按达到上限拦截，提示等待完成或清理。同派发者跨工具实例的调用按父 Agent ID 串行执行，本批次成功创建但 SDK 列表尚未反映的 Worker 也占用名额，防止并发调用突破上限；其他派发者使用独立队列，批次结束清理临时名额。
3. **workspace 隔离**：可写 Profile 的目标 workspace 若为 `checkout` 或 `local_checkout`，则拒绝创建，不依赖 `projectKind`。先用 `create_workspace({ isolation: "worktree", mode: "branch-off", branchName: "feature/<描述>" })` 创建隔离 worktree，再传 `workspaceId`；用户明确要求直接修改时可用 `allowMainCheckout`。`worktree`、`directory` 或没有目标 workspace 时放行；有目标 ID 但刷新返回 null（如工作区不存在或对插件不可见）时明确报错，提示确认 workspaceId、创建隔离 worktree 或按用户要求显式启用 `allowMainCheckout`。只读豁免包括忽略大小写的 `plan`/`read-only`/`readonly`/`read_only` 模式、`options.sandbox_mode === "read-only"`，以及 `cr-reviewer`、`scout`、`architect`、`deep-research` 和所有 `advisor-*` 角色。因此容器沙箱的 `advisor-gpt` 即使配置 `full-access` 也按角色豁免，权限配置保持原样。
4. **跨模型家族审查**：适用于 `cr-reviewer`、`advisor-*` 或显式传 `reviewingAgentId` 的派发。未指定 ID 时，在目标 workspace 的未归档编码 Worker 中排除父 Agent、无 Profile 标签、只读角色/模式及 `verifier`，取 `updatedAt || createdAt` 最新者。识别 `gpt`（含独立 `o1`/`o3`/`o4`）、`deepseek`、`glm`、`kimi`/`moonshot`、`gemini`、`claude`、`minimax`、`longcat`、`qwen`、`grok`，兼容 DSH JSON 数组（包括 `["channel-a","gateway-alt/vendor/deepseek-v3-fast"]` 的通道/模型格式：忽略未知通道，已识别家族去重后唯一即采用，零个或多个冲突家族返回未知）、多段路径 的 `vendor/.../gpt-5.1-pro` 多段路径和 `[1m]` 后缀。空/default 模型按 `codex → gpt`、`dsh → deepseek` 识别；未知、混合家族或没有编码目标时跳过。双方同属已识别家族时拒绝，按 daemon 最新配置推荐不同家族的审查/顾问 Profile；可显式用 `allowSameModelFamily` 放行。
5. **连续创建失败熔断**：所有工具实例共享进程内状态，按 `<workspaceId 或父 Agent cwd>::<profileId>` 隔离。只有实际 `agents.create` 抛错且调用未被用户中断（signal 未 aborted）才递增，前置参数、护栏或配置检查失败不计入；创建成功清零。达到阈值且仍在冷却期时不调用创建，返回次数、最近报错和剩余冷却秒数；冷却到期自动清零并允许重试。失败和熔断错误均按映射建议降级 Profile，存在时附名称与 notes 摘要，并提示排查后使用 `resetCircuitBreaker`。进程重启清空状态。

`create_agent_from_profile` 仅负责按 Profile 创建 Agent（默认绑定父级 `parent`，`detached: true` 时创建独立 Agent），不注册插件自研回调，返回结果中 `subscribed` 为 `false`。创建完成后如需接收完成、异常、权限请求或关闭通知，由父 Agent 调用 Paseo 原生 `subscribe_agent` 建立持久化订阅，其余生命周期、通知投递与结果读取均沿用 Paseo 原生逻辑。

所有 Worker（含 detached）写入 `profile-dispatch.profile` 与 `profile-dispatch.dispatcher` 标签，均覆盖用户同名标签，派发者 ID 不可伪造。启用的逃生开关写入 `metadata.profileDispatch.overrides`（仅 true 项，无开启项时省略）；插件不修改 daemon 的 Profile 或 provider 配置。会话打开和每次派发均读取最新 host 设置；读取失败、无效或超过 2 秒会记录告警并使用完整默认设置。`createProfileDispatchTool()` 零参调用仍兼容，使用默认设置。
