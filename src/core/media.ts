import fs from "node:fs";
import path from "node:path";
import { FlowMusicError } from "./errors.js";
import type {
  AudioFormat,
  BgmPresetId,
  GflowAudioHandoff,
  ProviderId
} from "./types.js";

const ALLOWED_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"]);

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
  let finalInstrumental = preset.preferInstrumental;
  if (instrumental !== undefined) {
    finalInstrumental = instrumental;
  }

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
 * 校验本地音频写入路径的扩展名与可选沙箱目录边界。
 * 作用：阻止提示词注入借 outputPath 覆盖源码、配置或可执行文件。
 */
export function validateAudioOutputPath(
  rawOutputPath: string,
  allowedOutputDir?: string | null
): string {
  const resolved = path.resolve(rawOutputPath);
  const ext = path.extname(resolved).toLowerCase();

  if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Output path "${rawOutputPath}" must use a supported audio extension (${Array.from(ALLOWED_AUDIO_EXTENSIONS).join(", ")}).`,
      charged: "no",
      next_action: "Pass an output file path ending in .mp3 or .wav."
    });
  }

  const sandboxDir = allowedOutputDir ?? process.env.FLOW_MUSIC_ALLOWED_OUTPUT_DIR?.trim() ?? null;
  if (sandboxDir) {
    const resolvedRoot = path.resolve(sandboxDir);
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Output path "${resolved}" is outside FLOW_MUSIC_ALLOWED_OUTPUT_DIR ("${resolvedRoot}").`,
        charged: "no",
        next_action: `Choose an output path inside "${resolvedRoot}" or adjust FLOW_MUSIC_ALLOWED_OUTPUT_DIR.`
      });
    }
  }

  return resolved;
}

/**
 * 预检生成任务的目标输出路径或输出目录，确保在发起计费请求前拦截非法后缀与目录越界。
 */
export function validateAudioOutputTarget(
  target: { outputPath?: string; outputDir?: string },
  allowedOutputDir?: string | null
): void {
  if (target.outputPath) {
    validateAudioOutputPath(target.outputPath, allowedOutputDir);
  }
  if (target.outputDir) {
    const probeFile = path.join(path.resolve(target.outputDir), "probe.mp3");
    validateAudioOutputPath(probeFile, allowedOutputDir);
  }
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
  allowedOutputDir?: string | null;
}): string | undefined {
  if (options.outputPath) {
    return validateAudioOutputPath(options.outputPath, options.allowedOutputDir);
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

  return validateAudioOutputPath(candidate, options.allowedOutputDir);
}

/**
 * 原子写入音频文件：先写同目录临时文件再重命名替换，防止异常中断留下半截损坏音频。
 */
export function writeAudioFileAtomic(targetPath: string, data: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tempPath, data);
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 清理临时文件失败不应掩盖原始写盘异常
    }
    throw err;
  }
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
