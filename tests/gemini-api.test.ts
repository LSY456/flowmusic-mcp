import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GeminiApiAdapter, extractAudioFromInteractionPayload } from "../src/adapters/gemini-api.js";
import { detectFfmpegPath } from "../src/core/media.js";
import { resolveProviderRoute } from "../src/core/router.js";
import { extractVideoFrameBase64 } from "../src/core/video.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-gemini-api-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Official Gemini Interactions API Lyria Adapter & Multimodal Scoring (v1.1)", () => {
  it("extracts base64 audio from both steps[].content[] and outputs[] interaction schemas", () => {
    const mockB64 = Buffer.alloc(512, 0x42).toString("base64");
    const fromSteps = extractAudioFromInteractionPayload({
      id: "int_steps_123",
      steps: [
        { type: "user_input", content: [{ type: "text", text: "piano" }] },
        {
          type: "model_output",
          content: [
            { type: "text", text: "[Instrumental]" },
            { type: "audio", mime_type: "audio/mpeg", data: mockB64 }
          ]
        }
      ]
    });
    expect(fromSteps?.interactionId).toBe("int_steps_123");
    expect(fromSteps?.mimeType).toBe("audio/mpeg");
    expect(fromSteps?.audioBase64).toBe(mockB64);

    const fromOutputs = extractAudioFromInteractionPayload({
      id: "int_outputs_456",
      outputs: [{ mimeType: "audio/wav", data: mockB64 }]
    });
    expect(fromOutputs?.interactionId).toBe("int_outputs_456");
    expect(fromOutputs?.mimeType).toBe("audio/wav");
  });

  it("auto-routes to headless gemini-api only with explicit allowPaidApi opt-in (refuses silent paid spend)", () => {
    // 默认未开启 allowPaidApi 时，绝不静默切到按美元计费的官方 API
    expect(() =>
      resolveProviderRoute({
        provider: "auto",
        maxCredits: 10,
        hasGeminiApiKey: true,
        hasLocalBrowser: true,
        hasImageReference: true
      })
    ).toThrow(/explicit opt-in/i);

    expect(() =>
      resolveProviderRoute({
        provider: "auto",
        maxCredits: 10,
        hasGeminiApiKey: true,
        hasLocalBrowser: false
      })
    ).toThrow(/explicit opt-in/i);

    const imageRoute = resolveProviderRoute({
      provider: "auto",
      maxCredits: 10,
      hasGeminiApiKey: true,
      hasLocalBrowser: true,
      hasImageReference: true,
      allowPaidApi: true
    });
    expect(imageRoute.resolvedProvider).toBe("gemini-api");
    expect(imageRoute.estimatedCreditsPerTrack).toBe(1);

    const headlessCiRoute = resolveProviderRoute({
      provider: "auto",
      maxCredits: 10,
      hasGeminiApiKey: true,
      hasLocalBrowser: false,
      allowPaidApi: true
    });
    expect(headlessCiRoute.resolvedProvider).toBe("gemini-api");

    // 无图片且本机有浏览器时，默认仍优先走 0 积分 gemini-music 保持向后兼容
    const defaultDraft = resolveProviderRoute({
      provider: "auto",
      maxCredits: 10,
      hasGeminiApiKey: true,
      hasLocalBrowser: true,
      hasImageReference: false
    });
    expect(defaultDraft.resolvedProvider).toBe("gemini-music");
    expect(defaultDraft.estimatedCreditsPerTrack).toBe(0);
  });

  it("executes headless healthCheck, multimodal image+text generate, and stored interaction download", async () => {
    const dir = createTempDir();
    const imgPath = path.join(dir, "scene.jpg");
    fs.writeFileSync(imgPath, Buffer.from("FAKE-JPEG-IMAGE-BYTES"));

    const fakeMp3Payload = Buffer.alloc(1024, 0x55);
    const receivedBodies: Array<Record<string, unknown>> = [];
    const receivedHeaders: Array<http.IncomingHttpHeaders> = [];

    const mockServer = http.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      if (req.method === "GET" && req.url?.startsWith("/v1beta/models")) {
        if (req.headers["x-goog-api-key"] !== "valid-key") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid key" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "models/lyria-3.5" }] }));
        return;
      }

      if (req.method === "POST" && req.url === "/v1beta/interactions") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          receivedBodies.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "int_live_999",
              steps: [
                {
                  type: "model_output",
                  content: [
                    {
                      type: "audio",
                      mime_type: "audio/mpeg",
                      data: fakeMp3Payload.toString("base64")
                    }
                  ]
                }
              ]
            })
          );
        });
        return;
      }

      if (req.method === "GET" && req.url === "/v1beta/interactions/int_live_999") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "int_live_999",
            outputs: [
              {
                type: "audio",
                mime_type: "audio/mpeg",
                data: fakeMp3Payload.toString("base64")
              }
            ]
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const noKeyAdapter = new GeminiApiAdapter({ apiKey: null, baseUrl, proxy: null });
      const noKeyHealth = await noKeyAdapter.healthCheck();
      expect(noKeyHealth.status).toBe("AUTH_REQUIRED");

      const adapter = new GeminiApiAdapter({ apiKey: "valid-key", baseUrl, proxy: null });
      const health = await adapter.healthCheck();
      expect(health.status).toBe("PASS");

      // lyria-4 不支持图片输入，必须在发请求前零扣费拒绝
      await expect(
        adapter.generate(null, {
          provider: "gemini-api",
          apiModel: "lyria-4",
          prompt: "winter piano",
          matchImagePath: imgPath
        })
      ).rejects.toThrow(/lyria-4/i);
      expect(receivedBodies).toHaveLength(0);

      // lyria-3.5 多模态图片 + 文本生成
      const outMp3 = path.join(dir, "multimodal.mp3");
      const genResult = await adapter.generate(null, {
        provider: "gemini-api",
        prompt: "icy orchestral theme",
        title: "Frost Theme",
        bgmPreset: "cinematic",
        instrumental: true,
        matchImagePath: imgPath,
        outputPath: outMp3
      });

      expect(genResult.provider).toBe("gemini-api");
      expect(genResult.tracks[0]?.trackId).toBe("lyria-int_live_999");
      expect(fs.existsSync(outMp3)).toBe(true);
      expect(fs.readFileSync(outMp3).equals(fakeMp3Payload)).toBe(true);
      expect(receivedBodies).toHaveLength(1);
      expect(receivedBodies[0]?.model).toBe("lyria-3.5");
      expect(Array.isArray(receivedBodies[0]?.input)).toBe(true);
      const inputItems = receivedBodies[0]?.input as Array<Record<string, unknown>>;
      expect(inputItems[0]?.type).toBe("text");
      expect(inputItems[1]?.type).toBe("image");
      expect(inputItems[1]?.mime_type).toBe("image/jpeg");

      // 通过 GET /v1beta/interactions/{id} 零扣费重新下载
      const redownloadPath = path.join(dir, "redownload.mp3");
      const dlResult = await adapter.download(null, {
        provider: "gemini-api",
        trackId: "lyria-int_live_999",
        outputPath: redownloadPath
      });
      expect(dlResult.bytesWritten).toBe(fakeMp3Payload.length);
      expect(fs.readFileSync(redownloadPath).equals(fakeMp3Payload)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  const ffmpegBin = detectFfmpegPath();
  it.skipIf(!ffmpegBin)("extracts a JPEG frame base64 from a local video and cleans up temp files", async () => {
    const dir = createTempDir();
    const videoPath = path.join(dir, "clip.mp4");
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
        videoPath
      ],
      { timeout: 15_000 }
    );

    const frame = await extractVideoFrameBase64(videoPath, ffmpegBin!);
    expect(frame).not.toBeNull();
    expect(frame?.mimeType).toBe("image/jpeg");
    const decoded = Buffer.from(frame!.data, "base64");
    // JPEG SOI 魔数 0xFF 0xD8
    expect(decoded[0]).toBe(0xff);
    expect(decoded[1]).toBe(0xd8);
    // 确认无残留临时帧文件
    const leftovers = fs.readdirSync(dir).filter((name) => name.startsWith(".flowmusic-frame-"));
    expect(leftovers).toHaveLength(0);
  });
});
