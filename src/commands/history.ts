import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";
import { upsertLibraryTracks } from "../core/library.js";
import type { ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runHistoryCommand(options: {
  provider: ProviderId;
  limit?: number;
  offset?: number;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  if (!adapter.listTracks) {
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Provider "${options.provider}" does not support track history listing yet.`,
      charged: "no",
      next_action: 'Use "--provider flowmusic" to list tracks.'
    });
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
    const tracks = await adapter.listTracks(page, {
      limit: options.limit,
      offset: options.offset
    });
    try {
      upsertLibraryTracks(
        config.libraryPath,
        tracks.map((track) => ({
          trackId: track.trackId,
          provider: track.provider,
          title: track.title,
          durationSeconds: track.durationSeconds,
          prompt: track.soundPrompt,
          instrumental: track.instrumental,
          createdAt: track.createdAt
        }))
      );
    } catch {
      // 远端历史静默入库失败不影响 history 正常输出
    }
    process.stdout.write(`${JSON.stringify({ provider: options.provider, count: tracks.length, tracks }, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
