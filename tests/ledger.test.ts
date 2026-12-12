import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendJobRecord,
  findUnfinishedBilledJobs,
  matchRecoverableTracks,
  readLatestJobRecords
} from "../src/core/ledger.js";
import type { JobLedgerRecord, TrackSummary } from "../src/core/types.js";

function makeRecord(overrides: Partial<JobLedgerRecord>): JobLedgerRecord {
  return {
    jobKey: "job-1",
    provider: "flowmusic",
    status: "submitted",
    prompt: "warm acoustic guitar bgm",
    title: "Sunset Vlog",
    instrumental: true,
    estimatedCredits: 5,
    createdAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:00:00.000Z",
    ...overrides
  };
}

describe("Local JSONL job ledger & recovery", () => {
  it("merges latest job status per jobKey and skips malformed lines", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-ledger-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");

    try {
      appendJobRecord(ledgerPath, makeRecord({ jobKey: "j1", status: "submitted" }));
      fs.appendFileSync(ledgerPath, "{corrupted-truncated-line\n", "utf8");
      appendJobRecord(
        ledgerPath,
        makeRecord({
          jobKey: "j1",
          status: "succeeded",
          trackId: "track-ok",
          updatedAt: "2026-12-12T10:01:00.000Z"
        })
      );
      appendJobRecord(
        ledgerPath,
        makeRecord({
          jobKey: "j2",
          status: "failed",
          charged: "no",
          updatedAt: "2026-12-12T10:02:00.000Z"
        })
      );
      appendJobRecord(
        ledgerPath,
        makeRecord({
          jobKey: "j3",
          status: "failed",
          charged: "maybe",
          updatedAt: "2026-12-12T10:03:00.000Z"
        })
      );
      appendJobRecord(
        ledgerPath,
        makeRecord({
          jobKey: "j4",
          status: "submitted",
          updatedAt: "2026-12-12T10:04:00.000Z"
        })
      );

      const latest = readLatestJobRecords(ledgerPath);
      expect(latest).toHaveLength(4);

      const unfinished = findUnfinishedBilledJobs(ledgerPath, "flowmusic");
      expect(unfinished.map((item) => item.jobKey)).toEqual(["j4", "j3"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("matches recoverable tracks by trackId, operationId, and title+time window", () => {
    const jobs: JobLedgerRecord[] = [
      makeRecord({
        jobKey: "by-track",
        trackId: "clip-1",
        title: "Track One"
      }),
      makeRecord({
        jobKey: "by-op",
        operationId: "op-2",
        title: "Track Two"
      }),
      makeRecord({
        jobKey: "by-title-time",
        title: "Sunset Vlog",
        prompt: "warm acoustic guitar bgm",
        createdAt: "2026-12-12T10:00:00.000Z"
      })
    ];

    const remoteTracks: TrackSummary[] = [
      {
        trackId: "clip-1",
        provider: "flowmusic",
        title: "Track One",
        createdAt: "2026-12-12T09:00:00.000Z"
      },
      {
        trackId: "clip-2",
        provider: "flowmusic",
        title: "Track Two",
        operationId: "op-2",
        createdAt: "2026-12-12T09:30:00.000Z"
      },
      {
        trackId: "clip-3",
        provider: "flowmusic",
        title: "Sunset Vlog",
        soundPrompt: "warm acoustic guitar bgm, 92 bpm",
        createdAt: "2026-12-12T10:00:45.000Z"
      }
    ];

    const matched = matchRecoverableTracks(jobs, remoteTracks);
    expect(matched).toHaveLength(3);
    expect(matched[0]?.matchReason).toBe("track_id");
    expect(matched[1]?.matchReason).toBe("operation_id");
    expect(matched[2]?.matchReason).toBe("title_and_time");
    expect(matched[2]?.matchedTrack.trackId).toBe("clip-3");
  });
});
