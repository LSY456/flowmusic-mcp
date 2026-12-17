import { resolveRuntimeConfig } from "../config/env.js";
import { detectAudioBeats } from "../core/beats.js";

/**
 * 执行零积分本地音频节拍点检测命令，输出卡点时间戳 JSON（供 gflow-cli / Remotion / 剪辑脚本使用）。
 */
export async function runBeatsCommand(options: {
  audio: string;
  out?: string;
  minInterval?: number;
  sensitivity?: number;
  maxBeats?: number;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const result = await detectAudioBeats({
    audioPath: options.audio,
    outputJsonPath: options.out,
    minIntervalSeconds: options.minInterval,
    sensitivity: options.sensitivity,
    maxBeats: options.maxBeats,
    allowedOutputDir: config.allowedOutputDir
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
