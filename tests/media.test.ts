import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyBgmPreset,
  buildGflowAudioHandoff,
  resolveUniqueAudioOutputPath,
  validateAudioOutputPath,
  writeAudioFileAtomic
} from "../src/core/media.js";

describe("gflow-cli media handoff & BGM presets", () => {
  it("applies BGM preset prompt suffix and defaults to instrumental unless explicitly overridden", () => {
    const withPreset = applyBgmPreset("sunset beach walk", "vlog");
    expect(withPreset.prompt).toContain("sunset beach walk");
    expect(withPreset.prompt).toContain("daily vlog background music");
    expect(withPreset.instrumental).toBe(true);

    const explicitVocals = applyBgmPreset("sunset beach walk", "vlog", false);
    expect(explicitVocals.instrumental).toBe(false);

    const rawOnly = applyBgmPreset("plain prompt");
    expect(rawOnly.prompt).toBe("plain prompt");
    expect(rawOnly.instrumental).toBe(false);
  });

  it("avoids overwriting existing files when generating output paths in outputDir", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-media-"));
    try {
      const first = resolveUniqueAudioOutputPath({
        outputDir: tmpDir,
        title: "Vlog BGM",
        trackId: "bb1564ad-ed2a-4fd6-a04a-1785876a3dbc",
        format: "mp3"
      });
      expect(first).toBe(path.join(tmpDir, "Vlog BGM-bb1564ad.mp3"));

      fs.writeFileSync(first!, "existing-audio");
      const second = resolveUniqueAudioOutputPath({
        outputDir: tmpDir,
        title: "Vlog BGM",
        trackId: "bb1564ad-ed2a-4fd6-a04a-1785876a3dbc",
        format: "mp3"
      });
      expect(second).toBe(path.join(tmpDir, "Vlog BGM-bb1564ad-2.mp3"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds normalized gflowAudio handoff payload", () => {
    const handoff = buildGflowAudioHandoff({
      audioPath: "./bgm.mp3",
      trackId: "bb1564ad-ed2a-4fd6-a04a-1785876a3dbc",
      title: "Vlog Sunset BGM",
      format: "mp3",
      durationSeconds: 30,
      instrumental: true,
      provider: "flowmusic"
    });

    expect(path.isAbsolute(handoff.audioPath)).toBe(true);
    expect(handoff.mimeType).toBe("audio/mpeg");
    expect(handoff.durationSeconds).toBe(30);
    expect(handoff.instrumental).toBe(true);
  });

  it("rejects non-audio output extensions and paths escaping FLOW_MUSIC_ALLOWED_OUTPUT_DIR", () => {
    expect(() => validateAudioOutputPath("./package.json")).toThrowError(/supported audio extension/);
    expect(() => validateAudioOutputPath("./script.js")).toThrowError(/supported audio extension/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-sandbox-"));
    try {
      const inside = validateAudioOutputPath(path.join(tmpDir, "ok.mp3"), tmpDir);
      expect(inside).toBe(path.join(tmpDir, "ok.mp3"));

      expect(() =>
        validateAudioOutputPath(path.join(tmpDir, "..", "escaped.mp3"), tmpDir)
      ).toThrowError(/outside FLOW_MUSIC_ALLOWED_OUTPUT_DIR/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes audio atomically without leaving temporary files behind", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-atomic-"));
    const target = path.join(tmpDir, "track.mp3");
    try {
      const data = Buffer.from("ID3-atomic-write-test");
      writeAudioFileAtomic(target, data);
      expect(fs.readFileSync(target).equals(data)).toBe(true);
      expect(fs.readdirSync(tmpDir)).toEqual(["track.mp3"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
