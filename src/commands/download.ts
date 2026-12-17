import type { Page } from "playwright-core";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { upsertLibraryTrack } from "../core/library.js";
import {
  assertFfmpegAvailable,
  fitAudioDurationWithFfmpeg,
  probeAudioDurationSeconds,
  validateAudioOutputPath,
  validateTargetLufs
} from "../core/media.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { probeVideoMetadata } from "../core/video.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runDownloadCommand(options: {
  provider: ProviderId;
  trackId: string;
  out: string;
  format?: AudioFormat;
  fitDuration?: number;
  matchVideo?: string;
  seamlessLoop?: boolean;
  loopCrossfade?: boolean;
  targetLufs?: number;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  validateAudioOutputPath(options.out, config.allowedOutputDir);

  if (options.targetLufs !== undefined) {
    validateTargetLufs(options.targetLufs);
  }

  let resolvedFitDuration = options.fitDuration;
  if (options.matchVideo) {
    const videoMeta = await probeVideoMetadata(options.matchVideo);
    resolvedFitDuration = videoMeta.durationSeconds;
  }

  let ffmpegPath: string | undefined;
  const needsPostProcess =
    resolvedFitDuration !== undefined ||
    Boolean(options.seamlessLoop) ||
    Boolean(options.loopCrossfade) ||
    options.targetLufs !== undefined;
  if (needsPostProcess) {
    ffmpegPath = assertFfmpegAvailable();
  }

  const registry = createDefaultRegistry(config);
  const adapter = registry.get(options.provider);

  const finalizeAndPrint = async (result: Awaited<ReturnType<typeof adapter.download>>) => {
    if (needsPostProcess) {
      const fitted = await fitAudioDurationWithFfmpeg({
        audioPath: result.outputPath,
        targetSeconds: resolvedFitDuration,
        targetLufs: options.targetLufs,
        seamlessLoop: options.seamlessLoop,
        loopCrossfade: options.loopCrossfade,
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

    try {
      upsertLibraryTrack(config.libraryPath, {
        trackId: result.trackId,
        provider: result.provider,
        title: result.gflowAudio?.title,
        localPath: result.outputPath,
        durationSeconds: result.gflowAudio?.durationSeconds,
        instrumental: result.gflowAudio?.instrumental,
        lufs: options.targetLufs,
        format: result.gflowAudio?.format ?? options.format
      });
    } catch {
      // 资产库索引写入失败不影响已下载完成的音频文件
    }

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  };

  if (adapter.requiresBrowser === false) {
    const result = await adapter.download(null as unknown as Page, {
      provider: options.provider,
      trackId: options.trackId,
      outputPath: options.out,
      format: options.format
    });
    await finalizeAndPrint(result);
    return;
  }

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
    await finalizeAndPrint(result);
  } finally {
    await session.close().catch(() => {});
  }
}
