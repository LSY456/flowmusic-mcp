import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBrowserSessionPool } from "../browser/session-pool.js";
import { PACKAGE_VERSION, type RuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { FlowMusicError } from "../core/errors.js";
import { SerialTaskQueue } from "../core/queue.js";
import { createAsyncJobStore } from "./jobs.js";
import { createDefaultRegistry } from "./server.js";
import { registerFlowMusicTools, selectToolsForMode, type McpToolDependencies } from "./tools.js";

export interface HttpMcpServerOptions {
  host?: string;
  port?: number;
  token?: string;
}

export interface RunningHttpMcpServer {
  host: string;
  port: number;
  url: string;
  healthUrl: string;
  registeredTools: string[];
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function isAuthorized(req: http.IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return false;
  }
  const actual = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * 启动基于 Streamable HTTP 的 MCP Server（零额外 Web 框架依赖）。
 *
 * 安全边界：
 * 1. 默认仅监听 127.0.0.1；若监听非回环地址必须提供 Bearer Token，防止未授权消耗积分。
 * 2. 所有请求共享同一套 BudgetGuard、单 Worker SerialTaskQueue 与 BrowserSessionPool。
 */
export async function startHttpMcpServer(
  config: RuntimeConfig,
  options: HttpMcpServerOptions = {}
): Promise<RunningHttpMcpServer> {
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 3847;
  const token = options.token?.trim() || process.env.FLOW_MUSIC_MCP_TOKEN?.trim() || "";

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid HTTP MCP port (${String(port)}); expected an integer between 0 and 65535.`,
      charged: "no",
      next_action: "Pass --port with a valid TCP port (for example --port 3847)."
    });
  }

  if (!LOOPBACK_HOSTS.has(host) && !token) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Refusing to bind HTTP MCP server to non-loopback host "${host}" without a bearer token.`,
      charged: "no",
      next_action: "Bind to 127.0.0.1 or pass --token <secret> (or set FLOW_MUSIC_MCP_TOKEN)."
    });
  }

  const sharedDeps: McpToolDependencies = {
    config,
    budget: new BudgetGuard({
      noSpend: config.noSpend,
      maxCredits: config.maxCredits,
      maxUsd: config.maxUsd
    }),
    queue: new SerialTaskQueue(),
    registry: createDefaultRegistry(config),
    jobStore: createAsyncJobStore(),
    sessionPool: createBrowserSessionPool({
      idleTtlMs: config.browserIdleTtlMs,
      launchOptions: {
        userDataDir: config.userDataDir,
        proxy: config.proxy,
        chromePath: config.chromePath,
        cdpUrl: config.cdpUrl,
        headless: true
      }
    })
  };

  const registeredTools = selectToolsForMode(config.noSpend).map((t) => t.name);

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";

    if (pathname === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          transport: "streamable-http",
          version: PACKAGE_VERSION,
          noSpend: config.noSpend,
          toolsCount: registeredTools.length
        })
      );
      return;
    }

    if (pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Not found. Use POST /mcp or GET /healthz." }));
      return;
    }

    if (token && !isAuthorized(req, token)) {
      res.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        "WWW-Authenticate": 'Bearer realm="flowmusic-mcp"'
      });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized: valid Bearer token required." }));
      return;
    }

    // 无状态模式：每个请求创建独立 McpServer + Transport，但共享同一队列/预算/连接池，杜绝内存泄漏
    const mcpServer = new McpServer({
      name: "flowmusic-mcp",
      version: PACKAGE_VERSION
    });
    registerFlowMusicTools(mcpServer, sharedDeps);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err)
            },
            id: null
          })
        );
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const hostDisplay = host.includes(":") ? `[${host}]` : host;
  const baseUrl = `http://${hostDisplay}:${boundPort}`;

  const close = async () => {
    await sharedDeps.sessionPool.closeNow();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    host,
    port: boundPort,
    url: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/healthz`,
    registeredTools,
    close
  };
}
