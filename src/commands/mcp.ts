import { resolveRuntimeConfig } from "../config/env.js";
import { startStdioMcpServer } from "../mcp/server.js";

export async function runMcpCommand(options: { noSpend?: boolean; userDataDir?: string }): Promise<void> {
  const config = resolveRuntimeConfig({
    noSpend: options.noSpend,
    userDataDir: options.userDataDir
  });
  await startStdioMcpServer(config);
}
