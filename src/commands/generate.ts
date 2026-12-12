import crypto from "node:crypto";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK, resolveRuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { isFlowMusicError } from "../core/errors.js";
import { appendJobRecord } from "../core/ledger.js";
import { applyBgmPreset } from "../core/media.js";
import { SerialTaskQueue } from "../core/queue.js";
import type { AudioFormat, BgmPresetId, JobLedgerRecord, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runGenerateCommand(options: {
  provider: ProviderId;
  prompt: string;
  title?: string;
  bgmPreset?: BgmPresetId;
  duration?: number;
  instrumental?: boolean;
  out?: string;
  outDir?: string;
  format?: AudioFormat;
  estimatedCredits?: number;
  noSpend?: boolean;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({
    noSpend: options.noSpend,
    userDataDir: options.userDataDir
  });
  const budget = new BudgetGuard({
    noSpend: config.noSpend,
    maxCredits: config.maxCredits
  });
  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry();

  const estimatedCredits = options.estimatedCredits ?? DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK;
  budget.assertCanSpend(estimatedCredits, `cli_generate:${options.provider}`);
  const adapter = registry.get(options.provider);

  const prepared = applyBgmPreset(options.prompt, options.bgmPreset, options.instrumental);
  const now = new Date().toISOString();
  const baseLedgerRecord: JobLedgerRecord = {
    jobKey: crypto.randomUUID(),
    provider: options.provider,
    status: "submitted",
    prompt: prepared.prompt,
    title: options.title?.trim() || "Untitled",
    instrumental: prepared.instrumental,
    estimatedCredits,
    createdAt: now,
    updatedAt: now
  };

  // 在发起网络生成前写入账本，防止进程异常退出后丢失追踪线索
  appendJobRecord(config.jobsLedgerPath, baseLedgerRecord);

  try {
    const result = await queue.enqueue({
      label: `generate:${options.provider}`,
      billed: true,
      run: async () => {
        const session = await launchPersistentBrowser({
          userDataDir: config.userDataDir,
          proxy: config.proxy,
          chromePath: config.chromePath,
          cdpUrl: config.cdpUrl,
          headless: !options.headed
        });
        try {
          const page = session.context.pages()[0] ?? (await session.context.newPage());
          return await adapter.generate(page, {
            provider: options.provider,
            prompt: options.prompt,
            title: options.title,
            bgmPreset: options.bgmPreset,
            durationSeconds: options.duration,
            instrumental: options.instrumental,
            outputPath: options.out,
            outputDir: options.outDir,
            format: options.format,
            estimatedCredits
          });
        } finally {
          await session.close().catch(() => {});
        }
      }
    });

    const primaryTrack = result.tracks[0];
    appendJobRecord(config.jobsLedgerPath, {
      ...baseLedgerRecord,
      status: "succeeded",
      updatedAt: new Date().toISOString(),
      trackId: primaryTrack?.trackId,
      operationId: primaryTrack?.operationId,
      conversationId: primaryTrack?.conversationId,
      localPath: primaryTrack?.localPath,
      creditsUsed: result.creditsUsed,
      charged: result.creditsUsed === 0 ? "no" : "yes"
    });

    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    const errorCode = isFlowMusicError(err) ? err.code : "TASK_FAILED";
    const charged = isFlowMusicError(err) ? err.charged : "maybe";
    const errorMessage = err instanceof Error ? err.message : String(err);

    appendJobRecord(config.jobsLedgerPath, {
      ...baseLedgerRecord,
      status: "failed",
      updatedAt: new Date().toISOString(),
      errorCode,
      errorMessage,
      charged
    });

    throw err;
  }
}
