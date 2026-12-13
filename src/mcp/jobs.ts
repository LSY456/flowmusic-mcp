import crypto from "node:crypto";
import type { StructuredFlowMusicError } from "../core/errors.js";
import { readLatestJobRecords } from "../core/ledger.js";
import type { GenerateMusicResult, ProviderId } from "../core/types.js";

export type AsyncJobStatus = "queued" | "running" | "succeeded" | "failed";

export interface AsyncGenerationJob {
  jobId: string;
  provider: ProviderId;
  status: AsyncJobStatus;
  variants: number;
  completedVariants: number;
  totalEstimatedCredits: number;
  createdAt: string;
  updatedAt: string;
  result?: GenerateMusicResult;
  error?: StructuredFlowMusicError;
}

const MAX_STORED_ASYNC_JOBS = 100;

/**
 * 内存异步生成任务表，供 flowmusic_submit 与 flowmusic_job_status 共享。
 * 保留最近 100 条记录以防止长驻 MCP 进程内存增长；找不到时可按 jobKey 回退查询 jobs.jsonl。
 */
export interface AsyncJobStore {
  createJob(input: {
    provider: ProviderId;
    variants: number;
    totalEstimatedCredits: number;
  }): AsyncGenerationJob;
  markRunning(jobId: string, completedVariants?: number): void;
  markSucceeded(jobId: string, result: GenerateMusicResult): void;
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
        provider: input.provider,
        status: "queued",
        variants: input.variants,
        completedVariants: 0,
        totalEstimatedCredits: input.totalEstimatedCredits,
        createdAt: now,
        updatedAt: now
      };
      jobs.set(job.jobId, job);
      pruneIfNeeded();
      return { ...job };
    },

    markRunning(jobId, completedVariants) {
      const job = jobs.get(jobId);
      if (!job) {
        return;
      }
      job.status = "running";
      if (completedVariants !== undefined) {
        job.completedVariants = completedVariants;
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
      job.result = result;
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

      // 进程重启后内存中无记录时，按 jobKey 回退查询本地持久化账本
      if (!ledgerPath) {
        return null;
      }
      const ledgerRecord = readLatestJobRecords(ledgerPath).find((r) => r.jobKey === jobId);
      if (!ledgerRecord) {
        return null;
      }

      let mappedStatus: AsyncJobStatus = "running";
      if (ledgerRecord.status === "succeeded" || ledgerRecord.status === "recovered") {
        mappedStatus = "succeeded";
      } else if (ledgerRecord.status === "failed") {
        mappedStatus = "failed";
      }

      return {
        jobId: ledgerRecord.jobKey,
        provider: ledgerRecord.provider,
        status: mappedStatus,
        variants: 1,
        completedVariants: mappedStatus === "succeeded" ? 1 : 0,
        totalEstimatedCredits: ledgerRecord.estimatedCredits,
        createdAt: ledgerRecord.createdAt,
        updatedAt: ledgerRecord.updatedAt
      };
    },

    listJobs(limit = 20) {
      const all = Array.from(jobs.values()).reverse();
      return all.slice(0, Math.max(1, limit)).map((j) => ({ ...j }));
    }
  };
}
