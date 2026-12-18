import { resolveRuntimeConfig } from "../config/env.js";
import { executeBeatCut } from "../core/beat-cut.js";

/**
 * 执行零积分本地节拍驱动自动卡点混剪命令（flowmusic beat-cut）。
 */
export async function runBeatCutCommand(options: {
  clips: string;
  bgm: string;
  out: string;
  minCutInterval?: number;
  downbeatsOnly?: boolean;
  maxDuration?: number;
  sensitivity?: number;
  targetLufs?: number;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const clipPaths = options.clips
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const result = await executeBeatCut({
    clipPaths,
    bgmPath: options.bgm,
    outputPath: options.out,
    minCutIntervalSeconds: options.minCutInterval,
    downbeatsOnly: options.downbeatsOnly,
    maxDurationSeconds: options.maxDuration,
    sensitivity: options.sensitivity,
    targetLufs: options.targetLufs,
    allowedOutputDir: config.allowedOutputDir
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
