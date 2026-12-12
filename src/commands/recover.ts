import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";
import {
  appendJobRecord,
  findUnfinishedBilledJobs,
  matchRecoverableTracks
} from "../core/ledger.js";
import { resolveUniqueAudioOutputPath } from "../core/media.js";
import type { AudioFormat, ProviderId, RecoverCandidate } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export interface RecoverResult {
  provider: ProviderId;
  ledgerPath: string;
  unfinishedCount: number;
  matchedCount: number;
  candidates: RecoverCandidate[];
}

/**
 * 核对本地任务账本与远端历史音轨，找回中断或超时后实际已生成的音轨（零积分消耗）。
 * 若提供 downloadDir，则自动将找回的音轨免费落盘并标记为 recovered。
 */
export async function runRecoverCommand(options: {
  provider: ProviderId;
  limit?: number;
  downloadDir?: string;
  format?: AudioFormat;
  headed?: boolean;
  userDataDir?: string;
  jobsLedgerPath?: string;
}): Promise<RecoverResult> {
  const config = resolveRuntimeConfig({
    userDataDir: options.userDataDir,
    jobsLedgerPath: options.jobsLedgerPath
  });

  const unfinishedJobs = findUnfinishedBilledJobs(config.jobsLedgerPath, options.provider);
  if (unfinishedJobs.length === 0) {
    const emptyResult: RecoverResult = {
      provider: options.provider,
      ledgerPath: config.jobsLedgerPath,
      unfinishedCount: 0,
      matchedCount: 0,
      candidates: []
    };
    process.stdout.write(`${JSON.stringify(emptyResult, null, 2)}\n`);
    return emptyResult;
  }

  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);
  if (!adapter.listTracks) {
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Provider "${options.provider}" does not support track history listing for recovery.`,
      charged: "no",
      next_action: 'Use "--provider flowmusic" to recover unfinished tracks.'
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
    const page = session.context.pages()[0] ?? (await session.context.newPage());
    const remoteTracks = await adapter.listTracks(page, {
      limit: options.limit ?? 30,
      offset: 0
    });
    const candidates = matchRecoverableTracks(unfinishedJobs, remoteTracks);

    if (options.downloadDir && candidates.length > 0) {
      const format = options.format ?? "mp3";
      for (const candidate of candidates) {
        const outputPath = resolveUniqueAudioOutputPath({
          outputDir: options.downloadDir,
          title: candidate.matchedTrack.title,
          trackId: candidate.matchedTrack.trackId,
          format
        });
        if (!outputPath) {
          continue;
        }

        const downloaded = await adapter.download(page, {
          provider: options.provider,
          trackId: candidate.matchedTrack.trackId,
          outputPath,
          format
        });

        candidate.downloadedPath = downloaded.outputPath;
        appendJobRecord(config.jobsLedgerPath, {
          ...candidate.job,
          status: "recovered",
          updatedAt: new Date().toISOString(),
          trackId: candidate.matchedTrack.trackId,
          operationId: candidate.matchedTrack.operationId ?? candidate.job.operationId,
          conversationId: candidate.matchedTrack.conversationId ?? candidate.job.conversationId,
          localPath: downloaded.outputPath
        });
      }
    }

    const result: RecoverResult = {
      provider: options.provider,
      ledgerPath: config.jobsLedgerPath,
      unfinishedCount: unfinishedJobs.length,
      matchedCount: candidates.length,
      candidates
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    await session.close().catch(() => {});
  }
}
