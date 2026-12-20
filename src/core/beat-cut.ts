import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { detectAudioBeats, type BeatMarker } from "./beats.js";
import { FlowMusicError } from "./errors.js";
import { assertFfmpegAvailable, validateInputFilePath, validateTargetLufs } from "./media.js";
import { probeVideoMetadata, validateVideoOutputPath } from "./video.js";

const execFileAsync = promisify(execFile);

const MAX_BEAT_CUT_CLIPS = 20;

/** 单次 FFmpeg 滤镜图允许的最大卡点切段数，防止长音频+极小间隔撑爆句柄与命令行长度上限 */
export const MAX_BEAT_CUT_SEGMENTS = 50;

export interface BeatCutPlanSegment {
  index: number;
  clipPath: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  sourceOffsetSeconds: number;
  loopInput: boolean;
}

export interface BeatCutOptions {
  clipPaths: string[];
  bgmPath: string;
  outputPath: string;
  /** 相邻两次画面切换的最小间隔（秒），默认 1.5s，防止画面碎切 */
  minCutIntervalSeconds?: number;
  /** 仅按强拍（每 4 拍首拍）切换画面 */
  downbeatsOnly?: boolean;
  /** 可选：限制最终卡点成片的最大总时长（秒） */
  maxDurationSeconds?: number;
  /** 可选：节拍检测自适应灵敏度（默认 1.35） */
  sensitivity?: number;
  /** 可选：将 BGM 响度规范至目标 LUFS（-40..-5，如 -16） */
  targetLufs?: number;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}

export interface BeatCutResult {
  outputPath: string;
  bytesWritten: number;
  durationSeconds: number;
  estimatedBpm: number | null;
  cutCount: number;
  cuts: BeatCutPlanSegment[];
  bgmPath: string;
}

/**
 * 纯函数：根据音频重拍时间戳与原画视频素材列表，规划每个镜头的卡点起止区间与素材偏移。
 */
export function planBeatCutSegments(options: {
  beats: BeatMarker[];
  totalDurationSeconds: number;
  clips: Array<{ videoPath: string; durationSeconds: number }>;
  minCutIntervalSeconds?: number;
  downbeatsOnly?: boolean;
  maxDurationSeconds?: number;
}): BeatCutPlanSegment[] {
  const minInterval = options.minCutIntervalSeconds ?? 1.5;
  if (!Number.isFinite(minInterval) || minInterval < 0.3 || minInterval > 30) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid minCutIntervalSeconds (${String(minInterval)}); expected 0.3..30.`,
      charged: "no",
      next_action: "Pass --min-cut-interval between 0.3 and 30 seconds (default: 1.5)."
    });
  }

  const targetDuration = Math.round(
    Math.min(
      options.totalDurationSeconds,
      options.maxDurationSeconds && options.maxDurationSeconds > 0
        ? options.maxDurationSeconds
        : options.totalDurationSeconds
    ) * 1000
  ) / 1000;

  if (targetDuration <= 0.3) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `BGM duration (${targetDuration}s) is too short for beat-cut editing.`,
      charged: "no",
      next_action: "Provide a longer BGM audio file."
    });
  }

  const candidates = options.downbeatsOnly
    ? options.beats.filter((b) => b.isDownbeat)
    : options.beats;

  const selectCutPoints = (intervalSec: number): number[] => {
    const pts: number[] = [0];
    let lastCut = 0;
    const guard = Math.min(0.6, intervalSec * 0.5);

    for (const beat of candidates) {
      if (beat.timeSeconds <= 0) {
        continue;
      }
      if (beat.timeSeconds >= targetDuration - guard) {
        break;
      }
      if (beat.timeSeconds - lastCut >= intervalSec) {
        const snapped = Math.round(beat.timeSeconds * 1000) / 1000;
        pts.push(snapped);
        lastCut = snapped;
      }
    }

    // 若音频无明显瞬态重拍（如极平缓环境音），按最小切点间隔均匀切分兜底
    if (pts.length === 1 && targetDuration > intervalSec * 1.5 && options.clips.length > 1) {
      const step = Math.max(intervalSec, Math.round((targetDuration / options.clips.length) * 1000) / 1000);
      for (let t = step; t < targetDuration - guard; t += step) {
        pts.push(Math.round(t * 1000) / 1000);
      }
    }
    pts.push(targetDuration);
    return pts;
  };

  let cutPoints = selectCutPoints(minInterval);
  if (cutPoints.length - 1 > MAX_BEAT_CUT_SEGMENTS) {
    const raisedInterval = Math.max(
      minInterval,
      Math.ceil((targetDuration / MAX_BEAT_CUT_SEGMENTS) * 100) / 100
    );
    cutPoints = selectCutPoints(raisedInterval);
    // 极端情况下如仍超出上限（如极长音频叠加首尾残余段），均匀抽样压至上限以内
    if (cutPoints.length - 1 > MAX_BEAT_CUT_SEGMENTS) {
      const step = targetDuration / MAX_BEAT_CUT_SEGMENTS;
      cutPoints = [0];
      for (let k = 1; k < MAX_BEAT_CUT_SEGMENTS; k += 1) {
        cutPoints.push(Math.round(step * k * 1000) / 1000);
      }
      cutPoints.push(targetDuration);
    }
  }

  const clipUseCount = new Map<number, number>();
  const segments: BeatCutPlanSegment[] = [];

  for (let i = 0; i < cutPoints.length - 1; i += 1) {
    const startSeconds = cutPoints[i]!;
    const endSeconds = cutPoints[i + 1]!;
    const durationSeconds = Math.round((endSeconds - startSeconds) * 1000) / 1000;
    if (durationSeconds <= 0.05) {
      continue;
    }

    const clipIdx = i % options.clips.length;
    const clip = options.clips[clipIdx]!;
    const usedTimes = clipUseCount.get(clipIdx) ?? 0;
    clipUseCount.set(clipIdx, usedTimes + 1);

    let sourceOffsetSeconds = 0;
    let loopInput = false;
    if (clip.durationSeconds < durationSeconds) {
      loopInput = true;
    } else if (usedTimes > 0) {
      const slack = clip.durationSeconds - durationSeconds;
      if (slack > 0.2) {
        sourceOffsetSeconds = Math.round(((usedTimes * durationSeconds) % slack) * 1000) / 1000;
      }
    }

    segments.push({
      index: segments.length + 1,
      clipPath: clip.videoPath,
      startSeconds,
      endSeconds,
      durationSeconds,
      sourceOffsetSeconds,
      loopInput
    });
  }

  return segments;
}

/**
 * 零积分本地执行节拍驱动自动卡点混剪：
 * 检测 BGM 瞬态重拍 -> 按重拍切分并轮询排布原画镜头 -> 单次 FFmpeg 滤镜图统一画布并混入 BGM 原子落盘。
 */
export async function executeBeatCut(options: BeatCutOptions): Promise<BeatCutResult> {
  if (!Array.isArray(options.clipPaths) || options.clipPaths.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "At least one video clip is required for beat-cut.",
      charged: "no",
      next_action: "Pass one or more local video clip paths to --clips."
    });
  }
  if (options.clipPaths.length > MAX_BEAT_CUT_CLIPS) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Too many clips (${options.clipPaths.length}); maximum supported by beat-cut is ${MAX_BEAT_CUT_CLIPS}.`,
      charged: "no",
      next_action: `Pass at most ${MAX_BEAT_CUT_CLIPS} video clips.`
    });
  }

  const resolvedBgm = validateInputFilePath(options.bgmPath);
  if (!fs.existsSync(resolvedBgm)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `BGM audio file does not exist: ${resolvedBgm}`,
      charged: "no",
      next_action: "Verify --bgm / bgmPath and retry."
    });
  }

  const resolvedOutput = validateVideoOutputPath(options.outputPath, options.allowedOutputDir);
  if (options.targetLufs !== undefined) {
    validateTargetLufs(options.targetLufs);
  }
  const ffmpegBin = assertFfmpegAvailable(options.ffmpegPath);

  const beatReport = await detectAudioBeats({
    audioPath: resolvedBgm,
    sensitivity: options.sensitivity,
    ffmpegPath: ffmpegBin
  });

  const probedClips: Array<{ videoPath: string; durationSeconds: number; width?: number; height?: number }> = [];
  for (const rawClip of options.clipPaths) {
    const meta = await probeVideoMetadata(rawClip, ffmpegBin);
    probedClips.push(meta);
  }

  const targetWidth = probedClips[0]?.width ?? 1280;
  const targetHeight = probedClips[0]?.height ?? 720;

  const cuts = planBeatCutSegments({
    beats: beatReport.beats,
    totalDurationSeconds: beatReport.durationSeconds,
    clips: probedClips,
    minCutIntervalSeconds: options.minCutIntervalSeconds,
    downbeatsOnly: options.downbeatsOnly,
    maxDurationSeconds: options.maxDurationSeconds
  });

  const finalDuration = cuts[cuts.length - 1]?.endSeconds ?? beatReport.durationSeconds;

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const parsed = path.parse(resolvedOutput);
  const tempPath = path.join(parsed.dir, `${parsed.name}.beatcut-${process.pid}-${Date.now()}${parsed.ext}`);

  const args: string[] = ["-y", "-v", "error"];
  for (const cut of cuts) {
    if (cut.loopInput) {
      args.push("-stream_loop", "-1");
    }
    args.push("-i", cut.clipPath);
  }
  const bgmInputIdx = cuts.length;
  args.push("-i", resolvedBgm);

  const filterParts: string[] = [];
  const videoLabels: string[] = [];
  for (let i = 0; i < cuts.length; i += 1) {
    const cut = cuts[i]!;
    const label = `[v${i}]`;
    filterParts.push(
      `[${i}:v]trim=start=${cut.sourceOffsetSeconds}:duration=${cut.durationSeconds},setpts=PTS-STARTPTS,` +
        `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,` +
        `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p${label}`
    );
    videoLabels.push(label);
  }
  filterParts.push(`${videoLabels.join("")}concat=n=${cuts.length}:v=1:a=0[vout]`);

  let audioFilter = `[${bgmInputIdx}:a]atrim=start=0:end=${finalDuration},asetpts=PTS-STARTPTS`;
  if (options.targetLufs !== undefined) {
    audioFilter += `,loudnorm=I=${options.targetLufs}:TP=-1.5:LRA=11`;
  }
  audioFilter += "[aout]";
  filterParts.push(audioFilter);

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-shortest",
    "-movflags",
    "+faststart",
    tempPath
  );

  try {
    await execFileAsync(ffmpegBin, args, {
      timeout: 240_000,
      windowsHide: true
    });
    fs.renameSync(tempPath, resolvedOutput);
    const stat = fs.statSync(resolvedOutput);
    return {
      outputPath: resolvedOutput,
      bytesWritten: stat.size,
      durationSeconds: Math.round(finalDuration * 100) / 100,
      estimatedBpm: beatReport.estimatedBpm,
      cutCount: cuts.length,
      cuts,
      bgmPath: resolvedBgm
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 清理临时文件失败不应掩盖原始错误
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg beat-cut rendering failed: ${detail}`,
      charged: "no",
      next_action: "Verify input video/audio files and FFmpeg (>= 5.0) installation, then retry.",
      cause: err
    });
  }
}
