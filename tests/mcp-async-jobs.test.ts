import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetGuard } from "../src/core/budget.js";
import { appendJobRecord, runTrackedGenerationBatch } from "../src/core/ledger.js";
import { createAsyncJobStore } from "../src/mcp/jobs.js";

describe("AsyncJobStore (P7 flowmusic_submit / flowmusic_job_status)", () => {
  it("tracks queued -> running -> succeeded lifecycle and lists newest jobs first", () => {
    const store = createAsyncJobStore();
    const job = store.createJob({
      provider: "flowmusic",
      variants: 2,
      totalEstimatedCredits: 10
    });

    expect(job.status).toBe("queued");
    expect(job.completedVariants).toBe(0);

    store.markRunning(job.jobId, 1);
    const running = store.getJob(job.jobId);
    expect(running?.status).toBe("running");
    expect(running?.completedVariants).toBe(1);

    store.markSucceeded(job.jobId, {
      provider: "flowmusic",
      tracks: [{ trackId: "t1", provider: "flowmusic" }, { trackId: "t2", provider: "flowmusic" }],
      creditsUsed: 10,
      creditsRemaining: 490
    });

    const finished = store.getJob(job.jobId);
    expect(finished?.status).toBe("succeeded");
    expect(finished?.completedVariants).toBe(2);
    expect(finished?.result?.tracks).toHaveLength(2);
    expect(store.listJobs(5)[0]?.jobId).toBe(job.jobId);
  });

  it("records structured errors on failure and preserves charged semantics", () => {
    const store = createAsyncJobStore();
    const job = store.createJob({
      provider: "gemini-music",
      variants: 1,
      totalEstimatedCredits: 0
    });

    store.markFailed(job.jobId, {
      code: "SITE_DRIFT",
      message: "Selector changed",
      charged: "no",
      next_action: "Run `flowmusic doctor --deep`."
    });

    const failed = store.getJob(job.jobId);
    expect(failed?.status).toBe("failed");
    expect(failed?.error?.code).toBe("SITE_DRIFT");
    expect(failed?.error?.charged).toBe("no");
  });

  it("falls back to local jobs.jsonl ledger when jobId is not in memory (e.g. after restart)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-async-fallback-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const now = new Date().toISOString();

    appendJobRecord(ledgerPath, {
      jobKey: "persisted-job-123",
      provider: "flowmusic",
      status: "succeeded",
      prompt: "warm piano",
      title: "Calm",
      instrumental: true,
      estimatedCredits: 5,
      createdAt: now,
      updatedAt: now
    });

    const freshStore = createAsyncJobStore();
    const recovered = freshStore.getJob("persisted-job-123", ledgerPath);
    expect(recovered).not.toBeNull();
    expect(recovered?.status).toBe("succeeded");
    expect(recovered?.provider).toBe("flowmusic");
    expect(freshStore.getJob("non-existent-id", ledgerPath)).toBeNull();
  });

  it("propagates submit jobId into ledger for multi-variant batch and recovers tracks after restart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-async-restart-batch-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 15 });

    const originalStore = createAsyncJobStore();
    const submitted = originalStore.createJob({
      provider: "flowmusic",
      variants: 2,
      totalEstimatedCredits: 10
    });

    await runTrackedGenerationBatch({
      ledgerPath,
      budget,
      request: {
        provider: "flowmusic",
        prompt: "uplifting synthwave",
        title: "Neon Drive",
        variants: 2,
        outputPath: path.join(tmpDir, "neon.mp3")
      },
      estimatedCredits: 5,
      operationLabel: "flowmusic_submit:flowmusic",
      jobId: submitted.jobId,
      executeVariant: async (variantReq, variantIndex) => ({
        provider: "flowmusic",
        tracks: [
          {
            trackId: `clip-0000000${variantIndex}`,
            provider: "flowmusic",
            title: variantReq.title,
            localPath: variantReq.outputPath
          }
        ],
        creditsUsed: 5,
        creditsRemaining: 500 - variantIndex * 5
      })
    });

    // 模拟 MCP 进程重启：使用全新的空 AsyncJobStore 仅凭原 jobId 查询账本
    const restartedStore = createAsyncJobStore();
    const recovered = restartedStore.getJob(submitted.jobId, ledgerPath);
    expect(recovered).not.toBeNull();
    expect(recovered?.status).toBe("succeeded");
    expect(recovered?.variants).toBe(2);
    expect(recovered?.completedVariants).toBe(2);
    expect(recovered?.totalEstimatedCredits).toBe(10);
    expect(recovered?.result?.creditsUsed).toBe(10);
    expect(recovered?.result?.tracks.map((t) => t.trackId)).toEqual(["clip-00000001", "clip-00000002"]);
  });
});
