import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectAudioBeats, detectBeatsFromPcm16 } from "../src/core/beats.js";
import { BudgetGuard } from "../src/core/budget.js";
import { detectFfmpegPath } from "../src/core/media.js";
import { buildCueSegmentsFromClips, executeCueSheetScore } from "../src/core/score.js";
import { probeVideoMetadata } from "../src/core/video.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v12-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 合成精确 120 BPM（每 0.5 秒一次短促敲击）的 16-bit PCM 信号用于离线验证节拍检测算法。
 */
function buildSynthetic120BpmPcm(durationSeconds: number, sampleRate = 22_050): Buffer {
  const totalSamples = Math.floor(durationSeconds * sampleRate);
  const buf = Buffer.alloc(totalSamples * 2);
  const beatInterval = 0.5;
  const hitDuration = 0.04;

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const phase = t % beatInterval;
    let amp = 0;
    if (t >= 0.25 && phase < hitDuration) {
      const env = 1 - phase / hitDuration;
      amp = Math.sin(2 * Math.PI * 180 * t) * env * 0.9;
    }
    buf.writeInt16LE(Math.round(amp * 32767), i * 2);
  }
  return buf;
}

describe("Zero-dependency beat detection & multi-clip PV auto-scoring (v1.2)", () => {
  it("detects 120 BPM beat markers accurately from synthetic PCM16 buffer", () => {
    const pcm = buildSynthetic120BpmPcm(4.0);
    const analysis = detectBeatsFromPcm16(pcm, { sampleRate: 22_050 });

    expect(analysis.durationSeconds).toBeCloseTo(4.0, 1);
    expect(analysis.beats.length).toBeGreaterThanOrEqual(6);
    expect(analysis.estimatedBpm).not.toBeNull();
    expect(analysis.estimatedBpm!).toBeGreaterThanOrEqual(112);
    expect(analysis.estimatedBpm!).toBeLessThanOrEqual(128);
    expect(analysis.beats[0]?.isDownbeat).toBe(true);
  });

  const ffmpegBin = detectFfmpegPath();

  it.skipIf(!ffmpegBin)("decodes real audio via ffmpeg and writes beats.json atomically", async () => {
    const dir = createTempDir();
    const rawPcmPath = path.join(dir, "pulse.pcm");
    const wavPath = path.join(dir, "pulse.wav");
    const outJsonPath = path.join(dir, "beats.json");

    fs.writeFileSync(rawPcmPath, buildSynthetic120BpmPcm(3.5));
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "s16le", "-ar", "22050", "-ac", "1", "-i", rawPcmPath, wavPath],
      { timeout: 15_000 }
    );

    const result = await detectAudioBeats({
      audioPath: wavPath,
      outputJsonPath: outJsonPath,
      ffmpegPath: ffmpegBin!
    });

    expect(result.beatCount).toBeGreaterThanOrEqual(5);
    expect(result.estimatedBpm).toBeGreaterThanOrEqual(112);
    expect(result.estimatedBpm).toBeLessThanOrEqual(128);
    expect(fs.existsSync(outJsonPath)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(outJsonPath, "utf8")) as { beatCount: number };
    expect(saved.beatCount).toBe(result.beatCount);
  });

  it.skipIf(!ffmpegBin)(
    "auto-builds Cue Sheet from --clips, stitches BGM, concatenates clips, and mixes final PV video",
    async () => {
      const dir = createTempDir();
      const clip1 = path.join(dir, "scene1_intro.mp4");
      const clip2 = path.join(dir, "scene2_climax.mp4");
      const audioTemplate1 = path.join(dir, "tone1.wav");
      const audioTemplate2 = path.join(dir, "tone2.wav");

      // 故意生成不同分辨率的两段视频（320x180 与 480x270）以验证统一画布无缝拼接
      execFileSync(
        ffmpegBin!,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=navy:s=320x180:d=2",
          "-pix_fmt",
          "yuv420p",
          clip1
        ],
        { timeout: 15_000 }
      );
      execFileSync(
        ffmpegBin!,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=maroon:s=480x270:d=3",
          "-pix_fmt",
          "yuv420p",
          clip2
        ],
        { timeout: 15_000 }
      );
      execFileSync(
        ffmpegBin!,
        ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", audioTemplate1],
        { timeout: 15_000 }
      );
      execFileSync(
        ffmpegBin!,
        ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=587:duration=4", audioTemplate2],
        { timeout: 15_000 }
      );

      const segments = await buildCueSegmentsFromClips({
        clipPaths: [clip1, clip2],
        prompts: ["calm intro piano", "soaring climax strings"],
        bgmPreset: "cinematic",
        ffmpegPath: ffmpegBin!
      });
      expect(segments).toHaveLength(2);
      expect(segments[0]?.durationSeconds).toBeCloseTo(2, 0);
      expect(segments[1]?.durationSeconds).toBeCloseTo(3, 0);

      const scoreAudioOut = path.join(dir, "pv-score.mp3");
      const pvVideoOut = path.join(dir, "pv-final.mp4");
      const ledgerPath = path.join(dir, "jobs.jsonl");
      const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });

      const result = await executeCueSheetScore({
        request: {
          segments,
          clipPaths: [clip1, clip2],
          outputPath: scoreAudioOut,
          mixedVideoOutputPath: pvVideoOut,
          crossfadeSeconds: 0.8,
          provider: "gemini-music",
          reuseLocal: false
        },
        ledgerPath,
        budget,
        operationLabel: "test:pv-clips",
        ffmpegPath: ffmpegBin!,
        executeGenerate: async (_provider, req, segmentIndex) => {
          fs.copyFileSync(segmentIndex === 1 ? audioTemplate1 : audioTemplate2, req.outputPath!);
          return {
            provider: "gemini-music",
            tracks: [
              {
                trackId: `gemini-pv-${segmentIndex}`,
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

      expect(fs.existsSync(scoreAudioOut)).toBe(true);
      expect(fs.existsSync(pvVideoOut)).toBe(true);
      expect(result.mixedVideo?.outputPath).toBe(path.resolve(pvVideoOut));

      const finalMeta = await probeVideoMetadata(pvVideoOut, ffmpegBin!);
      expect(finalMeta.hasAudio).toBe(true);
      expect(finalMeta.width).toBe(320);
      expect(finalMeta.height).toBe(180);
      expect(finalMeta.durationSeconds).toBeGreaterThan(4.5);
      expect(finalMeta.durationSeconds).toBeLessThan(5.5);
    },
    30_000
  );
});
