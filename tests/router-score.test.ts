import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BudgetGuard } from "../src/core/budget.js";
import { upsertLibraryTrack } from "../src/core/library.js";
import { detectFfmpegPath, probeAudioDurationSeconds } from "../src/core/media.js";
import { resolveProviderRoute } from "../src/core/router.js";
import {
  buildStitchAudioArgs,
  executeCueSheetScore,
  planCueSheet
} from "../src/core/score.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-m3-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Strategy Router (--provider auto, M3)", () => {
  it("respects explicit provider selection without overriding", () => {
    const flow = resolveProviderRoute({
      provider: "flowmusic",
      maxCredits: 10
    });
    expect(flow.resolvedProvider).toBe("flowmusic");
    expect(flow.estimatedCreditsPerTrack).toBe(5);

    const gemini = resolveProviderRoute({
      provider: "gemini-music",
      maxCredits: 10
    });
    expect(gemini.resolvedProvider).toBe("gemini-music");
    expect(gemini.estimatedCreditsPerTrack).toBe(0);
  });

  it("defaults auto to free gemini-music (0 credits) for draft tier and rejects draft+wav", () => {
    const draft = resolveProviderRoute({
      provider: "auto",
      maxCredits: 10
    });
    expect(draft.resolvedProvider).toBe("gemini-music");
    expect(draft.tier).toBe("draft");
    expect(draft.estimatedCreditsPerTrack).toBe(0);

    expect(() =>
      resolveProviderRoute({
        provider: "auto",
        tier: "draft",
        format: "wav",
        maxCredits: 10
      })
    ).toThrow(/WAV/i);
  });

  it("routes auto+studio to flowmusic when budget allows and falls back to gemini-music when over budget", () => {
    const studioOk = resolveProviderRoute({
      provider: "auto",
      tier: "studio",
      maxCredits: 10
    });
    expect(studioOk.resolvedProvider).toBe("flowmusic");
    expect(studioOk.estimatedCreditsPerTrack).toBe(5);

    const studioFallback = resolveProviderRoute({
      provider: "auto",
      tier: "studio",
      variants: 3,
      maxCredits: 10
    });
    expect(studioFallback.resolvedProvider).toBe("gemini-music");
    expect(studioFallback.estimatedCreditsPerTrack).toBe(0);

    // WAV 需求不可偷偷降级，保留 flowmusic 交由 BudgetGuard 给出明确超限报错
    const wavOverBudget = resolveProviderRoute({
      provider: "auto",
      format: "wav",
      maxCredits: 2
    });
    expect(wavOverBudget.resolvedProvider).toBe("flowmusic");
    expect(wavOverBudget.estimatedCreditsPerTrack).toBe(5);
  });
});

describe("Cue Sheet planning & stitching (M3)", () => {
  it("builds acrossfade, concat, and loudnorm ffmpeg arguments safely", () => {
    const crossfadeArgs = buildStitchAudioArgs({
      segmentPaths: ["a.wav", "b.wav", "c.wav"],
      outputPath: "out.mp3",
      crossfadeSeconds: 1.5,
      targetLufs: -20
    });
    const fcIndex = crossfadeArgs.indexOf("-filter_complex");
    expect(fcIndex).toBeGreaterThan(-1);
    const filter = crossfadeArgs[fcIndex + 1] ?? "";
    expect(filter).toContain("acrossfade=d=1.5:c1=tri:c2=tri");
    expect(filter).toContain("loudnorm=I=-20:TP=-1.5:LRA=11");
    expect(crossfadeArgs).toContain("-ar");
    expect(crossfadeArgs).toContain("48000");

    const concatArgs = buildStitchAudioArgs({
      segmentPaths: ["a.wav", "b.wav"],
      outputPath: "out.wav",
      crossfadeSeconds: 0
    });
    const concatFilter = concatArgs[concatArgs.indexOf("-filter_complex") + 1] ?? "";
    expect(concatFilter).toContain("concat=n=2:v=0:a=1");
  });

  const ffmpegBin = detectFfmpegPath();

  it.skipIf(!ffmpegBin)("plans cue sheet with zero-credit library reuse and blocks over-budget totals up front", () => {
    const dir = createTempDir();
    const libraryPath = path.join(dir, "library.json");
    const reusablePath = path.join(dir, "cached-piano.wav");
    fs.writeFileSync(reusablePath, Buffer.from("fake-wav"));

    upsertLibraryTrack(libraryPath, {
      trackId: "cached-1",
      provider: "gemini-music",
      title: "Warm Piano Vlog",
      localPath: reusablePath,
      prompt: "warm relaxing piano vlog background music",
      bgmPreset: "vlog",
      instrumental: true
    });

    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });
    const plan = planCueSheet({
      request: {
        segments: [
          {
            id: "intro",
            prompt: "warm piano vlog",
            durationSeconds: 4,
            bgmPreset: "vlog"
          },
          {
            id: "climax",
            prompt: "epic orchestral trailer",
            durationSeconds: 6,
            provider: "flowmusic"
          }
        ],
        outputPath: path.join(dir, "score.mp3"),
        crossfadeSeconds: 3
      },
      budget,
      libraryPath,
      operationLabel: "test:score"
    });

    expect(plan.reusedSegments).toBe(1);
    expect(plan.generatedSegments).toBe(1);
    expect(plan.totalEstimatedCredits).toBe(5);
    expect(plan.segments[0]?.source).toBe("library_reuse");
    expect(plan.segments[1]?.source).toBe("generate");
    // 最短段为 4s，3s crossfade 自动钳制为 4 * 0.4 = 1.6s
    expect(plan.crossfadeSeconds).toBe(1.6);

    // 总预算超限时（3 * 5 = 15 > 10）零扣费拦截
    expect(() =>
      planCueSheet({
        request: {
          segments: [
            { prompt: "cue 1", durationSeconds: 5, provider: "flowmusic" },
            { prompt: "cue 2", durationSeconds: 5, provider: "flowmusic" },
            { prompt: "cue 3", durationSeconds: 5, provider: "flowmusic" }
          ],
          outputPath: path.join(dir, "over.mp3"),
          reuseLocal: false
        },
        budget,
        operationLabel: "test:score-over"
      })
    ).toThrow(/exceed FLOW_MUSIC_MAX_CREDITS/i);
  });

  it.skipIf(!ffmpegBin)("stitches local and generated cue segments with real ffmpeg acrossfade without modifying source files", async () => {
    const dir = createTempDir();
    const ledgerPath = path.join(dir, "jobs.jsonl");
    const libraryPath = path.join(dir, "library.json");
    const seg1Source = path.join(dir, "source-seg1.wav");
    const seg2Template = path.join(dir, "source-seg2.wav");

    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", seg1Source],
      { timeout: 15_000 }
    );
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=660:duration=4", seg2Template],
      { timeout: 15_000 }
    );
    const originalSeg1Size = fs.statSync(seg1Source).size;

    const outputPath = path.join(dir, "final-score.wav");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });

    const result = await executeCueSheetScore({
      request: {
        segments: [
          {
            id: "opening",
            title: "Opening",
            audioPath: seg1Source,
            durationSeconds: 3
          },
          {
            id: "ending",
            title: "Ending",
            prompt: "ethereal synth finale",
            durationSeconds: 3,
            provider: "gemini-music",
            reuseLocal: false
          }
        ],
        outputPath,
        crossfadeSeconds: 1,
        targetLufs: -20
      },
      ledgerPath,
      libraryPath,
      budget,
      operationLabel: "test:score-e2e",
      executeGenerate: async (_provider, req) => {
        fs.copyFileSync(seg2Template, req.outputPath!);
        return {
          provider: "gemini-music",
          tracks: [
            {
              trackId: "gemini-seg2",
              provider: "gemini-music",
              title: req.title,
              localPath: req.outputPath,
              durationSeconds: 4,
              instrumental: true
            }
          ],
          creditsUsed: 0
        };
      }
    });

    expect(fs.existsSync(outputPath)).toBe(true);
    expect(result.reusedSegments).toBe(1);
    expect(result.generatedSegments).toBe(1);
    expect(result.totalCreditsUsed).toBe(0);
    expect(result.gflowAudio.audioPath).toBe(path.resolve(outputPath));
    // 原素材文件必须未被篡改
    expect(fs.statSync(seg1Source).size).toBe(originalSeg1Size);

    const probedDuration = await probeAudioDurationSeconds(outputPath, ffmpegBin!);
    expect(probedDuration).toBeDefined();
    // 3s + 3s 总时长（含首段 +1s crossfade 余量，交叉淡化后应约为 6s）
    expect(probedDuration!).toBeGreaterThan(5.5);
    expect(probedDuration!).toBeLessThan(6.6);
  });
});
