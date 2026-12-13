import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import {
  assertFfmpegAvailable,
  fitAudioDurationWithFfmpeg,
  probeAudioDurationSeconds,
  validateAudioOutputPath,
  validateTargetLufs
} from "../core/media.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runDownloadCommand(options: {
  provider: ProviderId;
  trackId: string;
  out: string;
  format?: AudioFormat;
  fitDuration?: number;
  targetLufs?: number;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  validateAudioOutputPath(options.out, config.allowedOutputDir);

  if (options.targetLufs !== undefined) {
    validateTargetLufs(options.targetLufs);
  }

  let ffmpegPath: string | undefined;
  const needsPostProcess = options.fitDuration !== undefined || options.targetLufs !== undefined;
  if (needsPostProcess) {
    ffmpegPath = assertFfmpegAvailable();
  }

  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  const session = await launchPersistentBrowser({
    userDataDir: config.userDataDir,
    proxy: config.proxy,
    chromePath: config.chromePath,
    cdpUrl: config.cdpUrl,
    headless: !options.headed
  });

  try {
    const page = await resolveWorkingPage(session);
    const result = await adapter.download(page, {
      provider: options.provider,
      trackId: options.trackId,
      outputPath: options.out,
      format: options.format
    });

    if (needsPostProcess) {
      const fitted = await fitAudioDurationWithFfmpeg({
        audioPath: result.outputPath,
        targetSeconds: options.fitDuration,
        targetLufs: options.targetLufs,
        sourceDurationSeconds: result.gflowAudio?.durationSeconds,
        ffmpegPath
      });
      result.bytesWritten = fitted.bytesWritten;
      if (result.gflowAudio && fitted.fittedDurationSeconds !== undefined) {
        result.gflowAudio.durationSeconds = fitted.fittedDurationSeconds;
      }
    } else if (result.gflowAudio && result.gflowAudio.durationSeconds === undefined) {
      const probed = await probeAudioDurationSeconds(result.outputPath);
      if (probed !== undefined) {
        result.gflowAudio.durationSeconds = probed;
      }
    }

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
