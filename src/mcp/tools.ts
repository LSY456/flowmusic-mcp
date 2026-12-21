import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { Page } from "playwright-core";
import type { ProviderRegistry } from "../adapters/base.js";
import { detectLocalBrowser } from "../browser/chrome.js";
import type { BrowserSessionPool } from "../browser/session-pool.js";
import { getDefaultEstimatedCredits, type RuntimeConfig } from "../config/env.js";
import { executeBeatCut } from "../core/beat-cut.js";
import { detectAudioBeats } from "../core/beats.js";
import type { BudgetGuard } from "../core/budget.js";
import { FlowMusicError, isFlowMusicError, toFlowMusicError } from "../core/errors.js";
import {
  buildGenerateDryRunReport,
  executeLedgerRecovery,
  runTrackedGenerationBatch
} from "../core/ledger.js";
import {
  recordLibraryTrackUsageByPath,
  searchLibraryTracks,
  upsertLibraryTrack,
  upsertLibraryTracks
} from "../core/library.js";
import {
  assertFfmpegAvailable,
  fitAudioDurationWithFfmpeg,
  probeAudioDurationSeconds,
  validateAudioOutputPath,
  validateTargetLufs
} from "../core/media.js";
import type { SerialTaskQueue } from "../core/queue.js";
import { resolveProviderRoute } from "../core/router.js";
import { buildCueSegmentsFromClips, executeCueSheetScore, planCueSheet } from "../core/score.js";
import { loadGflowManifestForScore } from "../core/gflow-manifest.js";
import type { GenerateMusicRequest, ProviderId } from "../core/types.js";
import { mixAudioWithVideo, probeVideoMetadata } from "../core/video.js";
import type { AsyncJobStore } from "./jobs.js";
import {
  BeatCutInputShape,
  BeatsInputShape,
  CreditsInputShape,
  DoctorInputShape,
  DownloadTrackInputShape,
  GenerateMusicInputShape,
  JobStatusInputShape,
  LibrarySearchInputShape,
  ListProvidersInputShape,
  ListTracksInputShape,
  MixVideoAudioInputShape,
  QueueStatusInputShape,
  RecoverInputShape,
  ScoreVideoInputShape
} from "./schemas.js";

export interface ToolMetadata {
  name: string;
  description: string;
  spendsCredits: boolean;
  annotations: ToolAnnotations;
}

const LOCAL_READONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

const REMOTE_READONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};

const LOCAL_WRITE_ZERO_COST_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};

const LOCAL_ONLY_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

/** 消耗积分或触发外部生成的工具标记 destructiveHint: true，便于 MCP 客户端弹出二次确认 */
const BILLED_GENERATION_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
};

export const ALL_TOOL_METADATA: readonly ToolMetadata[] = [
  {
    name: "flowmusic_doctor",
    description: "Check Node.js version, local Chrome/Edge availability, proxy settings, and profile directory.",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_list_providers",
    description: "List supported music providers (flowmusic, gemini-music) and whether their live protocol is ready.",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_queue_status",
    description: "Inspect the single-worker serial task queue status and recent history.",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_job_status",
    description: "Inspect the status, progress, result, or error of an async job created by flowmusic_submit (or list recent async jobs).",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_credits",
    description: "Check remaining credits for a music provider without spending any credits.",
    spendsCredits: false,
    annotations: REMOTE_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_list_tracks",
    description: "List recent generated tracks (trackId, title, duration, soundPrompt) without spending credits.",
    spendsCredits: false,
    annotations: REMOTE_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_recover",
    description: "Match unfinished local ledger jobs against remote history and optionally download recovered tracks (zero credit cost).",
    spendsCredits: false,
    annotations: LOCAL_WRITE_ZERO_COST_ANNOTATIONS
  },
  {
    name: "flowmusic_download",
    description: "Download an existing generated track to a local path without triggering a new billed generation.",
    spendsCredits: false,
    annotations: LOCAL_WRITE_ZERO_COST_ANNOTATIONS
  },
  {
    name: "flowmusic_mix",
    description: "Mix a local video with BGM (and optional voiceover) via local ffmpeg with optional replace-audio or sidechain ducking (zero credits).",
    spendsCredits: false,
    annotations: LOCAL_ONLY_WRITE_ANNOTATIONS
  },
  {
    name: "flowmusic_library_search",
    description: "Search the local reusable BGM asset library by mood, style, tags, duration, or local file availability (zero credits, check before generating).",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_beats",
    description: "Detect musical beat / onset timestamps and estimated BPM from a local audio file via ffmpeg for video cut synchronization (zero credits).",
    spendsCredits: false,
    annotations: LOCAL_READONLY_ANNOTATIONS
  },
  {
    name: "flowmusic_beat_cut",
    description: "Auto-cut and assemble multiple local video clips synced to BGM beat/downbeat timestamps via local ffmpeg (zero credits).",
    spendsCredits: false,
    annotations: LOCAL_ONLY_WRITE_ANNOTATIONS
  },
  {
    name: "flowmusic_generate",
    description: "Generate music via Flow Music or Gemini Music synchronously (subject to BudgetGuard, local ledger, and single-worker non-retrying queue).",
    spendsCredits: true,
    annotations: BILLED_GENERATION_ANNOTATIONS
  },
  {
    name: "flowmusic_submit",
    description: "Submit a music generation job asynchronously and return a jobId immediately (poll with flowmusic_job_status to avoid client timeouts).",
    spendsCredits: true,
    annotations: BILLED_GENERATION_ANNOTATIONS
  },
  {
    name: "flowmusic_score_video",
    description:
      "Orchestrate a multi-scene Cue Sheet (1..12 scenes) with local library reuse, auto routing, up-front total budget check, acrossfade stitching, progress notifications, optional async jobId submission, and optional video mixing.",
    spendsCredits: true,
    annotations: BILLED_GENERATION_ANNOTATIONS
  }
];

const METADATA_BY_NAME = new Map<string, ToolMetadata>(
  ALL_TOOL_METADATA.map((item) => [item.name, item])
);

export interface McpToolDependencies {
  config: RuntimeConfig;
  budget: BudgetGuard;
  queue: SerialTaskQueue;
  registry: ProviderRegistry;
  sessionPool: BrowserSessionPool;
  jobStore: AsyncJobStore;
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

function toStructuredToolError(err: unknown, fallbackCharged: "no" | "maybe" = "no") {
  if (isFlowMusicError(err)) {
    return err.toStructuredError();
  }
  return toFlowMusicError(err, {
    code: "TASK_FAILED",
    charged: fallbackCharged,
    next_action: "Inspect the error message and run `flowmusic doctor` to verify environment health."
  }).toStructuredError();
}

function formatToolError(err: unknown, fallbackCharged: "no" | "maybe" = "no") {
  const structured = toStructuredToolError(err, fallbackCharged);
  return formatJsonResult({ ok: false, error: structured }, true);
}

/**
 * 若客户端在本次调用中携带了 progressToken，向客户端推送进度通知；发送失败时静默忽略以免中断主流程。
 */
async function trySendProgress(
  extra: {
    _meta?: { progressToken?: string | number };
    sendNotification?: (notification: {
      method: "notifications/progress";
      params: { progressToken: string | number; progress: number; total?: number; message?: string };
    }) => Promise<void>;
  } | undefined,
  progress: number,
  total: number,
  message: string
): Promise<void> {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || !extra?.sendNotification) {
    return;
  }
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken, progress, total, message }
    });
  } catch {
    // 进度通知为尽力而为，不应影响实际生成或下载结果
  }
}

/**
 * 向 MCP Server 注册工具（统一使用 registerTool 并附带标准 ToolAnnotations）。
 * 当 config.noSpend === true（即开启 --no-spend）时，严格跳过所有 spendsCredits === true 的工具。
 */
export function registerFlowMusicTools(server: McpServer, deps: McpToolDependencies): string[] {
  const enabledNames = new Set(selectToolsForMode(deps.config.noSpend).map((t) => t.name));
  const registered: string[] = [];

  if (enabledNames.has("flowmusic_doctor")) {
    const meta = METADATA_BY_NAME.get("flowmusic_doctor")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: DoctorInputShape,
        annotations: meta.annotations
      },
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
          libraryPath: deps.config.libraryPath,
          allowedOutputDir: deps.config.allowedOutputDir,
          allowedInputDirs: deps.config.allowedInputDirs,
          hasGeminiApiKey: Boolean(deps.config.geminiApiKey),
          geminiApiBaseUrl: deps.config.geminiApiBaseUrl,
          browserPool: deps.sessionPool.getStatus(),
          noSpend: deps.config.noSpend,
          maxCredits: deps.config.maxCredits,
          maxUsd: deps.config.maxUsd,
          allowPaidApi: deps.config.allowPaidApi
        });
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_list_providers")) {
    const meta = METADATA_BY_NAME.get("flowmusic_list_providers")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: ListProvidersInputShape,
        annotations: meta.annotations
      },
      async () => {
        return formatJsonResult({
          ok: true,
          providers: deps.registry.listDescriptors()
        });
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_queue_status")) {
    const meta = METADATA_BY_NAME.get("flowmusic_queue_status")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: QueueStatusInputShape,
        annotations: meta.annotations
      },
      async () => {
        return formatJsonResult({
          ok: true,
          queue: deps.queue.getSnapshot()
        });
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_job_status")) {
    const meta = METADATA_BY_NAME.get("flowmusic_job_status")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: JobStatusInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        if (args.jobId) {
          const job = deps.jobStore.getJob(args.jobId, deps.config.jobsLedgerPath);
          if (!job) {
            return formatJsonResult(
              {
                ok: false,
                error: {
                  code: "TASK_FAILED",
                  message: `Async job "${args.jobId}" was not found in memory or local ledger.`,
                  charged: "no",
                  next_action: "Call flowmusic_job_status without jobId to list recent jobs, or run flowmusic_recover."
                }
              },
              true
            );
          }
          return formatJsonResult({ ok: true, job });
        }

        const jobs = deps.jobStore.listJobs(args.limit);
        return formatJsonResult({ ok: true, count: jobs.length, jobs });
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_credits")) {
    const meta = METADATA_BY_NAME.get("flowmusic_credits")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: CreditsInputShape,
        annotations: meta.annotations
      },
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
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_list_tracks")) {
    const meta = METADATA_BY_NAME.get("flowmusic_list_tracks")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: ListTracksInputShape,
        annotations: meta.annotations
      },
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
          try {
            upsertLibraryTracks(
              deps.config.libraryPath,
              tracks.map((track) => ({
                trackId: track.trackId,
                provider: track.provider,
                title: track.title,
                durationSeconds: track.durationSeconds,
                prompt: track.soundPrompt,
                instrumental: track.instrumental,
                createdAt: track.createdAt
              }))
            );
          } catch {
            // 远端历史静默入库失败不影响列表返回
          }
          return formatJsonResult({ ok: true, count: tracks.length, tracks });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_recover")) {
    const meta = METADATA_BY_NAME.get("flowmusic_recover")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: RecoverInputShape,
        annotations: meta.annotations
      },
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
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_download")) {
    const meta = METADATA_BY_NAME.get("flowmusic_download")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: DownloadTrackInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          validateAudioOutputPath(args.outputPath, deps.config.allowedOutputDir);
          if (args.targetLufs !== undefined) {
            validateTargetLufs(args.targetLufs);
          }
          let resolvedFitDuration = args.fitDurationSeconds;
          if (args.matchVideoPath) {
            const videoMeta = await probeVideoMetadata(args.matchVideoPath);
            resolvedFitDuration = videoMeta.durationSeconds;
          }
          let ffmpegPath: string | undefined;
          const needsPostProcess =
            resolvedFitDuration !== undefined ||
            Boolean(args.seamlessLoop) ||
            Boolean(args.loopCrossfade) ||
            args.targetLufs !== undefined;
          if (needsPostProcess) {
            ffmpegPath = assertFfmpegAvailable();
          }
          const adapter = deps.registry.get(args.provider);
          const result = await deps.queue.enqueue({
            label: `download:${args.provider}:${args.trackId}`,
            billed: false,
            run: async () =>
              adapter.requiresBrowser === false
                ? adapter.download(null as unknown as Page, args)
                : deps.sessionPool.withPage((page) => adapter.download(page, args))
          });
          if (needsPostProcess) {
            const fitted = await fitAudioDurationWithFfmpeg({
              audioPath: result.outputPath,
              targetSeconds: resolvedFitDuration,
              targetLufs: args.targetLufs,
              seamlessLoop: args.seamlessLoop,
              loopCrossfade: args.loopCrossfade,
              sourceDurationSeconds: result.gflowAudio?.durationSeconds,
              ffmpegPath
            });
            result.bytesWritten = fitted.bytesWritten;
            if (result.gflowAudio && fitted.fittedDurationSeconds !== undefined) {
              result.gflowAudio.durationSeconds = fitted.fittedDurationSeconds;
            }
          } else if (result.gflowAudio && result.gflowAudio.durationSeconds === undefined) {
            const probed = await probeAudioDurationSeconds(result.outputPath);
            if (probed !== undefined) {
              result.gflowAudio.durationSeconds = probed;
            }
          }
          try {
            upsertLibraryTrack(deps.config.libraryPath, {
              trackId: result.trackId,
              provider: result.provider,
              title: result.gflowAudio?.title,
              localPath: result.outputPath,
              durationSeconds: result.gflowAudio?.durationSeconds,
              instrumental: result.gflowAudio?.instrumental,
              lufs: args.targetLufs,
              format: result.gflowAudio?.format ?? args.format,
              provenance: result.gflowAudio?.provenance
            });
          } catch {
            // 资产库索引写入失败不影响已下载音频返回
          }
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_mix")) {
    const meta = METADATA_BY_NAME.get("flowmusic_mix")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: MixVideoAudioInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          const result = await mixAudioWithVideo({
            videoPath: args.videoPath,
            bgmPath: args.bgmPath,
            outputPath: args.outputPath,
            voiceoverPath: args.voiceoverPath,
            replaceAudio: args.replaceAudio,
            duck: args.duck,
            bgmVolume: args.bgmVolume,
            clipVolume: args.clipVolume,
            voiceoverVolume: args.voiceoverVolume,
            allowedOutputDir: deps.config.allowedOutputDir
          });
          try {
            recordLibraryTrackUsageByPath(deps.config.libraryPath, args.bgmPath);
          } catch {
            // 使用次数统计失败不影响视频混音结果
          }
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_library_search")) {
    const meta = METADATA_BY_NAME.get("flowmusic_library_search")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: LibrarySearchInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          const searchResult = searchLibraryTracks(deps.config.libraryPath, {
            query: args.query,
            provider: args.provider,
            bgmPreset: args.bgmPreset,
            tags: args.tags,
            instrumental: args.instrumental,
            minDurationSeconds: args.minDurationSeconds,
            maxDurationSeconds: args.maxDurationSeconds,
            localOnly: args.localOnly,
            favoriteOnly: args.favoriteOnly,
            limit: args.limit
          });
          return formatJsonResult({
            ok: true,
            libraryPath: deps.config.libraryPath,
            totalIndexed: searchResult.totalIndexed,
            count: searchResult.tracks.length,
            tracks: searchResult.tracks
          });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_beats")) {
    const meta = METADATA_BY_NAME.get("flowmusic_beats")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: BeatsInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          const result = await detectAudioBeats({
            audioPath: args.audioPath,
            outputJsonPath: args.outputJsonPath,
            minIntervalSeconds: args.minIntervalSeconds,
            sensitivity: args.sensitivity,
            maxBeats: args.maxBeats,
            allowedOutputDir: deps.config.allowedOutputDir
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_beat_cut")) {
    const meta = METADATA_BY_NAME.get("flowmusic_beat_cut")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: BeatCutInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          const result = await executeBeatCut({
            clipPaths: args.clipPaths,
            bgmPath: args.bgmPath,
            outputPath: args.outputPath,
            minCutIntervalSeconds: args.minCutIntervalSeconds,
            downbeatsOnly: args.downbeatsOnly,
            maxDurationSeconds: args.maxDurationSeconds,
            sensitivity: args.sensitivity,
            targetLufs: args.targetLufs,
            allowedOutputDir: deps.config.allowedOutputDir
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  // 安全边界：--no-spend 开启时绝不注册 flowmusic_generate 与 flowmusic_submit
  if (enabledNames.has("flowmusic_generate")) {
    const meta = METADATA_BY_NAME.get("flowmusic_generate")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: GenerateMusicInputShape,
        annotations: meta.annotations
      },
      async (args, extra) => {
        try {
          const localBrowser = detectLocalBrowser(deps.config.chromePath);
          const route = resolveProviderRoute({
            provider: args.provider,
            tier: args.tier,
            format: args.format,
            outputPath: args.outputPath,
            variants: args.variants,
            maxCredits: deps.config.maxCredits,
            noSpend: deps.config.noSpend,
            estimatedCreditsOverride: args.estimatedCredits,
            hasGeminiApiKey: Boolean(deps.config.geminiApiKey),
            hasLocalBrowser: Boolean(localBrowser),
            hasImageReference: Boolean(args.matchImagePath),
            hasAudioReference: Boolean(args.referenceAudioPath),
            allowPaidApi: Boolean(args.allowPaidApi || deps.config.allowPaidApi)
          });
          const resolvedProvider = route.resolvedProvider;
          const adapter = deps.registry.get(resolvedProvider);
          const estimatedCredits =
            args.estimatedCredits ?? route.estimatedCreditsPerTrack ?? getDefaultEstimatedCredits(resolvedProvider);
          let resolvedArgs = { ...args, provider: resolvedProvider };
          if (args.matchVideoPath) {
            const videoMeta = await probeVideoMetadata(args.matchVideoPath);
            resolvedArgs = { ...resolvedArgs, durationSeconds: videoMeta.durationSeconds, fitDuration: true };
          }
          if (resolvedArgs.dryRun) {
            const preview = buildGenerateDryRunReport({
              allowedOutputDir: deps.config.allowedOutputDir,
              budget: deps.budget,
              request: resolvedArgs,
              estimatedCredits,
              operationLabel: `flowmusic_generate:${resolvedProvider}`
            });
            if (args.provider === "auto" || args.tier) {
              preview.routing = route;
            }
            return formatJsonResult({ ok: true, result: preview });
          }

          const totalVariants = resolvedArgs.variants ?? 1;
          await trySendProgress(
            extra,
            0,
            totalVariants,
            `Starting ${resolvedProvider} generation (${totalVariants} variant(s))...`
          );

          const result = await runTrackedGenerationBatch({
            ledgerPath: deps.config.jobsLedgerPath,
            libraryPath: deps.config.libraryPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            budget: deps.budget,
            request: resolvedArgs,
            estimatedCredits,
            operationLabel: `flowmusic_generate:${resolvedProvider}`,
            executeVariant: async (variantRequest, variantIndex) => {
              await trySendProgress(
                extra,
                variantIndex - 1,
                totalVariants,
                `Generating variant ${variantIndex}/${totalVariants} via ${resolvedProvider}...`
              );
              const variantResult = await deps.queue.enqueue({
                label: `generate:${resolvedProvider}:v${variantIndex}`,
                billed: true,
                run: async () =>
                  adapter.requiresBrowser === false
                    ? adapter.generate(null as unknown as Page, variantRequest)
                    : deps.sessionPool.withPage((page) => adapter.generate(page, variantRequest))
              });
              await trySendProgress(
                extra,
                variantIndex,
                totalVariants,
                `Completed variant ${variantIndex}/${totalVariants}.`
              );
              return variantResult;
            }
          });
          if (args.provider === "auto" || args.tier) {
            result.routing = route;
          }
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "maybe");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_submit")) {
    const meta = METADATA_BY_NAME.get("flowmusic_submit")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: GenerateMusicInputShape,
        annotations: meta.annotations
      },
      async (args) => {
        try {
          const localBrowser = detectLocalBrowser(deps.config.chromePath);
          const route = resolveProviderRoute({
            provider: args.provider,
            tier: args.tier,
            format: args.format,
            outputPath: args.outputPath,
            variants: args.variants,
            maxCredits: deps.config.maxCredits,
            noSpend: deps.config.noSpend,
            estimatedCreditsOverride: args.estimatedCredits,
            hasGeminiApiKey: Boolean(deps.config.geminiApiKey),
            hasLocalBrowser: Boolean(localBrowser),
            hasImageReference: Boolean(args.matchImagePath),
            hasAudioReference: Boolean(args.referenceAudioPath),
            allowPaidApi: Boolean(args.allowPaidApi || deps.config.allowPaidApi)
          });
          const resolvedProvider = route.resolvedProvider;
          const adapter = deps.registry.get(resolvedProvider);
          const estimatedCredits =
            args.estimatedCredits ?? route.estimatedCreditsPerTrack ?? getDefaultEstimatedCredits(resolvedProvider);
          let resolvedArgs = { ...args, provider: resolvedProvider };
          if (args.matchVideoPath) {
            const videoMeta = await probeVideoMetadata(args.matchVideoPath);
            resolvedArgs = { ...resolvedArgs, durationSeconds: videoMeta.durationSeconds, fitDuration: true };
          }

          // 同步完成所有前置校验（参数、沙箱、预算、ffmpeg），超限或非法时零扣费立即拦截
          const preview = buildGenerateDryRunReport({
            allowedOutputDir: deps.config.allowedOutputDir,
            budget: deps.budget,
            request: resolvedArgs,
            estimatedCredits,
            operationLabel: `flowmusic_submit:${resolvedProvider}`
          });
          if (args.provider === "auto" || args.tier) {
            preview.routing = route;
          }

          if (resolvedArgs.dryRun) {
            return formatJsonResult({ ok: true, result: preview });
          }

          const job = deps.jobStore.createJob({
            provider: resolvedProvider,
            variants: preview.variants,
            totalEstimatedCredits: preview.totalEstimatedCredits
          });

          // 后台串行执行，不阻塞当前 MCP 工具调用，彻底规避客户端长耗时超时
          void runTrackedGenerationBatch({
            ledgerPath: deps.config.jobsLedgerPath,
            libraryPath: deps.config.libraryPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            budget: deps.budget,
            request: resolvedArgs,
            estimatedCredits,
            operationLabel: `flowmusic_submit:${resolvedProvider}`,
            jobId: job.jobId,
            executeVariant: async (variantRequest, variantIndex) => {
              deps.jobStore.markRunning(job.jobId, variantIndex - 1);
              const variantResult = await deps.queue.enqueue({
                label: `submit:${resolvedProvider}:${job.jobId.slice(0, 8)}:v${variantIndex}`,
                billed: true,
                run: async () =>
                  adapter.requiresBrowser === false
                    ? adapter.generate(null as unknown as Page, variantRequest)
                    : deps.sessionPool.withPage((page) => adapter.generate(page, variantRequest))
              });
              deps.jobStore.markRunning(job.jobId, variantIndex);
              return variantResult;
            }
          }).then(
            (result) => {
              if (args.provider === "auto" || args.tier) {
                result.routing = route;
              }
              deps.jobStore.markSucceeded(job.jobId, result);
            },
            (err) => {
              deps.jobStore.markFailed(job.jobId, toStructuredToolError(err, "maybe"));
            }
          );

          return formatJsonResult({
            ok: true,
            jobId: job.jobId,
            status: job.status,
            provider: job.provider,
            ...(args.provider === "auto" || args.tier ? { routing: route } : {}),
            variants: job.variants,
            totalEstimatedCredits: job.totalEstimatedCredits,
            next_action: `Poll flowmusic_job_status with {"jobId":"${job.jobId}"} until status is "succeeded" or "failed".`
          });
        } catch (err) {
          return formatToolError(err, "no");
        }
      }
    );
    registered.push(meta.name);
  }

  if (enabledNames.has("flowmusic_score_video")) {
    const meta = METADATA_BY_NAME.get("flowmusic_score_video")!;
    server.registerTool(
      meta.name,
      {
        description: meta.description,
        inputSchema: ScoreVideoInputShape,
        annotations: meta.annotations
      },
      async (args, extra) => {
        try {
          let resolvedSegments = args.segments;
          let resolvedClipPaths = args.clipPaths;
          if (!resolvedSegments || resolvedSegments.length === 0) {
            if (args.gflowManifestPath) {
              const loaded = await loadGflowManifestForScore({
                manifestPath: args.gflowManifestPath,
                bgmPreset: args.bgmPreset,
                instrumental: args.instrumental,
                promptOverride: args.prompts?.[0],
                excludeOutputPath: args.mixedVideoOutputPath
              });
              resolvedSegments = loaded.segments;
              resolvedClipPaths = loaded.clipPaths;
            } else if (args.clipPaths && args.clipPaths.length > 0) {
              resolvedSegments = await buildCueSegmentsFromClips({
                clipPaths: args.clipPaths,
                prompts: args.prompts,
                bgmPreset: args.bgmPreset,
                instrumental: args.instrumental
              });
            } else {
              throw new FlowMusicError({
                code: "INVALID_CONFIG",
                message: "Either segments, clipPaths, or gflowManifestPath must be provided to flowmusic_score_video.",
                charged: "no",
                next_action: "Pass a non-empty segments array, clipPaths array, or gflowManifestPath."
              });
            }
          }

          const scoreRequest = {
            ...args,
            allowPaidApi: Boolean(args.allowPaidApi || deps.config.allowPaidApi),
            segments: resolvedSegments,
            clipPaths: resolvedClipPaths
          };

          // 无论同步还是异步模式，均先在前景零扣费跑完 planCueSheet，确保预算超限或沙箱越界当场拒绝（charged: "no"）
          const plan = planCueSheet({
            request: scoreRequest,
            budget: deps.budget,
            libraryPath: deps.config.libraryPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            operationLabel: "flowmusic_score_video"
          });

          if (scoreRequest.dryRun) {
            return formatJsonResult({ ok: true, result: plan });
          }

          const runSegmentGenerate = (provider: ProviderId, variantReq: GenerateMusicRequest, segmentIndex: number) =>
            deps.queue.enqueue({
              label: `score:${provider}:seg${segmentIndex}`,
              billed: true,
              run: async () => {
                const adapter = deps.registry.get(provider);
                if (adapter.requiresBrowser === false) {
                  return adapter.generate(null as unknown as Page, variantReq);
                }
                return deps.sessionPool.withPage((page) => adapter.generate(page, variantReq));
              }
            });

          if (args.async) {
            const primaryProvider: ProviderId =
              plan.segments.find((s) => s.provider)?.provider ?? "gemini-music";
            const needsVideoMix = Boolean(
              (scoreRequest.videoPath || (scoreRequest.clipPaths && scoreRequest.clipPaths.length > 0)) &&
                scoreRequest.mixedVideoOutputPath
            );
            const totalSteps = plan.totalSegments + 1 + (needsVideoMix ? 1 : 0);
            const job = deps.jobStore.createJob({
              kind: "score",
              provider: primaryProvider,
              variants: plan.totalSegments,
              totalSteps,
              totalEstimatedCredits: plan.totalEstimatedCredits
            });

            void executeCueSheetScore({
              request: scoreRequest,
              ledgerPath: deps.config.jobsLedgerPath,
              libraryPath: deps.config.libraryPath,
              allowedOutputDir: deps.config.allowedOutputDir,
              budget: deps.budget,
              operationLabel: "flowmusic_score_video",
              precomputedPlan: plan,
              jobId: job.jobId,
              onProgress: (ev) => {
                deps.jobStore.markRunning(job.jobId, ev.completedSegments, {
                  completedSteps: ev.step,
                  totalSteps: ev.totalSteps,
                  message: ev.message
                });
              },
              executeGenerate: runSegmentGenerate
            }).then(
              (scoreResult) => {
                deps.jobStore.markScoreSucceeded(job.jobId, scoreResult);
              },
              (err) => {
                deps.jobStore.markFailed(job.jobId, toStructuredToolError(err, "maybe"));
              }
            );

            return formatJsonResult({
              ok: true,
              jobId: job.jobId,
              kind: "score",
              status: job.status,
              totalSegments: plan.totalSegments,
              reusedSegments: plan.reusedSegments,
              generatedSegments: plan.generatedSegments,
              totalEstimatedCredits: plan.totalEstimatedCredits,
              ...(plan.totalEstimatedUsd !== undefined ? { totalEstimatedUsd: plan.totalEstimatedUsd } : {}),
              outputPath: plan.outputPath,
              ...(scoreRequest.mixedVideoOutputPath
                ? { mixedVideoOutputPath: scoreRequest.mixedVideoOutputPath }
                : {}),
              next_action: `Poll flowmusic_job_status with {"jobId":"${job.jobId}"} until status is "succeeded" or "failed".`
            });
          }

          const result = await executeCueSheetScore({
            request: scoreRequest,
            ledgerPath: deps.config.jobsLedgerPath,
            libraryPath: deps.config.libraryPath,
            allowedOutputDir: deps.config.allowedOutputDir,
            budget: deps.budget,
            operationLabel: "flowmusic_score_video",
            precomputedPlan: plan,
            onProgress: (ev) => trySendProgress(extra, ev.step, ev.totalSteps, ev.message),
            executeGenerate: runSegmentGenerate
          });
          return formatJsonResult({ ok: true, result });
        } catch (err) {
          return formatToolError(err, "maybe");
        }
      }
    );
    registered.push(meta.name);
  }

  return registered;
}
