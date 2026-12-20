import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { FlowMusicError } from "./errors.js";
import { assertFfmpegAvailable, resolveFfprobePath, validateInputFilePath } from "./media.js";

const execFileAsync = promisify(execFile);

const ALLOWED_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".mkv", ".webm"]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
};

/** 多模态参考图大小上限（15 MB），避免 base64 请求体过大触发网关拒绝 */
const MAX_REFERENCE_IMAGE_BYTES = 15 * 1024 * 1024;

/**
 * 读取并校验本地参考图片（.jpg/.jpeg/.png/.webp），返回 base64 编码与 MIME 类型。
 */
export function readImageFileAsBase64(
  imagePath: string,
  allowedInputDirs?: string | string[] | null
): {
  resolvedPath: string;
  mimeType: string;
  data: string;
} {
  const resolvedPath = validateInputFilePath(imagePath, allowedInputDirs);
  const ext = path.extname(resolvedPath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];

  if (!mimeType) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Image file "${imagePath}" must use a supported extension (${Object.keys(IMAGE_MIME_BY_EXT).join(", ")}).`,
      charged: "no",
      next_action: "Pass a .jpg, .jpeg, .png, or .webp reference image to --match-image."
    });
  }

  if (!fs.existsSync(resolvedPath)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Reference image file does not exist: ${resolvedPath}`,
      charged: "no",
      next_action: "Verify the --match-image / matchImagePath file path and retry."
    });
  }

  const stat = fs.statSync(resolvedPath);
  if (stat.size <= 0 || stat.size > MAX_REFERENCE_IMAGE_BYTES) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Reference image "${resolvedPath}" size (${stat.size} bytes) must be between 1B and 15MB.`,
      charged: "no",
      next_action: "Resize or compress the reference image below 15MB."
    });
  }

  const data = fs.readFileSync(resolvedPath).toString("base64");
  return { resolvedPath, mimeType, data };
}

/**
 * 使用本机 ffmpeg 从视频中提取一帧代表画面并转为 JPEG base64，供多模态 Lyria 看视频生曲。
 * 若本机未安装 ffmpeg 或提取失败，静默返回 null，不阻断纯文本生成流程。
 */
export async function extractVideoFrameBase64(
  videoPath: string,
  ffmpegPath?: string
): Promise<{ mimeType: "image/jpeg"; data: string } | null> {
  const resolvedVideo = validateInputFilePath(videoPath);
  if (!fs.existsSync(resolvedVideo)) {
    return null;
  }

  let ffmpegBin = ffmpegPath?.trim() || process.env.FLOW_MUSIC_FFMPEG_PATH?.trim() || "ffmpeg";
  const osTmp = path.dirname(resolvedVideo);
  const tempFramePath = path.join(osTmp, `.flowmusic-frame-${process.pid}-${Date.now()}.jpg`);

  try {
    await execFileAsync(
      ffmpegBin,
      [
        "-y",
        "-v",
        "error",
        "-ss",
        "0.5",
        "-i",
        resolvedVideo,
        "-frames:v",
        "1",
        "-vf",
        "scale='min(768,iw)':-2",
        "-q:v",
        "4",
        tempFramePath
      ],
      { timeout: 15_000, windowsHide: true }
    );
    if (!fs.existsSync(tempFramePath)) {
      return null;
    }
    const buf = fs.readFileSync(tempFramePath);
    if (buf.length === 0) {
      return null;
    }
    return {
      mimeType: "image/jpeg",
      data: buf.toString("base64")
    };
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tempFramePath)) {
        fs.unlinkSync(tempFramePath);
      }
    } catch {
      // 忽略临时抽帧文件清理异常
    }
  }
}

export interface VideoMetadata {
  videoPath: string;
  durationSeconds: number;
  hasAudio: boolean;
  width?: number;
  height?: number;
}

export interface MixVideoAudioRequest {
  videoPath: string;
  bgmPath: string;
  outputPath: string;
  voiceoverPath?: string;
  /** true 时静音原视频音轨，直接以 BGM（及可选旁白）替代 */
  replaceAudio?: boolean;
  /** 开启人声/原声自动闪避（sidechaincompress），默认 true */
  duck?: boolean;
  bgmVolume?: number;
  clipVolume?: number;
  voiceoverVolume?: number;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}

export interface MixVideoAudioResult {
  outputPath: string;
  bytesWritten: number;
  durationSeconds?: number;
  mode: "replace_bgm" | "voiceover_duck" | "voiceover_mix" | "clip_duck" | "clip_mix";
}

/**
 * 校验视频输出路径的扩展名与可选沙箱目录边界，防止覆盖源码或敏感文件。
 */
export function validateVideoOutputPath(
  rawOutputPath: string,
  allowedOutputDir?: string | null
): string {
  const resolved = path.resolve(rawOutputPath);
  const ext = path.extname(resolved).toLowerCase();

  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Video output path "${rawOutputPath}" must use a supported video extension (${Array.from(ALLOWED_VIDEO_EXTENSIONS).join(", ")}).`,
      charged: "no",
      next_action: "Pass a video output file path ending in .mp4, .mov, .mkv, or .webm."
    });
  }

  const sandboxDir = allowedOutputDir ?? process.env.FLOW_MUSIC_ALLOWED_OUTPUT_DIR?.trim() ?? null;
  if (sandboxDir) {
    const resolvedRoot = path.resolve(sandboxDir);
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Video output path "${resolved}" is outside FLOW_MUSIC_ALLOWED_OUTPUT_DIR ("${resolvedRoot}").`,
        charged: "no",
        next_action: `Choose an output path inside "${resolvedRoot}" or adjust FLOW_MUSIC_ALLOWED_OUTPUT_DIR.`
      });
    }
  }

  return resolved;
}

/**
 * 使用本机 ffprobe 探测视频文件的真实时长、分辨率与是否包含原音轨。
 */
export async function probeVideoMetadata(
  videoPath: string,
  ffmpegPath?: string
): Promise<VideoMetadata> {
  const resolved = validateInputFilePath(videoPath);
  if (!fs.existsSync(resolved)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Video file does not exist: ${resolved}`,
      charged: "no",
      next_action: "Verify the --video / --match-video file path and retry."
    });
  }

  const ffprobeBin = resolveFfprobePath(ffmpegPath);
  let stdout = "";
  try {
    const result = await execFileAsync(
      ffprobeBin,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,width,height",
        "-of",
        "json",
        resolved
      ],
      { timeout: 15_000, windowsHide: true }
    );
    stdout = result.stdout;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Failed to inspect video "${resolved}" with ffprobe: ${detail}`,
      charged: "no",
      next_action: "Install FFmpeg (>= 5.0, includes ffprobe) or set FLOW_MUSIC_FFPROBE_PATH."
    });
  }

  let parsed: {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `Unexpected non-JSON output from ffprobe for "${resolved}".`,
      charged: "no",
      next_action: "Verify the video file is valid and retry."
    });
  }

  const rawDuration = Number(parsed.format?.duration);
  if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Could not read a valid positive duration from video "${resolved}".`,
      charged: "no",
      next_action: "Verify the video file is not corrupted."
    });
  }

  const streams = parsed.streams ?? [];
  const hasAudio = streams.some((s) => s.codec_type === "audio");
  const videoStream = streams.find((s) => s.codec_type === "video");

  return {
    videoPath: resolved,
    durationSeconds: Math.round(rawDuration * 100) / 100,
    hasAudio,
    ...(typeof videoStream?.width === "number" ? { width: videoStream.width } : {}),
    ...(typeof videoStream?.height === "number" ? { height: videoStream.height } : {})
  };
}

/**
 * 构造本地视频 + BGM + 可选旁白混音的 ffmpeg 参数数组（无 shell 拼接，视频轨 -c:v copy 无损直通）。
 */
export function buildMixVideoArgs(options: {
  videoPath: string;
  bgmPath: string;
  outputPath: string;
  voiceoverPath?: string;
  videoHasAudio: boolean;
  replaceAudio: boolean;
  duck: boolean;
  bgmVolume: number;
  clipVolume: number;
  voiceoverVolume: number;
}): { args: string[]; mode: MixVideoAudioResult["mode"] } {
  const args = ["-y", "-v", "error", "-i", options.videoPath, "-i", options.bgmPath];

  // 场景 1：提供独立旁白人声轨（支持 sidechaincompress 自动闪避或直接混音）
  if (options.voiceoverPath) {
    args.push("-i", options.voiceoverPath);
    if (options.duck) {
      const filter =
        `[1:a]volume=${options.bgmVolume}[bgm];` +
        `[2:a]volume=${options.voiceoverVolume},asplit=2[vo_sc][vo_mix];` +
        `[bgm][vo_sc]sidechaincompress=threshold=0.03:ratio=6:attack=40:release=350[bgm_ducked];` +
        `[bgm_ducked][vo_mix]amix=inputs=2:duration=longest:normalize=0[aout]`;
      args.push(
        "-filter_complex",
        filter,
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-shortest",
        options.outputPath
      );
      return { args, mode: "voiceover_duck" };
    }

    const filter =
      `[1:a]volume=${options.bgmVolume}[bgm];` +
      `[2:a]volume=${options.voiceoverVolume}[vo];` +
      `[bgm][vo]amix=inputs=2:duration=longest:normalize=0[aout]`;
    args.push(
      "-filter_complex",
      filter,
      "-map",
      "0:v:0",
      "-map",
      "[aout]",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-shortest",
      options.outputPath
    );
    return { args, mode: "voiceover_mix" };
  }

  // 场景 2：显式替换原声，或原视频本身没有音轨 -> 直接挂载 BGM
  if (options.replaceAudio || !options.videoHasAudio) {
    if (options.bgmVolume !== 1) {
      args.push("-filter_complex", `[1:a]volume=${options.bgmVolume}[aout]`, "-map", "0:v:0", "-map", "[aout]");
    } else {
      args.push("-map", "0:v:0", "-map", "1:a:0");
    }
    args.push("-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-shortest", options.outputPath);
    return { args, mode: "replace_bgm" };
  }

  // 场景 3：保留原视频音轨并与 BGM 混音（支持以原声作为侧链自动压低 BGM）
  if (options.duck) {
    const filter =
      `[0:a]volume=${options.clipVolume},asplit=2[clip_sc][clip_mix];` +
      `[1:a]volume=${options.bgmVolume}[bgm];` +
      `[bgm][clip_sc]sidechaincompress=threshold=0.03:ratio=5:attack=40:release=350[bgm_ducked];` +
      `[clip_mix][bgm_ducked]amix=inputs=2:duration=first:normalize=0[aout]`;
    args.push(
      "-filter_complex",
      filter,
      "-map",
      "0:v:0",
      "-map",
      "[aout]",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-shortest",
      options.outputPath
    );
    return { args, mode: "clip_duck" };
  }

  const filter =
    `[0:a]volume=${options.clipVolume}[clip];` +
    `[1:a]volume=${options.bgmVolume}[bgm];` +
    `[clip][bgm]amix=inputs=2:duration=first:normalize=0[aout]`;
  args.push(
    "-filter_complex",
    filter,
    "-map",
    "0:v:0",
    "-map",
    "[aout]",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-shortest",
    options.outputPath
  );
  return { args, mode: "clip_mix" };
}

/**
 * 零积分本地音画混音引擎：支持纯替换原声、原声侧链闪避与旁白人声闪避，原子输出成片。
 */
export async function mixAudioWithVideo(request: MixVideoAudioRequest): Promise<MixVideoAudioResult> {
  const ffmpegBin = assertFfmpegAvailable(request.ffmpegPath);
  const resolvedOutput = validateVideoOutputPath(request.outputPath, request.allowedOutputDir);
  const resolvedBgm = validateInputFilePath(request.bgmPath);
  if (!fs.existsSync(resolvedBgm)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `BGM audio file does not exist: ${resolvedBgm}`,
      charged: "no",
      next_action: "Verify the --bgm file path and retry."
    });
  }

  let resolvedVoiceover: string | undefined;
  if (request.voiceoverPath) {
    resolvedVoiceover = validateInputFilePath(request.voiceoverPath);
    if (!fs.existsSync(resolvedVoiceover)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Voiceover audio file does not exist: ${resolvedVoiceover}`,
        charged: "no",
        next_action: "Verify the --voiceover file path and retry."
      });
    }
  }

  const videoMeta = await probeVideoMetadata(request.videoPath, ffmpegBin);
  const replaceAudio = Boolean(request.replaceAudio);
  const duck = request.duck !== false;
  const bgmVolume = request.bgmVolume ?? (replaceAudio && !resolvedVoiceover ? 1 : 0.35);
  const clipVolume = request.clipVolume ?? 1;
  const voiceoverVolume = request.voiceoverVolume ?? 1;

  const dir = path.dirname(resolvedOutput);
  fs.mkdirSync(dir, { recursive: true });
  const parsed = path.parse(resolvedOutput);
  const tempPath = path.join(dir, `${parsed.name}.mix-${process.pid}-${Date.now()}${parsed.ext}`);

  const { args, mode } = buildMixVideoArgs({
    videoPath: videoMeta.videoPath,
    bgmPath: resolvedBgm,
    outputPath: tempPath,
    voiceoverPath: resolvedVoiceover,
    videoHasAudio: videoMeta.hasAudio,
    replaceAudio,
    duck,
    bgmVolume,
    clipVolume,
    voiceoverVolume
  });

  try {
    await execFileAsync(ffmpegBin, args, { timeout: 120_000, windowsHide: true });
    fs.renameSync(tempPath, resolvedOutput);
    const stat = fs.statSync(resolvedOutput);
    let finalDuration: number | undefined;
    try {
      const outMeta = await probeVideoMetadata(resolvedOutput, ffmpegBin);
      finalDuration = outMeta.durationSeconds;
    } catch {
      finalDuration = videoMeta.durationSeconds;
    }

    return {
      outputPath: resolvedOutput,
      bytesWritten: stat.size,
      durationSeconds: finalDuration,
      mode
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 清理临时文件失败不应掩盖混音错误
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg video/audio mix failed: ${detail}`,
      charged: "no",
      next_action: "Verify input video/audio files and FFmpeg (>= 5.0) installation, then retry.",
      cause: err
    });
  }
}

/**
 * 使用本机 ffmpeg 将多段本地视频片段统一画布分辨率后拼接为一条完整无声视频轨（供后续与整轨 BGM 混音）。
 */
export async function concatVideosWithFfmpeg(options: {
  clipPaths: string[];
  outputPath: string;
  allowedOutputDir?: string | null;
  ffmpegPath?: string;
}): Promise<{ outputPath: string; bytesWritten: number; durationSeconds: number }> {
  if (options.clipPaths.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "At least one video clip is required for concatenation.",
      charged: "no",
      next_action: "Pass one or more local video clip paths."
    });
  }

  const resolvedOutput = validateVideoOutputPath(options.outputPath, options.allowedOutputDir);
  const ffmpegBin = assertFfmpegAvailable(options.ffmpegPath);

  const resolvedClips: string[] = [];
  let targetWidth = 1280;
  let targetHeight = 720;
  let totalDuration = 0;

  for (let i = 0; i < options.clipPaths.length; i += 1) {
    const clipPath = path.resolve(options.clipPaths[i]!);
    const meta = await probeVideoMetadata(clipPath, ffmpegBin);
    resolvedClips.push(meta.videoPath);
    totalDuration += meta.durationSeconds;
    if (i === 0 && meta.width && meta.height) {
      targetWidth = meta.width;
      targetHeight = meta.height;
    }
  }

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const parsed = path.parse(resolvedOutput);
  const tempPath = path.join(parsed.dir, `${parsed.name}.concat-${process.pid}-${Date.now()}${parsed.ext}`);

  const args = ["-y", "-v", "error"];
  for (const clip of resolvedClips) {
    args.push("-i", clip);
  }

  const filterParts: string[] = [];
  const streamLabels: string[] = [];
  for (let i = 0; i < resolvedClips.length; i += 1) {
    const label = `[v${i}]`;
    // 统一宽高比、像素格式与帧率，避免不同模型/分辨率片段 concat 报错或花屏
    filterParts.push(
      `[${i}:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,` +
        `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p${label}`
    );
    streamLabels.push(label);
  }
  filterParts.push(`${streamLabels.join("")}concat=n=${resolvedClips.length}:v=1:a=0[vout]`);

  args.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[vout]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-an",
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
      durationSeconds: Math.round(totalDuration * 100) / 100
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略临时文件清理异常
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `ffmpeg failed while concatenating video clips: ${detail}`,
      charged: "no",
      next_action: "Verify all input video clips are readable and FFmpeg (>= 5.0) is installed.",
      cause: err
    });
  }
}
