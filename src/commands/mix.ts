import { resolveRuntimeConfig } from "../config/env.js";
import { recordLibraryTrackUsageByPath } from "../core/library.js";
import { mixAudioWithVideo } from "../core/video.js";

/**
 * 执行本地零积分视频+配乐（+可选旁白）混音命令。
 */
export async function runMixCommand(options: {
  video: string;
  bgm: string;
  out: string;
  voiceover?: string;
  replaceAudio?: boolean;
  duck?: boolean;
  bgmVolume?: number;
  clipVolume?: number;
  voiceoverVolume?: number;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const result = await mixAudioWithVideo({
    videoPath: options.video,
    bgmPath: options.bgm,
    outputPath: options.out,
    voiceoverPath: options.voiceover,
    replaceAudio: options.replaceAudio,
    duck: options.duck,
    bgmVolume: options.bgmVolume,
    clipVolume: options.clipVolume,
    voiceoverVolume: options.voiceoverVolume,
    allowedOutputDir: config.allowedOutputDir
  });

  try {
    recordLibraryTrackUsageByPath(config.libraryPath, options.bgm);
  } catch {
    // 使用次数统计失败不影响已完成的视频混音结果
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
