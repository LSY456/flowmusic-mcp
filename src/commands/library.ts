import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";
import { readLatestJobRecords } from "../core/ledger.js";
import {
  searchLibraryTracks,
  syncLibraryFromLedgerRecords,
  updateLibraryTrackTags,
  upsertLibraryTracks
} from "../core/library.js";
import type { BgmPresetId, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

function splitCsvTags(raw?: string): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export async function runLibraryListCommand(options: {
  provider?: ProviderId;
  bgmPreset?: BgmPresetId;
  localOnly?: boolean;
  favoriteOnly?: boolean;
  limit?: number;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const result = searchLibraryTracks(config.libraryPath, {
    provider: options.provider,
    bgmPreset: options.bgmPreset,
    localOnly: options.localOnly,
    favoriteOnly: options.favoriteOnly,
    limit: options.limit ?? 30
  });

  process.stdout.write(
    `${JSON.stringify(
      {
        libraryPath: config.libraryPath,
        totalIndexed: result.totalIndexed,
        count: result.tracks.length,
        tracks: result.tracks
      },
      null,
      2
    )}\n`
  );
}

export async function runLibrarySearchCommand(options: {
  query: string;
  provider?: ProviderId;
  bgmPreset?: BgmPresetId;
  tags?: string;
  instrumental?: boolean;
  minDuration?: number;
  maxDuration?: number;
  localOnly?: boolean;
  favoriteOnly?: boolean;
  limit?: number;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const result = searchLibraryTracks(config.libraryPath, {
    query: options.query,
    provider: options.provider,
    bgmPreset: options.bgmPreset,
    tags: splitCsvTags(options.tags),
    instrumental: options.instrumental,
    minDurationSeconds: options.minDuration,
    maxDurationSeconds: options.maxDuration,
    localOnly: options.localOnly,
    favoriteOnly: options.favoriteOnly,
    limit: options.limit ?? 10
  });

  process.stdout.write(
    `${JSON.stringify(
      {
        libraryPath: config.libraryPath,
        query: options.query,
        totalIndexed: result.totalIndexed,
        count: result.tracks.length,
        tracks: result.tracks
      },
      null,
      2
    )}\n`
  );
}

export async function runLibraryTagCommand(options: {
  trackId: string;
  provider?: ProviderId;
  add?: string;
  remove?: string;
  favorite?: boolean;
}): Promise<void> {
  const config = resolveRuntimeConfig();
  const updated = updateLibraryTrackTags(config.libraryPath, {
    trackId: options.trackId,
    provider: options.provider,
    addTags: splitCsvTags(options.add),
    removeTags: splitCsvTags(options.remove),
    favorite: options.favorite
  });

  process.stdout.write(`${JSON.stringify({ libraryPath: config.libraryPath, track: updated }, null, 2)}\n`);
}

export async function runLibrarySyncCommand(options: {
  remote?: boolean;
  provider: ProviderId;
  limit?: number;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const ledgerRecords = readLatestJobRecords(config.jobsLedgerPath);
  const ledgerSync = syncLibraryFromLedgerRecords(config.libraryPath, ledgerRecords);

  let remoteSyncedCount = 0;
  let totalIndexed = ledgerSync.totalIndexed;

  if (options.remote) {
    const registry = createDefaultRegistry();
    const adapter = registry.get(options.provider);
    if (!adapter.listTracks) {
      throw new FlowMusicError({
        code: "ADAPTER_NOT_IMPLEMENTED",
        message: `Provider "${options.provider}" does not support remote track history sync.`,
        charged: "no",
        next_action: 'Use "--provider flowmusic" with --remote, or omit --remote to sync from local ledger only.'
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
      const remoteTracks = await adapter.listTracks(page, {
        limit: options.limit ?? 50,
        offset: 0
      });
      const updated = upsertLibraryTracks(
        config.libraryPath,
        remoteTracks.map((track) => ({
          trackId: track.trackId,
          provider: track.provider,
          title: track.title,
          durationSeconds: track.durationSeconds,
          prompt: track.soundPrompt,
          instrumental: track.instrumental,
          createdAt: track.createdAt
        }))
      );
      remoteSyncedCount = updated.length;
      totalIndexed = searchLibraryTracks(config.libraryPath, { limit: 1 }).totalIndexed;
    } finally {
      await session.close().catch(() => {});
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        libraryPath: config.libraryPath,
        ledgerPath: config.jobsLedgerPath,
        ledgerSyncedCount: ledgerSync.syncedCount,
        remoteSyncedCount,
        totalIndexed
      },
      null,
      2
    )}\n`
  );
}
