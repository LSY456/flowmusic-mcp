import { resolveRuntimeConfig } from "../config/env.js";
import { startHttpMcpServer } from "../mcp/http-server.js";
import { startStdioMcpServer } from "../mcp/server.js";

export async function runMcpCommand(options: {
  noSpend?: boolean;
  userDataDir?: string;
  http?: boolean;
  host?: string;
  port?: number;
  token?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({
    noSpend: options.noSpend,
    userDataDir: options.userDataDir
  });

  if (options.http) {
    const running = await startHttpMcpServer(config, {
      host: options.host,
      port: options.port,
      token: options.token
    });
    process.stderr.write(
      `[flowmusic-mcp] Streamable HTTP MCP server listening at ${running.url} (health: ${running.healthUrl}, noSpend=${config.noSpend}, tools=${running.registeredTools.length})\n`
    );

    let closing = false;
    const shutdown = () => {
      if (closing) {
        return;
      }
      closing = true;
      void running.close().finally(() => {
        process.exit(0);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return;
  }

  await startStdioMcpServer(config);
}
