import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ProviderRegistry } from "../adapters/base.js";
import { FlowMusicAdapter } from "../adapters/flowmusic.js";
import { GeminiApiAdapter } from "../adapters/gemini-api.js";
import { GeminiMusicAdapter } from "../adapters/gemini-music.js";
import { createBrowserSessionPool, type BrowserSessionPool } from "../browser/session-pool.js";
import { PACKAGE_VERSION, type RuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { SerialTaskQueue } from "../core/queue.js";
import { createAsyncJobStore, type AsyncJobStore } from "./jobs.js";
import { registerFlowMusicTools } from "./tools.js";

export interface FlowMusicServerBundle {
  server: McpServer;
  registeredTools: string[];
  budget: BudgetGuard;
  queue: SerialTaskQueue;
  registry: ProviderRegistry;
  sessionPool: BrowserSessionPool;
  jobStore: AsyncJobStore;
  close: () => Promise<void>;
}

export function createDefaultRegistry(config?: Pick<RuntimeConfig, "geminiApiKey" | "geminiApiBaseUrl" | "proxy">): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(new FlowMusicAdapter());
  registry.register(new GeminiMusicAdapter());
  registry.register(
    new GeminiApiAdapter(
      config
        ? {
            apiKey: config.geminiApiKey,
            baseUrl: config.geminiApiBaseUrl,
            proxy: config.proxy
          }
        : {}
    )
  );
  return registry;
}

export function createFlowMusicMcpServer(config: RuntimeConfig): FlowMusicServerBundle {
  const server = new McpServer({
    name: "flowmusic-mcp",
    version: PACKAGE_VERSION
  });

  const budget = new BudgetGuard({
    noSpend: config.noSpend,
    maxCredits: config.maxCredits,
    maxUsd: config.maxUsd
  });
  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry(config);
  const jobStore = createAsyncJobStore();
  const sessionPool = createBrowserSessionPool({
    idleTtlMs: config.browserIdleTtlMs,
    launchOptions: {
      userDataDir: config.userDataDir,
      proxy: config.proxy,
      chromePath: config.chromePath,
      cdpUrl: config.cdpUrl,
      headless: true
    }
  });

  const registeredTools = registerFlowMusicTools(server, {
    config,
    budget,
    queue,
    registry,
    sessionPool,
    jobStore
  });

  const close = async () => {
    await sessionPool.closeNow();
    await server.close().catch(() => {});
  };

  return { server, registeredTools, budget, queue, registry, sessionPool, jobStore, close };
}

export async function startStdioMcpServer(config: RuntimeConfig): Promise<void> {
  const { server, registeredTools, close } = createFlowMusicMcpServer(config);
  const transport = new StdioServerTransport();

  let closing = false;
  const handleShutdown = () => {
    if (closing) {
      return;
    }
    closing = true;
    void close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);

  await server.connect(transport);

  // 日志仅输出到 stderr，严禁污染 MCP stdio JSON-RPC 通道
  process.stderr.write(
    `[flowmusic-mcp] stdio server ready (noSpend=${config.noSpend}, maxCredits=${config.maxCredits}, idleTtlMs=${config.browserIdleTtlMs}, tools=${registeredTools.join(",")})\n`
  );
}
