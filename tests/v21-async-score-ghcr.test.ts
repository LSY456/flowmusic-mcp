import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import type { MusicProviderAdapter } from "../src/adapters/base.js";
import { resolveRuntimeConfig } from "../src/config/env.js";
import { BudgetGuard } from "../src/core/budget.js";
import { detectFfmpegPath } from "../src/core/media.js";
import { executeCueSheetScore, type CueSheetProgressEvent } from "../src/core/score.js";
import { createAsyncJobStore } from "../src/mcp/jobs.js";
import { createFlowMusicMcpServer } from "../src/mcp/server.js";
import { ALL_TOOL_METADATA } from "../src/mcp/tools.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const ffmpegBin = detectFfmpegPath();
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v21-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.1: score progress notifications, async job mode, GHCR release workflow & doc parity", () => {
  it("aligns GHCR release workflow permissions, smoke test, and 15-tool README inventory", () => {
    const releaseYml = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    const readmeEn = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const readmeZh = fs.readFileSync(path.join(ROOT, "README.zh-CN.md"), "utf8");

    expect(releaseYml).toContain("packages: write");
    expect(releaseYml).toContain("timeout-minutes: 20");
    expect(releaseYml).toContain("docker/setup-qemu-action@v3");
    expect(releaseYml).toContain("docker/setup-buildx-action@v3");
    expect(releaseYml).toContain("docker/login-action@v3");
    expect(releaseYml).toContain("tr '[:upper:]' '[:lower:]'");
    expect(releaseYml).toContain("doctor --provider gemini-api --json");
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM node:22-alpine AS builder");
    expect(dockerfile).toContain("FROM --platform=$BUILDPLATFORM node:22-alpine AS prod-deps");

    expect(readmeEn).toContain("ghcr.io/lsy456/flowmusic-mcp:latest");
    expect(readmeZh).toContain("ghcr.io/lsy456/flowmusic-mcp:latest");

    // 双语 README 工具表必须覆盖全部 15 个注册工具（含 flowmusic_beat_cut）
    for (const tool of ALL_TOOL_METADATA) {
      expect(readmeEn).toContain(`\`${tool.name}\``);
      expect(readmeZh).toContain(`\`${tool.name}\``);
    }
  });

  it.skipIf(!ffmpegBin)(
    "emits ordered progress events in executeCueSheetScore, ignores callback errors, and persists <jobId>:seg<n> ledger keys",
    async () => {
      const dir = createTempDir();
      const ledgerPath = path.join(dir, "jobs.jsonl");
      const libraryPath = path.join(dir, "library.json");
      const templateWav = path.join(dir, "template.wav");

      execFileSync(
        ffmpegBin!,
        ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=523.25:duration=4", templateWav],
        { timeout: 15_000 }
      );

      const events: CueSheetProgressEvent[] = [];
      const outputPath = path.join(dir, "scored.wav");

      const result = await executeCueSheetScore({
        request: {
          segments: [
            {
              id: "act-1",
              title: "Act 1",
              audioPath: templateWav,
              durationSeconds: 2.5
            },
            {
              id: "act-2",
              title: "Act 2",
              prompt: "gentle celesta chime",
              durationSeconds: 2.5,
              provider: "flowmusic",
              reuseLocal: false
            }
          ],
          outputPath,
          crossfadeSeconds: 0.5
        },
        ledgerPath,
        libraryPath,
        budget: new BudgetGuard({ noSpend: false, maxCredits: 10 }),
        operationLabel: "test:v21-progress",
        jobId: "score-job-999",
        onProgress: (ev) => {
          events.push(ev);
          if (ev.step === 1) {
            throw new Error("Simulated transient progress notification failure");
          }
        },
        executeGenerate: async (_provider, req) => {
          fs.copyFileSync(templateWav, req.outputPath!);
          return {
            provider: "flowmusic",
            tracks: [
              {
                trackId: "flow-act2-track",
                provider: "flowmusic",
                title: req.title,
                localPath: req.outputPath,
                durationSeconds: 4,
                instrumental: true
              }
            ],
            creditsUsed: 5
          };
        }
      });

      expect(fs.existsSync(result.outputPath)).toBe(true);
      expect(events[0]?.phase).toBe("plan");
      expect(events.at(-1)?.phase).toBe("done");
      expect(events.at(-1)?.step).toBe(events.at(-1)?.totalSteps);

      // 模拟 MCP 进程重启：全新的 AsyncJobStore 应能凭 score-job-999 从 jobs.jsonl 找回 :seg2 扣费记录
      const restartedStore = createAsyncJobStore();
      const recovered = restartedStore.getJob("score-job-999", ledgerPath);
      expect(recovered).not.toBeNull();
      expect(recovered?.kind).toBe("score");
      expect(recovered?.status).toBe("succeeded");
      expect(recovered?.result?.creditsUsed).toBe(5);
      expect(recovered?.result?.tracks[0]?.trackId).toBe("flow-act2-track");
    }
  );

  it.skipIf(!ffmpegBin)(
    "streams MCP notifications/progress and supports async:true + flowmusic_job_status polling on flowmusic_score_video",
    async () => {
      const dir = createTempDir();
      const templateWav = path.join(dir, "mock-gen.wav");
      execFileSync(
        ffmpegBin!,
        ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", templateWav],
        { timeout: 15_000 }
      );

      const config = resolveRuntimeConfig(
        { noSpend: false, maxCredits: 10 },
        {
          FLOW_MUSIC_LEDGER_PATH: path.join(dir, "jobs.jsonl"),
          FLOW_MUSIC_LIBRARY_PATH: path.join(dir, "library.json"),
          FLOW_MUSIC_ALLOWED_OUTPUT_DIR: dir,
          FLOW_MUSIC_ALLOWED_INPUT_DIR: dir
        }
      );

      const bundle = createFlowMusicMcpServer(config);
      const stubAdapter: MusicProviderAdapter = {
        descriptor: {
          id: "gemini-api",
          displayName: "Stub Headless Adapter",
          baseUrl: "https://example.invalid",
          protocolReady: true
        },
        requiresBrowser: false,
        async checkAuth() {
          return { provider: "gemini-api", authenticated: true, message: "ok" };
        },
        async generate(_page, req) {
          fs.copyFileSync(templateWav, req.outputPath!);
          return {
            provider: "gemini-api",
            tracks: [
              {
                trackId: "stub-track-1",
                provider: "gemini-api",
                title: req.title,
                localPath: req.outputPath,
                durationSeconds: 4,
                instrumental: true
              }
            ],
            creditsUsed: 0,
            estimatedUsdCost: 0.04
          };
        },
        async download() {
          throw new Error("not used");
        }
      };
      bundle.registry.register(stubAdapter);

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "v21-test-client", version: "1.0.0" });
      await Promise.all([bundle.server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        // 1) 同步模式携带 progressToken：验证收到多条实时 notifications/progress
        const progressUpdates: Array<{ progress: number; total?: number; message?: string }> = [];
        const syncOut = path.join(dir, "sync-score.wav");
        const syncRes = await client.callTool(
          {
            name: "flowmusic_score_video",
            arguments: {
              segments: [
                { id: "s1", audioPath: templateWav, durationSeconds: 2 },
                { id: "s2", prompt: "ambient pad", durationSeconds: 2, provider: "gemini-api", reuseLocal: false }
              ],
              outputPath: syncOut,
              crossfadeSeconds: 0.5
            }
          },
          undefined,
          {
            onprogress: (p) => {
              progressUpdates.push(p);
            }
          }
        );

        const syncJson = JSON.parse((syncRes.content as Array<{ text: string }>)[0]!.text) as {
          ok: boolean;
          result: { outputPath: string };
        };
        expect(syncJson.ok).toBe(true);
        expect(fs.existsSync(syncJson.result.outputPath)).toBe(true);
        expect(progressUpdates.length).toBeGreaterThanOrEqual(3);

        // 2) async: true 超预算时必须在前景当场拒绝（charged: "no"），绝不入队
        const overBudgetRes = await client.callTool({
          name: "flowmusic_score_video",
          arguments: {
            segments: [
              { id: "b1", prompt: "act 1", durationSeconds: 3, provider: "flowmusic", reuseLocal: false },
              { id: "b2", prompt: "act 2", durationSeconds: 3, provider: "flowmusic", reuseLocal: false },
              { id: "b3", prompt: "act 3", durationSeconds: 3, provider: "flowmusic", reuseLocal: false }
            ],
            outputPath: path.join(dir, "blocked.mp3"),
            async: true
          }
        });
        expect(overBudgetRes.isError).toBe(true);
        const overBudgetJson = JSON.parse((overBudgetRes.content as Array<{ text: string }>)[0]!.text) as {
          ok: boolean;
          error: { code: string; charged: string };
        };
        expect(overBudgetJson.error.code).toBe("BUDGET_LIMIT_EXCEEDED");
        expect(overBudgetJson.error.charged).toBe("no");

        // 3) async: true 合法任务：立即返回 jobId，并通过 flowmusic_job_status 轮询拿到最终 scoreResult
        const asyncOut = path.join(dir, "async-score.wav");
        const submitRes = await client.callTool({
          name: "flowmusic_score_video",
          arguments: {
            segments: [
              { id: "a1", audioPath: templateWav, durationSeconds: 2 },
              { id: "a2", prompt: "warm strings", durationSeconds: 2, provider: "gemini-api", reuseLocal: false }
            ],
            outputPath: asyncOut,
            crossfadeSeconds: 0.5,
            async: true
          }
        });
        const submitJson = JSON.parse((submitRes.content as Array<{ text: string }>)[0]!.text) as {
          ok: boolean;
          jobId: string;
          kind: string;
        };
        expect(submitJson.ok).toBe(true);
        expect(submitJson.kind).toBe("score");
        expect(submitJson.jobId).toBeTruthy();

        let finalJob: {
          status: string;
          kind: string;
          scoreResult?: { outputPath: string; totalSegments?: number };
        } | null = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const pollRes = await client.callTool({
            name: "flowmusic_job_status",
            arguments: { jobId: submitJson.jobId }
          });
          const pollJson = JSON.parse((pollRes.content as Array<{ text: string }>)[0]!.text) as {
            ok: boolean;
            job: NonNullable<typeof finalJob>;
          };
          if (pollJson.job.status === "succeeded" || pollJson.job.status === "failed") {
            finalJob = pollJson.job;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }

        expect(finalJob?.status).toBe("succeeded");
        expect(finalJob?.kind).toBe("score");
        expect(finalJob?.scoreResult?.outputPath).toBe(path.resolve(asyncOut));
        expect(fs.existsSync(asyncOut)).toBe(true);
      } finally {
        await client.close().catch(() => {});
        await bundle.close();
      }
    }
  );
});
