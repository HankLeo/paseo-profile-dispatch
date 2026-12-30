import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createProfileDispatchTool } from "./server/dispatch";
import { isWorker, prepareAgentOpen } from "./server/opening";
import { dispatchSettings, readDispatchSettings, readOpenSettings } from "./server/settings";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(dispatchSettings);
  const readSettings = () => readDispatchSettings(settings);
  const tool = createProfileDispatchTool(readSettings);
  const stopOpen = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    if (isWorker(request)) return;
    return prepareAgentOpen(request, await readOpenSettings(readSettings), tool);
  });
  return () => {
    stopOpen();
  };
}
