`paseo-profile-dispatch` 是仅在 daemon 运行的 Paseo 插件，为支持插件工具的顶层 Agent 提供 `create_agent_from_profile`，按 Profile 派发子 Worker。

每次派发通过 SDK 读取最新 daemon 配置中的 `agentProfiles` 与 provider 定义，保留 Profile 的模型、模式、思考选项、系统提示和 provider options。对于直接或间接继承 ACP 的 provider，以及 `magent`、`dsh`，插件会将非空系统提示前置到本次初始任务中，同时保留配置字段。

插件要求 Paseo 0.22.4 或更新版本，目标 provider 需要已配置且可用。工具仅操作当前宿主机，可指定已有 workspace，省略时使用父 Agent 的 workspace；没有 workspace 时使用父 Agent 的工作目录。经插件派发的 Worker，包括 detached Worker，不会获得本插件的派发工具，且插件不修改其原生子代理环境。

host 设置文档 `dispatch` 提供两项设置：

- `disableTopLevelMagentSubagents` 默认 `false`。开启后，顶层 `magent` 会话使用 `GROK_SUBAGENTS=0`；Worker 不受此开关影响。
- `blockedModelPrefixes` 默认 `["restricted-vendor/", "quota-proxy/"]`，用于检查 custom 派发中的额度来源，兼容大小写、路径中段及 DSH JSON 数组模型格式。

具名 Profile 不接受 custom 覆盖参数，用户标签不能覆盖 `paseo.*` 系统标签。`custom` 逃生舱要求原因与 provider；命中受限前缀时，必须显式传 `allowBlockedQuotaPrefix: true`。该开关由调用方传入，插件无法独立核验用户授权。

默认 `detached: false` 并启用自动父级回调。完成、失败、取消、权限请求和未回流最终状态的关闭事件会排队发送给父 Agent；助手回复最多保留 3500 字符。用户解除父子关系后不再回流。`detached: true` 或 `subscribe: false` 不启用自动回调；如需监听，可调用 Paseo 的 `subscribe_agent`。同时传 `detached: true` 和 `subscribe: true` 会被拒绝。

插件保存派发 metadata 与业务标签，不修改 daemon 的 Profile 或 provider 配置。通知去重保存在进程内，重启会清空；turn 和权限请求各保留最近 500 条记录，最终状态与关闭记录保留最近 5000 条。会话打开时设置读取超过 2 秒会记录告警并使用默认值。
