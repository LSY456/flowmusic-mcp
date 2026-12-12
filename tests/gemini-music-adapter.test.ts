import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page, Response } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
  buildGeminiMusicPrompt,
  extractGeminiConversationId,
  GeminiMusicAdapter,
  isAudioResponse
} from "../src/adapters/gemini-music.js";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";

function createMockLocator(options: {
  visible?: boolean;
  count?: number;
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
    count: vi.fn().mockResolvedValue(options.count ?? 1),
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

  it("extracts Gemini conversation ID from /app/<id> URLs", () => {
    expect(extractGeminiConversationId("https://gemini.google.com/app/a1b2c3d4e5f6")).toBe("a1b2c3d4e5f6");
    expect(extractGeminiConversationId("https://gemini.google.com/app")).toBeNull();
    expect(extractGeminiConversationId("not-a-url")).toBeNull();
  });

  it("detects audio responses by MIME type or audio file extension", () => {
    expect(isAudioResponse("audio/mpeg", "https://example.com/stream")).toBe(true);
    expect(isAudioResponse("application/octet-stream", "https://cdn.example.com/track.wav")).toBe(true);
    expect(isAudioResponse("application/json", "https://gemini.google.com/_/BardChatUi/data/batchexecute")).toBe(false);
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

  it("reports unauthenticated when redirected to Google Sign-In", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 1 });
    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://accounts.google.com/v3/signin/identifier"
    } as unknown as Page;

    const status = await adapter.checkAuth(page);
    expect(status.authenticated).toBe(false);
  });

  it("selects Create music, submits prompt, captures audio response, and returns gflowAudio", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const fakeMp3 = Buffer.alloc(5000, 0x41);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-gen-"));
    const outPath = path.join(tmpDir, "gemini-bgm.mp3");

    const responseListeners: Array<(res: Response) => void> = [];
    let currentUrl = "https://gemini.google.com/app";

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
        currentUrl = "https://gemini.google.com/app/conv987654321";
        const fakeResponse = {
          ok: () => true,
          url: () => "https://lh3.googleusercontent.com/generated/track.mp3",
          headers: () => ({ "content-type": "audio/mpeg" }),
          body: async () => fakeMp3
        } as unknown as Response;
        for (const listener of responseListeners) {
          listener(fakeResponse);
        }
      }
    });

    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => currentUrl,
      waitForSelector: vi.fn().mockResolvedValue(null),
      on: vi.fn((event: string, cb: (res: Response) => void) => {
        if (event === "response") responseListeners.push(cb);
      }),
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
        if (selector.includes("menuitemcheckbox")) return musicMenuLoc;
        if (selector.includes("Send")) return sendLoc;
        return createMockLocator({ visible: false, count: 0 });
      })
    } as unknown as Page;

    try {
      const result = await adapter.generate(page, {
        provider: "gemini-music",
        prompt: "ambient sci-fi synth pad",
        title: "Nebula",
        instrumental: true,
        outputPath: outPath,
        pollTimeoutMs: 500
      });

      expect(musicMenuLoc.click).toHaveBeenCalledTimes(1);
      expect(textboxLoc.fill).toHaveBeenCalledTimes(1);
      expect(sendLoc.click).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]?.trackId).toBe("gemini-conv987654321");
      expect(result.tracks[0]?.localPath).toBe(path.resolve(outPath));
      expect(result.gflowAudio?.audioPath).toBe(path.resolve(outPath));
      expect(result.gflowAudio?.provider).toBe("gemini-music");
      expect(fs.readFileSync(outPath).equals(fakeMp3)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports charged=maybe when generation times out after submission", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 5 });
    const textboxLoc = createMockLocator({ visible: true });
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

  it("downloads audio from existing Gemini conversation and blocks invalid trackId", async () => {
    const adapter = new GeminiMusicAdapter({ pollIntervalMs: 1 });
    const fakeMp3 = Buffer.alloc(6000, 0x42);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-dl-"));
    const outPath = path.join(tmpDir, "saved.mp3");

    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app/conv12345678",
      waitForSelector: vi.fn().mockResolvedValue(null),
      evaluate: vi.fn().mockResolvedValue(["https://cdn.example.com/audio.mp3"]),
      locator: vi.fn(() => createMockLocator({ visible: false, count: 0 })),
      context: () => ({
        request: {
          get: vi.fn().mockResolvedValue({
            ok: () => true,
            headers: () => ({ "content-type": "audio/mpeg" }),
            body: async () => fakeMp3
          })
        }
      })
    } as unknown as Page;

    try {
      const result = await adapter.download(page, {
        provider: "gemini-music",
        trackId: "gemini-conv12345678",
        outputPath: outPath
      });

      expect(result.bytesWritten).toBe(6000);
      expect(result.gflowAudio?.audioPath).toBe(path.resolve(outPath));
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
