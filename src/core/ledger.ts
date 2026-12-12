import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import type { MusicProviderAdapter } from "../adapters/base.js";
import type { BudgetGuard } from "./budget.js";
import { FlowMusicError, isFlowMusicError, type ChargedStatus } from "./errors.js";
import {
  applyBgmPreset,
  resolveUniqueAudioOutputPath,
  validateAudioOutputTarget
} from "./media.js";
import type {
  AudioFormat,
  GenerateMusicRequest,
  GenerateMusicResult,
  JobLedgerRecord,
  ProviderId,
  RecoverCandidate,
  TrackSummary
} from "./types.js";

/** 远端记录与本地提交时间的容错窗口，用于匹配提交前已中断的生成任务 */
const RECOVERY_EARLIEST_OFFSET_MS = 30_000;
const RECOVERY_LATEST_OFFSET_MS = 15 * 60 * 1000;

/** 账本自动瘦身阈值：文件超过 256KB 且有效行超过 2000 行时，压缩保留最近 500 个已完成任务及全部未完成任务 */
const DEFAULT_COMPACT_MIN_BYTES = 256 * 1024;
const DEFAULT_COMPACT_TRIGGER_LINES = 2000;
const DEFAULT_COMPACT_KEEP_RECORDS = 500;

export interface RecoverSummary {
  provider: ProviderId;
  ledgerPath: string;
  unfinishedCount: number;
  matchedCount: number;
  candidates: RecoverCandidate[];
}

/**
 * 向本地 JSONL 账本追加一条任务状态记录。
 * 采用单行追加写而非整文件覆写，避免进程异常中断时破坏历史账本。
 */
export function appendJobRecord(ledgerPath: string, record: JobLedgerRecord): void {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  fs.appendFileSync(ledgerPath, line, "utf8");

  try {
    const stat = fs.statSync(ledgerPath);
    if (stat.size >= DEFAULT_COMPACT_MIN_BYTES) {
      compactJobLedgerIfNeeded(ledgerPath);
    }
  } catch {
    // 自动瘦身检查失败不影响主流程已落盘的账本记录
  }
}

/**
 * 当本地账本累积过多历史状态行时执行原子压缩：
 * 1. 100% 保留所有待恢复任务（submitted 或 failed 且 charged !== "no"），绝不因压缩丢失扣费线索；
 * 2. 已完结任务按更新时间仅保留最近 keepRecords 条最新状态。
 */
export function compactJobLedgerIfNeeded(
  ledgerPath: string,
  options: { triggerLines?: number; keepRecords?: number } = {}
): boolean {
  if (!fs.existsSync(ledgerPath)) {
    return false;
  }

  const triggerLines = options.triggerLines ?? DEFAULT_COMPACT_TRIGGER_LINES;
  const keepRecords = options.keepRecords ?? DEFAULT_COMPACT_KEEP_RECORDS;
  const rawContent = fs.readFileSync(ledgerPath, "utf8");
  const nonEmptyLines = rawContent.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length <= triggerLines) {
    return false;
  }

  const latestRecords = readLatestJobRecords(ledgerPath);
  const unfinished: JobLedgerRecord[] = [];
  const finished: JobLedgerRecord[] = [];

  for (const record of latestRecords) {
    const needsRecovery =
      record.status === "submitted" || (record.status === "failed" && record.charged !== "no");
    if (needsRecovery) {
      unfinished.push(record);
    } else {
      finished.push(record);
    }
  }

  const keptFinished = finished.slice(0, Math.max(0, keepRecords));
  const merged = [...unfinished, ...keptFinished];
  merged.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  const serialized = merged.map((item) => JSON.stringify(item)).join("\n") + (merged.length > 0 ? "\n" : "");
  const tempPath = `${ledgerPath}.tmp-${process.pid}-${Date.now()}`;

  try {
    fs.writeFileSync(tempPath, serialized, "utf8");
    fs.renameSync(tempPath, ledgerPath);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

/**
 * 读取本地账本并按 jobKey 合并为最新状态，按更新时间倒序返回。
 */
export function readLatestJobRecords(ledgerPath: string): JobLedgerRecord[] {
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }

  const content = fs.readFileSync(ledgerPath, "utf8");
  const lines = content.split(/\r?\n/);
  const latestByKey = new Map<string, JobLedgerRecord>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 跳过因崩溃导致的残缺尾行，保证其余账本记录仍可恢复
      continue;
    }

    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const candidate = parsed as Partial<JobLedgerRecord>;
    if (typeof candidate.jobKey !== "string" || typeof candidate.status !== "string") {
      continue;
    }

    latestByKey.set(candidate.jobKey, candidate as JobLedgerRecord);
  }

  const records = Array.from(latestByKey.values());
  records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return records;
}

/**
 * 找出“已提交但未确认落盘”或“失败且可能已扣费”的任务，供 recover 流程找回音轨。
 */
export function findUnfinishedBilledJobs(
  ledgerPath: string,
  provider?: ProviderId
): JobLedgerRecord[] {
  const allRecords = readLatestJobRecords(ledgerPath);
  const unfinished: JobLedgerRecord[] = [];

  for (const record of allRecords) {
    if (provider && record.provider !== provider) {
      continue;
    }
    if (record.status === "submitted") {
      unfinished.push(record);
      continue;
    }
    if (record.status === "failed" && record.charged !== "no") {
      unfinished.push(record);
    }
  }

  return unfinished;
}

/**
 * 将本地未完成账本记录与远端历史音轨比对，找回可能已经生成完成的音轨。
 * 优先级：trackId 精确匹配 > operationId 精确匹配 > 同标题且创建时间落在合理窗口内。
 */
export function matchRecoverableTracks(
  jobs: JobLedgerRecord[],
  remoteTracks: TrackSummary[]
): RecoverCandidate[] {
  const candidates: RecoverCandidate[] = [];
  const usedTrackIds = new Set<string>();

  for (const job of jobs) {
    let matchedTrack: TrackSummary | null = null;
    let matchReason: RecoverCandidate["matchReason"] | null = null;

    if (job.trackId) {
      for (const track of remoteTracks) {
        if (track.trackId === job.trackId && !usedTrackIds.has(track.trackId)) {
          matchedTrack = track;
          matchReason = "track_id";
          break;
        }
      }
    }

    if (!matchedTrack && job.operationId) {
      for (const track of remoteTracks) {
        if (track.operationId === job.operationId && !usedTrackIds.has(track.trackId)) {
          matchedTrack = track;
          matchReason = "operation_id";
          break;
        }
      }
    }

    if (!matchedTrack) {
      const jobCreatedMs = Date.parse(job.createdAt);
      const normalizedJobTitle = job.title.trim().toLowerCase();

      for (const track of remoteTracks) {
        if (usedTrackIds.has(track.trackId)) {
          continue;
        }
        if (track.provider !== job.provider) {
          continue;
        }
        if (!track.createdAt || Number.isNaN(jobCreatedMs)) {
          continue;
        }

        const trackCreatedMs = Date.parse(track.createdAt);
        if (Number.isNaN(trackCreatedMs)) {
          continue;
        }

        const inTimeWindow =
          trackCreatedMs >= jobCreatedMs - RECOVERY_EARLIEST_OFFSET_MS &&
          trackCreatedMs <= jobCreatedMs + RECOVERY_LATEST_OFFSET_MS;
        if (!inTimeWindow) {
          continue;
        }

        const titleMatches =
          normalizedJobTitle.length > 0 &&
          normalizedJobTitle !== "untitled" &&
          track.title.trim().toLowerCase() === normalizedJobTitle;
        const promptMatches =
          Boolean(track.soundPrompt) &&
          track.soundPrompt!.toLowerCase().includes(job.prompt.slice(0, 32).toLowerCase());

        if (titleMatches || promptMatches) {
          matchedTrack = track;
          matchReason = "title_and_time";
          break;
        }
      }
    }

    if (matchedTrack && matchReason) {
      usedTrackIds.add(matchedTrack.trackId);
      candidates.push({
        job,
        matchedTrack,
        matchReason
      });
    }
  }

  return candidates;
}

/**
 * 统一执行带预算校验、输出路径预检和本地账本记录的计费生成流程（供 CLI 与 MCP 共享）。
 */
export async function runTrackedGeneration(options: {
  ledgerPath: string;
  allowedOutputDir?: string | null;
  budget: BudgetGuard;
  request: GenerateMusicRequest;
  estimatedCredits: number;
  operationLabel: string;
  execute: () => Promise<GenerateMusicResult>;
}): Promise<GenerateMusicResult> {
  options.budget.assertCanSpend(options.estimatedCredits, options.operationLabel);

  // 在扣费与写账本前预检输出文件路径或目录，防止因非法扩展名或目录越界导致白扣积分
  validateAudioOutputTarget(options.request, options.allowedOutputDir);

  const prepared = applyBgmPreset(
    options.request.prompt,
    options.request.bgmPreset,
    options.request.instrumental
  );
  const now = new Date().toISOString();
  const baseRecord: JobLedgerRecord = {
    jobKey: crypto.randomUUID(),
    provider: options.request.provider,
    status: "submitted",
    prompt: prepared.prompt,
    title: options.request.title?.trim() || "Untitled",
    instrumental: prepared.instrumental,
    estimatedCredits: options.estimatedCredits,
    createdAt: now,
    updatedAt: now
  };

  appendJobRecord(options.ledgerPath, baseRecord);

  try {
    const result = await options.execute();
    const primaryTrack = result.tracks[0];

    let charged: ChargedStatus = "maybe";
    if (result.creditsUsed !== undefined) {
      if (result.creditsUsed > 0) {
        charged = "yes";
      } else {
        charged = "no";
      }
    }

    appendJobRecord(options.ledgerPath, {
      ...baseRecord,
      status: "succeeded",
      updatedAt: new Date().toISOString(),
      trackId: primaryTrack?.trackId,
      operationId: primaryTrack?.operationId,
      conversationId: primaryTrack?.conversationId,
      localPath: primaryTrack?.localPath,
      creditsUsed: result.creditsUsed,
      charged
    });

    return result;
  } catch (err) {
    let errorCode = "TASK_FAILED";
    let charged: ChargedStatus = "maybe";
    let partialTrackId: string | undefined;
    let partialOperationId: string | undefined;
    let partialConversationId: string | undefined;

    if (isFlowMusicError(err)) {
      errorCode = err.code;
      charged = err.charged;
      if (typeof err.details?.trackId === "string") {
        partialTrackId = err.details.trackId;
      }
      if (typeof err.details?.operationId === "string") {
        partialOperationId = err.details.operationId;
      }
      if (typeof err.details?.conversationId === "string") {
        partialConversationId = err.details.conversationId;
      }
    }

    const errorMessage = err instanceof Error ? err.message : String(err);
    appendJobRecord(options.ledgerPath, {
      ...baseRecord,
      status: "failed",
      updatedAt: new Date().toISOString(),
      trackId: partialTrackId,
      operationId: partialOperationId,
      conversationId: partialConversationId,
      errorCode,
      errorMessage,
      charged
    });

    throw err;
  }
}

/**
 * 统一执行本地未完成账本与远端历史音轨的匹配及可选免费下载恢复（供 CLI 与 MCP 共享）。
 */
export async function executeLedgerRecovery(options: {
  ledgerPath: string;
  allowedOutputDir?: string | null;
  provider: ProviderId;
  limit: number;
  downloadDir?: string;
  format: AudioFormat;
  adapter: MusicProviderAdapter;
  runWithPage: <T>(fn: (page: Page) => Promise<T>) => Promise<T>;
}): Promise<RecoverSummary> {
  const unfinishedJobs = findUnfinishedBilledJobs(options.ledgerPath, options.provider);
  if (unfinishedJobs.length === 0) {
    return {
      provider: options.provider,
      ledgerPath: options.ledgerPath,
      unfinishedCount: 0,
      matchedCount: 0,
      candidates: []
    };
  }

  if (!options.adapter.listTracks) {
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Provider "${options.provider}" does not support track history listing for recovery.`,
      charged: "no",
      next_action: 'Use provider "flowmusic" to recover unfinished tracks.'
    });
  }

  const candidates = await options.runWithPage(async (page) => {
    const remoteTracks = await options.adapter.listTracks!(page, {
      limit: options.limit,
      offset: 0
    });
    const matched = matchRecoverableTracks(unfinishedJobs, remoteTracks);

    if (options.downloadDir && matched.length > 0) {
      for (const candidate of matched) {
        const outputPath = resolveUniqueAudioOutputPath({
          outputDir: options.downloadDir,
          title: candidate.matchedTrack.title,
          trackId: candidate.matchedTrack.trackId,
          format: options.format,
          allowedOutputDir: options.allowedOutputDir
        });
        if (!outputPath) {
          continue;
        }

        const downloaded = await options.adapter.download(page, {
          provider: options.provider,
          trackId: candidate.matchedTrack.trackId,
          outputPath,
          format: options.format
        });

        candidate.downloadedPath = downloaded.outputPath;
        appendJobRecord(options.ledgerPath, {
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

    return matched;
  });

  return {
    provider: options.provider,
    ledgerPath: options.ledgerPath,
    unfinishedCount: unfinishedJobs.length,
    matchedCount: candidates.length,
    candidates
  };
}
