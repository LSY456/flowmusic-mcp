import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { FlowMusicError } from "./errors.js";
import { assertFfmpegAvailable, validateInputFilePath } from "./media.js";

const execFileAsync = promisify(execFile);

const ANALYSIS_SAMPLE_RATE = 22_050;
const FRAME_WINDOW_SIZE = 1024;
const FRAME_HOP_SIZE = 512;

export interface BeatMarker {
  /** 重拍时间戳（秒，保留三位小数） */
  timeSeconds: number;
  /** 归一化瞬态强度（0..1） */
  strength: number;
  /** 是否标记为强拍（每 4 拍首拍近似） */
  isDownbeat: boolean;
}

export interface BeatDetectionOptions {
  audioPath: string;
  /** 两个相邻重拍之间的最小时间间隔（秒），默认 0.28s（防抖） */
  minIntervalSeconds?: number;
  /** 局部自适应阈值灵敏度倍数（越小越灵敏），默认 1.35 */
  sensitivity?: number;
  /** 可选：限制最多输出的节拍数 */
  maxBeats?: number;
  /** 可选：将结果同步写入本地 JSON 文件路径 */
  outputJsonPath?: string;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}

export interface BeatDetectionResult {
  audioPath: string;
  durationSeconds: number;
  estimatedBpm: number | null;
  beatCount: number;
  beats: BeatMarker[];
  outputJsonPath?: string;
}

function validateBeatsJsonOutputPath(
  rawPath: string,
  allowedOutputDir?: string | null
): string {
  const resolved = path.resolve(rawPath);
  if (path.extname(resolved).toLowerCase() !== ".json") {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Beat output path "${rawPath}" must end with .json.`,
      charged: "no",
      next_action: "Pass a .json file path to --out (for example --out ./beats.json)."
    });
  }

  const sandboxDir = allowedOutputDir ?? process.env.FLOW_MUSIC_ALLOWED_OUTPUT_DIR?.trim() ?? null;
  if (sandboxDir) {
    const resolvedRoot = path.resolve(sandboxDir);
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Beat output path "${resolved}" is outside FLOW_MUSIC_ALLOWED_OUTPUT_DIR ("${resolvedRoot}").`,
        charged: "no",
        next_action: `Choose a path inside "${resolvedRoot}" or adjust FLOW_MUSIC_ALLOWED_OUTPUT_DIR.`
      });
    }
  }

  return resolved;
}

/**
 * 纯 TypeScript 瞬态能量重拍检测（输入单声道 16-bit signed LE PCM）。
 * 零原生 C++ / 第三方 DSP 依赖，适用于 Remotion、gflow-cli 或剪辑脚本的画面卡点。
 */
export function detectBeatsFromPcm16(
  pcmBuffer: Buffer,
  options: {
    sampleRate?: number;
    minIntervalSeconds?: number;
    sensitivity?: number;
    maxBeats?: number;
  } = {}
): { durationSeconds: number; estimatedBpm: number | null; beats: BeatMarker[] } {
  const sampleRate = options.sampleRate ?? ANALYSIS_SAMPLE_RATE;
  const minIntervalSeconds = options.minIntervalSeconds ?? 0.28;
  const sensitivity = options.sensitivity ?? 1.35;

  const sampleCount = Math.floor(pcmBuffer.length / 2);
  if (sampleCount < FRAME_WINDOW_SIZE) {
    return {
      durationSeconds: Math.round((sampleCount / sampleRate) * 1000) / 1000,
      estimatedBpm: null,
      beats: []
    };
  }

  const durationSeconds = Math.round((sampleCount / sampleRate) * 1000) / 1000;
  const frameCount = Math.floor((sampleCount - FRAME_WINDOW_SIZE) / FRAME_HOP_SIZE) + 1;
  const energies = new Float64Array(frameCount);

  for (let frame = 0; frame < frameCount; frame += 1) {
    const startSample = frame * FRAME_HOP_SIZE;
    let sumSq = 0;
    for (let i = 0; i < FRAME_WINDOW_SIZE; i += 1) {
      const sample = pcmBuffer.readInt16LE((startSample + i) * 2) / 32768;
      sumSq += sample * sample;
    }
    energies[frame] = Math.sqrt(sumSq / FRAME_WINDOW_SIZE);
  }

  // 计算正能量差分（Onset Strength），突出鼓点、弦乐起音等瞬态冲击
  const flux = new Float64Array(frameCount);
  let maxFlux = 0;
  for (let i = 1; i < frameCount; i += 1) {
    const diff = energies[i]! - energies[i - 1]!;
    if (diff > 0) {
      flux[i] = diff;
      if (diff > maxFlux) {
        maxFlux = diff;
      }
    }
  }

  if (maxFlux <= 1e-6) {
    return { durationSeconds, estimatedBpm: null, beats: [] };
  }

  const localHalfWin = 12;
  const minGapFrames = Math.max(1, Math.round((minIntervalSeconds * sampleRate) / FRAME_HOP_SIZE));
  const rawPeaks: Array<{ frame: number; value: number }> = [];
  let lastPeakFrame = -minGapFrames;

  for (let i = 1; i < frameCount - 1; i += 1) {
    const current = flux[i]!;
    if (current <= flux[i - 1]! || current < flux[i + 1]!) {
      continue;
    }

    const winStart = Math.max(0, i - localHalfWin);
    const winEnd = Math.min(frameCount - 1, i + localHalfWin);
    const winLen = winEnd - winStart + 1;

    let sum = 0;
    for (let j = winStart; j <= winEnd; j += 1) {
      sum += flux[j]!;
    }
    const mean = sum / winLen;

    let varSum = 0;
    for (let j = winStart; j <= winEnd; j += 1) {
      const d = flux[j]! - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / winLen);
    const threshold = Math.max(maxFlux * 0.08, mean + sensitivity * std);

    if (current >= threshold && i - lastPeakFrame >= minGapFrames) {
      rawPeaks.push({ frame: i, value: current });
      lastPeakFrame = i;
    }
  }

  const selectedPeaks =
    options.maxBeats && options.maxBeats > 0 && rawPeaks.length > options.maxBeats
      ? rawPeaks.slice(0, options.maxBeats)
      : rawPeaks;

  const beats: BeatMarker[] = selectedPeaks.map((peak, idx) => ({
    timeSeconds: Math.round(((peak.frame * FRAME_HOP_SIZE) / sampleRate) * 1000) / 1000,
    strength: Math.round((peak.value / maxFlux) * 1000) / 1000,
    isDownbeat: idx % 4 === 0
  }));

  // 用相邻重拍间隔（IOI）的中位数估算 BPM 并归一化到 60..180 常见区间
  let estimatedBpm: number | null = null;
  if (beats.length >= 2) {
    const intervals: number[] = [];
    for (let i = 1; i < beats.length; i += 1) {
      const gap = beats[i]!.timeSeconds - beats[i - 1]!.timeSeconds;
      if (gap >= 0.2 && gap <= 2.0) {
        intervals.push(gap);
      }
    }
    if (intervals.length > 0) {
      intervals.sort((a, b) => a - b);
      const medianGap = intervals[Math.floor(intervals.length / 2)]!;
      let bpm = 60 / medianGap;
      while (bpm < 60) {
        bpm *= 2;
      }
      while (bpm > 180) {
        bpm /= 2;
      }
      estimatedBpm = Math.round(bpm * 10) / 10;
    }
  }

  return { durationSeconds, estimatedBpm, beats };
}

/**
 * 使用本机 ffmpeg 解码音频为 PCM 并执行零依赖节拍点检测，可选原子写出 beats.json。
 */
export async function detectAudioBeats(
  options: BeatDetectionOptions
): Promise<BeatDetectionResult> {
  const resolvedAudio = validateInputFilePath(options.audioPath);
  if (!fs.existsSync(resolvedAudio)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Audio file does not exist: ${resolvedAudio}`,
      charged: "no",
      next_action: "Verify the input audio file path and retry."
    });
  }

  let resolvedJsonOut: string | undefined;
  if (options.outputJsonPath) {
    resolvedJsonOut = validateBeatsJsonOutputPath(
      options.outputJsonPath,
      options.allowedOutputDir
    );
  }

  const ffmpegBin = assertFfmpegAvailable(options.ffmpegPath);
  let pcmBuffer: Buffer;
  try {
    const { stdout } = await execFileAsync(
      ffmpegBin,
      [
        "-v",
        "error",
        "-i",
        resolvedAudio,
        "-ac",
        "1",
        "-ar",
        String(ANALYSIS_SAMPLE_RATE),
        "-f",
        "s16le",
        "pipe:1"
      ],
      {
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        windowsHide: true
      }
    );
    pcmBuffer = stdout as unknown as Buffer;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg failed to decode "${resolvedAudio}" for beat detection: ${detail}`,
      charged: "no",
      next_action: "Verify the audio file is valid and FFmpeg (>= 5.0) is installed.",
      cause: err
    });
  }

  const analysis = detectBeatsFromPcm16(pcmBuffer, {
    sampleRate: ANALYSIS_SAMPLE_RATE,
    minIntervalSeconds: options.minIntervalSeconds,
    sensitivity: options.sensitivity,
    maxBeats: options.maxBeats
  });

  const result: BeatDetectionResult = {
    audioPath: resolvedAudio,
    durationSeconds: analysis.durationSeconds,
    estimatedBpm: analysis.estimatedBpm,
    beatCount: analysis.beats.length,
    beats: analysis.beats,
    ...(resolvedJsonOut ? { outputJsonPath: resolvedJsonOut } : {})
  };

  if (resolvedJsonOut) {
    fs.mkdirSync(path.dirname(resolvedJsonOut), { recursive: true });
    const tempPath = `${resolvedJsonOut}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
      fs.renameSync(tempPath, resolvedJsonOut);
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

  return result;
}
