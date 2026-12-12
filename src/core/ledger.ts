import fs from "node:fs";
import path from "node:path";
import type {
  JobLedgerRecord,
  ProviderId,
  RecoverCandidate,
  TrackSummary
} from "./types.js";

/** 远端记录与本地提交时间的容错窗口，用于匹配提交前已中断的生成任务 */
const RECOVERY_EARLIEST_OFFSET_MS = 30_000;
const RECOVERY_LATEST_OFFSET_MS = 15 * 60 * 1000;

/**
 * 向本地 JSONL 账本追加一条任务状态记录。
 * 采用单行追加写而非整文件覆写，避免进程异常中断时破坏历史账本。
 */
export function appendJobRecord(ledgerPath: string, record: JobLedgerRecord): void {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  fs.appendFileSync(ledgerPath, line, "utf8");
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
