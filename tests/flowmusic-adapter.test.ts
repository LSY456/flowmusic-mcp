import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import {
  buildCreateSongToolCallPayload,
  computeLyricsUuidV5,
  FlowMusicAdapter,
  parseToolCallSseEvents
} from "../src/adapters/flowmusic.js";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";

interface MockResponseDef {
  status?: number;
  ok?: boolean;
  headers?: Record<string, string>;
  body?: Buffer;
  text?: string;
  json?: unknown;
}

function toPlaywrightResponse(def: MockResponseDef) {
  const status = def.status ?? 200;
  const ok = def.ok ?? (status >= 200 && status < 300);
  return {
    status: () => status,
    ok: () => ok,
    headers: () => def.headers ?? {},
    body: async () => def.body ?? Buffer.alloc(0),
    text: async () => def.text ?? (def.json !== undefined ? JSON.stringify(def.json) : ""),
    json: async () => def.json ?? {}
  };
}

function createMockPage(options: {
  url?: string;
  storageToken?: string | null;
  onGet?: (url: string, init?: unknown) => MockResponseDef;
  onPost?: (url: string, init?: unknown) => MockResponseDef;
}) {
  const getMock = vi.fn().mockImplementation(async (url: string, init?: unknown) => {
    const def = options.onGet ? options.onGet(url, init) : { status: 200, ok: true };
    return toPlaywrightResponse(def);
  });

  const postMock = vi.fn().mockImplementation(async (url: string, init?: unknown) => {
    const def = options.onPost ? options.onPost(url, init) : { status: 200, ok: true };
    return toPlaywrightResponse(def);
  });

  const page = {
    goto: vi.fn().mockResolvedValue(null),
    url: () => options.url ?? "https://www.flowmusic.app/",
    evaluate: vi.fn().mockResolvedValue(
      options.storageToken === undefined ? "mock-supabase-access-token" : options.storageToken
    ),
    context: () => ({
      request: {
        get: getMock,
        post: postMock
      }
    })
  } as unknown as Page;

  return { page, getMock, postMock };
}

describe("FlowMusic protocol helpers", () => {
  it("computes deterministic RFC 4122 UUIDv5 for lyrics text", () => {
    const id1 = computeLyricsUuidV5("[Instrumental]\n[End - 1:30]");
    const id2 = computeLyricsUuidV5("[Instrumental]\n[End - 1:30]");
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("builds audio__create_song payload with instrumental & duration end marker", () => {
    const { payload } = buildCreateSongToolCallPayload({
      provider: "flowmusic",
      prompt: "cinematic orchestral anime soundtrack, 95 bpm",
      title: "Skyline",
      instrumental: true,
      durationSeconds: 90
    });

    const part = payload.part as Record<string, unknown>;
    const args = part.args as Record<string, unknown>;
    const clientContext = payload.client_context as Record<string, unknown>;
    const lyricsMap = clientContext.lyrics_id_map as Record<string, string>;

    expect(part.tool_name).toBe("audio__create_song");
    expect(args.sound_prompt).toBe("cinematic orchestral anime soundtrack, 95 bpm");
    expect(args.title).toBe("Skyline");
    expect(typeof args.lyrics_id).toBe("string");
    expect((args.lyrics_id as string).length).toBe(36);
    expect(lyricsMap[args.lyrics_id as string]).toBe("[Instrumental]\n[End - 1:30]");
  });

  it("parses tool-call SSE events for clip_id, operation_id, and conversation_id", () => {
    const sse = [
      'event: conversation_id\ndata: {"id":"conv-123"}',
      'event: message\ndata: {"kind":"request","parts":[{"part_kind":"tool-return","tool_name":"audio__create_song","content":{"title":"Demo","status":"success","clip_id":"85860a08-1e7e-44a8-b547-aba559f0e08f","operation_id":"140cfd15-445d-561a-ab16-d2d2881d52a9"}}]}',
      'event: final\ndata: {}'
    ].join("\n\n");

    const parsed = parseToolCallSseEvents(sse);
    expect(parsed.conversationId).toBe("conv-123");
    expect(parsed.clipId).toBe("85860a08-1e7e-44a8-b547-aba559f0e08f");
    expect(parsed.operationId).toBe("140cfd15-445d-561a-ab16-d2d2881d52a9");
    expect(parsed.title).toBe("Demo");
  });
});

describe("FlowMusicAdapter", () => {
  it("verifies active session via /__api/billing/credits with Bearer header", async () => {
    const adapter = new FlowMusicAdapter();
    const { page, getMock } = createMockPage({
      onGet: () => ({ status: 200, json: { data: { credits_remaining: 520 } } })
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

  it("reads remaining credits and lists auth-user tracks", async () => {
    const adapter = new FlowMusicAdapter();
    const { page } = createMockPage({
      onGet: (url) => {
        if (url.includes("/__api/billing/credits")) {
          return { status: 200, json: { data: { credits_remaining: 520 } } };
        }
        if (url.includes("/__api/clips/auth-user")) {
          return {
            status: 200,
            json: [
              {
                id: "abe97d73-3009-43a9-b116-b192aa72a8e4",
                title: "星光余韵",
                op_id: "89f45933-4910-59e5-99dc-ac4208927eba",
                created_at: "2026-12-12T08:26:37Z",
                duration: { status: "completed", value: "158.1653" },
                lyrics: { value: { text: "[Instrumental]" } },
                operation: {
                  sound_prompt: "cinematic orchestral anime soundtrack",
                  conversation_id: "995c4057-e1cb-4a95-81de-393d2018fe29"
                }
              }
            ]
          };
        }
        return { status: 404 };
      }
    });

    const credits = await adapter.getCredits(page);
    expect(credits.creditsRemaining).toBe(520);

    const tracks = await adapter.listTracks(page, { limit: 5 });
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.trackId).toBe("abe97d73-3009-43a9-b116-b192aa72a8e4");
    expect(tracks[0]?.durationSeconds).toBe(158.17);
    expect(tracks[0]?.instrumental).toBe(true);
  });

  it("completes full generate -> poll -> auto-download flow and tracks credit delta", async () => {
    const adapter = new FlowMusicAdapter({ pollIntervalMs: 1 });
    const fakeMp3 = Buffer.from("ID3-generated-mp3");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-gen-"));
    const outPath = path.join(tmpDir, "bgm.mp3");
    let creditsCalls = 0;
    let pollCalls = 0;

    try {
      const { page, postMock } = createMockPage({
        onPost: (url) => {
          if (url.includes("/__api/producer/tool-call")) {
            return { status: 200, json: { job_id: "job-001" } };
          }
          return { status: 404 };
        },
        onGet: (url) => {
          if (url.includes("/__api/billing/credits")) {
            creditsCalls += 1;
            return {
              status: 200,
              json: { data: { credits_remaining: creditsCalls === 1 ? 520 : 510 } }
            };
          }
          if (url.includes("/__api/messages/job-001/stream")) {
            return {
              status: 200,
              text: [
                'event: conversation_id\ndata: {"id":"conv-001"}',
                'event: message\ndata: {"kind":"request","parts":[{"part_kind":"tool-return","tool_name":"audio__create_song","content":{"title":"Neon Drive","status":"success","clip_id":"85860a08-1e7e-44a8-b547-aba559f0e08f","operation_id":"140cfd15-445d-561a-ab16-d2d2881d52a9"}}]}',
                'event: final\ndata: {}'
              ].join("\n\n")
            };
          }
          if (url.includes("/__api/audio-create-song-status/140cfd15-445d-561a-ab16-d2d2881d52a9")) {
            pollCalls += 1;
            return {
              status: 200,
              json: {
                operation_id: "140cfd15-445d-561a-ab16-d2d2881d52a9",
                status: pollCalls >= 2 ? "complete" : "running",
                clip_id: "85860a08-1e7e-44a8-b547-aba559f0e08f",
                error_type: null,
                error_message: null
              }
            };
          }
          if (url.includes("/__api/clips/auth-user")) {
            return {
              status: 200,
              json: [
                {
                  id: "85860a08-1e7e-44a8-b547-aba559f0e08f",
                  title: "Neon Drive",
                  duration: { status: "completed", value: "90.5" }
                }
              ]
            };
          }
          if (url.includes("/__api/download/audio/85860a08-1e7e-44a8-b547-aba559f0e08f?format=mp3")) {
            return {
              status: 200,
              headers: { "content-type": "audio/mpeg" },
              body: fakeMp3
            };
          }
          return { status: 404 };
        }
      });

      const result = await adapter.generate(page, {
        provider: "flowmusic",
        prompt: "synthwave driving beat, 120 bpm",
        title: "Neon Drive",
        instrumental: true,
        outputPath: outPath
      });

      expect(postMock).toHaveBeenCalledTimes(1);
      expect(pollCalls).toBe(2);
      expect(result.creditsUsed).toBe(10);
      expect(result.creditsRemaining).toBe(510);
      expect(result.tracks[0]?.trackId).toBe("85860a08-1e7e-44a8-b547-aba559f0e08f");
      expect(result.tracks[0]?.durationSeconds).toBe(90.5);
      expect(result.tracks[0]?.localPath).toBe(path.resolve(outPath));
      expect(fs.readFileSync(outPath).equals(fakeMp3)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports charged=no when operation is flagged and credit balance did not drop", async () => {
    const adapter = new FlowMusicAdapter({ pollIntervalMs: 1 });
    const { page } = createMockPage({
      onPost: () => ({ status: 200, json: { job_id: "job-002" } }),
      onGet: (url) => {
        if (url.includes("/__api/billing/credits")) {
          return { status: 200, json: { data: { credits_remaining: 520 } } };
        }
        if (url.includes("/__api/messages/job-002/stream")) {
          return {
            status: 200,
            text: 'event: message\ndata: {"kind":"request","parts":[{"part_kind":"tool-return","tool_name":"audio__create_song","content":{"status":"success","clip_id":"85860a08-1e7e-44a8-b547-aba559f0e08f","operation_id":"op-flagged"}}]}'
          };
        }
        if (url.includes("/__api/audio-create-song-status/op-flagged")) {
          return {
            status: 200,
            json: { status: "flagged", error_type: "moderation_audio", error_message: "Blocked" }
          };
        }
        return { status: 404 };
      }
    });

    let caught: unknown;
    try {
      await adapter.generate(page, { provider: "flowmusic", prompt: "test prompt" });
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    expect((caught as FlowMusicError).code).toBe("TASK_FAILED");
    expect((caught as FlowMusicError).charged).toBe("no");
  });

  it("downloads verified MP3/WAV audio and rejects invalid/traversal trackId", async () => {
    const adapter = new FlowMusicAdapter();
    const fakeWav = Buffer.from("RIFF-fake-wav");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-dl-"));
    const outPath = path.join(tmpDir, "nested", "sample.wav");

    try {
      const { page, getMock } = createMockPage({
        onGet: () => ({
          status: 200,
          headers: { "content-type": "audio/wav" },
          body: fakeWav
        })
      });

      const result = await adapter.download(page, {
        provider: "flowmusic",
        trackId: "85860a08-1e7e-44a8-b547-aba559f0e08f",
        outputPath: outPath
      });

      expect(getMock).toHaveBeenCalledWith(
        "https://www.flowmusic.app/__api/download/audio/85860a08-1e7e-44a8-b547-aba559f0e08f?format=wav",
        expect.any(Object)
      );
      expect(result.bytesWritten).toBe(fakeWav.byteLength);
      expect(fs.readFileSync(outPath).equals(fakeWav)).toBe(true);

      await expect(
        adapter.download(page, {
          provider: "flowmusic",
          trackId: "../secret",
          outputPath: outPath
        })
      ).rejects.toMatchObject({ code: "INVALID_CONFIG", charged: "no" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to waitForRequest Bearer capture when localStorage has no token and refreshes expired JWT", async () => {
    const adapter = new FlowMusicAdapter();
    const getMock = vi.fn().mockResolvedValue(
      toPlaywrightResponse({ status: 200, json: { data: { credits_remaining: 500 } } })
    );
    const reloadMock = vi.fn().mockResolvedValue(null);
    let evalCalls = 0;

    // 场景 1：localStorage 发现过期 JWT，触发 page.reload() 后拿到新 Token
    const pageWithExpiredJwt = {
      goto: vi.fn().mockResolvedValue(null),
      reload: reloadMock,
      url: () => "https://www.flowmusic.app/",
      evaluate: vi.fn().mockImplementation(async () => {
        evalCalls += 1;
        if (evalCalls === 1) {
          return { token: null, expired: true };
        }
        return { token: "refreshed-jwt-token", expired: false };
      }),
      context: () => ({ request: { get: getMock } })
    } as unknown as Page;

    const refreshedCredits = await adapter.getCredits(pageWithExpiredJwt);
    expect(refreshedCredits.creditsRemaining).toBe(500);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenLastCalledWith(
      "https://www.flowmusic.app/__api/billing/credits",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer refreshed-jwt-token" })
      })
    );

    // 场景 2：localStorage 完全为空，回退到 waitForRequest 截获页面请求头
    const pageWithWaitForRequest = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://www.flowmusic.app/",
      evaluate: vi.fn().mockResolvedValue({ token: null, expired: false }),
      waitForRequest: vi.fn().mockResolvedValue({
        headers: () => ({ authorization: "Bearer intercepted-live-token" })
      }),
      context: () => ({ request: { get: getMock } })
    } as unknown as Page;

    await adapter.getCredits(pageWithWaitForRequest);
    expect(getMock).toHaveBeenLastCalledWith(
      "https://www.flowmusic.app/__api/billing/credits",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer intercepted-live-token" })
      })
    );
  });

  it("preserves charged=yes and trackId in error.details if auto-download fails after song creation", async () => {
    const adapter = new FlowMusicAdapter({ pollIntervalMs: 1 });
    let creditsCalls = 0;

    const { page, postMock } = createMockPage({
      onPost: () => ({ status: 200, json: { job_id: "job-dl-fail" } }),
      onGet: (url) => {
        if (url.includes("/__api/billing/credits")) {
          creditsCalls += 1;
          return { status: 200, json: { data: { credits_remaining: creditsCalls === 1 ? 515 : 510 } } };
        }
        if (url.includes("/__api/messages/job-dl-fail/stream")) {
          return {
            status: 200,
            text: 'event: message\ndata: {"kind":"request","parts":[{"part_kind":"tool-return","tool_name":"audio__create_song","content":{"status":"success","clip_id":"bb1564ad-ed2a-4fd6-a04a-1785876a3dbc","operation_id":"op-dl-fail"}}]}'
          };
        }
        if (url.includes("/__api/audio-create-song-status/op-dl-fail")) {
          return { status: 200, json: { status: "complete", clip_id: "bb1564ad-ed2a-4fd6-a04a-1785876a3dbc" } };
        }
        if (url.includes("/__api/download/audio/")) {
          return { status: 502, ok: false };
        }
        return { status: 200, json: [] };
      }
    });

    // 非音频后缀在发起 POST 扣费前立即拦截
    await expect(
      adapter.generate(page, {
        provider: "flowmusic",
        prompt: "piano",
        outputPath: "./package.json"
      })
    ).rejects.toMatchObject({ code: "INVALID_CONFIG", charged: "no" });
    expect(postMock).toHaveBeenCalledTimes(0);

    let caught: unknown;
    try {
      await adapter.generate(page, {
        provider: "flowmusic",
        prompt: "piano",
        outputPath: "./out-fail.mp3"
      });
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    const err = caught as FlowMusicError;
    expect(err.charged).toBe("yes");
    expect(err.details?.trackId).toBe("bb1564ad-ed2a-4fd6-a04a-1785876a3dbc");
    expect(err.details?.operationId).toBe("op-dl-fail");
  });
});
