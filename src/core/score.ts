import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { BudgetGuard } from "./budget.js";
import { FlowMusicError, isFlowMusicError } from "./errors.js";
import { runTrackedGenerationBatch } from "./ledger.js";
import { recordLibraryTrackUsageByPath, searchLibraryTracks } from "./library.js";
import {
  assertFfmpegAvailable,
  buildGflowAudioHandoff,
  fitAudioDurationWithFfmpeg,
  getEstimatedGeminiApiUsdCost,
  probeAudioDurationSeconds,
  resolveDefaultGeminiApiModel,
  validateAudioOutputPath,
  validateInputFilePath,
  validateTargetLufs
} from "./media.js";
import { resolveProviderRoute } from "./router.js";
import type {
  AudioFormat,
  BgmPresetId,
  GenerateMusicRequest,
  GenerateMusicResult,
  GflowAudioHandoff,
  ProviderId,
  ProviderSelection,
  QualityTier,
  RoutingDecision
} from "./types.js";
import {
  concatVideosWithFfmpeg,
  mixAudioWithVideo,
  probeVideoMetadata,
  validateVideoOutputPath,
  type MixVideoAudioResult
} from "./video.js";

const execFileAsync = promisify(execFile);

/** 单张 Cue Sheet 最多允许的场景段数，避免无意提交超长任务消耗大量积分 */
export const MAX_CUE_SEGMENTS = 12;

/** 本地资产库零积分复用命中的最低相关性得分阈值 */
const MIN_LIBRARY_REUSE_SCORE = 4;

export interface CueSegmentInput {
  id?: string;
  title?: string;
  prompt?: string;
  durationSeconds: number;
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
  provider?: ProviderSelection;
  tier?: QualityTier;
  /** 默认 true：生成前先在本地资产库零积分检索匹配音轨 */
  reuseLocal?: boolean;
  /** 可选：直接复用指定本地音频文件，跳过生成（0 积分） */
  audioPath?: string;
}

export interface CueSheetRequest {
  segments: CueSegmentInput[];
  outputPath: string;
  crossfadeSeconds?: number;
  targetLufs?: number;
  provider?: ProviderSelection;
  tier?: QualityTier;
  format?: AudioFormat;
  reuseLocal?: boolean;
  /** 可选：将多幕分镜折叠为单首统一调性与 BPM 的长弧线配乐（仅消耗 1 次生成预算） */
  singleArc?: boolean;
  /** 可选：显式允许 --provider auto 路由至付费官方 gemini-api */
  allowPaidApi?: boolean;
  /** 可选：多段视频片段路径（配合 mixedVideoOutputPath 自动拼接为完整 PV 并混入整轨 BGM） */
  clipPaths?: string[];
  videoPath?: string;
  mixedVideoOutputPath?: string;
  replaceAudio?: boolean;
  duck?: boolean;
  dryRun?: boolean;
}

/**
 * 读取多段本地视频片段的真实时长，自动生成多场景 Cue Sheet 分段配置（无需手写秒数 JSON）。
 */
export async function buildCueSegmentsFromClips(options: {
  clipPaths: string[];
  prompts?: string[];
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
  ffmpegPath?: string;
}): Promise<CueSegmentInput[]> {
  if (options.clipPaths.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "At least one clip path is required for --clips.",
      charged: "no",
      next_action: "Pass one or more comma-separated video file paths to --clips."
    });
  }

  if (options.clipPaths.length > MAX_CUE_SEGMENTS) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Too many clips (${options.clipPaths.length}); maximum supported is ${MAX_CUE_SEGMENTS}.`,
      charged: "no",
      next_action: `Pass at most ${MAX_CUE_SEGMENTS} clips to --clips.`
    });
  }

  const segments: CueSegmentInput[] = [];
  const promptList = (options.prompts ?? []).map((p) => p.trim()).filter(Boolean);

  for (let i = 0; i < options.clipPaths.length; i += 1) {
    const clipPath = options.clipPaths[i]!;
    const meta = await probeVideoMetadata(clipPath, options.ffmpegPath);
    const baseName = path.parse(meta.videoPath).name;
    const prompt =
      promptList[i] ??
      promptList[promptList.length - 1] ??
      `cinematic background music matching scene ${baseName}`;

    segments.push({
      id: `clip-${i + 1}`,
      title: baseName,
      prompt,
      durationSeconds: Math.max(1, Math.round(meta.durationSeconds * 100) / 100),
      ...(options.bgmPreset ? { bgmPreset: options.bgmPreset } : {}),
      instrumental: options.instrumental ?? true
    });
  }

  return segments;
}

export interface PlannedCueSegment {
  index: number;
  id: string;
  title: string;
  prompt: string;
  durationSeconds: number;
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
  source: "local_file" | "library_reuse" | "generate";
  localPath?: string;
  reusedTrackId?: string;
  provider?: ProviderId;
  routing?: RoutingDecision;
  estimatedCredits: number;
}

export interface CueSheetPlanReport {
  dryRun: boolean;
  outputPath: string;
  format: AudioFormat;
  crossfadeSeconds: number;
  singleArc?: boolean;
  promptTruncated?: boolean;
  targetLufs?: number;
  ffmpegPath: string;
  totalSegments: number;
  reusedSegments: number;
  generatedSegments: number;
  totalEstimatedCredits: number;
  maxCredits: number;
  totalEstimatedUsd?: number;
  maxUsd?: number;
  segments: PlannedCueSegment[];
}

export interface ExecutedCueSegment extends PlannedCueSegment {
  resolvedAudioPath: string;
  trackId?: string;
  creditsUsed?: number;
}

export interface CueSheetScoreResult {
  outputPath: string;
  bytesWritten: number;
  durationSeconds?: number;
  crossfadeSeconds: number;
  singleArc?: boolean;
  totalEstimatedCredits: number;
  totalCreditsUsed: number;
  reusedSegments: number;
  generatedSegments: number;
  segments: ExecutedCueSegment[];
  gflowAudio: GflowAudioHandoff;
  mixedVideo?: MixVideoAudioResult;
}

/** 单曲长弧线模式允许的最大总时长（秒），超过此值应改用分段 acrossfade 拼接 */
const MAX_SINGLE_ARC_SECONDS = 300;

/** 单曲长弧线模式合成提示词的最大字符上限，防止多幕长描述超出上游模型限制 */
export const MAX_SINGLE_ARC_PROMPT_CHARS = 1800;

/**
 * 将多幕分镜折叠为一条带时间轴起承转合提示词的单曲 Cue，
 * 确保全片调性、BPM 与主题动机 100% 一致，同时只消耗 1 次生成预算。
 */
export function collapseSegmentsToSingleArc(
  segments: CueSegmentInput[]
): CueSegmentInput & { promptTruncated?: boolean } {
  let cursor = 0;
  const rawActs: Array<{ prefix: string; text: string }> = [];
  let firstPreset: BgmPresetId | undefined;
  let allInstrumental = true;
  let firstProvider: ProviderSelection | undefined;
  let firstTier: QualityTier | undefined;
  let explicitReuseFalse = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.audioPath) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Segment "${seg.id ?? `cue-${i + 1}`}" sets audioPath, which cannot be combined with --single-arc.`,
        charged: "no",
        next_action: "Remove --single-arc when mixing pre-existing per-segment audioPath files."
      });
    }
    const dur = seg.durationSeconds;
    if (!Number.isFinite(dur) || dur < 1 || dur > 600) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Segment "${seg.id ?? `cue-${i + 1}`}" has invalid durationSeconds (${String(dur)}); expected 1..600.`,
        charged: "no",
        next_action: "Set a positive durationSeconds between 1 and 600 for each cue segment."
      });
    }
    const startSec = Math.round(cursor * 10) / 10;
    cursor += dur;
    const endSec = Math.round(cursor * 10) / 10;
    const label = (seg.title?.trim() || `Act ${i + 1}`).slice(0, 40);
    const cuePrompt = seg.prompt?.trim() || `scene ${i + 1} underscore`;
    rawActs.push({
      prefix: `[${startSec}s-${endSec}s ${label}] `,
      text: cuePrompt
    });

    if (!firstPreset && seg.bgmPreset) {
      firstPreset = seg.bgmPreset;
    }
    if (seg.instrumental === false) {
      allInstrumental = false;
    }
    if (!firstProvider && seg.provider) {
      firstProvider = seg.provider;
    }
    if (!firstTier && seg.tier) {
      firstTier = seg.tier;
    }
    if (seg.reuseLocal === false) {
      explicitReuseFalse = true;
    }
  }

  const totalDuration = Math.round(cursor * 100) / 100;
  if (totalDuration > MAX_SINGLE_ARC_SECONDS) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Total duration (${totalDuration}s) exceeds --single-arc maximum (${MAX_SINGLE_ARC_SECONDS}s).`,
      charged: "no",
      next_action: "Omit --single-arc so scenes are scored and crossfaded in separate segments."
    });
  }

  const header = `Continuous unified soundtrack with consistent key, tempo, and musical motif across ${segments.length} acts (total ${totalDuration}s): `;
  const separator = " -> ";
  let promptTruncated = false;

  let prompt = `${header}${rawActs.map((a) => `${a.prefix}${a.text}`).join(separator)}`;
  if (prompt.length > MAX_SINGLE_ARC_PROMPT_CHARS) {
    promptTruncated = true;
    const fixedOverhead =
      header.length +
      separator.length * Math.max(0, rawActs.length - 1) +
      rawActs.reduce((sum, a) => sum + a.prefix.length, 0);
    const perActBudget = Math.max(
      24,
      Math.floor((MAX_SINGLE_ARC_PROMPT_CHARS - fixedOverhead) / Math.max(1, rawActs.length))
    );
    const trimmedLines = rawActs.map((a) => {
      const clipped =
        a.text.length > perActBudget
          ? `${a.text.slice(0, Math.max(1, perActBudget - 3)).trimEnd()}...`
          : a.text;
      return `${a.prefix}${clipped}`;
    });
    prompt = `${header}${trimmedLines.join(separator)}`.slice(0, MAX_SINGLE_ARC_PROMPT_CHARS);
  }

  return {
    id: "single-arc",
    title: `Unified ${segments.length}-Act Score`,
    prompt,
    durationSeconds: totalDuration,
    ...(firstPreset ? { bgmPreset: firstPreset } : {}),
    instrumental: allInstrumental,
    ...(firstProvider ? { provider: firstProvider } : {}),
    ...(firstTier ? { tier: firstTier } : {}),
    ...(explicitReuseFalse ? { reuseLocal: false } : {}),
    ...(promptTruncated ? { promptTruncated: true } : {})
  };
}

function inferFormat(format: AudioFormat | undefined, outputPath: string): AudioFormat {
  if (format) {
    return format;
  }
  if (outputPath.toLowerCase().endsWith(".wav")) {
    return "wav";
  }
  return "mp3";
}

/**
 * 预检多场景 Cue Sheet：校验段配置、输出沙箱、本地 ffmpeg、本地资产库零积分复用预测、
 * 策略路由决策，并在启动浏览器前统一执行总预算 BudgetGuard 拦截。
 */
export function planCueSheet(options: {
  request: CueSheetRequest;
  budget: BudgetGuard;
  libraryPath?: string;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
  operationLabel: string;
}): CueSheetPlanReport {
  const { request } = options;

  if (!Array.isArray(request.segments) || request.segments.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "Cue sheet must contain at least 1 segment.",
      charged: "no",
      next_action: "Provide a non-empty segments array in the cue sheet plan."
    });
  }

  if (request.segments.length > MAX_CUE_SEGMENTS) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Cue sheet has ${request.segments.length} segments, exceeding the maximum of ${MAX_CUE_SEGMENTS}.`,
      charged: "no",
      next_action: `Split the cue sheet into at most ${MAX_CUE_SEGMENTS} segments.`
    });
  }

  const resolvedOutputPath = validateAudioOutputPath(request.outputPath, options.allowedOutputDir);
  const format = inferFormat(request.format, resolvedOutputPath);

  if (request.targetLufs !== undefined) {
    validateTargetLufs(request.targetLufs);
  }

  const rawCrossfade = request.crossfadeSeconds ?? 1.5;
  if (!Number.isFinite(rawCrossfade) || rawCrossfade < 0 || rawCrossfade > 5) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid crossfadeSeconds (${String(rawCrossfade)}); must be between 0 and 5 seconds.`,
      charged: "no",
      next_action: "Pass crossfadeSeconds between 0 and 5 (default: 1.5)."
    });
  }

  if (request.videoPath) {
    const safeVideo = validateInputFilePath(request.videoPath);
    if (!fs.existsSync(safeVideo)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Input video file does not exist: ${safeVideo}`,
        charged: "no",
        next_action: "Verify --video / videoPath and retry."
      });
    }
    if (!request.mixedVideoOutputPath) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: "mixedVideoOutputPath (--video-out) is required when videoPath (--video) is provided.",
        charged: "no",
        next_action: "Pass --video-out ./scored.mp4 alongside --video."
      });
    }
    validateVideoOutputPath(request.mixedVideoOutputPath, options.allowedOutputDir);
  } else if (request.clipPaths && request.clipPaths.length > 0 && request.mixedVideoOutputPath) {
    for (const clip of request.clipPaths) {
      const safeClip = validateInputFilePath(clip);
      if (!fs.existsSync(safeClip)) {
        throw new FlowMusicError({
          code: "INVALID_CONFIG",
          message: `Input video clip does not exist: ${safeClip}`,
          charged: "no",
          next_action: "Verify all paths in --clips / clipPaths and retry."
        });
      }
    }
    validateVideoOutputPath(request.mixedVideoOutputPath, options.allowedOutputDir);
  }

  let promptTruncated = false;
  let effectiveSegments = request.segments;
  if (request.singleArc && request.segments.length > 1) {
    const collapsed = collapseSegmentsToSingleArc(request.segments);
    promptTruncated = Boolean(collapsed.promptTruncated);
    effectiveSegments = [collapsed];
  }

  const resolvedFfmpegPath = assertFfmpegAvailable(options.ffmpegPath);
  const defaultProvider: ProviderSelection = request.provider ?? "auto";
  const defaultTier: QualityTier | undefined = request.tier;
  const defaultReuseLocal = request.reuseLocal ?? true;

  const plannedSegments: PlannedCueSegment[] = [];
  let minDuration = Number.POSITIVE_INFINITY;
  let totalEstimatedCredits = 0;
  let totalEstimatedUsd = 0;
  let reusedSegments = 0;
  let generatedSegments = 0;

  for (let i = 0; i < effectiveSegments.length; i += 1) {
    const seg = effectiveSegments[i]!;
    const segIndex = i + 1;
    const segId = seg.id?.trim() || `cue-${segIndex}`;
    const segTitle = seg.title?.trim() || `Scene ${segIndex}`;

    if (!Number.isFinite(seg.durationSeconds) || seg.durationSeconds < 1 || seg.durationSeconds > 600) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Segment "${segId}" has invalid durationSeconds (${String(seg.durationSeconds)}); expected 1..600.`,
        charged: "no",
        next_action: "Set a positive durationSeconds between 1 and 600 for each cue segment."
      });
    }

    if (seg.durationSeconds < minDuration) {
      minDuration = seg.durationSeconds;
    }

    if (seg.audioPath) {
      const resolvedLocal = validateInputFilePath(seg.audioPath);
      if (!fs.existsSync(resolvedLocal)) {
        throw new FlowMusicError({
          code: "INVALID_CONFIG",
          message: `Segment "${segId}" audioPath does not exist: ${resolvedLocal}`,
          charged: "no",
          next_action: "Verify the local audioPath in your cue sheet and retry."
        });
      }
      reusedSegments += 1;
      plannedSegments.push({
        index: segIndex,
        id: segId,
        title: segTitle,
        prompt: seg.prompt?.trim() || "",
        durationSeconds: seg.durationSeconds,
        bgmPreset: seg.bgmPreset,
        instrumental: seg.instrumental,
        source: "local_file",
        localPath: resolvedLocal,
        estimatedCredits: 0
      });
      continue;
    }

    const prompt = seg.prompt?.trim() ?? "";
    if (!prompt) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Segment "${segId}" requires either a non-empty prompt or an existing local audioPath.`,
        charged: "no",
        next_action: "Add a prompt (or audioPath) to every cue segment."
      });
    }

    const shouldReuseLocal = seg.reuseLocal ?? defaultReuseLocal;
    if (shouldReuseLocal && options.libraryPath && fs.existsSync(options.libraryPath)) {
      const search = searchLibraryTracks(options.libraryPath, {
        query: prompt,
        bgmPreset: seg.bgmPreset,
        instrumental: seg.instrumental,
        localOnly: true,
        limit: 1
      });
      const hit = search.tracks[0];
      if (hit && hit.fileExists && hit.localPath && hit.score >= MIN_LIBRARY_REUSE_SCORE) {
        reusedSegments += 1;
        plannedSegments.push({
          index: segIndex,
          id: segId,
          title: segTitle,
          prompt,
          durationSeconds: seg.durationSeconds,
          bgmPreset: seg.bgmPreset,
          instrumental: seg.instrumental,
          source: "library_reuse",
          localPath: hit.localPath,
          reusedTrackId: hit.trackId,
          provider: hit.provider,
          estimatedCredits: 0
        });
        continue;
      }
    }

    const route = resolveProviderRoute({
      provider: seg.provider ?? defaultProvider,
      tier: seg.tier ?? defaultTier,
      format,
      variants: 1,
      maxCredits: Math.max(0, options.budget.maxCredits - totalEstimatedCredits),
      noSpend: options.budget.noSpend,
      allowPaidApi: request.allowPaidApi
    });

    totalEstimatedCredits += route.estimatedCreditsPerTrack;
    if (route.resolvedProvider === "gemini-api") {
      const apiModel = resolveDefaultGeminiApiModel({ durationSeconds: seg.durationSeconds });
      totalEstimatedUsd += getEstimatedGeminiApiUsdCost(apiModel);
    }
    generatedSegments += 1;
    plannedSegments.push({
      index: segIndex,
      id: segId,
      title: segTitle,
      prompt,
      durationSeconds: seg.durationSeconds,
      bgmPreset: seg.bgmPreset,
      instrumental: seg.instrumental,
      source: "generate",
      provider: route.resolvedProvider,
      routing: route,
      estimatedCredits: route.estimatedCreditsPerTrack
    });
  }

  // 发起任何生成前统一用总预算（含积分与官方 API 美元预估）过 BudgetGuard，超限时零扣费直接拒绝
  const roundedTotalUsd = Math.round(totalEstimatedUsd * 100) / 100;
  if (generatedSegments > 0) {
    options.budget.assertCanSpend(totalEstimatedCredits, options.operationLabel);
    if (roundedTotalUsd > 0) {
      options.budget.assertCanSpendUsd(roundedTotalUsd, options.operationLabel);
    }
  }

  // 防止 crossfade 超过最短分段的 40% 导致 ffmpeg acrossfade 失败
  const safeCrossfade =
    plannedSegments.length <= 1
      ? 0
      : Math.round(Math.min(rawCrossfade, Math.max(0, minDuration * 0.4)) * 100) / 100;

  return {
    dryRun: Boolean(request.dryRun),
    outputPath: resolvedOutputPath,
    format,
    crossfadeSeconds: safeCrossfade,
    ...(request.singleArc ? { singleArc: true } : {}),
    ...(promptTruncated ? { promptTruncated: true } : {}),
    ...(request.targetLufs !== undefined ? { targetLufs: request.targetLufs } : {}),
    ffmpegPath: resolvedFfmpegPath,
    totalSegments: plannedSegments.length,
    reusedSegments,
    generatedSegments,
    totalEstimatedCredits,
    maxCredits: options.budget.maxCredits,
    ...(roundedTotalUsd > 0 ? { totalEstimatedUsd: roundedTotalUsd, maxUsd: options.budget.maxUsd } : {}),
    segments: plannedSegments
  };
}

/**
 * 构造 ffmpeg 多段音频拼接（acrossfade 交叉淡化或 concat 顺序拼接 + 可选 loudnorm）参数数组。
 */
export function buildStitchAudioArgs(options: {
  segmentPaths: string[];
  outputPath: string;
  crossfadeSeconds: number;
  targetLufs?: number;
}): string[] {
  if (options.segmentPaths.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "At least one audio segment is required for stitching.",
      charged: "no",
      next_action: "Provide one or more audio segments."
    });
  }

  const args = ["-y", "-v", "error"];
  for (const segPath of options.segmentPaths) {
    args.push("-i", segPath);
  }

  if (options.segmentPaths.length === 1) {
    if (options.targetLufs !== undefined) {
      args.push("-af", `loudnorm=I=${options.targetLufs}:TP=-1.5:LRA=11`, "-ar", "48000");
    }
    args.push(options.outputPath);
    return args;
  }

  const filterParts: string[] = [];
  let currentLabel = "[0:a]";

  if (options.crossfadeSeconds > 0) {
    for (let i = 1; i < options.segmentPaths.length; i += 1) {
      const nextLabel = i === options.segmentPaths.length - 1 ? "[stitched]" : `[cf${i}]`;
      filterParts.push(
        `${currentLabel}[${i}:a]acrossfade=d=${options.crossfadeSeconds}:c1=tri:c2=tri${nextLabel}`
      );
      currentLabel = nextLabel;
    }
  } else {
    const inputs = options.segmentPaths.map((_, idx) => `[${idx}:a]`).join("");
    filterParts.push(`${inputs}concat=n=${options.segmentPaths.length}:v=0:a=1[stitched]`);
    currentLabel = "[stitched]";
  }

  let finalLabel = currentLabel;
  if (options.targetLufs !== undefined) {
    filterParts.push(`${currentLabel}loudnorm=I=${options.targetLufs}:TP=-1.5:LRA=11[aout]`);
    finalLabel = "[aout]";
  }

  args.push("-filter_complex", filterParts.join(";"), "-map", finalLabel);
  if (options.targetLufs !== undefined) {
    args.push("-ar", "48000");
  }
  args.push(options.outputPath);
  return args;
}

/**
 * 使用本机 ffmpeg 将多段音频按跨场景交叉淡化无缝拼接为单条完整配乐（原子落盘）。
 */
export async function stitchAudioSegmentsWithFfmpeg(options: {
  segmentPaths: string[];
  outputPath: string;
  crossfadeSeconds: number;
  targetLufs?: number;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}): Promise<{ outputPath: string; bytesWritten: number; durationSeconds?: number }> {
  const resolvedOutput = validateAudioOutputPath(options.outputPath, options.allowedOutputDir);
  const ffmpegBin = assertFfmpegAvailable(options.ffmpegPath);

  const outDir = path.dirname(resolvedOutput);
  fs.mkdirSync(outDir, { recursive: true });
  const parsed = path.parse(resolvedOutput);
  const tempOutput = path.join(parsed.dir, `${parsed.name}.score-${process.pid}-${Date.now()}${parsed.ext}`);

  const args = buildStitchAudioArgs({
    segmentPaths: options.segmentPaths,
    outputPath: tempOutput,
    crossfadeSeconds: options.crossfadeSeconds,
    targetLufs: options.targetLufs
  });

  try {
    await execFileAsync(ffmpegBin, args, {
      timeout: 120_000,
      windowsHide: true
    });
    fs.renameSync(tempOutput, resolvedOutput);
    const stat = fs.statSync(resolvedOutput);
    const durationSeconds = await probeAudioDurationSeconds(resolvedOutput, ffmpegBin);
    return {
      outputPath: resolvedOutput,
      bytesWritten: stat.size,
      durationSeconds
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempOutput)) {
        fs.unlinkSync(tempOutput);
      }
    } catch {
      // 忽略临时文件清理异常
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg failed while stitching cue sheet segments: ${detail}`,
      charged: "no",
      next_action: "Check FFmpeg (>= 5.0) installation and segment audio files, then retry.",
      cause: err
    });
  }
}

export interface CueSheetProgressEvent {
  step: number;
  totalSteps: number;
  completedSegments: number;
  totalSegments: number;
  phase: "plan" | "segment" | "stitch" | "mix" | "done";
  message: string;
}

/**
 * 执行完整的多场景 Cue Sheet 配乐编排：
 * 前置预检与总预算校验 -> 本地零积分复用 / 串行生成缺失段（绝不自动重试）-> 各段精确时长对齐 -> acrossfade 拼接 -> 可选混入视频。
 */
export async function executeCueSheetScore(options: {
  request: CueSheetRequest;
  ledgerPath: string;
  libraryPath?: string;
  allowedOutputDir?: string | null;
  budget: BudgetGuard;
  operationLabel: string;
  ffmpegPath?: string;
  precomputedPlan?: CueSheetPlanReport;
  jobId?: string;
  onProgress?: (event: CueSheetProgressEvent) => void | Promise<void>;
  executeGenerate: (provider: ProviderId, req: GenerateMusicRequest, segmentIndex: number) => Promise<GenerateMusicResult>;
}): Promise<CueSheetScoreResult> {
  const plan =
    options.precomputedPlan ??
    planCueSheet({
      request: options.request,
      budget: options.budget,
      libraryPath: options.libraryPath,
      allowedOutputDir: options.allowedOutputDir,
      ffmpegPath: options.ffmpegPath,
      operationLabel: options.operationLabel
    });

  const needsVideoMix = Boolean(
    (options.request.videoPath || (options.request.clipPaths && options.request.clipPaths.length > 0)) &&
      options.request.mixedVideoOutputPath
  );
  const totalSteps = plan.segments.length + 1 + (needsVideoMix ? 1 : 0);

  async function emitProgress(event: CueSheetProgressEvent): Promise<void> {
    if (!options.onProgress) {
      return;
    }
    try {
      await options.onProgress(event);
    } catch {
      // 进度上报为尽力而为，绝不能中断已提交或已扣费的配乐流程
    }
  }

  await emitProgress({
    step: 0,
    totalSteps,
    completedSegments: 0,
    totalSegments: plan.totalSegments,
    phase: "plan",
    message: `Planned ${plan.totalSegments} segment(s) (${plan.reusedSegments} reused, ${plan.generatedSegments} to generate)`
  });

  const outDir = path.dirname(plan.outputPath);
  fs.mkdirSync(outDir, { recursive: true });
  const tempWorkDir = path.join(outDir, `.flowmusic-score-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tempWorkDir, { recursive: true });

  const executedSegments: ExecutedCueSegment[] = [];
  const preparedSegmentPaths: string[] = [];
  let totalCreditsUsed = 0;

  try {
    for (const seg of plan.segments) {
      // 为相邻段留出 crossfade 重叠余量，确保拼接总时长贴合各段之和
      const segTargetDuration =
        plan.segments.length > 1 && seg.index < plan.segments.length && plan.crossfadeSeconds > 0
          ? Math.round((seg.durationSeconds + plan.crossfadeSeconds) * 100) / 100
          : seg.durationSeconds;

      let rawSegmentAudioPath = "";
      let trackId = seg.reusedTrackId;
      let creditsUsed = 0;

      await emitProgress({
        step: seg.index - 1,
        totalSteps,
        completedSegments: seg.index - 1,
        totalSegments: plan.totalSegments,
        phase: "segment",
        message: `Processing segment ${seg.index}/${plan.totalSegments} ("${seg.id}", source=${seg.source})`
      });

      if (seg.source === "local_file" || seg.source === "library_reuse") {
        if (!seg.localPath) {
          throw new FlowMusicError({
            code: "TASK_FAILED",
            message: `Segment "${seg.id}" expected localPath but none was resolved.`,
            charged: totalCreditsUsed > 0 ? "yes" : "no",
            next_action: "Verify the cue sheet local file path or library index."
          });
        }
        const copyExt = path.extname(seg.localPath) || `.${plan.format}`;
        rawSegmentAudioPath = path.join(tempWorkDir, `seg-${seg.index}-raw${copyExt}`);
        fs.copyFileSync(seg.localPath, rawSegmentAudioPath);

        if (seg.source === "library_reuse" && options.libraryPath) {
          try {
            recordLibraryTrackUsageByPath(options.libraryPath, seg.localPath);
          } catch {
            // 复用计数失败不影响主流程
          }
        }
      } else {
        const targetProvider = seg.provider!;
        rawSegmentAudioPath = path.join(tempWorkDir, `seg-${seg.index}-gen.${plan.format}`);
        const genRequest: GenerateMusicRequest = {
          provider: targetProvider,
          prompt: seg.prompt,
          title: seg.title,
          bgmPreset: seg.bgmPreset,
          durationSeconds: Math.ceil(segTargetDuration),
          instrumental: seg.instrumental,
          outputPath: rawSegmentAudioPath,
          format: plan.format,
          estimatedCredits: seg.estimatedCredits
        };

        try {
          const genResult = await runTrackedGenerationBatch({
            ledgerPath: options.ledgerPath,
            libraryPath: options.libraryPath,
            allowedOutputDir: options.allowedOutputDir,
            budget: options.budget,
            request: genRequest,
            estimatedCredits: seg.estimatedCredits,
            operationLabel: `${options.operationLabel}:${seg.id}`,
            jobId: options.jobId ? `${options.jobId}:seg${seg.index}` : undefined,
            executeVariant: (variantReq) => options.executeGenerate(targetProvider, variantReq, seg.index)
          });

          const primaryTrack = genResult.tracks[0];
          if (!primaryTrack?.localPath) {
            throw new FlowMusicError({
              code: "TASK_FAILED",
              message: `Segment "${seg.id}" did not produce a local audio file.`,
              charged: (genResult.creditsUsed ?? 0) > 0 || totalCreditsUsed > 0 ? "yes" : "maybe",
              next_action: "Run `flowmusic recover` to inspect generated tracks."
            });
          }
          rawSegmentAudioPath = primaryTrack.localPath;
          trackId = primaryTrack.trackId;
          creditsUsed = genResult.creditsUsed ?? 0;
          totalCreditsUsed += creditsUsed;
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          const innerCode = isFlowMusicError(err) ? err.code : "TASK_FAILED";
          const innerNextAction = isFlowMusicError(err)
            ? err.next_action
            : "Run `flowmusic recover` before retrying manually.";
          throw new FlowMusicError({
            code: innerCode,
            message: `Cue segment ${seg.index}/${plan.totalSegments} ("${seg.id}") failed: ${errMessage}`,
            charged: totalCreditsUsed > 0 ? "yes" : isFlowMusicError(err) ? err.charged : "maybe",
            next_action: innerNextAction,
            details: {
              failedSegmentId: seg.id,
              completedSegments: executedSegments
            },
            cause: err
          });
        }
      }

      // 将每段音频精确裁剪或循环延展至目标时长（在临时目录操作，绝不破坏原素材）
      await fitAudioDurationWithFfmpeg({
        audioPath: rawSegmentAudioPath,
        targetSeconds: segTargetDuration,
        loopCrossfade: true,
        fadeOutSeconds: seg.index === plan.segments.length ? Math.min(1.5, seg.durationSeconds * 0.2) : 0,
        ffmpegPath: plan.ffmpegPath
      });

      preparedSegmentPaths.push(rawSegmentAudioPath);
      executedSegments.push({
        ...seg,
        resolvedAudioPath: rawSegmentAudioPath,
        trackId,
        creditsUsed
      });

      await emitProgress({
        step: seg.index,
        totalSteps,
        completedSegments: seg.index,
        totalSegments: plan.totalSegments,
        phase: "segment",
        message: `Prepared segment ${seg.index}/${plan.totalSegments} ("${seg.id}")`
      });
    }

    const stitched = await stitchAudioSegmentsWithFfmpeg({
      segmentPaths: preparedSegmentPaths,
      outputPath: plan.outputPath,
      crossfadeSeconds: plan.crossfadeSeconds,
      targetLufs: plan.targetLufs,
      allowedOutputDir: options.allowedOutputDir,
      ffmpegPath: plan.ffmpegPath
    });

    await emitProgress({
      step: plan.segments.length + 1,
      totalSteps,
      completedSegments: plan.totalSegments,
      totalSegments: plan.totalSegments,
      phase: needsVideoMix ? "stitch" : "done",
      message: `Stitched ${plan.totalSegments} segment(s) into ${path.basename(stitched.outputPath)}`
    });

    let mixedVideo: MixVideoAudioResult | undefined;
    if (options.request.videoPath && options.request.mixedVideoOutputPath) {
      mixedVideo = await mixAudioWithVideo({
        videoPath: options.request.videoPath,
        bgmPath: stitched.outputPath,
        outputPath: options.request.mixedVideoOutputPath,
        replaceAudio: options.request.replaceAudio,
        duck: options.request.duck,
        allowedOutputDir: options.allowedOutputDir,
        ffmpegPath: plan.ffmpegPath
      });
    } else if (
      options.request.clipPaths &&
      options.request.clipPaths.length > 0 &&
      options.request.mixedVideoOutputPath
    ) {
      const concatVideoPath = path.join(tempWorkDir, "concat-pv.mp4");
      await concatVideosWithFfmpeg({
        clipPaths: options.request.clipPaths,
        outputPath: concatVideoPath,
        ffmpegPath: plan.ffmpegPath
      });
      mixedVideo = await mixAudioWithVideo({
        videoPath: concatVideoPath,
        bgmPath: stitched.outputPath,
        outputPath: options.request.mixedVideoOutputPath,
        replaceAudio: options.request.replaceAudio ?? true,
        duck: options.request.duck,
        allowedOutputDir: options.allowedOutputDir,
        ffmpegPath: plan.ffmpegPath
      });
    }

    if (mixedVideo) {
      await emitProgress({
        step: totalSteps,
        totalSteps,
        completedSegments: plan.totalSegments,
        totalSegments: plan.totalSegments,
        phase: "done",
        message: `Mixed final video into ${path.basename(mixedVideo.outputPath)}`
      });
    }

    const gflowAudio = buildGflowAudioHandoff({
      audioPath: stitched.outputPath,
      trackId: `cue-score-${Date.now()}`,
      title: `Cue Sheet Score (${plan.totalSegments} segments)`,
      format: plan.format,
      durationSeconds: stitched.durationSeconds,
      instrumental: true,
      provider: executedSegments.find((s) => s.provider)?.provider ?? "gemini-music"
    });

    return {
      outputPath: stitched.outputPath,
      bytesWritten: stitched.bytesWritten,
      durationSeconds: stitched.durationSeconds,
      crossfadeSeconds: plan.crossfadeSeconds,
      ...(plan.singleArc ? { singleArc: true } : {}),
      totalEstimatedCredits: plan.totalEstimatedCredits,
      totalCreditsUsed,
      reusedSegments: plan.reusedSegments,
      generatedSegments: plan.generatedSegments,
      segments: executedSegments,
      gflowAudio,
      ...(mixedVideo ? { mixedVideo } : {})
    };
  } finally {
    try {
      fs.rmSync(tempWorkDir, { recursive: true, force: true });
    } catch {
      // 忽略临时工作目录清理异常
    }
  }
}
