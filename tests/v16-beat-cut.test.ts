import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBeatCut, MAX_BEAT_CUT_SEGMENTS, planBeatCutSegments } from "../src/core/beat-cut.js";
import { detectFfmpegPath } from "../src/core/media.js";
import { selectToolsForMode } from "../src/mcp/tools.js";

describe("v1.6: beat-synced auto-cut PV editor (flowmusic beat-cut / flowmusic_beat_cut)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v16-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plans non-overlapping cuts snapped to beats/downbeats, shifts repeated clip offsets, and registers flowmusic_beat_cut in --no-spend", () => {
    const beats = [
      { timeSeconds: 0.5, strength: 0.8, isDownbeat: true },
      { timeSeconds: 1.0, strength: 0.6, isDownbeat: false },
      { timeSeconds: 1.6, strength: 0.9, isDownbeat: false },
      { timeSeconds: 2.5, strength: 0.95, isDownbeat: true },
      { timeSeconds: 3.4, strength: 0.7, isDownbeat: false },
      { timeSeconds: 4.5, strength: 0.9, isDownbeat: true }
    ];
    const clips = [
      { videoPath: "/tmp/a.mp4", durationSeconds: 8 },
      { videoPath: "/tmp/b.mp4", durationSeconds: 8 }
    ];

    const allBeatsPlan = planBeatCutSegments({
      beats,
      totalDurationSeconds: 6,
      clips,
      minCutIntervalSeconds: 1.5
    });
    expect(allBeatsPlan.length).toBeGreaterThanOrEqual(3);
    expect(allBeatsPlan[0]?.startSeconds).toBe(0);
    expect(allBeatsPlan[0]?.endSeconds).toBe(1.6);
    expect(allBeatsPlan[allBeatsPlan.length - 1]?.endSeconds).toBe(6);

    // 验证同一镜头被轮询再次使用时，sourceOffsetSeconds 会向后偏移避免重复开头画面
    const thirdCut = allBeatsPlan[2];
    expect(thirdCut?.clipPath).toBe("/tmp/a.mp4");
    expect(thirdCut?.sourceOffsetSeconds).toBeGreaterThan(0);

    const downbeatPlan = planBeatCutSegments({
      beats,
      totalDurationSeconds: 6,
      clips,
      minCutIntervalSeconds: 1.5,
      downbeatsOnly: true
    });
    expect(downbeatPlan.map((c) => c.endSeconds)).toEqual([2.5, 4.5, 6]);

    // flowmusic_beat_cut 零积分，--no-spend 模式下仍应注册
    const noSpendNames = selectToolsForMode(true).map((t) => t.name);
    expect(noSpendNames).toContain("flowmusic_beat_cut");

    // 极长音频 + 极小切点间隔（600s / 0.3s ≈ 2000 拍）必须被压在 MAX_BEAT_CUT_SEGMENTS 以内
    const denseBeats = Array.from({ length: 1990 }, (_, i) => ({
      timeSeconds: Math.round((i + 1) * 0.3 * 1000) / 1000,
      strength: 0.9,
      isDownbeat: i % 4 === 0
    }));
    const cappedPlan = planBeatCutSegments({
      beats: denseBeats,
      totalDurationSeconds: 600,
      clips,
      minCutIntervalSeconds: 0.3
    });
    expect(cappedPlan.length).toBeLessThanOrEqual(MAX_BEAT_CUT_SEGMENTS);
    expect(cappedPlan[cappedPlan.length - 1]?.endSeconds).toBe(600);
  });

  const ffmpegBin = detectFfmpegPath();
  it.skipIf(!ffmpegBin)("renders a real beat-synced MP4 video from two local clips and a pulsed WAV", async () => {
    const tmpDir = makeTempDir();
    const clip1 = path.join(tmpDir, "c1.mp4");
    const clip2 = path.join(tmpDir, "c2.mp4");
    const bgmWav = path.join(tmpDir, "pulse.wav");
    const outMp4 = path.join(tmpDir, "beat-cut-pv.mp4");

    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=160x90:d=3", "-r", "12", clip1],
      { timeout: 15_000, windowsHide: true }
    );
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:d=3", "-r", "12", clip2],
      { timeout: 15_000, windowsHide: true }
    );
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-ar", "48000", bgmWav],
      { timeout: 15_000, windowsHide: true }
    );

    const res = await executeBeatCut({
      clipPaths: [clip1, clip2],
      bgmPath: bgmWav,
      outputPath: outMp4,
      minCutIntervalSeconds: 1.5,
      maxDurationSeconds: 4,
      targetLufs: -16,
      ffmpegPath: ffmpegBin!
    });

    expect(fs.existsSync(outMp4)).toBe(true);
    expect(res.bytesWritten).toBeGreaterThan(1000);
    expect(res.cutCount).toBeGreaterThanOrEqual(2);
    expect(res.durationSeconds).toBeCloseTo(4, 0);
  }, 30_000);
});
