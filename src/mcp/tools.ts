import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProviderRegistry } from "../adapters/base.js";
import { detectLocalBrowser, launchPersistentBrowser } from "../browser/chrome.js";
import type { RuntimeConfig } from "../config/env.js";
import type { BudgetGuard } from "../core/budget.js";
import { FlowMusicError, isFlowMusicError, toFlowMusicError } from "../core/errors.js";
import type { SerialTaskQueue } from "../core/queue.js";
import {
  CreditsInputShape,
  DoctorInputShape,
  DownloadTrackInputShape,
  GenerateMusicInputShape,
  ListProvidersInputShape,
  ListTracksInputShape,
  QueueStatusInputShape
} from "./schemas.js";

export interface ToolMetadata {
  name: string;
  description: string;
  spendsCredits: boolean;
}

export const ALL_TOOL_METADATA: readonly ToolMetadata[] = [
  {
    name: "flowmusic_doctor",
    description: "Check Node.js version, local Chrome/Edge availability, proxy settings, and profile directory.",
    spendsCredits: false
  },
  {
    name: "flowmusic_list_providers",
    description: "List supported music providers (flowmusic, gemini-music) and whether their live protocol is ready.",
    spendsCredits: false
  },
  {
    name: "flowmusic_queue_status",
    description: "Inspect the single-worker serial task queue status and recent history.",
    spendsCredits: false
  },
  {
    name: "flowmusic_credits",
    description: "Check remaining credits for a music provider without spending any credits.",
    spendsCredits: false
  },
  {
    name: "flowmusic_list_tracks",
    description: "List recent generated tracks (trackId, title, duration, soundPrompt) without spending credits.",
    spendsCredits: false
  },
  {
    name: "flowmusic_download",
    description: "Download an existing generated track to a local path without triggering a new billed generation.",
    spendsCredits: false
  },
  {
    name: "flowmusic_generate",
    description: "Generate music via Flow Music or Gemini Music (subject to BudgetGuard and single-worker non-retrying queue).",
    spendsCredits: true
  }
];

export interface McpToolDependencies {
  config: RuntimeConfig;
  budget: BudgetGuard;
  queue: SerialTaskQueue;
  registry: ProviderRegistry;
}

export function selectToolsForMode(noSpend: boolean): ToolMetadata[] {
  return ALL_TOOL_METADATA.filter((tool) => !(noSpend && tool.spendsCredits));
}

function formatJsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {})
  };
}

function formatToolError(err: unknown, fallbackCharged: "no" | "maybe" = "no") {
  const structured = isFlowMusicError(err)
    ? err.toStructuredError()
    : toFlowMusicError(err, {
        code: "TASK_FAILED",
        charged: fallbackCharged,
        next_action: "Inspect the error message and run `flowmusic doctor` to verify environment health."
      }).toStructuredError();
  return formatJsonResult({ ok: false, error: structured }, true);
}

/**
 * 向 MCP Server 注册工具。
 * 当 config.noSpend === true（即开启 --no-spend）时，严格跳过所有 spendsCredits === true 的工具。
 */
export function registerFlowMusicTools(server: McpServer, deps: McpToolDependencies): string[] {
  const enabledNames = new Set(selectToolsForMode(deps.config.noSpend).map((t) => t.name));
  const registered: string[] = [];

  if (enabledNames.has("flowmusic_doctor")) {
    server.tool(
      "flowmusic_doctor",
      "Check Node.js version, local Chrome/Edge availability, proxy settings, and profile directory.",
      DoctorInputShape,
      async () => {
        const browser = detectLocalBrowser(deps.config.chromePath);
        return formatJsonResult({
          ok: true,
          nodeVersion: process.version,
          platform: process.platform,
          browser: browser ?? null,
          proxy: deps.config.proxy,
          userDataDir: deps.config.userDataDir,
          noSpend: deps.config.noSpend,
          maxCredits: deps.config.maxCredits
        });
      }
    );
    registered.push("flowmusic_doctor");
  }

  if (enabledNames.has("flowmusic_list_providers")) {
    server.tool(
      "flowmusic_list_providers",
      "List supported music providers (flowmusic, gemini-music) and whether their live protocol is ready.",
      ListProvidersInputShape,
      async () => {
        return formatJsonResult({
          ok: true,
          providers: deps.registry.listDescriptors()
        });
      }
    );
    registered.push("flowmusic_list_providers");
  }

  if (enabledNames.has("flowmusic_queue_status")) {
    server.tool(
      "flowmusic_queue_status",
      "Inspect the single-worker serial task queue status and recent history.",
      QueueStatusInputShape,
      async () => {
        return formatJsonResult({
          ok: true,
          queue: deps.queue.getSnapshot()
        });
      }
    );
    registered.push("flowmusic_queue_status");
  }

  if (enabledNames.has("flowmusic_credits")) {
    server.tool(
      "flowmusic_credits",
      "Check remaining credits for a music provider without spending any credits.",
      CreditsInputShape,
      async (args) => {
        try {
          const adapter = deps.registry.get(args.provider);
          if (!adapter.getCredits) {
            throw new FlowMusicError({
              code: "ADAPTER_NOT_IMPLEMENTED",
              message: `Provider "${args.provider}" does not support credits query yet.`,
              charged: "no",
              next_action: "Use provider \"flowmusic\" for credits inspection."
            });
          }
          const result = await deps.queue.enqueue({
            label: `credits:${args.provider}`,
            billed: false,
            run: async () => {
              const session = await launchPersistentBrowser({
                userDataDir: deps.config.userDataDir,
                proxy: deps.config.proxy,
                chromePath: deps.config.chromePath,
                cdpUrl: deps.config.cdpUrl,
                headless: true
              });
              try {
                const page = session.context.pages()[0] ?? (await session.context.newPage());
                return await adapter.getCredits!(page);
              } finally {
                await session.close();
              }
            }
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push("flowmusic_credits");
  }

  if (enabledNames.has("flowmusic_list_tracks")) {
    server.tool(
      "flowmusic_list_tracks",
      "List recent generated tracks (trackId, title, duration, soundPrompt) without spending credits.",
      ListTracksInputShape,
      async (args) => {
        try {
          const adapter = deps.registry.get(args.provider);
          if (!adapter.listTracks) {
            throw new FlowMusicError({
              code: "ADAPTER_NOT_IMPLEMENTED",
              message: `Provider "${args.provider}" does not support track history listing yet.`,
              charged: "no",
              next_action: "Use provider \"flowmusic\" for track history listing."
            });
          }
          const tracks = await deps.queue.enqueue({
            label: `history:${args.provider}`,
            billed: false,
            run: async () => {
              const session = await launchPersistentBrowser({
                userDataDir: deps.config.userDataDir,
                proxy: deps.config.proxy,
                chromePath: deps.config.chromePath,
                cdpUrl: deps.config.cdpUrl,
                headless: true
              });
              try {
                const page = session.context.pages()[0] ?? (await session.context.newPage());
                return await adapter.listTracks!(page, { limit: args.limit, offset: args.offset });
              } finally {
                await session.close();
              }
            }
          });
          return formatJsonResult({ ok: true, count: tracks.length, tracks });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push("flowmusic_list_tracks");
  }

  if (enabledNames.has("flowmusic_download")) {
    server.tool(
      "flowmusic_download",
      "Download an existing generated track to a local path without triggering a new billed generation.",
      DownloadTrackInputShape,
      async (args) => {
        try {
          const adapter = deps.registry.get(args.provider);
          const result = await deps.queue.enqueue({
            label: `download:${args.provider}:${args.trackId}`,
            billed: false,
            run: async () => {
              const session = await launchPersistentBrowser({
                userDataDir: deps.config.userDataDir,
                proxy: deps.config.proxy,
                chromePath: deps.config.chromePath,
                cdpUrl: deps.config.cdpUrl,
                headless: true
              });
              try {
                const page = session.context.pages()[0] ?? (await session.context.newPage());
                return await adapter.download(page, args);
              } finally {
                await session.close();
              }
            }
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push("flowmusic_download");
  }

  // 安全边界：--no-spend 开启时绝不注册 flowmusic_generate
  if (enabledNames.has("flowmusic_generate")) {
    server.tool(
      "flowmusic_generate",
      "Generate music via Flow Music or Gemini Music (subject to BudgetGuard and single-worker non-retrying queue).",
      GenerateMusicInputShape,
      async (args) => {
        try {
          deps.budget.assertCanSpend(args.estimatedCredits, `flowmusic_generate:${args.provider}`);
          const adapter = deps.registry.get(args.provider);

          const result = await deps.queue.enqueue({
            label: `generate:${args.provider}`,
            billed: true,
            run: async () => {
              const session = await launchPersistentBrowser({
                userDataDir: deps.config.userDataDir,
                proxy: deps.config.proxy,
                chromePath: deps.config.chromePath,
                cdpUrl: deps.config.cdpUrl,
                headless: true
              });
              try {
                const page = session.context.pages()[0] ?? (await session.context.newPage());
                return await adapter.generate(page, args);
              } finally {
                await session.close();
              }
            }
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "maybe");
        }
      }
    );
    registered.push("flowmusic_generate");
  }

  return registered;
}
