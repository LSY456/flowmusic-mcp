import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BudgetGuard } from "../src/core/budget.js";
import { appendJobRecord, readLatestJobRecords, runTrackedGenerationBatch } from "../src/core/ledger.js";
import {
  extractAutoTags,
  readLibraryTracks,
  recordLibraryTrackUsageByPath,
  searchLibraryTracks,
  syncLibraryFromLedgerRecords,
  updateLibraryTrackTags,
  upsertLibraryTrack
} from "../src/core/library.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-library-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Local BGM asset library (M2)", () => {
  it("extracts normalized auto-tags from preset, title, prompt, and instrumental flag", () => {
    const tags = extractAutoTags({
      title: "Elysia Ethereal Loop",
      prompt: "dreamy anime piano and soft strings wallpaper bgm",
      bgmPreset: "ambient",
      instrumental: true
    });

    expect(tags).toContain("ambient");
    expect(tags).toContain("instrumental");
    expect(tags).toContain("anime");
    expect(tags).toContain("piano");
    expect(tags).toContain("strings");
    expect(tags).toContain("ethereal");
    expect(tags).toContain("loop");
  });

  it("upserts and merges track metadata without losing existing tags, favorite, or localPath", () => {
    const dir = createTempDir();
    const libraryPath = path.join(dir, "library.json");
    const audioPath = path.join(dir, "sunset.mp3");
    fs.writeFileSync(audioPath, Buffer.from("fake-mp3"));

    upsertLibraryTrack(libraryPath, {
      trackId: "track-1",
      provider: "flowmusic",
      title: "Vlog Sunset",
      localPath: audioPath,
      durationSeconds: 30,
      prompt: "warm lo-fi acoustic guitar and soft piano",
      bgmPreset: "vlog",
      instrumental: true,
      tags: ["custom-tag"]
    });

    updateLibraryTrackTags(libraryPath, {
      trackId: "track-1",
      addTags: ["favorite-pick"],
      favorite: true
    });

    // 模拟后续远端同步仅提供基础字段，不应覆盖已有 localPath、favorite 与自定义标签
    const merged = upsertLibraryTrack(libraryPath, {
      trackId: "track-1",
      provider: "flowmusic",
      title: "Untitled",
      durationSeconds: 31
    });

    expect(merged.title).toBe("Vlog Sunset");
    expect(merged.localPath).toBe(path.resolve(audioPath));
    expect(merged.durationSeconds).toBe(31);
    expect(merged.favorite).toBe(true);
    expect(merged.tags).toContain("custom-tag");
    expect(merged.tags).toContain("favorite-pick");
    expect(merged.tags).toContain("lo-fi");
  });

  it("supports Chinese/English synonym search, duration/tag filters, localOnly, and usage counting", () => {
    const dir = createTempDir();
    const libraryPath = path.join(dir, "library.json");
    const existingAudio = path.join(dir, "relax.mp3");
    const missingAudio = path.join(dir, "missing.mp3");
    fs.writeFileSync(existingAudio, Buffer.from("fake-mp3"));

    upsertLibraryTrack(libraryPath, {
      trackId: "track-relax",
      provider: "gemini-music",
      title: "Morning Coffee",
      localPath: existingAudio,
      durationSeconds: 15,
      prompt: "warm lo-fi acoustic guitar and calm piano instrumental",
      bgmPreset: "vlog",
      instrumental: true
    });

    upsertLibraryTrack(libraryPath, {
      trackId: "track-epic",
      provider: "flowmusic",
      title: "Boss Battle",
      localPath: missingAudio,
      durationSeconds: 60,
      prompt: "epic orchestral cinematic trailer drums",
      bgmPreset: "cinematic",
      instrumental: true
    });

    // 中文“治愈 钢琴”应通过同义词召回英文 warm/calm piano 音轨
    const cnSearch = searchLibraryTracks(libraryPath, { query: "治愈 钢琴" });
    expect(cnSearch.totalIndexed).toBe(2);
    expect(cnSearch.tracks.length).toBe(1);
    expect(cnSearch.tracks[0]?.trackId).toBe("track-relax");
    expect(cnSearch.tracks[0]?.fileExists).toBe(true);

    // localOnly=true 过滤掉磁盘上不存在的音轨
    const localOnly = searchLibraryTracks(libraryPath, { localOnly: true });
    expect(localOnly.tracks.map((t) => t.trackId)).toEqual(["track-relax"]);

    // 时长区间过滤
    const longTracks = searchLibraryTracks(libraryPath, { minDurationSeconds: 45 });
    expect(longTracks.tracks.map((t) => t.trackId)).toEqual(["track-epic"]);

    // 混音复用后递增 usedCount
    expect(recordLibraryTrackUsageByPath(libraryPath, existingAudio)).toBe(true);
    const updated = readLibraryTracks(libraryPath).find((t) => t.trackId === "track-relax");
    expect(updated?.usedCount).toBe(1);
  });

  it("syncs succeeded and recovered tracks from jobs.jsonl ledger without network calls", () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "jobs.jsonl");
    const libraryPath = path.join(dir, "library.json");

    const now = new Date().toISOString();
    appendJobRecord(ledgerPath, {
      jobKey: "job-1",
      provider: "flowmusic",
      status: "succeeded",
      prompt: "soft ambient synth pad",
      title: "Ambient Pad",
      instrumental: true,
      estimatedCredits: 5,
      createdAt: now,
      updatedAt: now,
      trackId: "clip-1",
      localPath: path.join(dir, "clip-1.mp3")
    });
    appendJobRecord(ledgerPath, {
      jobKey: "job-failed",
      provider: "flowmusic",
      status: "failed",
      prompt: "failed track",
      title: "Failed",
      instrumental: true,
      estimatedCredits: 5,
      createdAt: now,
      updatedAt: now,
      charged: "no"
    });

    const summary = syncLibraryFromLedgerRecords(libraryPath, readLatestJobRecords(ledgerPath));
    expect(summary.syncedCount).toBe(1);
    expect(summary.totalIndexed).toBe(1);
    const tracks = readLibraryTracks(libraryPath);
    expect(tracks[0]?.trackId).toBe("clip-1");
    expect(tracks[0]?.tags).toContain("ambient");
  });

  it("auto-indexes newly generated tracks inside runTrackedGenerationBatch", async () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "jobs.jsonl");
    const libraryPath = path.join(dir, "library.json");
    const outPath = path.join(dir, "generated.mp3");
    fs.writeFileSync(outPath, Buffer.from("fake-mp3"));

    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });
    await runTrackedGenerationBatch({
      ledgerPath,
      libraryPath,
      budget,
      request: {
        provider: "gemini-music",
        prompt: "ethereal anime piano wallpaper",
        title: "Elysia Theme",
        bgmPreset: "ambient",
        instrumental: true,
        outputPath: outPath
      },
      estimatedCredits: 0,
      operationLabel: "test:generate",
      executeVariant: async (variantRequest) => ({
        provider: variantRequest.provider,
        tracks: [
          {
            trackId: "gemini-abc123",
            provider: "gemini-music",
            title: variantRequest.title,
            localPath: outPath,
            durationSeconds: 12,
            instrumental: true
          }
        ]
      })
    });

    const indexed = readLibraryTracks(libraryPath);
    expect(indexed).toHaveLength(1);
    expect(indexed[0]?.trackId).toBe("gemini-abc123");
    expect(indexed[0]?.localPath).toBe(path.resolve(outPath));
    expect(indexed[0]?.tags).toContain("anime");
    expect(indexed[0]?.tags).toContain("piano");
  });
});
