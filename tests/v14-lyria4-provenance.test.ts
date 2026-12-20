import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GeminiApiAdapter } from "../src/adapters/gemini-api.js";
import { BudgetGuard } from "../src/core/budget.js";
import { FlowMusicError } from "../src/core/errors.js";
import { buildGenerateDryRunReport, runTrackedGenerationBatch } from "../src/core/ledger.js";
import { readLibraryTracks } from "../src/core/library.js";
import { detectFfmpegPath, readReferenceAudioAsBase64, validateInputFilePath } from "../src/core/media.js";
import { resolveProviderRoute } from "../src/core/router.js";

/**
 * 构造标准 8kHz 单声道 8-bit PCM WAV 字节流（零外部进程开销，且可被 ffprobe 精确识别真实秒数）。
 */
function makePcmWavBuffer(durationSeconds: number): Buffer {
  const sampleRate = 8000;
  const dataBytes = Math.max(1, Math.round(sampleRate * durationSeconds));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  const pcm = Buffer.alloc(dataBytes, 0x80);
  return Buffer.concat([header, pcm]);
}

describe("v1.4: Lyria 4 WAV response_format, Song Plan, audio reference & provenance", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v14-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends response_format audio/wav + reference audio to lyria-4, extracts Song Plan, saves .plan.md, and attaches provenance", async () => {
    const tmpDir = makeTempDir();
    const refWavPath = path.join(tmpDir, "motif-ref.wav");
    fs.writeFileSync(refWavPath, makePcmWavBuffer(4));

    let capturedBody: Record<string, unknown> | null = null;
    const returnedWav = makePcmWavBuffer(2);
    const planMarkdown = "## Song Plan\n- **BPM**: 124\n- **0:00-0:15 Intro**: Warm celesta & strings";

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "int_lyria4_001",
            steps: [
              {
                type: "model_output",
                content: [
                  { type: "text", text: planMarkdown },
                  {
                    type: "audio",
                    mime_type: "audio/wav",
                    data: returnedWav.toString("base64")
                  }
                ]
              }
            ]
          })
        );
      });
    });
    servers.push(server);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };

    const adapter = new GeminiApiAdapter({
      apiKey: "test-api-key",
      baseUrl: `http://127.0.0.1:${addr.port}`,
      proxy: null
    });

    const outPath = path.join(tmpDir, "lyria4-out.wav");
    const result = await adapter.generate(null, {
      provider: "gemini-api",
      prompt: "expand into a grand astral orchestral chorus",
      title: "Astral Chorus",
      referenceAudioPath: refWavPath,
      outputPath: outPath,
      savePlan: true,
      instrumental: true
    });

    expect(capturedBody).not.toBeNull();
    expect(capturedBody!["model"]).toBe("lyria-4");
    expect(capturedBody!["response_format"]).toEqual({
      type: "audio",
      mime_type: "audio/wav"
    });

    const inputBlocks = capturedBody!["input"] as Array<Record<string, unknown>>;
    expect(Array.isArray(inputBlocks)).toBe(true);
    expect(inputBlocks[0]?.["type"]).toBe("text");
    expect(inputBlocks[1]?.["type"]).toBe("audio");
    expect(inputBlocks[1]?.["mime_type"]).toBe("audio/wav");

    expect(result.estimatedUsdCost).toBe(0.1);
    expect(result.tracks).toHaveLength(1);
    const track = result.tracks[0]!;
    expect(track.songPlan).toBe(planMarkdown);
    expect(track.songPlanPath).toBe(`${outPath}.plan.md`);
    expect(fs.existsSync(`${outPath}.plan.md`)).toBe(true);
    expect(fs.readFileSync(`${outPath}.plan.md`, "utf8").trim()).toBe(planMarkdown);

    expect(track.provenance).toMatchObject({
      model: "lyria-4",
      verified: false,
      termsUrl: "https://ai.google.dev/gemini-api/terms"
    });
    expect(track.provenance?.watermarkNote).toContain("not cryptographically verified");
    expect(result.gflowAudio?.provenance?.verified).toBe(false);
    expect(result.gflowAudio?.provenance?.termsUrl).toBe("https://ai.google.dev/gemini-api/terms");
  });

  it("rejects incompatible or out-of-window --reference-audio combinations with charged='no' before calling API", async () => {
    const tmpDir = makeTempDir();
    const validRefPath = path.join(tmpDir, "valid-ref.wav");
    fs.writeFileSync(validRefPath, makePcmWavBuffer(4));

    const imgPath = path.join(tmpDir, "cover.png");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let requestCount = 0;
    const server = http.createServer((_req, res) => {
      requestCount += 1;
      res.writeHead(500);
      res.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };

    const adapter = new GeminiApiAdapter({
      apiKey: "test-api-key",
      baseUrl: `http://127.0.0.1:${addr.port}`,
      proxy: null
    });

    await expect(
      adapter.generate(null, {
        provider: "gemini-api",
        prompt: "conflict test",
        matchImagePath: imgPath,
        referenceAudioPath: validRefPath
      })
    ).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      charged: "no"
    });

    await expect(
      adapter.generate(null, {
        provider: "gemini-api",
        prompt: "wrong model test",
        apiModel: "lyria-3.5",
        referenceAudioPath: validRefPath
      })
    ).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      charged: "no"
    });

    if (detectFfmpegPath()) {
      const tooShortWav = path.join(tmpDir, "short-1s.wav");
      fs.writeFileSync(tooShortWav, makePcmWavBuffer(1));
      await expect(
        adapter.generate(null, {
          provider: "gemini-api",
          prompt: "too short reference",
          referenceAudioPath: tooShortWav
        })
      ).rejects.toMatchObject({
        code: "INVALID_CONFIG",
        charged: "no"
      });
    }

    expect(requestCount).toBe(0);
  });

  it("enforces allowPaidApi opt-in, FLOW_MUSIC_MAX_USD cap, input sandbox, and persists conservative provenance in library.json", async () => {
    const tmpDir = makeTempDir();
    const refPath = path.join(tmpDir, "ref.mp3");
    fs.writeFileSync(refPath, Buffer.alloc(1024, 0x55));

    // 默认未开启 allowPaidApi 时，拒绝静默切到付费 gemini-api
    try {
      resolveProviderRoute({
        provider: "auto",
        maxCredits: 5,
        hasGeminiApiKey: true,
        hasAudioReference: true
      });
      throw new Error("Expected resolveProviderRoute to reject without allowPaidApi");
    } catch (err) {
      expect(err).toBeInstanceOf(FlowMusicError);
      expect((err as FlowMusicError).charged).toBe("no");
      expect((err as FlowMusicError).message).toMatch(/explicit opt-in/i);
      expect((err as FlowMusicError).next_action).toMatch(/--allow-paid-api/);
    }

    const route = resolveProviderRoute({
      provider: "auto",
      maxCredits: 5,
      hasGeminiApiKey: true,
      hasAudioReference: true,
      allowPaidApi: true
    });
    expect(route.resolvedProvider).toBe("gemini-api");

    expect(() =>
      resolveProviderRoute({
        provider: "auto",
        maxCredits: 5,
        hasGeminiApiKey: false,
        hasAudioReference: true,
        allowPaidApi: true
      })
    ).toThrow(FlowMusicError);

    // 美元预算上限守卫（maxUsd = 0.15）：2 个 lyria-4 变体预估 $0.20 应零扣费拦截
    const tightUsdBudget = new BudgetGuard({ noSpend: false, maxCredits: 10, maxUsd: 0.15 });
    expect(() =>
      buildGenerateDryRunReport({
        budget: tightUsdBudget,
        estimatedCredits: 1,
        operationLabel: "test_usd_cap_exceeded",
        request: {
          provider: "gemini-api",
          prompt: "two variants over USD cap",
          referenceAudioPath: refPath,
          variants: 2,
          outputDir: tmpDir
        }
      })
    ).toThrow(/FLOW_MUSIC_MAX_USD/);

    // 输入路径沙箱：允许读取白名单目录内文件，零扣费拒绝越界文件
    const sandboxSubDir = path.join(tmpDir, "allowed-inputs");
    fs.mkdirSync(sandboxSubDir, { recursive: true });
    const insideRef = path.join(sandboxSubDir, "inside.mp3");
    fs.writeFileSync(insideRef, Buffer.alloc(256, 0x33));
    expect(validateInputFilePath(insideRef, [sandboxSubDir])).toBe(insideRef);
    expect(() => readReferenceAudioAsBase64(refPath, [sandboxSubDir])).toThrow(/FLOW_MUSIC_ALLOWED_INPUT_DIR/);

    const budget = new BudgetGuard({ noSpend: false, maxCredits: 10, maxUsd: 1.0 });
    const dryRun = buildGenerateDryRunReport({
      budget,
      estimatedCredits: 1,
      operationLabel: "test_dry_run",
      request: {
        provider: "gemini-api",
        prompt: "two variants with reference audio",
        referenceAudioPath: refPath,
        variants: 2,
        outputDir: tmpDir,
        savePlan: true
      }
    });
    expect(dryRun.apiModel).toBe("lyria-4");
    expect(dryRun.estimatedUsdCost).toBe(0.2);
    expect(dryRun.maxUsd).toBe(1.0);
    expect(dryRun.savePlan).toBe(true);

    const ledgerPath = path.join(tmpDir, "jobs.jsonl");
    const libraryPath = path.join(tmpDir, "library.json");
    const outTrackPath = path.join(tmpDir, "flow-track.mp3");
    fs.writeFileSync(outTrackPath, Buffer.alloc(512, 0xaa));

    const batchRes = await runTrackedGenerationBatch({
      ledgerPath,
      libraryPath,
      budget,
      estimatedCredits: 5,
      operationLabel: "test_provenance_batch",
      request: {
        provider: "flowmusic",
        prompt: "warm piano loop",
        title: "Warm Piano",
        outputPath: outTrackPath
      },
      executeVariant: async () => ({
        provider: "flowmusic",
        creditsUsed: 5,
        tracks: [
          {
            trackId: "flow-track-001",
            provider: "flowmusic",
            title: "Warm Piano",
            localPath: outTrackPath
          }
        ]
      })
    });

    expect(batchRes.tracks[0]?.provenance?.verified).toBe(false);
    const indexed = readLibraryTracks(libraryPath);
    expect(indexed).toHaveLength(1);
    expect(indexed[0]?.provenance?.verified).toBe(false);
    expect(indexed[0]?.provenance?.model).toBe("lyria-flowmusic-web");
    expect(indexed[0]?.provenance?.termsUrl).toBe("https://www.flowmusic.app/");
  });

  it("sends audio/mp3 (not audio/mpeg) in response_format for MP3 requests and surfaces Free Tier limit:0 diagnostics on HTTP 429", async () => {
    let lastRequestBody: Record<string, unknown> | null = null;
    let returnFreeTier429 = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        lastRequestBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (returnFreeTier429) {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "Rate limit exceeded for model lyria-4 (limit: 0 requests per day on Free Tier). Please upgrade your tier at https://aistudio.google.com/rate-limit.",
                code: "too_many_requests"
              }
            })
          );
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "int_mp3_ok",
            outputs: [
              {
                type: "audio",
                mime_type: "audio/mp3",
                data: Buffer.alloc(512, 0x77).toString("base64")
              }
            ]
          })
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };

    const adapter = new GeminiApiAdapter({
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${addr.port}`,
      proxy: null
    });

    const okRes = await adapter.generate(null, {
      provider: "gemini-api",
      prompt: "lofi beat",
      format: "mp3"
    });
    expect(lastRequestBody?.["response_format"]).toEqual({
      type: "audio",
      mime_type: "audio/mp3"
    });
    expect(okRes.tracks[0]?.mimeType).toBe("audio/mpeg");

    returnFreeTier429 = true;
    await expect(
      adapter.generate(null, {
        provider: "gemini-api",
        apiModel: "lyria-4",
        prompt: "epic orchestra"
      })
    ).rejects.toMatchObject({
      code: "RATE_LIMITED",
      charged: "no",
      message: expect.stringMatching(/Paid Tier/i),
      next_action: expect.stringMatching(/aistudio\.google\.com\/rate-limit/)
    });
  });
});
