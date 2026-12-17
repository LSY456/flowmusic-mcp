import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildFfmpegFitArgs,
  detectFfmpegPath,
  fitAudioDurationWithFfmpeg,
  probeAudioDurationSeconds
} from "../src/core/media.js";
import {
  buildMixVideoArgs,
  mixAudioWithVideo,
  probeVideoMetadata,
  validateVideoOutputPath
} from "../src/core/video.js";

/** 生成最小合法 PCM WAV（16-bit mono 8000Hz） */
function createWavBuffer(durationSeconds: number): Buffer {
  const sampleRate = 8000;
  const dataSize = sampleRate * 2 * durationSeconds;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe("M1 video output validation and ffmpeg filter builders", () => {
  it("validates video output extensions and enforces allowedOutputDir sandbox", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-vid-sandbox-"));
    const inside = path.join(tmpDir, "final.mp4");
    expect(validateVideoOutputPath(inside, tmpDir)).toBe(path.resolve(inside));

    expect(() => validateVideoOutputPath(path.join(tmpDir, "bad.exe"), tmpDir)).toThrow(/supported video extension/);
    expect(() => validateVideoOutputPath(path.join(tmpDir, "..", "escape.mp4"), tmpDir)).toThrow(
      /outside FLOW_MUSIC_ALLOWED_OUTPUT_DIR/
    );
  });

  it("builds ffmpeg filter_complex args for seamlessLoop and loopInput", () => {
    const seamlessArgs = buildFfmpegFitArgs({
      inputPath: "/tmp/in.mp3",
      outputPath: "/tmp/out.mp3",
      targetSeconds: 8,
      seamlessLoop: true,
      targetLufs: -16
    });
    expect(seamlessArgs).toContain("-filter_complex");
    expect(seamlessArgs.join(" ")).toContain("atrim=start=8:end=9.5");
    expect(seamlessArgs.join(" ")).toContain("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(seamlessArgs).toContain("48000");

    const loopArgs = buildFfmpegFitArgs({
      inputPath: "/tmp/short.mp3",
      outputPath: "/tmp/long.mp3",
      targetSeconds: 20,
      fadeOutSeconds: 1.5,
      loopInput: true
    });
    expect(loopArgs).toContain("-stream_loop");
    expect(loopArgs).toContain("-1");
  });

  it("builds mix args for replace_bgm, voiceover_duck, and clip_duck modes", () => {
    const replace = buildMixVideoArgs({
      videoPath: "/tmp/v.mp4",
      bgmPath: "/tmp/b.mp3",
      outputPath: "/tmp/o.mp4",
      videoHasAudio: true,
      replaceAudio: true,
      duck: true,
      bgmVolume: 1,
      clipVolume: 1,
      voiceoverVolume: 1
    });
    expect(replace.mode).toBe("replace_bgm");
    expect(replace.args).toContain("-c:v");
    expect(replace.args).toContain("copy");

    const voDuck = buildMixVideoArgs({
      videoPath: "/tmp/v.mp4",
      bgmPath: "/tmp/b.mp3",
      voiceoverPath: "/tmp/vo.wav",
      outputPath: "/tmp/o.mp4",
      videoHasAudio: false,
      replaceAudio: false,
      duck: true,
      bgmVolume: 0.35,
      clipVolume: 1,
      voiceoverVolume: 1
    });
    expect(voDuck.mode).toBe("voiceover_duck");
    expect(voDuck.args.join(" ")).toContain("sidechaincompress");

    const clipDuck = buildMixVideoArgs({
      videoPath: "/tmp/v.mp4",
      bgmPath: "/tmp/b.mp3",
      outputPath: "/tmp/o.mp4",
      videoHasAudio: true,
      replaceAudio: false,
      duck: true,
      bgmVolume: 0.35,
      clipVolume: 1,
      voiceoverVolume: 1
    });
    expect(clipDuck.mode).toBe("clip_duck");
    expect(clipDuck.args.join(" ")).toContain("sidechaincompress");
  });
});

describe("M1 real ffmpeg/ffprobe integration (when local ffmpeg is installed)", () => {
  it("runs seamlessLoop, loopCrossfade, video probing, and video+BGM/voiceover mix end-to-end", async () => {
    const ffmpegBin = detectFfmpegPath();
    if (!ffmpegBin) {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-m1-e2e-"));
    try {
      // 1) 无缝循环 seamlessLoop: 6s WAV -> 精确 4s 无缝循环
      const seamlessWav = path.join(tmpDir, "seamless.wav");
      fs.writeFileSync(seamlessWav, createWavBuffer(6));
      const seamlessRes = await fitAudioDurationWithFfmpeg({
        audioPath: seamlessWav,
        targetSeconds: 4,
        seamlessLoop: true,
        ffmpegPath: ffmpegBin
      });
      expect(seamlessRes.fittedDurationSeconds).toBe(4);
      expect(await probeAudioDurationSeconds(seamlessWav, ffmpegBin)).toBe(4);

      // 2) 短曲循环延展 loopCrossfade: 2s 短 WAV -> 延展至精确 5s
      const shortWav = path.join(tmpDir, "short.wav");
      fs.writeFileSync(shortWav, createWavBuffer(2));
      const extendedRes = await fitAudioDurationWithFfmpeg({
        audioPath: shortWav,
        targetSeconds: 5,
        loopCrossfade: true,
        ffmpegPath: ffmpegBin
      });
      expect(extendedRes.fittedDurationSeconds).toBe(5);
      expect(await probeAudioDurationSeconds(shortWav, ffmpegBin)).toBe(5);

      // 3) 生成 4s 演示 MP4（含视频+原音轨），验证 probeVideoMetadata
      const videoPath = path.join(tmpDir, "clip.mp4");
      execFileSync(
        ffmpegBin,
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=4:size=320x180:rate=24",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=4",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          videoPath
        ],
        { timeout: 30_000, windowsHide: true }
      );

      const meta = await probeVideoMetadata(videoPath, ffmpegBin);
      expect(meta.hasAudio).toBe(true);
      expect(meta.width).toBe(320);
      expect(meta.height).toBe(180);
      expect(meta.durationSeconds).toBeCloseTo(4, 0);

      // 4) 纯替换原声混音 (replace_bgm)
      const replacedOut = path.join(tmpDir, "replaced.mp4");
      const replaceResult = await mixAudioWithVideo({
        videoPath,
        bgmPath: seamlessWav,
        outputPath: replacedOut,
        replaceAudio: true,
        ffmpegPath: ffmpegBin
      });
      expect(replaceResult.mode).toBe("replace_bgm");
      expect(replaceResult.bytesWritten).toBeGreaterThan(1000);
      expect((await probeVideoMetadata(replacedOut, ffmpegBin)).hasAudio).toBe(true);

      // 5) 旁白自动闪避混音 (voiceover_duck)
      const voWav = path.join(tmpDir, "vo.wav");
      fs.writeFileSync(voWav, createWavBuffer(4));
      const duckedOut = path.join(tmpDir, "vo-ducked.mp4");
      const voResult = await mixAudioWithVideo({
        videoPath,
        bgmPath: seamlessWav,
        voiceoverPath: voWav,
        outputPath: duckedOut,
        duck: true,
        ffmpegPath: ffmpegBin
      });
      expect(voResult.mode).toBe("voiceover_duck");
      expect(voResult.bytesWritten).toBeGreaterThan(1000);

      // 6) 原视频音轨 + BGM 自动闪避混音 (clip_duck)
      const clipDuckedOut = path.join(tmpDir, "clip-ducked.mp4");
      const clipResult = await mixAudioWithVideo({
        videoPath,
        bgmPath: seamlessWav,
        outputPath: clipDuckedOut,
        replaceAudio: false,
        duck: true,
        ffmpegPath: ffmpegBin
      });
      expect(clipResult.mode).toBe("clip_duck");
      expect(clipResult.bytesWritten).toBeGreaterThan(1000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
