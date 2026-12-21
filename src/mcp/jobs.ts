import crypto from "node:crypto";
import type { FlowMusicErrorCode, StructuredFlowMusicError } from "../core/errors.js";
import { readLatestJobRecords } from "../core/ledger.js";
import type { CueSheetScoreResult } from "../core/score.js";
import type { GeneratedTrack, GenerateMusicResult, JobLedgerRecord, ProviderId } from "../core/types.js";

export type AsyncJobStatus = "queued" | "running" | "succeeded" | "failed";
export type AsyncJobKind = "generate" | "score";

export interface AsyncGenerationJob {
  jobId: string;
  kind: AsyncJobKind;
  provider: ProviderId;
  status: AsyncJobStatus;
  variants: number;
  completedVariants: number;
  totalSteps?: number;
  completedSteps?: number;
  progressMessage?: string;
  totalEstimatedCredits: number;
  createdAt: string;
  updatedAt: string;
  result?: GenerateMusicResult;
  scoreResult?: CueSheetScoreResult;
  error?: StructuredFlowMusicError;
}

const MAX_STORED_ASYNC_JOBS = 100;

/**
 * 内存异步任务表，供 flowmusic_submit、flowmusic_score_video(async:true) 与 flowmusic_job_status 共享。
 * 保留最近 100 条记录以防止长驻 MCP 进程内存增长；找不到时可按 jobKey 回退查询 jobs.jsonl。
 */
export interface AsyncJobStore {
  createJob(input: {
    kind?: AsyncJobKind;
    provider: ProviderId;
    variants: number;
    totalSteps?: number;
    totalEstimatedCredits: number;
  }): AsyncGenerationJob;
  markRunning(
    jobId: string,
    completedVariants?: number,
    progress?: { completedSteps?: number; totalSteps?: number; message?: string }
  ): void;
  markSucceeded(jobId: string, result: GenerateMusicResult): void;
  markScoreSucceeded(jobId: string, scoreResult: CueSheetScoreResult): void;
  markFailed(jobId: string, error: StructuredFlowMusicError): void;
  getJob(jobId: string, ledgerPath?: string): AsyncGenerationJob | null;
  listJobs(limit?: number): AsyncGenerationJob[];
}

export function createAsyncJobStore(): AsyncJobStore {
  const jobs = new Map<string, AsyncGenerationJob>();

  function pruneIfNeeded(): void {
    if (jobs.size <= MAX_STORED_ASYNC_JOBS) {
      return;
    }
    for (const [id, job] of jobs) {
      if (jobs.size <= MAX_STORED_ASYNC_JOBS) {
        break;
      }
      if (job.status === "succeeded" || job.status === "failed") {
        jobs.delete(id);
      }
    }
  }

  return {
    createJob(input) {
      const now = new Date().toISOString();
      const job: AsyncGenerationJob = {
        jobId: crypto.randomUUID(),
        kind: input.kind ?? "generate",
        provider: input.provider,
        status: "queued",
        variants: input.variants,
        completedVariants: 0,
        ...(input.totalSteps !== undefined ? { totalSteps: input.totalSteps, completedSteps: 0 } : {}),
        totalEstimatedCredits: input.totalEstimatedCredits,
        createdAt: now,
        updatedAt: now
      };
      jobs.set(job.jobId, job);
      pruneIfNeeded();
      return { ...job };
    },

    markRunning(jobId, completedVariants, progress) {
      const job = jobs.get(jobId);
      if (!job) {
        return;
      }
      job.status = "running";
      if (completedVariants !== undefined) {
        job.completedVariants = completedVariants;
      }
      if (progress?.completedSteps !== undefined) {
        job.completedSteps = progress.completedSteps;
      }
      if (progress?.totalSteps !== undefined) {
        job.totalSteps = progress.totalSteps;
      }
      if (progress?.message !== undefined) {
        job.progressMessage = progress.message;
      }
      job.updatedAt = new Date().toISOString();
    },

    markSucceeded(jobId, result) {
      const job = jobs.get(jobId);
      if (!job) {
        return;
      }
      job.status = "succeeded";
      job.completedVariants = job.variants;
      if (job.totalSteps !== undefined) {
        job.completedSteps = job.totalSteps;
      }
      job.result = result;
      job.updatedAt = new Date().toISOString();
    },

    markScoreSucceeded(jobId, scoreResult) {
      const job = jobs.get(jobId);
      if (!job) {
        return;
      }
      job.status = "succeeded";
      job.completedVariants = job.variants;
      if (job.totalSteps !== undefined) {
        job.completedSteps = job.totalSteps;
      }
      job.progressMessage = `Completed (${scoreResult.outputPath})`;
      job.scoreResult = scoreResult;
      job.updatedAt = new Date().toISOString();
    },

    markFailed(jobId, error) {
      const job = jobs.get(jobId);
      if (!job) {
        return;
      }
      job.status = "failed";
      job.error = error;
      job.updatedAt = new Date().toISOString();
    },

    getJob(jobId, ledgerPath) {
      const found = jobs.get(jobId);
      if (found) {
        return { ...found };
      }

      // 进程重启后内存中无记录时，按 jobId 精确键、<jobId>:v<n> 多变体前缀或 <jobId>:seg<n> 多幕配乐前缀回退查询本地账本
      if (!ledgerPath) {
        return null;
      }
      const variantPrefix = `${jobId}:v`;
      const segmentPrefix = `${jobId}:seg`;
      const matchedRecords: JobLedgerRecord[] = readLatestJobRecords(ledgerPath)
        .filter(
          (r) =>
            r.jobKey === jobId || r.jobKey.startsWith(variantPrefix) || r.jobKey.startsWith(segmentPrefix)
        )
        .sort((a, b) => a.jobKey.localeCompare(b.jobKey));
      if (matchedRecords.length === 0) {
        return null;
      }

      const isScoreJob = matchedRecords.some((r) => r.jobKey.startsWith(segmentPrefix));

      const firstRecord = matchedRecords[0]!;
      let earliestCreatedAt = firstRecord.createdAt;
      let latestUpdatedAt = firstRecord.updatedAt;
      for (const record of matchedRecords) {
        if (record.createdAt < earliestCreatedAt) {
          earliestCreatedAt = record.createdAt;
        }
        if (record.updatedAt > latestUpdatedAt) {
          latestUpdatedAt = record.updatedAt;
        }
      }
      let completedVariants = 0;
      let totalEstimatedCredits = 0;
      let totalCreditsUsed = 0;
      let hasCreditsUsed = false;
      let failedRecord: JobLedgerRecord | undefined;
      const recoveredTracks: GeneratedTrack[] = [];

      for (const record of matchedRecords) {
        totalEstimatedCredits += record.estimatedCredits;
        if (record.creditsUsed !== undefined) {
          totalCreditsUsed += record.creditsUsed;
          hasCreditsUsed = true;
        }
        if (record.status === "succeeded" || record.status === "recovered") {
          completedVariants += 1;
        } else if (record.status === "failed") {
          failedRecord = record;
        }
        if (record.trackId) {
          recoveredTracks.push({
            trackId: record.trackId,
            provider: record.provider,
            title: record.title,
            localPath: record.localPath,
            operationId: record.operationId,
            conversationId: record.conversationId,
            instrumental: record.instrumental
          });
        }
      }

      let mappedStatus: AsyncJobStatus = "running";
      if (failedRecord) {
        mappedStatus = "failed";
      } else if (completedVariants === matchedRecords.length) {
        mappedStatus = "succeeded";
      }

      let recoveredResult: GenerateMusicResult | undefined;
      if (recoveredTracks.length > 0) {
        recoveredResult = {
          provider: firstRecord.provider,
          tracks: recoveredTracks,
          ...(hasCreditsUsed ? { creditsUsed: totalCreditsUsed } : {})
        };
      }

      let recoveredError: StructuredFlowMusicError | undefined;
      if (failedRecord) {
        recoveredError = {
          code: (failedRecord.errorCode as FlowMusicErrorCode) || "TASK_FAILED",
          message: failedRecord.errorMessage || "Generation failed before restart.",
          charged: failedRecord.charged ?? "maybe",
          next_action: "Run `flowmusic_recover` to inspect or download any already-created tracks before retrying."
        };
      }

      return {
        jobId,
        kind: isScoreJob ? "score" : "generate",
        provider: firstRecord.provider,
        status: mappedStatus,
        variants: matchedRecords.length,
        completedVariants,
        totalEstimatedCredits,
        createdAt: earliestCreatedAt,
        updatedAt: latestUpdatedAt,
        ...(recoveredResult ? { result: recoveredResult } : {}),
        ...(recoveredError ? { error: recoveredError } : {})
      };
    },

    listJobs(limit = 20) {
      const all = Array.from(jobs.values()).reverse();
      return all.slice(0, Math.max(1, limit)).map((j) => ({ ...j }));
    }
  };
}
