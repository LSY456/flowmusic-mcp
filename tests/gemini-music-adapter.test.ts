import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
  buildGeminiMusicPrompt,
  extractGeminiConversationId,
  GeminiMusicAdapter,
  isAudioResponse,
  parsePlayerDurationSeconds
} from "../src/adapters/gemini-music.js";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";

function createMockLocator(options: {
  visible?: boolean;
  count?: number | (() => number);
  text?: string;
  ariaChecked?: string | null;
  onClick?: () => void;
}) {
  const click = vi.fn().mockImplementation(async () => {
    if (options.onClick) {
      options.onClick();
    }
  });
  const fill = vi.fn().mockResolvedValue(undefined);
  const loc = {
    first: () => loc,
    nth: () => loc,
    isVisible: vi.fn().mockResolvedValue(options.visible ?? true),
    count: vi.fn().mockImplementation(async () => {
      if (typeof options.count === "function") {
        return options.count();
      }
      return options.count ?? 1;
    }),
    textContent: vi.fn().mockResolvedValue(options.text ?? ""),
    getAttribute: vi.fn().mockResolvedValue(options.ariaChecked ?? null),
    click,
    fill
  };
  return loc;
}

describe("GeminiMusic protocol helpers", () => {
  it("builds music prompt with bgmPreset, instrumental, duration, and title", () => {
    const built = buildGeminiMusicPrompt({
      provider: "gemini-music",
      prompt: "warm sunset guitars",
      bgmPreset: "vlog",
      durationSeconds: 30,
      title: "Evening Walk"
    });

    expect(built.instrumental).toBe(true);
    expect(built.prompt).toContain("warm sunset guitars");
    expect(built.prompt).toContain("daily vlog background music");
    expect(built.prompt).toContain("instrumental only, no vocals");
    expect(built.prompt).toContain("30 seconds");
    expect(built.prompt).toContain('title: "Evening Walk"');
  });

  it("extracts Gemini conversation ID and parses player duration text", () => {
    expect(extractGeminiConversationId("https://gemini.google.com/app/b3c4a3ac7b8c8a1e")).toBe("b3c4a3ac7b8c8a1e");
    expect(extractGeminiConversationId("https://gemini.google.com/app")).toBeNull();
    expect(parsePlayerDurationSeconds("0:00 / 0:32")).toBe(32);
    expect(parsePlayerDurationSeconds("0:05 / 2:15")).toBe(135);
    expect(parsePlayerDurationSeconds("0:00 / 0:00")).toBeUndefined();
    expect(parsePlayerDurationSeconds("no time")).toBeUndefined();
  });

  it("detects audio responses by MIME type or audio file extension", () => {
    expect(isAudioResponse("audio/mpeg", "https://example.com/stream")).toBe(true);
    expect(isAudioResponse("application/octet-stream", "https://cdn.example.com/track.wav")).toBe(true);
    expect(isAudioResponse("video/mp4", "https://contribution.usercontent.google.com/download?c=1")).toBe(false);
  });
});

describe("GeminiMusicAdapter", () => {
  it("verifies authenticated Gemini session when account avatar and textbox exist", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 1 });
    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app",
      waitForSelector: vi.fn().mockResolvedValue(null),
      evaluate: vi.fn().mockResolvedValue({
        hasSignInLink: false,
        hasAccountAvatar: true,
        hasPromptTextbox: true
      })
    } as unknown as Page;

    const status = await adapter.checkAuth(page);
    expect(status.authenticated).toBe(true);
    expect(status.provider).toBe("gemini-music");
  });

  it("selects Create music, waits for Download track button, downloads Audio only MP3, and returns gflowAudio", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const fakeMp3 = Buffer.alloc(5000, 0x41);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-gen-"));
    const outPath = path.join(tmpDir, "gemini-bgm.mp3");

    let currentUrl = "https://gemini.google.com/app";
    let downloadBtnCount = 0;
    let overlayOpen = false;
    let pendingDownloadResolve: ((val: unknown) => void) | null = null;

    const textboxLoc = createMockLocator({ visible: true });
    const toolsLoc = createMockLocator({ visible: true });
    const musicMenuLoc = createMockLocator({
      visible: true,
      count: 1,
      text: "Create music",
      ariaChecked: "false"
    });
    const sendLoc = createMockLocator({
      visible: true,
      onClick: () => {
        currentUrl = "https://gemini.google.com/app/b3c4a3ac7b8c8a1e";
        downloadBtnCount = 1;
      }
    });
    const downloadTrackBtnLoc = createMockLocator({
      visible: true,
      count: () => downloadBtnCount,
      onClick: () => {
        overlayOpen = true;
      }
    });
    const audioOnlyMenuLoc = createMockLocator({
      visible: true,
      count: () => (overlayOpen ? 1 : 0),
      text: "Audio onlyMP3 track",
      onClick: () => {
        if (pendingDownloadResolve) {
          pendingDownloadResolve({
            suggestedFilename: () => "sci_fi_intro.mp3",
            saveAs: async (dest: string) => {
              fs.writeFileSync(dest, fakeMp3);
            }
          });
        }
      }
    });

    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => currentUrl,
      waitForSelector: vi.fn().mockResolvedValue(null),
      on: vi.fn(),
      off: vi.fn(),
      waitForEvent: vi.fn((event: string) => {
        if (event === "download") {
          return new Promise((resolve) => {
            pendingDownloadResolve = resolve;
          });
        }
        return Promise.resolve(null);
      }),
      keyboard: { press: vi.fn().mockResolvedValue(undefined) },
      evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
        const src = String(fn);
        if (src.includes("hasSignInLink")) {
          return { hasSignInLink: false, hasAccountAvatar: true, hasPromptTextbox: true };
        }
        if (src.includes("video-player")) {
          return "0:00 / 0:32";
        }
        return [];
      }),
      locator: vi.fn((selector: string) => {
        if (selector.includes('role="textbox"')) return textboxLoc;
        if (selector.includes("Upload & tools")) return toolsLoc;
        if (selector.includes("menuitemcheckbox")) return musicMenuLoc;
        if (selector.includes("Send")) return sendLoc;
        if (selector.includes("Download track")) return downloadTrackBtnLoc;
        if (selector.includes(".cdk-overlay-container")) return audioOnlyMenuLoc;
        return createMockLocator({ visible: false, count: 0 });
      })
    } as unknown as Page;

    try {
      const result = await adapter.generate(page, {
        provider: "gemini-music",
        prompt: "atmospheric synth strings",
        title: "Sci-Fi Intro",
        instrumental: true,
        outputPath: outPath,
        pollTimeoutMs: 500
      });

      expect(musicMenuLoc.click).toHaveBeenCalledTimes(1);
      expect(sendLoc.click).toHaveBeenCalledTimes(1);
      expect(downloadTrackBtnLoc.click).toHaveBeenCalledTimes(1);
      expect(audioOnlyMenuLoc.click).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]?.trackId).toBe("gemini-b3c4a3ac7b8c8a1e");
      expect(result.tracks[0]?.durationSeconds).toBe(32);
      expect(result.tracks[0]?.localPath).toBe(path.resolve(outPath));
      expect(result.gflowAudio?.audioPath).toBe(path.resolve(outPath));
      expect(fs.readFileSync(outPath).equals(fakeMp3)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports charged=maybe when generation times out after submission", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const textboxLoc = createMockLocator({ visible: true });
    const toolsLoc = createMockLocator({ visible: true });
    const musicMenuLoc = createMockLocator({
      visible: true,
      count: 1,
      text: "Create music",
      ariaChecked: "false"
    });
    const sendLoc = createMockLocator({ visible: true });
    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app/timeout12345",
      waitForSelector: vi.fn().mockResolvedValue(null),
      on: vi.fn(),
      off: vi.fn(),
      keyboard: { press: vi.fn().mockResolvedValue(undefined) },
      evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
        const src = String(fn);
        if (src.includes("hasSignInLink")) {
          return { hasSignInLink: false, hasAccountAvatar: true, hasPromptTextbox: true };
        }
        return [];
      }),
      locator: vi.fn((selector: string) => {
        if (selector.includes('role="textbox"')) return textboxLoc;
        if (selector.includes("Upload & tools")) return toolsLoc;
        if (selector.includes('role="menuitemcheckbox"')) return musicMenuLoc;
        if (selector.includes("Send")) return sendLoc;
        return createMockLocator({ visible: false, count: 0 });
      })
    } as unknown as Page;

    let caught: unknown;
    try {
      await adapter.generate(page, {
        provider: "gemini-music",
        prompt: "slow piano",
        pollTimeoutMs: 25
      });
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    expect((caught as FlowMusicError).code).toBe("TASK_FAILED");
    expect((caught as FlowMusicError).charged).toBe("maybe");
  });

  it("aborts with SITE_DRIFT and charged=no if Create music cannot be enabled before submit", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const textboxLoc = createMockLocator({ visible: true });
    const sendLoc = createMockLocator({ visible: true });
    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app",
      waitForSelector: vi.fn().mockResolvedValue(null),
      on: vi.fn(),
      off: vi.fn(),
      keyboard: { press: vi.fn().mockResolvedValue(undefined) },
      evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
        const src = String(fn);
        if (src.includes("hasSignInLink")) {
          return { hasSignInLink: false, hasAccountAvatar: true, hasPromptTextbox: true };
        }
        return [];
      }),
      locator: vi.fn((selector: string) => {
        if (selector.includes('role="textbox"')) return textboxLoc;
        if (selector.includes("Send")) return sendLoc;
        return createMockLocator({ visible: false, count: 0 });
      })
    } as unknown as Page;

    await expect(
      adapter.generate(page, {
        provider: "gemini-music",
        prompt: "slow piano"
      })
    ).rejects.toMatchObject({ code: "SITE_DRIFT", charged: "no" });
    expect(sendLoc.click).not.toHaveBeenCalled();
  });

  it("downloads MP3 from existing Gemini conversation and blocks invalid trackId", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const fakeMp3 = Buffer.alloc(6000, 0x42);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-dl-"));
    const outPath = path.join(tmpDir, "saved.mp3");

    let overlayOpen = false;
    let pendingDownloadResolve: ((val: unknown) => void) | null = null;

    const downloadTrackBtnLoc = createMockLocator({
      visible: true,
      count: 1,
      onClick: () => {
        overlayOpen = true;
      }
    });
    const audioOnlyMenuLoc = createMockLocator({
      visible: true,
      count: () => (overlayOpen ? 1 : 0),
      text: "Audio onlyMP3 track",
      onClick: () => {
        if (pendingDownloadResolve) {
          pendingDownloadResolve({
            suggestedFilename: () => "the_silent_ascent.mp3",
            saveAs: async (dest: string) => {
              fs.writeFileSync(dest, fakeMp3);
            }
          });
        }
      }
    });

    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app/b3c4a3ac7b8c8a1e",
      waitForSelector: vi.fn().mockResolvedValue(null),
      keyboard: { press: vi.fn().mockResolvedValue(undefined) },
      waitForEvent: vi.fn((event: string) => {
        if (event === "download") {
          return new Promise((resolve) => {
            pendingDownloadResolve = resolve;
          });
        }
        return Promise.resolve(null);
      }),
      evaluate: vi.fn().mockResolvedValue("0:00 / 0:32"),
      locator: vi.fn((selector: string) => {
        if (selector.includes("Download track")) return downloadTrackBtnLoc;
        if (selector.includes(".cdk-overlay-container")) return audioOnlyMenuLoc;
        return createMockLocator({ visible: false, count: 0 });
      })
    } as unknown as Page;

    try {
      const result = await adapter.download(page, {
        provider: "gemini-music",
        trackId: "gemini-b3c4a3ac7b8c8a1e",
        outputPath: outPath
      });

      expect(result.bytesWritten).toBe(6000);
      expect(result.mimeType).toBe("audio/mpeg");
      expect(result.gflowAudio?.durationSeconds).toBe(32);
      expect(fs.readFileSync(outPath).equals(fakeMp3)).toBe(true);

      await expect(
        adapter.download(page, {
          provider: "gemini-music",
          trackId: "../bad-id",
          outputPath: outPath
        })
      ).rejects.toMatchObject({ code: "INVALID_CONFIG", charged: "no" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
