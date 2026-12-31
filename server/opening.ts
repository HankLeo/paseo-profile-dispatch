import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { DispatchSettings } from "./settings";

export function isWorker(request: Pick<PluginSessionOpenRequest, "labels" | "metadata">): boolean {
  return Boolean(request.labels?.["paseo.parent-agent-id"] || request.metadata?.profileDispatch);
}

export function prepareAgentOpen(
  request: PluginSessionOpenRequest,
  settings: DispatchSettings,
  tools: AgentToolDefinition | AgentToolDefinition[],
): PluginSessionOpenRequest | undefined {
  if (request.background) return;
  if (isWorker(request)) return;
  return {
    ...request,
    ...(request.capabilities.tools ? { tools: [...request.tools, ...(Array.isArray(tools) ? tools : [tools])] } : {}),
    ...(settings.disableTopLevelMagentSubagents && request.provider === "magent"
      ? { env: { ...request.env, GROK_SUBAGENTS: "0" } }
      : {}),
  };
}
