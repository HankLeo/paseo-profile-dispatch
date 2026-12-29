`paseo-profile-dispatch` 是仅在 daemon 运行的 Paseo 插件，为支持插件工具的顶层 Agent 提供 `create_agent_from_profile`，按 daemon 配置的 `agentProfiles` 派发 Worker。

每次派发通过 SDK 读取最新 daemon 配置中的 `agentProfiles` 与 provider 定义，保留 Profile 的模型、模式、思考选项、系统提示和 provider options。对直接或间接继承 ACP 的 provider（包括 `magent`、`dsh`），插件会将非空系统提示前置到本次初始任务中，同时保留配置字段；对原生支持系统提示的 provider（如 `codex`、`opencode`、`claude`）保持原始任务文本不变。

插件要求 Paseo 0.22.4 或更新版本，目标 provider 需要已配置且可用。工具仅操作当前宿主机，可指定已有 workspace，省略时使用父 Agent 的 workspace；没有 workspace 时使用父 Agent 的工作目录。经插件派发的 Worker（包括 detached Worker）不会获得本插件的派发工具，且插件不修改其原生子代理环境。

host 设置文档 `dispatch` 提供一项设置：

- `disableTopLevelMagentSubagents` 默认 `false`。开启后，顶层 `magent` 会话使用 `GROK_SUBAGENTS=0`；Worker 不受此开关影响。

具名 Profile 不接受 `custom*` 覆盖参数，用户标签不能覆盖 `paseo.*` 系统标签。`custom` 逃生舱要求提供非空 `customReason` 与 `customProvider`。

`create_agent_from_profile` 仅负责按 Profile 创建 Agent（默认绑定父级 `parent`，`detached: true` 时创建独立 Agent），不注册插件自研回调，返回结果中 `subscribed` 为 `false`。创建完成后如需接收完成、异常、权限请求或关闭通知，由父 Agent 调用 Paseo 原生 `subscribe_agent` 建立持久化订阅，其余生命周期、通知投递与结果读取均沿用 Paseo 原生逻辑。

插件仅保存最小派发 metadata 与业务标签，不修改 daemon 的 Profile 或 provider 配置。会话打开时设置读取超过 2 秒会记录告警并使用默认值。
