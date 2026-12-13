import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { assertFfmpegAvailable, fitAudioDurationWithFfmpeg, validateAudioOutputPath } from "../core/media.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runDownloadCommand(options: {
  provider: ProviderId;
  trackId: string;
  out: string;
  format?: AudioFormat;
  fitDuration?: number;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  validateAudioOutputPath(options.out, config.allowedOutputDir);

  let ffmpegPath: string | undefined;
  if (options.fitDuration !== undefined) {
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

    if (options.fitDuration !== undefined) {
      const fitted = await fitAudioDurationWithFfmpeg({
        audioPath: result.outputPath,
        targetSeconds: options.fitDuration,
        sourceDurationSeconds: result.gflowAudio?.durationSeconds,
        ffmpegPath
      });
      result.bytesWritten = fitted.bytesWritten;
      if (result.gflowAudio && fitted.fittedDurationSeconds !== undefined) {
        result.gflowAudio.durationSeconds = fitted.fittedDurationSeconds;
      }
    }

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
