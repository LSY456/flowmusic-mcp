import fs from "node:fs";
import path from "node:path";
import type {
  AudioFormat,
  BgmPresetId,
  GflowAudioHandoff,
  ProviderId
} from "./types.js";

export interface BgmPresetDefinition {
  id: BgmPresetId;
  promptSuffix: string;
  preferInstrumental: boolean;
}

/**
 * 面向短视频与视频配乐的轻量风格预设。
 * 仅在用户显式指定 bgmPreset 时附加风格标签，避免擅自改写原始 prompt。
 */
export const BGM_PRESETS: Record<BgmPresetId, BgmPresetDefinition> = {
  vlog: {
    id: "vlog",
    promptSuffix: "warm relaxing daily vlog background music, clean acoustic groove, gentle mood",
    preferInstrumental: true
  },
  cinematic: {
    id: "cinematic",
    promptSuffix: "cinematic orchestral film score, wide atmospheric strings, emotional build-up",
    preferInstrumental: true
  },
  upbeat: {
    id: "upbeat",
    promptSuffix: "upbeat energetic video edit background music, crisp rhythm, driving beat",
    preferInstrumental: true
  },
  ambient: {
    id: "ambient",
    promptSuffix: "subtle minimal ambient underscore for voiceover narration, soft pads, unobtrusive",
    preferInstrumental: true
  }
};

/**
 * 根据可选的配乐预设合成最终 prompt 与纯音乐开关。
 */
export function applyBgmPreset(
  prompt: string,
  bgmPreset?: BgmPresetId,
  instrumental?: boolean
): { prompt: string; instrumental: boolean } {
  const cleanedPrompt = prompt.trim();
  if (!bgmPreset) {
    return {
      prompt: cleanedPrompt,
      instrumental: Boolean(instrumental)
    };
  }

  const preset = BGM_PRESETS[bgmPreset];
  const combinedPrompt = `${cleanedPrompt}, ${preset.promptSuffix}`;
  const finalInstrumental = instrumental !== undefined ? instrumental : preset.preferInstrumental;
  return {
    prompt: combinedPrompt,
    instrumental: finalInstrumental
  };
}

export function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  if (!cleaned) {
    return "track";
  }
  return cleaned.slice(0, 64);
}

/**
 * 计算音频落盘路径。
 * 指定 outputDir 时自动采用“标题-短ID.扩展名”命名，并在同名文件已存在时追加序号避免覆盖。
 */
export function resolveUniqueAudioOutputPath(options: {
  outputPath?: string;
  outputDir?: string;
  title?: string;
  trackId: string;
  format: AudioFormat;
}): string | undefined {
  if (options.outputPath) {
    return path.resolve(options.outputPath);
  }
  if (!options.outputDir) {
    return undefined;
  }

  const dir = path.resolve(options.outputDir);
  const safeTitle = sanitizeFilenameSegment(options.title || options.trackId);
  const shortId = options.trackId.slice(0, 8);
  const baseName = `${safeTitle}-${shortId}`;

  let candidate = path.join(dir, `${baseName}.${options.format}`);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${baseName}-${suffix}.${options.format}`);
    suffix += 1;
  }

  return candidate;
}

/**
 * 构造供 gflow-cli 视频合成工具直接消费的音频交接对象。
 */
export function buildGflowAudioHandoff(input: {
  audioPath: string;
  trackId: string;
  title?: string;
  format: AudioFormat;
  mimeType?: string;
  durationSeconds?: number;
  instrumental?: boolean;
  provider: ProviderId;
}): GflowAudioHandoff {
  const defaultMime = input.format === "wav" ? "audio/wav" : "audio/mpeg";
  return {
    audioPath: path.resolve(input.audioPath),
    trackId: input.trackId,
    title: input.title || "Untitled",
    format: input.format,
    mimeType: input.mimeType || defaultMime,
    durationSeconds: input.durationSeconds,
    instrumental: input.instrumental,
    provider: input.provider
  };
}
