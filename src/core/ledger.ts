import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import type { MusicProviderAdapter } from "../adapters/base.js";
import type { BudgetGuard } from "./budget.js";
import { FlowMusicError, isFlowMusicError, type ChargedStatus } from "./errors.js";
import { upsertLibraryTracks } from "./library.js";
import {
  applyBgmPreset,
  assertFfmpegAvailable,
  buildTrackProvenance,
  buildVariantOutputPath,
  fitAudioDurationWithFfmpeg,
  getEstimatedGeminiApiUsdCost,
  probeAudioDurationSeconds,
  readReferenceAudioAsBase64,
  resolveDefaultGeminiApiModel,
  resolveUniqueAudioOutputPath,
  validateAudioOutputTarget,
  validateTargetLufs
} from "./media.js";
import type {
  AudioFormat,
  GenerateDryRunResult,
  GenerateMusicRequest,
  GenerateMusicResult,
  GeneratedTrack,
  JobLedgerRecord,
  ProviderId,
  RecoverCandidate,
  TrackSummary
} from "./types.js";
import { readImageFileAsBase64 } from "./video.js";

/** 远端记录与本地提交时间的容错窗口，用于匹配提交前已中断的生成任务 */
const RECOVERY_EARLIEST_OFFSET_MS = 30_000;
const RECOVERY_LATEST_OFFSET_MS = 15 * 60 * 1000;

/** 账本自动瘦身阈值：文件超过 256KB 且有效行超过 2000 行时，压缩保留最近 500 个已完成任务及全部未完成任务 */
const DEFAULT_COMPACT_MIN_BYTES = 256 * 1024;
const DEFAULT_COMPACT_TRIGGER_LINES = 2000;
const DEFAULT_COMPACT_KEEP_RECORDS = 500;

export interface RecoverSummary {
  provider: ProviderId;
  ledgerPath: string;
  unfinishedCount: number;
  matchedCount: number;
  candidates: RecoverCandidate[];
}

/**
 * 向本地 JSONL 账本追加一条任务状态记录。
 * 采用单行追加写而非整文件覆写，避免进程异常中断时破坏历史账本。
 */
export function appendJobRecord(ledgerPath: string, record: JobLedgerRecord): void {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  fs.appendFileSync(ledgerPath, line, "utf8");

  try {
    const stat = fs.statSync(ledgerPath);
    if (stat.size >= DEFAULT_COMPACT_MIN_BYTES) {
      compactJobLedgerIfNeeded(ledgerPath);
    }
  } catch {
    // 自动瘦身检查失败不影响主流程已落盘的账本记录
  }
}

/**
 * 当本地账本累积过多历史状态行时执行原子压缩：
 * 1. 100% 保留所有待恢复任务（submitted 或 failed 且 charged !== "no"），绝不因压缩丢失扣费线索；
 * 2. 已完结任务按更新时间仅保留最近 keepRecords 条最新状态。
 */
export function compactJobLedgerIfNeeded(
  ledgerPath: string,
  options: { triggerLines?: number; keepRecords?: number } = {}
): boolean {
  if (!fs.existsSync(ledgerPath)) {
    return false;
  }

  const triggerLines = options.triggerLines ?? DEFAULT_COMPACT_TRIGGER_LINES;
  const keepRecords = options.keepRecords ?? DEFAULT_COMPACT_KEEP_RECORDS;
  const rawContent = fs.readFileSync(ledgerPath, "utf8");
  const nonEmptyLines = rawContent.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length <= triggerLines) {
    return false;
  }

  const latestRecords = readLatestJobRecords(ledgerPath);
  const unfinished: JobLedgerRecord[] = [];
  const finished: JobLedgerRecord[] = [];

  for (const record of latestRecords) {
    const needsRecovery =
      record.status === "submitted" || (record.status === "failed" && record.charged !== "no");
    if (needsRecovery) {
      unfinished.push(record);
    } else {
      finished.push(record);
    }
  }

  const keptFinished = finished.slice(0, Math.max(0, keepRecords));
  const merged = [...unfinished, ...keptFinished];
  merged.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  const serialized = merged.map((item) => JSON.stringify(item)).join("\n") + (merged.length > 0 ? "\n" : "");
  const tempPath = `${ledgerPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tempPath, serialized, "utf8");
    fs.renameSync(tempPath, ledgerPath);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

/**
 * 读取本地账本并按 jobKey 合并为最新状态，按更新时间倒序返回。
 */
export function readLatestJobRecords(ledgerPath: string): JobLedgerRecord[] {
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }

  const content = fs.readFileSync(ledgerPath, "utf8");
  const lines = content.split(/\r?\n/);
  const latestByKey = new Map<string, JobLedgerRecord>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 跳过因崩溃导致的残缺尾行，保证其余账本记录仍可恢复
      continue;
    }

    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const candidate = parsed as Partial<JobLedgerRecord>;
    if (typeof candidate.jobKey !== "string" || typeof candidate.status !== "string") {
      continue;
    }

    latestByKey.set(candidate.jobKey, candidate as JobLedgerRecord);
  }

  const records = Array.from(latestByKey.values());
  records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return records;
}

/**
 * 找出“已提交但未确认落盘”或“失败且可能已扣费”的任务，供 recover 流程找回音轨。
 */
export function findUnfinishedBilledJobs(
  ledgerPath: string,
  provider?: ProviderId
): JobLedgerRecord[] {
  const allRecords = readLatestJobRecords(ledgerPath);
  const unfinished: JobLedgerRecord[] = [];

  for (const record of allRecords) {
    if (provider && record.provider !== provider) {
      continue;
    }
    if (record.status === "submitted") {
      unfinished.push(record);
      continue;
    }
    if (record.status === "failed" && record.charged !== "no") {
      unfinished.push(record);
    }
  }

  return unfinished;
}

/**
 * 将本地未完成账本记录与远端历史音轨比对，找回可能已经生成完成的音轨。
 * 优先级：trackId 精确匹配 > operationId 精确匹配 > 同标题且创建时间落在合理窗口内。
 */
export function matchRecoverableTracks(
  jobs: JobLedgerRecord[],
  remoteTracks: TrackSummary[]
): RecoverCandidate[] {
  const candidates: RecoverCandidate[] = [];
  const usedTrackIds = new Set<string>();

  for (const job of jobs) {
    let matchedTrack: TrackSummary | null = null;
    let matchReason: RecoverCandidate["matchReason"] | null = null;

    if (job.trackId) {
      for (const track of remoteTracks) {
        if (track.trackId === job.trackId && !usedTrackIds.has(track.trackId)) {
          matchedTrack = track;
          matchReason = "track_id";
          break;
        }
      }
    }

    if (!matchedTrack && job.operationId) {
      for (const track of remoteTracks) {
        if (track.operationId === job.operationId && !usedTrackIds.has(track.trackId)) {
          matchedTrack = track;
          matchReason = "operation_id";
          break;
        }
      }
    }

    if (!matchedTrack) {
      const jobCreatedMs = Date.parse(job.createdAt);
      const normalizedJobTitle = job.title.trim().toLowerCase();

      for (const track of remoteTracks) {
        if (usedTrackIds.has(track.trackId)) {
          continue;
        }
        if (track.provider !== job.provider) {
          continue;
        }
        if (!track.createdAt || Number.isNaN(jobCreatedMs)) {
          continue;
        }

        const trackCreatedMs = Date.parse(track.createdAt);
        if (Number.isNaN(trackCreatedMs)) {
          continue;
        }

        const inTimeWindow =
          trackCreatedMs >= jobCreatedMs - RECOVERY_EARLIEST_OFFSET_MS &&
          trackCreatedMs <= jobCreatedMs + RECOVERY_LATEST_OFFSET_MS;
        if (!inTimeWindow) {
          continue;
        }

        const titleMatches =
          normalizedJobTitle.length > 0 &&
          normalizedJobTitle !== "untitled" &&
          track.title.trim().toLowerCase() === normalizedJobTitle;
        const promptMatches =
          Boolean(track.soundPrompt) &&
          track.soundPrompt!.toLowerCase().includes(job.prompt.slice(0, 32).toLowerCase());

        if (titleMatches || promptMatches) {
          matchedTrack = track;
          matchReason = "title_and_time";
          break;
        }
      }
    }

    if (matchedTrack && matchReason) {
      usedTrackIds.add(matchedTrack.trackId);
      candidates.push({
        job,
        matchedTrack,
        matchReason
      });
    }
  }

  return candidates;
}

/** 单次命令允许串行生成的最大变体数，防止误传大数值意外消耗过多积分 */
export const MAX_GENERATION_VARIANTS = 5;

/**
 * 校验生成变体数、时长对齐前置条件（目标时长、落盘路径、本机 ffmpeg）与输出路径沙箱。
 * 所有拦截均在发起计费前完成，确保 charged 恒为 "no"。
 */
function validateGenerationPreconditions(options: {
  request: GenerateMusicRequest;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}): { variants: number; resolvedFfmpegPath?: string } {
  const variants = options.request.variants ?? 1;
  if (!Number.isInteger(variants) || variants < 1 || variants > MAX_GENERATION_VARIANTS) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid variants (${String(variants)}); expected an integer between 1 and ${MAX_GENERATION_VARIANTS}.`,
      charged: "no",
      next_action: `Pass --variants with an integer between 1 and ${MAX_GENERATION_VARIANTS}.`
    });
  }

  validateAudioOutputTarget(options.request, options.allowedOutputDir);

  if (options.request.matchImagePath && options.request.referenceAudioPath) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "Cannot combine --match-image and --reference-audio in the same generation request.",
      charged: "no",
      next_action: 'Use --match-image with "lyria-3.5" or --reference-audio with "lyria-4", not both.'
    });
  }

  if (options.request.matchImagePath) {
    readImageFileAsBase64(options.request.matchImagePath);
    if (options.request.apiModel === "lyria-4") {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'Official model "lyria-4" does not support --match-image; use "lyria-3.5" or "lyria-3-clip-preview".',
        charged: "no",
        next_action: 'Change --api-model to "lyria-3.5" or omit --api-model when passing --match-image.'
      });
    }
  }

  if (options.request.referenceAudioPath) {
    readReferenceAudioAsBase64(options.request.referenceAudioPath);
    if (options.request.provider !== "gemini-api") {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `--reference-audio is only supported by provider "gemini-api" (got "${options.request.provider}").`,
        charged: "no",
        next_action: 'Pass --provider gemini-api (or --provider auto with GEMINI_API_KEY set) when using --reference-audio.'
      });
    }
    if (options.request.apiModel && options.request.apiModel !== "lyria-4") {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Official model "${options.request.apiModel}" does not support --reference-audio; only "lyria-4" accepts instrumental audio conditioning.`,
        charged: "no",
        next_action: 'Use --api-model lyria-4 (or omit --api-model) with --reference-audio.'
      });
    }
  }

  if (options.request.savePlan && !options.request.outputPath && !options.request.outputDir) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "--save-plan requires --out <file> or --out-dir <dir> so <audio>.plan.md can be saved locally.",
      charged: "no",
      next_action: "Add --out ./song.wav or --out-dir ./bgm-output when using --save-plan."
    });
  }

  let resolvedFfmpegPath: string | undefined;
  if (options.request.targetLufs !== undefined) {
    validateTargetLufs(options.request.targetLufs);
  }

  const needsPostProcess =
    Boolean(options.request.fitDuration) ||
    Boolean(options.request.seamlessLoop) ||
    Boolean(options.request.loopCrossfade) ||
    options.request.targetLufs !== undefined;
  if (options.request.fitDuration || options.request.seamlessLoop || options.request.loopCrossfade) {
    if (!options.request.durationSeconds || options.request.durationSeconds <= 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: "--fit-duration / --seamless-loop / --loop-crossfade requires a positive --duration <seconds> (or --match-video <mp4>) target.",
        charged: "no",
        next_action: "Pass --duration <seconds> or --match-video <mp4> when using duration post-processing."
      });
    }
  }
  if (needsPostProcess) {
    if (!options.request.outputPath && !options.request.outputDir) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: "--fit-duration / --target-lufs requires --out <file> or --out-dir <dir> so the audio file is saved locally.",
        charged: "no",
        next_action: "Add --out ./bgm.mp3 or --out-dir ./bgm-output when using audio post-processing."
      });
    }
    resolvedFfmpegPath = assertFfmpegAvailable(options.ffmpegPath);
  }

  return { variants, resolvedFfmpegPath };
}

/**
 * 预检生成参数、输出路径沙箱、总预算与本机 ffmpeg 可用性，不启动浏览器且不消耗积分。
 */
export function buildGenerateDryRunReport(options: {
  allowedOutputDir?: string | null;
  budget: BudgetGuard;
  request: GenerateMusicRequest;
  estimatedCredits: number;
  operationLabel: string;
  ffmpegPath?: string;
}): GenerateDryRunResult {
  const { variants, resolvedFfmpegPath } = validateGenerationPreconditions({
    request: options.request,
    allowedOutputDir: options.allowedOutputDir,
    ffmpegPath: options.ffmpegPath
  });

  const totalEstimatedCredits = options.estimatedCredits * variants;
  options.budget.assertCanSpend(totalEstimatedCredits, options.operationLabel);

  const resolvedApiModel =
    options.request.provider === "gemini-api"
      ? resolveDefaultGeminiApiModel(options.request)
      : options.request.apiModel;
  const estimatedUsdCost =
    options.request.provider === "gemini-api" && resolvedApiModel
      ? Math.round(getEstimatedGeminiApiUsdCost(resolvedApiModel) * variants * 100) / 100
      : undefined;
  if (estimatedUsdCost !== undefined) {
    options.budget.assertCanSpendUsd(estimatedUsdCost, options.operationLabel);
  }

  const prepared = applyBgmPreset(
    options.request.prompt,
    options.request.bgmPreset,
    options.request.instrumental
  );

  let format: AudioFormat = options.request.format ?? "mp3";
  if (!options.request.format && options.request.outputPath?.toLowerCase().endsWith(".wav")) {
    format = "wav";
  }

  return {
    dryRun: true,
    provider: options.request.provider,
    variants,
    estimatedCreditsPerTrack: options.estimatedCredits,
    totalEstimatedCredits,
    maxCredits: options.budget.maxCredits,
    preparedPrompt: prepared.prompt,
    instrumental: prepared.instrumental,
    durationSeconds: options.request.durationSeconds,
    fitDuration: Boolean(options.request.fitDuration),
    ...(options.request.matchVideoPath ? { matchVideoPath: options.request.matchVideoPath } : {}),
    ...(options.request.matchImagePath ? { matchImagePath: options.request.matchImagePath } : {}),
    ...(options.request.referenceAudioPath ? { referenceAudioPath: options.request.referenceAudioPath } : {}),
    ...(resolvedApiModel ? { apiModel: resolvedApiModel } : {}),
    ...(options.request.previousInteractionId ? { previousInteractionId: options.request.previousInteractionId } : {}),
    ...(options.request.savePlan ? { savePlan: true } : {}),
    ...(estimatedUsdCost !== undefined ? { estimatedUsdCost, maxUsd: options.budget.maxUsd } : {}),
    ...(options.request.seamlessLoop ? { seamlessLoop: true } : {}),
    ...(options.request.loopCrossfade ? { loopCrossfade: true } : {}),
    ...(options.request.targetLufs !== undefined ? { targetLufs: options.request.targetLufs } : {}),
    ...(resolvedFfmpegPath ? { ffmpegPath: resolvedFfmpegPath } : {}),
    ...(options.request.outputPath ? { outputPath: options.request.outputPath } : {}),
    ...(options.request.outputDir ? { outputDir: options.request.outputDir } : {}),
    format
  };
}

/**
 * 统一执行支持多变体串行与可选 ffmpeg 时长对齐的计费生成流程（供 CLI 与 MCP 共享）。
 *
 * 安全约束：
 * 1. 先按 totalEstimatedCredits = estimatedCredits * variants 统一过 BudgetGuard，超限直接拦截。
 * 2. 多变体严格串行执行，每个变体独立写入本地账本，绝不并发或自动重试。
 * 3. 若中途失败或裁剪失败，保留已生成/已落盘的音频，并在 error.details 中返回 completedTracks。
 */
export async function runTrackedGenerationBatch(options: {
  ledgerPath: string;
  /** 可选：本地 BGM 资产库索引路径，提供后自动入库生成完成的音轨 */
  libraryPath?: string;
  allowedOutputDir?: string | null;
  budget: BudgetGuard;
  request: GenerateMusicRequest;
  estimatedCredits: number;
  operationLabel: string;
  /** 可选：由 flowmusic_submit 传入的异步任务 ID，写入账本以便进程重启后回查 */
  jobId?: string;
  ffmpegPath?: string;
  executeVariant: (variantRequest: GenerateMusicRequest, variantIndex: number) => Promise<GenerateMusicResult>;
}): Promise<GenerateMusicResult> {
  const { variants, resolvedFfmpegPath } = validateGenerationPreconditions({
    request: options.request,
    allowedOutputDir: options.allowedOutputDir,
    ffmpegPath: options.ffmpegPath
  });

  const totalEstimatedCredits = options.estimatedCredits * variants;
  options.budget.assertCanSpend(totalEstimatedCredits, options.operationLabel);
  if (options.request.provider === "gemini-api") {
    const resolvedApiModel = resolveDefaultGeminiApiModel(options.request);
    const totalEstimatedUsd =
      Math.round(getEstimatedGeminiApiUsdCost(resolvedApiModel) * variants * 100) / 100;
    options.budget.assertCanSpendUsd(totalEstimatedUsd, options.operationLabel);
  }

  const completedTracks: GeneratedTrack[] = [];
  let totalCreditsUsed = 0;
  let hasCreditsUsed = false;
  let totalEstimatedUsdCost = 0;
  let hasEstimatedUsdCost = false;
  let lastCreditsRemaining: number | null | undefined;
  let primaryGflowAudio: GenerateMusicResult["gflowAudio"];

  for (let variantIndex = 1; variantIndex <= variants; variantIndex += 1) {
    let variantTitle = options.request.title;
    if (variants > 1 && variantTitle) {
      variantTitle = `${variantTitle} (v${variantIndex})`;
    }

    let variantOutputPath = options.request.outputPath;
    if (variants > 1 && variantOutputPath) {
      variantOutputPath = buildVariantOutputPath(variantOutputPath, variantIndex, variants);
    }

    const variantRequest: GenerateMusicRequest = {
      ...options.request,
      title: variantTitle,
      outputPath: variantOutputPath,
      variants: 1
    };

    try {
      let variantJobKey: string | undefined;
      if (options.jobId) {
        variantJobKey = variants > 1 ? `${options.jobId}:v${variantIndex}` : options.jobId;
      }

      const result = await runTrackedGeneration({
        ledgerPath: options.ledgerPath,
        allowedOutputDir: options.allowedOutputDir,
        budget: options.budget,
        request: variantRequest,
        estimatedCredits: options.estimatedCredits,
        operationLabel:
          variants > 1 ? `${options.operationLabel}#v${variantIndex}` : options.operationLabel,
        jobKey: variantJobKey,
        execute: () => options.executeVariant(variantRequest, variantIndex)
      });

      if (result.creditsUsed !== undefined) {
        totalCreditsUsed += result.creditsUsed;
        hasCreditsUsed = true;
      }
      if (result.estimatedUsdCost !== undefined) {
        totalEstimatedUsdCost += result.estimatedUsdCost;
        hasEstimatedUsdCost = true;
      }
      if (result.creditsRemaining !== undefined) {
        lastCreditsRemaining = result.creditsRemaining;
      }

      const needsPostProcess =
        (Boolean(options.request.fitDuration) && Boolean(options.request.durationSeconds)) ||
        (Boolean(options.request.seamlessLoop) && Boolean(options.request.durationSeconds)) ||
        (Boolean(options.request.loopCrossfade) && Boolean(options.request.durationSeconds)) ||
        options.request.targetLufs !== undefined;

      if (needsPostProcess) {
        const targetSeconds =
          options.request.fitDuration || options.request.seamlessLoop || options.request.loopCrossfade
            ? options.request.durationSeconds
            : undefined;
        for (const track of result.tracks) {
          if (!track.localPath) {
            continue;
          }
          try {
            const fitted = await fitAudioDurationWithFfmpeg({
              audioPath: track.localPath,
              targetSeconds,
              targetLufs: options.request.targetLufs,
              seamlessLoop: options.request.seamlessLoop,
              loopCrossfade: options.request.loopCrossfade,
              sourceDurationSeconds: track.durationSeconds,
              ffmpegPath: resolvedFfmpegPath
            });
            if (fitted.fittedDurationSeconds !== undefined) {
              track.durationSeconds = fitted.fittedDurationSeconds;
              if (result.gflowAudio && result.gflowAudio.trackId === track.trackId) {
                result.gflowAudio.durationSeconds = fitted.fittedDurationSeconds;
              }
            }
          } catch (fitErr) {
            const fitReason = fitErr instanceof Error ? fitErr.message : String(fitErr);
            let charged: ChargedStatus = "maybe";
            if (result.creditsUsed !== undefined) {
              if (result.creditsUsed > 0) {
                charged = "yes";
              } else {
                charged = "no";
              }
            } else if (options.request.provider === "gemini-music") {
              charged = "no";
            }
            const retryFlags = [
              targetSeconds !== undefined ? `--fit-duration ${targetSeconds}` : "",
              options.request.targetLufs !== undefined ? `--target-lufs=${options.request.targetLufs}` : ""
            ]
              .filter(Boolean)
              .join(" ");
            throw new FlowMusicError({
              code: "TASK_FAILED",
              message: `Track ${track.trackId} was generated and saved to "${track.localPath}", but audio post-processing failed: ${fitReason}`,
              charged,
              next_action: `Original audio is preserved at "${track.localPath}". Retry locally with \`flowmusic download --provider ${options.request.provider} --track-id ${track.trackId} --out "${track.localPath}" ${retryFlags}\`.`,
              details: {
                trackId: track.trackId,
                localPath: track.localPath,
                completedTracks: [...completedTracks, ...result.tracks]
              },
              cause: fitErr
            });
          }
        }
      } else {
        // 未开启裁剪/响度后处理时，若返回缺少时长，尽力用 ffprobe 补全真实时长供 gflow-cli 使用
        for (const track of result.tracks) {
          if (!track.localPath || track.durationSeconds !== undefined) {
            continue;
          }
          const probedDuration = await probeAudioDurationSeconds(track.localPath, resolvedFfmpegPath);
          if (probedDuration !== undefined) {
            track.durationSeconds = probedDuration;
            if (result.gflowAudio && result.gflowAudio.trackId === track.trackId) {
              result.gflowAudio.durationSeconds = probedDuration;
            }
          }
        }
      }

      for (const track of result.tracks) {
        if (!track.provenance) {
          track.provenance = buildTrackProvenance(track.provider);
        }
      }

      completedTracks.push(...result.tracks);
      if (!primaryGflowAudio && result.gflowAudio) {
        primaryGflowAudio = result.gflowAudio;
      }

      if (options.libraryPath && result.tracks.length > 0) {
        try {
          const prepared = applyBgmPreset(
            variantRequest.prompt,
            variantRequest.bgmPreset,
            variantRequest.instrumental
          );
          upsertLibraryTracks(
            options.libraryPath,
            result.tracks.map((track) => ({
              trackId: track.trackId,
              provider: track.provider,
              title: track.title ?? variantRequest.title,
              localPath: track.localPath,
              durationSeconds: track.durationSeconds,
              prompt: prepared.prompt,
              bgmPreset: variantRequest.bgmPreset,
              instrumental: track.instrumental ?? prepared.instrumental,
              lufs: variantRequest.targetLufs,
              format: variantRequest.format,
              provenance: track.provenance
            }))
          );
        } catch {
          // 资产库索引写入失败不影响已生成并落盘的主流程结果
        }
      }
    } catch (err) {
      if (variants > 1 && completedTracks.length > 0) {
        let errCode: FlowMusicError["code"] = "TASK_FAILED";
        let errNextAction = "Inspect completedTracks and run `flowmusic recover` before retrying manually.";
        let errDetails: Record<string, unknown> = {};
        let innerCharged: ChargedStatus | undefined;

        if (isFlowMusicError(err)) {
          errCode = err.code;
          errNextAction = err.next_action;
          innerCharged = err.charged;
          if (err.details) {
            errDetails = err.details;
          }
        }

        // 保留内层更完整的 completedTracks（例如第 2 首已落盘但裁剪失败），避免覆盖丢失已付费音轨
        const mergedCompletedTracks: GeneratedTrack[] = [...completedTracks];
        const seenTrackIds = new Set(mergedCompletedTracks.map((t) => t.trackId));
        if (Array.isArray(errDetails.completedTracks)) {
          for (const candidate of errDetails.completedTracks as GeneratedTrack[]) {
            if (candidate && typeof candidate.trackId === "string" && !seenTrackIds.has(candidate.trackId)) {
              seenTrackIds.add(candidate.trackId);
              mergedCompletedTracks.push(candidate);
            }
          }
        }

        // 根据真实累计扣费判断 charged，避免免费引擎（如 Gemini）被误报为 yes
        let finalCharged: ChargedStatus = "maybe";
        if (totalCreditsUsed > 0) {
          finalCharged = "yes";
        } else if (innerCharged !== undefined) {
          finalCharged = innerCharged;
        } else if (options.request.provider === "gemini-music") {
          finalCharged = "no";
        }

        const errMessage = err instanceof Error ? err.message : String(err);

        throw new FlowMusicError({
          code: errCode,
          message: `Variant ${variantIndex}/${variants} failed (${completedTracks.length} earlier track(s) succeeded): ${errMessage}`,
          charged: finalCharged,
          next_action: errNextAction,
          details: {
            ...errDetails,
            failedVariant: variantIndex,
            completedTracks: mergedCompletedTracks
          },
          cause: err
        });
      }
      throw err;
    }
  }

  return {
    provider: options.request.provider,
    tracks: completedTracks,
    ...(hasCreditsUsed ? { creditsUsed: totalCreditsUsed } : {}),
    ...(lastCreditsRemaining !== undefined ? { creditsRemaining: lastCreditsRemaining } : {}),
    ...(hasEstimatedUsdCost
      ? { estimatedUsdCost: Math.round(totalEstimatedUsdCost * 100) / 100 }
      : {}),
    ...(primaryGflowAudio ? { gflowAudio: primaryGflowAudio } : {})
  };
}

/**
 * 统一执行带预算校验、输出路径预检和本地账本记录的计费生成流程（供 CLI 与 MCP 共享）。
 */
export async function runTrackedGeneration(options: {
  ledgerPath: string;
  allowedOutputDir?: string | null;
  budget: BudgetGuard;
  request: GenerateMusicRequest;
  estimatedCredits: number;
  operationLabel: string;
  /** 可选：自定义账本任务键，用于与外部异步任务 ID 对齐 */
  jobKey?: string;
  execute: () => Promise<GenerateMusicResult>;
}): Promise<GenerateMusicResult> {
  options.budget.assertCanSpend(options.estimatedCredits, options.operationLabel);
  if (options.request.provider === "gemini-api") {
    const resolvedApiModel = resolveDefaultGeminiApiModel(options.request);
    options.budget.assertCanSpendUsd(
      getEstimatedGeminiApiUsdCost(resolvedApiModel),
      options.operationLabel
    );
  }

  // 在扣费与写账本前预检输出文件路径或目录，防止因非法扩展名或目录越界导致白扣积分
  validateAudioOutputTarget(options.request, options.allowedOutputDir);

  const prepared = applyBgmPreset(
    options.request.prompt,
    options.request.bgmPreset,
    options.request.instrumental
  );
  const now = new Date().toISOString();
  const baseRecord: JobLedgerRecord = {
    jobKey: options.jobKey || crypto.randomUUID(),
    provider: options.request.provider,
    status: "submitted",
    prompt: prepared.prompt,
    title: options.request.title?.trim() || "Untitled",
    instrumental: prepared.instrumental,
    estimatedCredits: options.estimatedCredits,
    createdAt: now,
    updatedAt: now
  };

  appendJobRecord(options.ledgerPath, baseRecord);

  try {
    const result = await options.execute();
    const primaryTrack = result.tracks[0];

    let charged: ChargedStatus = "maybe";
    if (result.creditsUsed !== undefined) {
      if (result.creditsUsed > 0) {
        charged = "yes";
      } else {
        charged = "no";
      }
    }

    appendJobRecord(options.ledgerPath, {
      ...baseRecord,
      status: "succeeded",
      updatedAt: new Date().toISOString(),
      trackId: primaryTrack?.trackId,
      operationId: primaryTrack?.operationId,
      conversationId: primaryTrack?.conversationId,
      localPath: primaryTrack?.localPath,
      creditsUsed: result.creditsUsed,
      charged
    });

    return result;
  } catch (err) {
    let errorCode = "TASK_FAILED";
    let charged: ChargedStatus = "maybe";
    let partialTrackId: string | undefined;
    let partialOperationId: string | undefined;
    let partialConversationId: string | undefined;

    if (isFlowMusicError(err)) {
      errorCode = err.code;
      charged = err.charged;
      if (typeof err.details?.trackId === "string") {
        partialTrackId = err.details.trackId;
      }
      if (typeof err.details?.operationId === "string") {
        partialOperationId = err.details.operationId;
      }
      if (typeof err.details?.conversationId === "string") {
        partialConversationId = err.details.conversationId;
      }
    }

    const errorMessage = err instanceof Error ? err.message : String(err);
    appendJobRecord(options.ledgerPath, {
      ...baseRecord,
      status: "failed",
      updatedAt: new Date().toISOString(),
      trackId: partialTrackId,
      operationId: partialOperationId,
      conversationId: partialConversationId,
      errorCode,
      errorMessage,
      charged
    });

    throw err;
  }
}

/**
 * 统一执行本地未完成账本与远端历史音轨的匹配及可选免费下载恢复（供 CLI 与 MCP 共享）。
 */
export async function executeLedgerRecovery(options: {
  ledgerPath: string;
  allowedOutputDir?: string | null;
  provider: ProviderId;
  limit: number;
  downloadDir?: string;
  format: AudioFormat;
  adapter: MusicProviderAdapter;
  runWithPage: <T>(fn: (page: Page) => Promise<T>) => Promise<T>;
}): Promise<RecoverSummary> {
  const unfinishedJobs = findUnfinishedBilledJobs(options.ledgerPath, options.provider);
  if (unfinishedJobs.length === 0) {
    return {
      provider: options.provider,
      ledgerPath: options.ledgerPath,
      unfinishedCount: 0,
      matchedCount: 0,
      candidates: []
    };
  }

  if (!options.adapter.listTracks) {
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Provider "${options.provider}" does not support track history listing for recovery.`,
      charged: "no",
      next_action: 'Use provider "flowmusic" to recover unfinished tracks.'
    });
  }

  const candidates = await options.runWithPage(async (page) => {
    const remoteTracks = await options.adapter.listTracks!(page, {
      limit: options.limit,
      offset: 0
    });
    const matched = matchRecoverableTracks(unfinishedJobs, remoteTracks);

    if (options.downloadDir && matched.length > 0) {
      for (const candidate of matched) {
        const outputPath = resolveUniqueAudioOutputPath({
          outputDir: options.downloadDir,
          title: candidate.matchedTrack.title,
          trackId: candidate.matchedTrack.trackId,
          format: options.format,
          allowedOutputDir: options.allowedOutputDir
        });
        if (!outputPath) {
          continue;
        }

        const downloaded = await options.adapter.download(page, {
          provider: options.provider,
          trackId: candidate.matchedTrack.trackId,
          outputPath,
          format: options.format
        });

        candidate.downloadedPath = downloaded.outputPath;
        appendJobRecord(options.ledgerPath, {
          ...candidate.job,
          status: "recovered",
          updatedAt: new Date().toISOString(),
          trackId: candidate.matchedTrack.trackId,
          operationId: candidate.matchedTrack.operationId ?? candidate.job.operationId,
          conversationId: candidate.matchedTrack.conversationId ?? candidate.job.conversationId,
          localPath: downloaded.outputPath
        });
      }
    }

    return matched;
  });

  return {
    provider: options.provider,
    ledgerPath: options.ledgerPath,
    unfinishedCount: unfinishedJobs.length,
    matchedCount: candidates.length,
    candidates
  };
}
