import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { FlowMusicAdapter } from "../src/adapters/flowmusic.js";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";

function createMockPage(options: {
  url?: string;
  storageToken?: string | null;
  getResponse?: {
    status: number;
    ok: boolean;
    headers?: Record<string, string>;
    body?: Buffer;
    json?: unknown;
  };
}) {
  const getMock = vi.fn().mockResolvedValue({
    status: () => options.getResponse?.status ?? 200,
    ok: () => options.getResponse?.ok ?? true,
    headers: () => options.getResponse?.headers ?? {},
    body: async () => options.getResponse?.body ?? Buffer.alloc(0),
    json: async () => options.getResponse?.json ?? {}
  });

  const page = {
    goto: vi.fn().mockResolvedValue(null),
    url: () => options.url ?? "https://www.flowmusic.app/",
    evaluate: vi.fn().mockResolvedValue(options.storageToken ?? "mock-supabase-access-token"),
    context: () => ({
      request: {
        get: getMock
      }
    })
  } as unknown as Page;

  return { page, getMock };
}

describe("FlowMusicAdapter", () => {
  it("verifies active session via /__api/billing/credits", async () => {
    const adapter = new FlowMusicAdapter();
    const { page, getMock } = createMockPage({
      url: "https://www.flowmusic.app/",
      getResponse: { status: 200, ok: true, json: { data: {} } }
    });

    const status = await adapter.checkAuth(page);
    expect(status.authenticated).toBe(true);
    expect(getMock).toHaveBeenCalledWith(
      "https://www.flowmusic.app/__api/billing/credits",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer mock-supabase-access-token",
          referer: "https://www.flowmusic.app/"
        })
      })
    );
  });

  it("reports unauthenticated when redirected to Google Sign-In", async () => {
    const adapter = new FlowMusicAdapter();
    const { page } = createMockPage({
      url: "https://accounts.google.com/v3/signin/identifier"
    });

    const status = await adapter.checkAuth(page);
    expect(status.authenticated).toBe(false);
  });

  it("downloads verified MP3 audio to local file path", async () => {
    const adapter = new FlowMusicAdapter();
    const fakeMp3 = Buffer.from("ID3-fake-mp3-bytes");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-dl-"));
    const outPath = path.join(tmpDir, "nested", "sample.mp3");

    try {
      const { page, getMock } = createMockPage({
        getResponse: {
          status: 200,
          ok: true,
          headers: { "content-type": "audio/mpeg" },
          body: fakeMp3
        }
      });

      const result = await adapter.download(page, {
        provider: "flowmusic",
        trackId: "85860a08-1e7e-44a8-b547-aba559f0e08f",
        outputPath: outPath
      });

      expect(getMock).toHaveBeenCalledWith(
        "https://www.flowmusic.app/__api/download/audio/85860a08-1e7e-44a8-b547-aba559f0e08f?format=mp3",
        expect.objectContaining({
          headers: expect.objectContaining({
            authorization: "Bearer mock-supabase-access-token",
            referer: "https://www.flowmusic.app/"
          })
        })
      );
      expect(result.bytesWritten).toBe(fakeMp3.byteLength);
      expect(result.mimeType).toBe("audio/mpeg");
      expect(fs.readFileSync(outPath).equals(fakeMp3)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects invalid/traversal trackId with charged=no", async () => {
    const adapter = new FlowMusicAdapter();
    const { page } = createMockPage({});

    let caught: unknown;
    try {
      await adapter.download(page, {
        provider: "flowmusic",
        trackId: "../secret",
        outputPath: "./out.mp3"
      });
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    expect((caught as FlowMusicError).code).toBe("INVALID_CONFIG");
    expect((caught as FlowMusicError).charged).toBe("no");
  });

  it("throws AUTH_REQUIRED with charged=no when download returns 401", async () => {
    const adapter = new FlowMusicAdapter();
    const { page } = createMockPage({
      getResponse: { status: 401, ok: false }
    });

    let caught: unknown;
    try {
      await adapter.download(page, {
        provider: "flowmusic",
        trackId: "85860a08-1e7e-44a8-b547-aba559f0e08f",
        outputPath: "./out.mp3"
      });
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    expect((caught as FlowMusicError).code).toBe("AUTH_REQUIRED");
    expect((caught as FlowMusicError).charged).toBe("no");
  });
});
