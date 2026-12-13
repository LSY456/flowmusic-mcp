import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProviderRegistry } from "../adapters/base.js";
import { detectLocalBrowser } from "../browser/chrome.js";
import type { BrowserSessionPool } from "../browser/session-pool.js";
import { getDefaultEstimatedCredits, type RuntimeConfig } from "../config/env.js";
import type { BudgetGuard } from "../core/budget.js";
import { FlowMusicError, isFlowMusicError, toFlowMusicError } from "../core/errors.js";
import {
  buildGenerateDryRunReport,
  executeLedgerRecovery,
  runTrackedGenerationBatch
} from "../core/ledger.js";
import {
  assertFfmpegAvailable,
  fitAudioDurationWithFfmpeg,
  validateAudioOutputPath
} from "../core/media.js";
import type { SerialTaskQueue } from "../core/queue.js";
import {
  CreditsInputShape,
  DoctorInputShape,
  DownloadTrackInputShape,
  GenerateMusicInputShape,
  ListProvidersInputShape,
  ListTracksInputShape,
  QueueStatusInputShape,
  RecoverInputShape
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
    name: "flowmusic_recover",
    description: "Match unfinished local ledger jobs against remote history and optionally download recovered tracks (zero credit cost).",
    spendsCredits: false
  },
  {
    name: "flowmusic_download",
    description: "Download an existing generated track to a local path without triggering a new billed generation.",
    spendsCredits: false
  },
  {
    name: "flowmusic_generate",
    description: "Generate music via Flow Music or Gemini Music (subject to BudgetGuard, local ledger, and single-worker non-retrying queue).",
    spendsCredits: true
  }
];

export interface McpToolDependencies {
  config: RuntimeConfig;
  budget: BudgetGuard;
  queue: SerialTaskQueue;
  registry: ProviderRegistry;
  sessionPool: BrowserSessionPool;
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
  let structured;
  if (isFlowMusicError(err)) {
    structured = err.toStructuredError();
  } else {
    structured = toFlowMusicError(err, {
      code: "TASK_FAILED",
      charged: fallbackCharged,
      next_action: "Inspect the error message and run `flowmusic doctor` to verify environment health."
    }).toStructuredError();
  }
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
        let safeProxy = null;
        if (deps.config.proxy) {
          safeProxy = {
            url: deps.config.proxy.url,
            source: deps.config.proxy.source,
            hasAuth: Boolean(deps.config.proxy.username)
          };
        }

        return formatJsonResult({
          ok: true,
          nodeVersion: process.version,
          platform: process.platform,
          browser: browser ?? null,
          proxy: safeProxy,
          userDataDir: deps.config.userDataDir,
          jobsLedgerPath: deps.config.jobsLedgerPath,
          allowedOutputDir: deps.config.allowedOutputDir,
          browserPool: deps.sessionPool.getStatus(),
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
              next_action: 'Use provider "flowmusic" for credits inspection.'
            });
          }
          const result = await deps.queue.enqueue({
            label: `credits:${args.provider}`,
            billed: false,
            run: async () => deps.sessionPool.withPage((page) => adapter.getCredits!(page))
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
              next_action: 'Use provider "flowmusic" for track history listing.'
            });
          }
          const tracks = await deps.queue.enqueue({
            label: `history:${args.provider}`,
            billed: false,
            run: async () =>
              deps.sessionPool.withPage((page) =>
                adapter.listTracks!(page, { limit: args.limit, offset: args.offset })
              )
          });
          return formatJsonResult({ ok: true, count: tracks.length, tracks });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push("flowmusic_list_tracks");
  }

  if (enabledNames.has("flowmusic_recover")) {
    server.tool(
      "flowmusic_recover",
      "Match unfinished local ledger jobs against remote history and optionally download recovered tracks (zero credit cost).",
      RecoverInputShape,
      async (args) => {
        try {
          const adapter = deps.registry.get(args.provider);
          const summary = await executeLedgerRecovery({
            ledgerPath: deps.config.jobsLedgerPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            provider: args.provider,
            limit: args.limit,
            downloadDir: args.downloadDir,
            format: args.format,
            adapter,
            runWithPage: (fn) =>
              deps.queue.enqueue({
                label: `recover:${args.provider}`,
                billed: false,
                run: () => deps.sessionPool.withPage(fn)
              })
          });

          return formatJsonResult({
            ok: true,
            provider: summary.provider,
            unfinishedCount: summary.unfinishedCount,
            matchedCount: summary.matchedCount,
            candidates: summary.candidates
          });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push("flowmusic_recover");
  }

  if (enabledNames.has("flowmusic_download")) {
    server.tool(
      "flowmusic_download",
      "Download an existing generated track to a local path without triggering a new billed generation.",
      DownloadTrackInputShape,
      async (args) => {
        try {
          validateAudioOutputPath(args.outputPath, deps.config.allowedOutputDir);
          let ffmpegPath: string | undefined;
          if (args.fitDurationSeconds !== undefined) {
            ffmpegPath = assertFfmpegAvailable();
          }
          const adapter = deps.registry.get(args.provider);
          const result = await deps.queue.enqueue({
            label: `download:${args.provider}:${args.trackId}`,
            billed: false,
            run: async () => deps.sessionPool.withPage((page) => adapter.download(page, args))
          });
          if (args.fitDurationSeconds !== undefined) {
            const fitted = await fitAudioDurationWithFfmpeg({
              audioPath: result.outputPath,
              targetSeconds: args.fitDurationSeconds,
              sourceDurationSeconds: result.gflowAudio?.durationSeconds,
              ffmpegPath
            });
            result.bytesWritten = fitted.bytesWritten;
            if (result.gflowAudio && fitted.fittedDurationSeconds !== undefined) {
              result.gflowAudio.durationSeconds = fitted.fittedDurationSeconds;
            }
          }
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
      "Generate music via Flow Music or Gemini Music (subject to BudgetGuard, local ledger, and single-worker non-retrying queue).",
      GenerateMusicInputShape,
      async (args) => {
        try {
          const adapter = deps.registry.get(args.provider);
          const estimatedCredits = args.estimatedCredits ?? getDefaultEstimatedCredits(args.provider);
          if (args.dryRun) {
            const preview = buildGenerateDryRunReport({
              allowedOutputDir: deps.config.allowedOutputDir,
              budget: deps.budget,
              request: args,
              estimatedCredits,
              operationLabel: `flowmusic_generate:${args.provider}`
            });
            return formatJsonResult({ ok: true, result: preview });
          }

          const result = await runTrackedGenerationBatch({
            ledgerPath: deps.config.jobsLedgerPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            budget: deps.budget,
            request: args,
            estimatedCredits,
            operationLabel: `flowmusic_generate:${args.provider}`,
            executeVariant: (variantRequest, variantIndex) =>
              deps.queue.enqueue({
                label: `generate:${args.provider}:v${variantIndex}`,
                billed: true,
                run: async () => deps.sessionPool.withPage((page) => adapter.generate(page, variantRequest))
              })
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
