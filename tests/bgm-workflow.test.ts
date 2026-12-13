import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDefaultEstimatedCredits } from "../src/config/env.js";
import { BudgetGuard } from "../src/core/budget.js";
import { isFlowMusicError } from "../src/core/errors.js";
import {
  buildGenerateDryRunReport,
  readLatestJobRecords,
  runTrackedGenerationBatch
} from "../src/core/ledger.js";
import {
  assertFfmpegAvailable,
  buildFfmpegFitArgs,
  buildVariantOutputPath,
  detectFfmpegPath,
  fitAudioDurationWithFfmpeg,
  probeAudioDurationSeconds,
  validateTargetLufs
} from "../src/core/media.js";
import type { GenerateMusicResult } from "../src/core/types.js";

/** 生成最小合法 PCM WAV 缓冲区（16-bit mono 8000Hz），供本机有 ffmpeg 时实测裁剪 */
function createSilentWavBuffer(durationSeconds: number): Buffer {
  const sampleRate = 8000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataSize = sampleRate * numChannels * (bitsPerSample / 8) * durationSeconds;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe("P6 BGM workflow helpers", () => {
  it("derives non-colliding variant output paths only when totalVariants > 1", () => {
    expect(buildVariantOutputPath("/tmp/bgm.mp3", 1, 1)).toBe("/tmp/bgm.mp3");
    expect(buildVariantOutputPath("/tmp/bgm.mp3", 1, 3)).toBe(path.join("/tmp", "bgm-v1.mp3"));
    expect(buildVariantOutputPath("/tmp/bgm.mp3", 2, 3)).toBe(path.join("/tmp", "bgm-v2.mp3"));
  });

  it("builds safe ffmpeg argument arrays with fade-out filter when target > fade", () => {
    const argsWithFade = buildFfmpegFitArgs({
      inputPath: "/tmp/in.mp3",
      outputPath: "/tmp/out.mp3",
      targetSeconds: 30,
      fadeOutSeconds: 1.5
    });
    expect(argsWithFade).toEqual([
      "-y",
      "-v",
      "error",
      "-i",
      "/tmp/in.mp3",
      "-t",
      "30",
      "-af",
      "afade=t=out:st=28.5:d=1.5",
      "/tmp/out.mp3"
    ]);

    const argsNoFade = buildFfmpegFitArgs({
      inputPath: "/tmp/in.mp3",
      outputPath: "/tmp/out.mp3",
      targetSeconds: 2,
      fadeOutSeconds: 0
    });
    expect(argsNoFade).not.toContain("-af");

    // 同时指定 targetLufs 和裁剪淡出时合并为单一 -af 滤镜链（一次转码）
    const argsCombined = buildFfmpegFitArgs({
      inputPath: "/tmp/in.mp3",
      outputPath: "/tmp/out.mp3",
      targetSeconds: 30,
      fadeOutSeconds: 1.5,
      targetLufs: -20
    });
    expect(argsCombined).toContain("loudnorm=I=-20:TP=-1.5:LRA=11,afade=t=out:st=28.5:d=1.5");

    // 仅响度规范化时不加 -t
    const argsLufsOnly = buildFfmpegFitArgs({
      inputPath: "/tmp/in.mp3",
      outputPath: "/tmp/out.mp3",
      targetLufs: -22
    });
    expect(argsLufsOnly).not.toContain("-t");
    expect(argsLufsOnly).toContain("loudnorm=I=-22:TP=-1.5:LRA=11");
    expect(argsLufsOnly).toContain("-ar");
    expect(argsLufsOnly).toContain("48000");

    expect(() => validateTargetLufs(-2)).toThrow(/between -40 and -5/);
    expect(() => validateTargetLufs(-50)).toThrow(/between -40 and -5/);
  });

  it("throws INVALID_CONFIG with charged=no when ffmpeg binary is missing", () => {
    try {
      assertFfmpegAvailable("definitely-nonexistent-ffmpeg-binary-xyz");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(isFlowMusicError(err)).toBe(true);
      if (isFlowMusicError(err)) {
        expect(err.code).toBe("INVALID_CONFIG");
        expect(err.charged).toBe("no");
        expect(err.next_action).toContain("FLOW_MUSIC_FFMPEG_PATH");
      }
    }
  });

  it("trims a real WAV file atomically when local ffmpeg is installed and preserves shorter tracks", async () => {
    const ffmpegBin = detectFfmpegPath();
    if (!ffmpegBin) {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-fit-"));
    const wavPath = path.join(tmpDir, "sample.wav");
    const original = createSilentWavBuffer(4);
    fs.writeFileSync(wavPath, original);

    // 1) 纯裁剪（不传 sourceDurationSeconds，由 ffprobe 自动探测原时长与裁剪后时长）
    const trimmedOnly = await fitAudioDurationWithFfmpeg({
      audioPath: wavPath,
      targetSeconds: 2,
      ffmpegPath: ffmpegBin
    });
    expect(trimmedOnly.targetSeconds).toBe(2);
    expect(trimmedOnly.fittedDurationSeconds).toBe(2);
    expect(await probeAudioDurationSeconds(wavPath, ffmpegBin)).toBe(2);
    expect(trimmedOnly.bytesWritten).toBeGreaterThan(44);
    expect(trimmedOnly.bytesWritten).toBeLessThan(original.length);

    // 2) 响度规范化（-20 LUFS，验证锁定 48kHz 不膨胀到 192kHz 且时长保持 2s）
    const normalized = await fitAudioDurationWithFfmpeg({
      audioPath: wavPath,
      targetLufs: -20,
      ffmpegPath: ffmpegBin
    });
    expect(normalized.targetLufs).toBe(-20);
    expect(normalized.fittedDurationSeconds).toBe(2);
    expect(normalized.bytesWritten).toBeGreaterThan(44);
    expect(normalized.bytesWritten).toBeLessThan(250_000);

    // 当已知原曲已不长于目标时长时，不应强行改写时长为更长的 targetSeconds
    const shortRes = await fitAudioDurationWithFfmpeg({
      audioPath: wavPath,
      targetSeconds: 10,
      sourceDurationSeconds: 2,
      ffmpegPath: ffmpegBin
    });
    expect(shortRes.fittedDurationSeconds).toBe(2);
    expect(shortRes.fadeOutSeconds).toBe(0);

    // 损坏文件导致 ffmpeg 失败时，原文件必须完整保留
    const corruptPath = path.join(tmpDir, "corrupt.mp3");
    const corruptContent = Buffer.from("not-a-valid-audio-stream");
    fs.writeFileSync(corruptPath, corruptContent);
    await expect(
      fitAudioDurationWithFfmpeg({
        audioPath: corruptPath,
        targetSeconds: 2,
        ffmpegPath: ffmpegBin
      })
    ).rejects.toMatchObject({ code: "TASK_FAILED", charged: "no" });
    expect(fs.readFileSync(corruptPath).equals(corruptContent)).toBe(true);
  });
});

describe("P6 dry-run & multi-variant batch generation", () => {
  it("builds a zero-cost dry-run preview and enforces total budget & preconditions", () => {
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });

    const preview = buildGenerateDryRunReport({
      budget,
      request: {
        provider: "flowmusic",
        prompt: "warm sunset guitars",
        bgmPreset: "vlog",
        durationSeconds: 30,
        variants: 2,
        outputPath: "./bgm.mp3"
      },
      estimatedCredits: 5,
      operationLabel: "cli_generate:flowmusic"
    });

    expect(preview.dryRun).toBe(true);
    expect(preview.variants).toBe(2);
    expect(preview.totalEstimatedCredits).toBe(10);
    expect(preview.instrumental).toBe(true);
    expect(preview.preparedPrompt).toContain("daily vlog background music");

    // 总预算超限（3 * 5 = 15 > 10）必须在预检拦截
    expect(() =>
      buildGenerateDryRunReport({
        budget,
        request: {
          provider: "flowmusic",
          prompt: "warm sunset guitars",
          variants: 3
        },
        estimatedCredits: 5,
        operationLabel: "cli_generate:flowmusic"
      })
    ).toThrow(/exceed FLOW_MUSIC_MAX_CREDITS/);

    // 启用 fitDuration 但缺少 durationSeconds 时必须拦截
    expect(() =>
      buildGenerateDryRunReport({
        budget,
        request: {
          provider: "gemini-music",
          prompt: "calm piano",
          fitDuration: true,
          outputPath: "./bgm.mp3"
        },
        estimatedCredits: 0,
        operationLabel: "cli_generate:gemini-music"
      })
    ).toThrow(/--fit-duration requires a positive --duration/);
  });

  it("blocks multi-variant batch before variant 1 when total credits exceed maxCredits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-batch-budget-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });
    const executeVariant = vi.fn();

    await expect(
      runTrackedGenerationBatch({
        ledgerPath,
        budget,
        request: {
          provider: "flowmusic",
          prompt: "epic trailer",
          variants: 3
        },
        estimatedCredits: 5,
        operationLabel: "cli_generate:flowmusic",
        executeVariant
      })
    ).rejects.toMatchObject({ code: "BUDGET_LIMIT_EXCEEDED", charged: "no" });

    expect(executeVariant).not.toHaveBeenCalled();
    expect(readLatestJobRecords(ledgerPath)).toHaveLength(0);
  });

  it("runs variants strictly sequentially, derives -v1/-v2 paths, and aggregates tracks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-batch-ok-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 15 });
    const callOrder: string[] = [];

    const result = await runTrackedGenerationBatch({
      ledgerPath,
      budget,
      request: {
        provider: "flowmusic",
        prompt: "lo-fi beats",
        title: "Chill",
        variants: 2,
        outputPath: path.join(tmpDir, "chill.mp3")
      },
      estimatedCredits: 5,
      operationLabel: "cli_generate:flowmusic",
      executeVariant: async (variantReq, variantIndex): Promise<GenerateMusicResult> => {
        callOrder.push(`${variantIndex}:${variantReq.title}:${path.basename(variantReq.outputPath ?? "")}`);
        return {
          provider: "flowmusic",
          tracks: [
            {
              trackId: `track-0000000${variantIndex}`,
              provider: "flowmusic",
              title: variantReq.title,
              localPath: variantReq.outputPath,
              mimeType: "audio/mpeg"
            }
          ],
          creditsUsed: 5,
          creditsRemaining: 500 - variantIndex * 5
        };
      }
    });

    expect(callOrder).toEqual(["1:Chill (v1):chill-v1.mp3", "2:Chill (v2):chill-v2.mp3"]);
    expect(result.tracks).toHaveLength(2);
    expect(result.creditsUsed).toBe(10);
    expect(result.creditsRemaining).toBe(490);
    expect(readLatestJobRecords(ledgerPath).filter((r) => r.status === "succeeded")).toHaveLength(2);
  });

  it("preserves completedTracks and charged=yes when a later variant fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-batch-partial-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 15 });

    try {
      await runTrackedGenerationBatch({
        ledgerPath,
        budget,
        request: {
          provider: "flowmusic",
          prompt: "upbeat pop",
          variants: 2,
          outputDir: tmpDir
        },
        estimatedCredits: 5,
        operationLabel: "cli_generate:flowmusic",
        executeVariant: async (_variantReq, variantIndex): Promise<GenerateMusicResult> => {
          if (variantIndex === 1) {
            return {
              provider: "flowmusic",
              tracks: [
                {
                  trackId: "track-first-ok",
                  provider: "flowmusic",
                  localPath: path.join(tmpDir, "first.mp3")
                }
              ],
              creditsUsed: 5,
              creditsRemaining: 495
            };
          }
          throw new Error("Simulated failure on variant 2");
        }
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(isFlowMusicError(err)).toBe(true);
      if (isFlowMusicError(err)) {
        expect(err.charged).toBe("yes");
        expect(err.details?.failedVariant).toBe(2);
        const completed = err.details?.completedTracks as Array<{ trackId: string }>;
        expect(completed).toHaveLength(1);
        expect(completed[0]?.trackId).toBe("track-first-ok");
      }
    }
  });

  it("allows gemini-music multi-variant generation with 0 default credits and does not report charged=yes on failure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-gemini-batch-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10 });
    const defaultGeminiCredits = getDefaultEstimatedCredits("gemini-music");
    expect(defaultGeminiCredits).toBe(0);

    // 3 变体 * 0 积分不会触发 MAX_CREDITS=10 误拦
    const preview = buildGenerateDryRunReport({
      budget,
      request: {
        provider: "gemini-music",
        prompt: "ambient synth",
        variants: 3
      },
      estimatedCredits: defaultGeminiCredits,
      operationLabel: "cli_generate:gemini-music"
    });
    expect(preview.totalEstimatedCredits).toBe(0);

    try {
      await runTrackedGenerationBatch({
        ledgerPath,
        budget,
        request: {
          provider: "gemini-music",
          prompt: "ambient synth",
          variants: 2,
          outputDir: tmpDir
        },
        estimatedCredits: defaultGeminiCredits,
        operationLabel: "cli_generate:gemini-music",
        executeVariant: async (_variantReq, variantIndex): Promise<GenerateMusicResult> => {
          if (variantIndex === 1) {
            return {
              provider: "gemini-music",
              tracks: [{ trackId: "gemini-v1", provider: "gemini-music", localPath: path.join(tmpDir, "v1.mp3") }]
            };
          }
          throw new Error("Gemini timeout on v2");
        }
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(isFlowMusicError(err)).toBe(true);
      if (isFlowMusicError(err)) {
        expect(err.charged).toBe("no");
      }
    }
  });

  it("keeps both variant 1 and variant 2 in completedTracks when variant 2 fails during --fit-duration", async () => {
    const ffmpegBin = detectFfmpegPath();
    if (!ffmpegBin) {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-batch-fit-fail-"));
    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const budget = new BudgetGuard({ noSpend: false, maxCredits: 20 });

    try {
      await runTrackedGenerationBatch({
        ledgerPath,
        budget,
        request: {
          provider: "flowmusic",
          prompt: "cinematic strings",
          durationSeconds: 2,
          fitDuration: true,
          variants: 2,
          outputPath: path.join(tmpDir, "bgm.mp3")
        },
        estimatedCredits: 5,
        operationLabel: "cli_generate:flowmusic",
        ffmpegPath: ffmpegBin,
        executeVariant: async (variantReq, variantIndex): Promise<GenerateMusicResult> => {
          const outPath = variantReq.outputPath!;
          if (variantIndex === 1) {
            fs.writeFileSync(outPath, createSilentWavBuffer(4));
          } else {
            // 第 2 首写入无效音频内容以触发 ffmpeg 裁剪失败
            fs.writeFileSync(outPath, Buffer.from("corrupt-audio-v2"));
          }
          return {
            provider: "flowmusic",
            tracks: [
              {
                trackId: `track-v${variantIndex}`,
                provider: "flowmusic",
                localPath: outPath,
                durationSeconds: 4
              }
            ],
            creditsUsed: 5,
            creditsRemaining: 500 - variantIndex * 5
          };
        }
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(isFlowMusicError(err)).toBe(true);
      if (isFlowMusicError(err)) {
        expect(err.charged).toBe("yes");
        const completed = err.details?.completedTracks as Array<{ trackId: string }>;
        expect(completed.map((t) => t.trackId)).toEqual(["track-v1", "track-v2"]);
      }
    }
  });
});
