import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { FlowMusicError } from "./errors.js";
import type {
  AudioFormat,
  BgmPresetId,
  GflowAudioHandoff,
  LyriaApiModelId,
  ProviderId,
  TrackProvenance
} from "./types.js";

const ALLOWED_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"]);

const REFERENCE_AUDIO_MIME_BY_EXT: Record<string, "audio/wav" | "audio/mpeg"> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg"
};

/** Lyria 4 器乐参考音频文件大小上限（25 MB），避免 base64 请求体超出 API 网关限制 */
const MAX_REFERENCE_AUDIO_BYTES = 25 * 1024 * 1024;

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
 * 校验本地输入文件路径是否落在可选的 FLOW_MUSIC_ALLOWED_INPUT_DIR 白名单目录内（含符号链接真实路径校验）。
 * 作用：防范被提示词注入的 MCP 代理读取本机白名单外的任意图片、音频、视频或清单文件。
 */
export function validateInputFilePath(
  rawInputPath: string,
  allowedInputDirs?: string | string[] | null
): string {
  const resolved = path.resolve(rawInputPath);

  let roots: string[] = [];
  if (typeof allowedInputDirs === "string" && allowedInputDirs.trim()) {
    roots = allowedInputDirs
      .split(/[,;]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => path.resolve(item));
  } else if (Array.isArray(allowedInputDirs) && allowedInputDirs.length > 0) {
    roots = allowedInputDirs.map((item) => path.resolve(item));
  } else if (allowedInputDirs === undefined) {
    const envRaw = process.env.FLOW_MUSIC_ALLOWED_INPUT_DIR?.trim();
    if (envRaw) {
      roots = envRaw
        .split(/[,;]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .map((item) => path.resolve(item));
    }
  }

  if (roots.length === 0) {
    return resolved;
  }

  const isInsideRoot = (candidate: string, root: string): boolean => {
    const rel = path.relative(root, candidate);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  let realCandidate = resolved;
  if (fs.existsSync(resolved)) {
    try {
      realCandidate = fs.realpathSync(resolved);
    } catch {
      realCandidate = resolved;
    }
  }

  let allowed = false;
  for (const root of roots) {
    let realRoot = root;
    if (fs.existsSync(root)) {
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        realRoot = root;
      }
    }
    if (isInsideRoot(resolved, root) && isInsideRoot(realCandidate, realRoot)) {
      allowed = true;
      break;
    }
  }

  if (!allowed) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Input file path "${resolved}" is outside FLOW_MUSIC_ALLOWED_INPUT_DIR (${roots.join(", ")}).`,
      charged: "no",
      next_action: "Place input media inside an allowed directory or adjust FLOW_MUSIC_ALLOWED_INPUT_DIR."
    });
  }

  return resolved;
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
 * 为多变体生成派生不互相覆盖的输出文件路径（如 bgm.mp3 -> bgm-v1.mp3, bgm-v2.mp3）。
 */
export function buildVariantOutputPath(
  baseOutputPath: string,
  variantIndex: number,
  totalVariants: number
): string {
  if (totalVariants <= 1) {
    return baseOutputPath;
  }
  const parsed = path.parse(baseOutputPath);
  return path.join(parsed.dir, `${parsed.name}-v${variantIndex}${parsed.ext}`);
}

/**
 * 检测本机可用的 ffmpeg 可执行路径（不引入任何第三方依赖）。
 * 若调用方显式指定了路径或设置了 FLOW_MUSIC_FFMPEG_PATH，则严格校验该路径不静默回退；
 * 未指定时默认查找系统 PATH 中的 ffmpeg。
 */
export function detectFfmpegPath(explicitPath?: string): string | null {
  let candidate = "ffmpeg";
  if (explicitPath !== undefined) {
    const trimmed = explicitPath.trim();
    if (!trimmed) {
      return null;
    }
    candidate = trimmed;
  } else {
    const envPath = process.env.FLOW_MUSIC_FFMPEG_PATH?.trim();
    if (envPath) {
      candidate = envPath;
    }
  }

  try {
    execFileSync(candidate, ["-version"], {
      stdio: "ignore",
      timeout: 5_000
    });
    return candidate;
  } catch {
    return null;
  }
}

/**
 * 发起计费生成前断言本机存在可用 ffmpeg，避免扣费完成后才发现无法裁剪时长。
 */
export function assertFfmpegAvailable(explicitPath?: string): string {
  const ffmpegPath = detectFfmpegPath(explicitPath);
  if (!ffmpegPath) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "Local ffmpeg was not found, but --fit-duration requires ffmpeg to trim and fade audio.",
      charged: "no",
      next_action:
        "Install ffmpeg (and add it to PATH), set FLOW_MUSIC_FFMPEG_PATH, or re-run without --fit-duration."
    });
  }
  return ffmpegPath;
}

/**
 * 根据可选的 ffmpeg 路径推导同目录 ffprobe，或读取 FLOW_MUSIC_FFPROBE_PATH / PATH 中的 ffprobe。
 */
export function resolveFfprobePath(ffmpegPath?: string): string {
  const envProbe = process.env.FLOW_MUSIC_FFPROBE_PATH?.trim();
  if (envProbe) {
    return envProbe;
  }
  if (ffmpegPath && ffmpegPath.trim() && ffmpegPath.trim() !== "ffmpeg") {
    const parsed = path.parse(ffmpegPath.trim());
    if (parsed.dir) {
      return path.join(parsed.dir, `ffprobe${parsed.ext}`);
    }
  }
  return "ffprobe";
}

/**
 * 使用本机 ffprobe 异步读取本地音频文件的真实时长（秒，保留两位小数）。
 * 未安装 ffprobe 或探测失败时返回 undefined，不中断主流程。
 */
export async function probeAudioDurationSeconds(
  audioPath: string,
  ffmpegPath?: string
): Promise<number | undefined> {
  const resolved = path.resolve(audioPath);
  if (!fs.existsSync(resolved)) {
    return undefined;
  }

  const ffprobeBin = resolveFfprobePath(ffmpegPath);
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        resolved
      ],
      { timeout: 10_000, windowsHide: true }
    );
    const parsed = Number(stdout.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed * 100) / 100;
    }
  } catch {
    // ffprobe 为可选增强，不可用时静默回退
  }
  return undefined;
}

/**
 * 校验目标响度 LUFS 范围（-40 到 -5），防止无效参数导致 ffmpeg 报错。
 */
export function validateTargetLufs(targetLufs: number): number {
  if (!Number.isFinite(targetLufs) || targetLufs < -40 || targetLufs > -5) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid targetLufs (${String(targetLufs)}); must be between -40 and -5 LUFS.`,
      charged: "no",
      next_action: "Pass targetLufs between -40 and -5 (e.g. -20 for voiceover-friendly BGM)."
    });
  }
  return targetLufs;
}

/**
 * 构造调用 ffmpeg 进行裁剪、末尾淡出、首尾无缝循环、短曲循环延展与响度规范化的参数数组（单次转码，杜绝 shell 注入）。
 */
export function buildFfmpegFitArgs(options: {
  inputPath: string;
  outputPath: string;
  targetSeconds?: number;
  fadeOutSeconds?: number;
  targetLufs?: number;
  seamlessLoop?: boolean;
  loopInput?: boolean;
}): string[] {
  const args = ["-y", "-v", "error"];
  if (options.loopInput) {
    args.push("-stream_loop", "-1");
  }
  args.push("-i", options.inputPath);

  // 首尾无缝循环模式：将 [targetSeconds, targetSeconds + cf] 的尾段与 [0, cf] 的头段做交叉混合，消除循环接缝
  if (options.seamlessLoop && options.targetSeconds !== undefined && options.targetSeconds > 1) {
    const cf = Math.min(1.5, Math.max(0.5, Math.round(options.targetSeconds * 0.2 * 100) / 100));
    const endOverlap = Math.round((options.targetSeconds + cf) * 100) / 100;
    const postFilters: string[] = [];
    if (options.targetLufs !== undefined) {
      postFilters.push(`loudnorm=I=${options.targetLufs}:TP=-1.5:LRA=11`);
    }
    const postChain = postFilters.length > 0 ? `,${postFilters.join(",")}` : "";

    const filterComplex =
      `[0:a]asplit=2[a_main][a_tail];` +
      `[a_main]atrim=start=0:end=${options.targetSeconds},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${cf}[main];` +
      `[a_tail]atrim=start=${options.targetSeconds}:end=${endOverlap},asetpts=PTS-STARTPTS,afade=t=out:st=0:d=${cf}[tail];` +
      `[main][tail]amix=inputs=2:duration=first:normalize=0${postChain}[aout]`;

    args.push("-filter_complex", filterComplex, "-map", "[aout]", "-t", String(options.targetSeconds));
    if (options.targetLufs !== undefined) {
      args.push("-ar", "48000");
    }
    args.push(options.outputPath);
    return args;
  }

  if (options.targetSeconds !== undefined && options.targetSeconds > 0) {
    args.push("-t", String(options.targetSeconds));
  }

  const filters: string[] = [];
  if (options.targetLufs !== undefined) {
    filters.push(`loudnorm=I=${options.targetLufs}:TP=-1.5:LRA=11`);
  }

  const fadeOut = options.fadeOutSeconds ?? 0;
  if (options.targetSeconds !== undefined && fadeOut > 0 && options.targetSeconds > fadeOut) {
    const fadeStart = Math.round((options.targetSeconds - fadeOut) * 100) / 100;
    filters.push(`afade=t=out:st=${fadeStart}:d=${fadeOut}`);
  }

  if (filters.length > 0) {
    args.push("-af", filters.join(","));
  }

  // loudnorm 内部会上采样至 192kHz 做峰值检测，显式锁定标准视频采样率 48kHz 防止 WAV 体积暴涨
  if (options.targetLufs !== undefined) {
    args.push("-ar", "48000");
  }

  args.push(options.outputPath);
  return args;
}

/**
 * 异步使用本机 ffmpeg 对已落盘音频执行时长裁剪（含末尾淡出）、首尾无缝循环、短曲循环延展和/或响度规范化。
 * 先输出到同目录临时文件再原子替换，失败时清理临时文件并完整保留原音频。
 */
export async function fitAudioDurationWithFfmpeg(options: {
  audioPath: string;
  targetSeconds?: number;
  targetLufs?: number;
  seamlessLoop?: boolean;
  loopCrossfade?: boolean;
  sourceDurationSeconds?: number;
  fadeOutSeconds?: number;
  ffmpegPath?: string;
}): Promise<{
  targetSeconds?: number;
  targetLufs?: number;
  fittedDurationSeconds?: number;
  fadeOutSeconds: number;
  bytesWritten: number;
}> {
  if (options.targetSeconds === undefined && options.targetLufs === undefined) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "Audio post-processing requires targetSeconds or targetLufs.",
      charged: "no",
      next_action: "Pass --fit-duration with --duration or specify --target-lufs."
    });
  }

  if (
    options.targetSeconds !== undefined &&
    (!Number.isFinite(options.targetSeconds) || options.targetSeconds <= 0)
  ) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid fit-duration target (${String(options.targetSeconds)}s); must be a positive number.`,
      charged: "no",
      next_action: "Pass a positive duration in seconds (for example --duration 30 --fit-duration)."
    });
  }

  if (options.targetLufs !== undefined) {
    validateTargetLufs(options.targetLufs);
  }

  const resolvedAudioPath = path.resolve(options.audioPath);
  if (!fs.existsSync(resolvedAudioPath)) {
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `Cannot post-process because audio file does not exist: ${resolvedAudioPath}`,
      charged: "no",
      next_action: "Verify the audio file path and retry."
    });
  }

  // 若调用方未提供原曲时长，尽力用 ffprobe 探测真实时长以精准决策裁剪或循环延展
  let knownSourceDuration = options.sourceDurationSeconds;
  if (knownSourceDuration === undefined) {
    knownSourceDuration = await probeAudioDurationSeconds(resolvedAudioPath, options.ffmpegPath);
  }

  const isShorterThanTarget =
    options.targetSeconds !== undefined &&
    knownSourceDuration !== undefined &&
    Number.isFinite(knownSourceDuration) &&
    knownSourceDuration > 0 &&
    knownSourceDuration < options.targetSeconds;

  const alreadyExactOrShort =
    options.targetSeconds !== undefined &&
    knownSourceDuration !== undefined &&
    Number.isFinite(knownSourceDuration) &&
    knownSourceDuration > 0 &&
    knownSourceDuration <= options.targetSeconds;

  // 原曲已不长于目标时长，且未要求循环延展、无缝循环或响度规范化时，直接保留原文件
  if (
    alreadyExactOrShort &&
    !options.loopCrossfade &&
    !options.seamlessLoop &&
    options.targetLufs === undefined
  ) {
    const stat = fs.statSync(resolvedAudioPath);
    return {
      targetSeconds: options.targetSeconds,
      fittedDurationSeconds: knownSourceDuration,
      fadeOutSeconds: 0,
      bytesWritten: stat.size
    };
  }

  const ffmpegBin = assertFfmpegAvailable(options.ffmpegPath);
  const needsLoopInput =
    (isShorterThanTarget && Boolean(options.loopCrossfade)) ||
    (Boolean(options.seamlessLoop) &&
      options.targetSeconds !== undefined &&
      knownSourceDuration !== undefined &&
      knownSourceDuration < options.targetSeconds + 1.5);

  const effectiveTargetSeconds =
    alreadyExactOrShort && !options.loopCrossfade && !options.seamlessLoop
      ? undefined
      : options.targetSeconds;

  let fadeOutSeconds = 0;
  if (effectiveTargetSeconds !== undefined && !options.seamlessLoop) {
    if (options.fadeOutSeconds !== undefined) {
      fadeOutSeconds = Math.max(0, options.fadeOutSeconds);
    } else if (effectiveTargetSeconds > 2) {
      fadeOutSeconds = Math.min(1.5, Math.round(effectiveTargetSeconds * 0.2 * 100) / 100);
    }
  }

  const parsed = path.parse(resolvedAudioPath);
  const tempPath = path.join(parsed.dir, `${parsed.name}.fit-${process.pid}-${Date.now()}${parsed.ext}`);
  const args = buildFfmpegFitArgs({
    inputPath: resolvedAudioPath,
    outputPath: tempPath,
    targetSeconds: effectiveTargetSeconds,
    fadeOutSeconds,
    targetLufs: options.targetLufs,
    seamlessLoop: options.seamlessLoop,
    loopInput: needsLoopInput
  });

  try {
    await execFileAsync(ffmpegBin, args, {
      timeout: 90_000,
      windowsHide: true
    });
    fs.renameSync(tempPath, resolvedAudioPath);
    const stat = fs.statSync(resolvedAudioPath);

    let fittedDurationSeconds = await probeAudioDurationSeconds(resolvedAudioPath, ffmpegBin);
    if (fittedDurationSeconds === undefined) {
      if (effectiveTargetSeconds !== undefined && (needsLoopInput || (knownSourceDuration !== undefined && knownSourceDuration > effectiveTargetSeconds))) {
        fittedDurationSeconds = effectiveTargetSeconds;
      } else if (knownSourceDuration !== undefined) {
        fittedDurationSeconds = knownSourceDuration;
      }
    }

    return {
      targetSeconds: options.targetSeconds,
      targetLufs: options.targetLufs,
      fittedDurationSeconds,
      fadeOutSeconds,
      bytesWritten: stat.size
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 清理临时文件失败不应掩盖原始处理错误
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg audio post-processing failed for "${resolvedAudioPath}": ${detail}`,
      charged: "no",
      next_action: `Original audio was preserved at "${resolvedAudioPath}". Check ffmpeg installation and retry.`,
      cause: err
    });
  }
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
 * 原子写入 UTF-8 文本侧车文件（如 Lyria 4 的 <out>.plan.md）：先写同目录临时文件再重命名替换。
 */
export function writeTextFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tempPath, content, "utf8");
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
 * 读取并校验传给 Lyria 4 的本地纯器乐参考音频（仅支持 .wav 或 .mp3，大小 1B..25MB）。
 */
export function readReferenceAudioAsBase64(
  audioPath: string,
  allowedInputDirs?: string | string[] | null
): {
  resolvedPath: string;
  mimeType: "audio/wav" | "audio/mpeg";
  data: string;
} {
  const resolvedPath = validateInputFilePath(audioPath, allowedInputDirs);
  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = REFERENCE_AUDIO_MIME_BY_EXT[ext];

  if (!mimeType) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Reference audio "${audioPath}" must be a .wav or .mp3 file (supported by Lyria 4).`,
      charged: "no",
      next_action: "Pass a purely instrumental .wav or .mp3 file (3s..300s) to --reference-audio."
    });
  }

  if (!fs.existsSync(resolvedPath)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Reference audio file does not exist: ${resolvedPath}`,
      charged: "no",
      next_action: "Verify the --reference-audio / referenceAudioPath file path and retry."
    });
  }

  const stat = fs.statSync(resolvedPath);
  if (stat.size <= 0 || stat.size > MAX_REFERENCE_AUDIO_BYTES) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Reference audio "${resolvedPath}" size (${stat.size} bytes) must be between 1B and 25MB.`,
      charged: "no",
      next_action: "Trim or compress the reference audio below 25MB (3s..300s)."
    });
  }

  return {
    resolvedPath,
    mimeType,
    data: fs.readFileSync(resolvedPath).toString("base64")
  };
}

/**
 * 统一推导官方 Gemini Interactions API 默认使用的 Lyria 模型（供执行器与 --dry-run 共享）。
 */
export function resolveDefaultGeminiApiModel(input: {
  apiModel?: LyriaApiModelId;
  previousInteractionId?: string;
  referenceAudioPath?: string;
  matchImagePath?: string;
  durationSeconds?: number;
}): LyriaApiModelId {
  if (input.apiModel) {
    return input.apiModel;
  }
  if (input.previousInteractionId || input.referenceAudioPath) {
    return "lyria-4";
  }
  if (!input.matchImagePath && input.durationSeconds !== undefined && input.durationSeconds <= 30) {
    return "lyria-3-clip-preview";
  }
  return "lyria-3.5";
}

/**
 * 返回官方 Gemini API 各 Lyria 模型单次请求的参考估算美元成本（USD）。
 * 注意：该值为本地预算守卫参考估算，实际账单以 Google AI Studio 官方实时价目表为准。
 */
export function getEstimatedGeminiApiUsdCost(model: LyriaApiModelId): number {
  if (model === "lyria-3-clip-preview") {
    return 0.04;
  }
  if (model === "lyria-4") {
    return 0.1;
  }
  return 0.08;
}

/**
 * 构造保守、可核实的音轨溯源与合规参考提示（verified 固定为 false，提醒用户对照官方服务条款核实）。
 */
export function buildTrackProvenance(provider: ProviderId, model?: string): TrackProvenance {
  if (provider === "gemini-api") {
    const resolvedModel = model || "lyria-3.5";
    return {
      model: resolvedModel,
      verified: false,
      watermarkNote:
        "Google documents SynthID audio watermarking (and C2PA provenance on newer Lyria releases); not cryptographically verified per file by flowmusic-mcp.",
      commercialHint:
        "Review your Google AI Studio Paid Tier billing terms before commercial distribution.",
      termsUrl: "https://ai.google.dev/gemini-api/terms"
    };
  }
  if (provider === "flowmusic") {
    return {
      model: model || "lyria-flowmusic-web",
      verified: false,
      watermarkNote:
        "AI-generated audio from Google Flow Music may carry digital watermarking; not verified per file by flowmusic-mcp.",
      commercialHint:
        "Verify commercial rights under your active Flow Music / Google AI subscription terms before commercial use.",
      termsUrl: "https://www.flowmusic.app/"
    };
  }
  return {
    model: model || "lyria-gemini-app",
    verified: false,
    watermarkNote:
      "AI-generated audio from Gemini App may carry digital watermarking; not verified per file by flowmusic-mcp.",
    commercialHint:
      "Verify Gemini App terms and platform AI-disclosure rules (e.g. YouTube) before monetizing.",
    termsUrl: "https://policies.google.com/terms"
  };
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
  provenance?: TrackProvenance;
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
    provider: input.provider,
    provenance: input.provenance ?? buildTrackProvenance(input.provider)
  };
}
