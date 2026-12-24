import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BudgetGuard } from "../src/core/budget.js";
import { loadGflowManifestForScore, parseGflowMovieToml } from "../src/core/gflow-manifest.js";
import { upsertLibraryTrack } from "../src/core/library.js";
import { detectFfmpegPath } from "../src/core/media.js";
import {
  collapseSegmentsToSingleArc,
  MAX_SINGLE_ARC_PROMPT_CHARS,
  planCueSheet
} from "../src/core/score.js";

describe("v1.5: gflow movie.toml manifest loader & --single-arc unified scoring", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v15-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses gflow movie.toml top-level keys, multiline prompts, inline comments, and ignores non-scene tables", () => {
    const toml = `
# Celestial PV Manifest
title = "Celestial Observatory #1" # inline comment
output_dir = "./clips"

[defaults]
model = "veo_3_1_lite"

[[characters]]
name = "Astronomer"

[[scenes]]
id = "act1"
title = "Dusk Opening"
prompt = """
Twilight sky over a glass observatory dome,
soft golden stars emerging
"""
video_path = "scene1.mp4"

[[scenes]]
id = "act2"
title = "Aurora Climax"
music_prompt = "soaring orchestral strings and harp"
prompt = "Green and violet aurora dancing overhead"
`;

    const parsed = parseGflowMovieToml(toml, "/tmp/movie.toml");
    expect(parsed.title).toBe("Celestial Observatory #1");
    expect(parsed.outputDir).toBe("./clips");
    expect(parsed.scenes).toHaveLength(2);
    expect(parsed.scenes[0]?.id).toBe("act1");
    expect(parsed.scenes[0]?.prompt).toContain("glass observatory dome");
    expect(parsed.scenes[0]?.videoPath).toBe("scene1.mp4");
    expect(parsed.scenes[1]?.musicPrompt).toBe("soaring orchestral strings and harp");
  });

  it("collapses multi-act cues into one --single-arc track to save credits and keep consistent key/BPM", () => {
    const segments = [
      { id: "act1", title: "Dusk", prompt: "soft piano intro", durationSeconds: 8, instrumental: true },
      { id: "act2", title: "Aurora", prompt: "soaring strings climax", durationSeconds: 8, instrumental: true },
      { id: "act3", title: "Dawn", prompt: "peaceful harp outro", durationSeconds: 8, instrumental: true }
    ];

    const collapsed = collapseSegmentsToSingleArc(segments);
    expect(collapsed.id).toBe("single-arc");
    expect(collapsed.durationSeconds).toBe(24);
    expect(collapsed.prompt).toContain("[0s-8s Dusk] soft piano intro");
    expect(collapsed.prompt).toContain("[8s-16s Aurora] soaring strings climax");
    expect(collapsed.prompt).toContain("[16s-24s Dawn] peaceful harp outro");

    // 预算上限 10 积分：3 幕 Flow Music 独立生成需 15 积分（应拦截），而 --single-arc 仅需 5 积分（应放行）
    const ffmpegBin = detectFfmpegPath();
    if (ffmpegBin) {
      const tmpDir = makeTempDir();
      const outPath = path.join(tmpDir, "unified.wav");
      const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });

      expect(() =>
        planCueSheet({
          request: {
            segments,
            outputPath: outPath,
            provider: "flowmusic",
            reuseLocal: false
          },
          budget,
          operationLabel: "test_multi_act_exceeds"
        })
      ).toThrowError(/exceed/i);

      const singleArcPlan = planCueSheet({
        request: {
          segments,
          outputPath: outPath,
          provider: "flowmusic",
          reuseLocal: false,
          singleArc: true
        },
        budget,
        operationLabel: "test_single_arc_fits"
      });

      expect(singleArcPlan.singleArc).toBe(true);
      expect(singleArcPlan.totalSegments).toBe(1);
      expect(singleArcPlan.totalEstimatedCredits).toBe(5);
      expect(singleArcPlan.crossfadeSeconds).toBe(0);
    }

    // 超过 300s 或混用 audioPath 必须在发请求前零扣费报错
    expect(() =>
      collapseSegmentsToSingleArc([
        { id: "s1", prompt: "a", durationSeconds: 200 },
        { id: "s2", prompt: "b", durationSeconds: 150 }
      ])
    ).toThrowError(/exceeds --single-arc maximum/);

    expect(() =>
      collapseSegmentsToSingleArc([
        { id: "s1", audioPath: "./existing.mp3", durationSeconds: 10 },
        { id: "s2", prompt: "b", durationSeconds: 10 }
      ])
    ).toThrowError(/cannot be combined with --single-arc/);

    // 12 幕超长描述必须触发长度截断保护并标记 promptTruncated
    const longActs = Array.from({ length: 12 }, (_, idx) => ({
      id: `act-${idx + 1}`,
      title: `Act ${idx + 1}`,
      prompt: `very detailed orchestral passage ${idx + 1} `.repeat(10),
      durationSeconds: 10
    }));
    const truncated = collapseSegmentsToSingleArc(longActs);
    expect(truncated.prompt!.length).toBeLessThanOrEqual(MAX_SINGLE_ARC_PROMPT_CHARS);
    expect(truncated.promptTruncated).toBe(true);
  });

  const ffmpegBin = detectFfmpegPath();
  it.skipIf(!ffmpegBin)("loads rendered scene clips from gflow movie.toml + state.json and rejects missing clips with charged='no'", async () => {
    const tmpDir = makeTempDir();
    const clip1 = path.join(tmpDir, "act1.mp4");
    const clip2 = path.join(tmpDir, "act2.mp4");

    // 生成两段 2 秒最小测试视频
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=160x90:d=2", "-r", "12", clip1],
      { timeout: 15_000, windowsHide: true }
    );
    execFileSync(
      ffmpegBin!,
      ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:d=2", "-r", "12", clip2],
      { timeout: 15_000, windowsHide: true }
    );

    const manifestPath = path.join(tmpDir, "movie.toml");
    fs.writeFileSync(
      manifestPath,
      [
        'title = "Two Act Test"',
        "[[scenes]]",
        'id = "act1"',
        'prompt = "quiet twilight stars"',
        "[[scenes]]",
        'id = "act2"',
        'prompt = "bright aurora sky"'
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "state.json"),
      JSON.stringify({
        scenes: [
          { id: "act1", video_path: "act1.mp4" },
          { id: "act2", video_path: "act2.mp4" }
        ]
      }),
      "utf8"
    );

    const loaded = await loadGflowManifestForScore({
      manifestPath,
      bgmPreset: "cinematic",
      instrumental: true
    });
    expect(loaded.clipPaths).toEqual([clip1, clip2]);
    expect(loaded.segments).toHaveLength(2);
    expect(loaded.segments[0]?.durationSeconds).toBeCloseTo(2, 0);
    expect(loaded.segments[0]?.prompt).toContain("quiet twilight stars");

    // 删掉第 2 个视频后应零扣费拦截并提示运行 gflow movie run
    fs.unlinkSync(clip2);
    await expect(loadGflowManifestForScore({ manifestPath })).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      charged: "no",
      next_action: expect.stringMatching(/gflow movie run/)
    });

    // 校验词边界匹配：仅存在 act10.mp4 和成品 final_pv.mp4 时，act1 绝不能误命中它们
    const dir2 = makeTempDir();
    const act10 = path.join(dir2, "act10.mp4");
    const finalPv = path.join(dir2, "final_pv.mp4");
    fs.copyFileSync(clip1, act10);
    fs.copyFileSync(clip1, finalPv);
    const m2 = path.join(dir2, "movie.toml");
    fs.writeFileSync(
      m2,
      ['[[scenes]]', 'id = "act1"', 'prompt = "opening"', '[[scenes]]', 'id = "act10"', 'prompt = "ending"'].join("\n"),
      "utf8"
    );
    await expect(loadGflowManifestForScore({ manifestPath: m2 })).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      charged: "no",
      message: expect.stringContaining("act1")
    });
  }, 30_000);

  it("respects top-level reuseLocal=false (--no-reuse-local) when singleArc is enabled (v2.1.2)", () => {
    const tmpDir = makeTempDir();
    const libraryPath = path.join(tmpDir, "library.json");
    const existingAudio = path.join(tmpDir, "cached-ambient.wav");
    fs.writeFileSync(existingAudio, Buffer.from("RIFF0000WAVE"));
    upsertLibraryTrack(libraryPath, {
      trackId: "cached-lunar-1",
      provider: "flowmusic",
      title: "Lunar Ambient Harp",
      localPath: existingAudio,
      prompt: "delicate music box solo harp nocturnal cosmic lullaby ambient",
      bgmPreset: "ambient",
      instrumental: true
    });

    const segments = [
      { id: "act1", prompt: "delicate music box solo harp nocturnal cosmic lullaby", durationSeconds: 8, bgmPreset: "ambient" as const },
      { id: "act2", prompt: "serene moonlit ambient resolution", durationSeconds: 8, bgmPreset: "ambient" as const }
    ];

    const collapsed = collapseSegmentsToSingleArc(segments);
    expect(collapsed.reuseLocal).toBeUndefined();

    // CI Runner 未安装 ffmpeg 时跳过依赖 assertFfmpegAvailable 的 planCueSheet 断言
    if (detectFfmpegPath()) {
      const planNoReuse = planCueSheet({
        request: {
          segments,
          outputPath: path.join(tmpDir, "fresh.wav"),
          provider: "flowmusic",
          singleArc: true,
          reuseLocal: false,
          dryRun: true
        },
        budget: new BudgetGuard({ noSpend: false, maxCredits: 10 }),
        libraryPath,
        operationLabel: "test:single-arc-no-reuse"
      });
      expect(planNoReuse.reusedSegments).toBe(0);
      expect(planNoReuse.generatedSegments).toBe(1);
      expect(planNoReuse.segments[0]?.source).toBe("generate");
      expect(planNoReuse.totalEstimatedCredits).toBe(5);
    }
  });
});
