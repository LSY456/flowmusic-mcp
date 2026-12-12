import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ProviderRegistry } from "../adapters/base.js";
import { FlowMusicAdapter } from "../adapters/flowmusic.js";
import { GeminiMusicAdapter } from "../adapters/gemini-music.js";
import type { RuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { SerialTaskQueue } from "../core/queue.js";
import { registerFlowMusicTools } from "./tools.js";

export interface FlowMusicServerBundle {
  server: McpServer;
  registeredTools: string[];
  budget: BudgetGuard;
  queue: SerialTaskQueue;
  registry: ProviderRegistry;
}

export function createDefaultRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(new FlowMusicAdapter());
  registry.register(new GeminiMusicAdapter());
  return registry;
}

export function createFlowMusicMcpServer(config: RuntimeConfig): FlowMusicServerBundle {
  const server = new McpServer({
    name: "flowmusic-mcp",
    version: "0.1.0"
  });

  const budget = new BudgetGuard({
    noSpend: config.noSpend,
    maxCredits: config.maxCredits
  });
  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry();

  const registeredTools = registerFlowMusicTools(server, {
    config,
    budget,
    queue,
    registry
  });

  return { server, registeredTools, budget, queue, registry };
}

export async function startStdioMcpServer(config: RuntimeConfig): Promise<void> {
  const { server, registeredTools } = createFlowMusicMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // 日志仅输出到 stderr，严禁污染 MCP stdio JSON-RPC 通道
  process.stderr.write(
    `[flowmusic-mcp] stdio server ready (noSpend=${config.noSpend}, maxCredits=${config.maxCredits}, tools=${registeredTools.join(",")})\n`
  );
}
