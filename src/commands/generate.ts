import type { Page } from "playwright-core";
import { detectLocalBrowser, launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { getDefaultEstimatedCredits, resolveRuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { buildGenerateDryRunReport, runTrackedGenerationBatch } from "../core/ledger.js";
import { SerialTaskQueue } from "../core/queue.js";
import { resolveProviderRoute } from "../core/router.js";
import type {
  AudioFormat,
  BgmPresetId,
  GenerateMusicRequest,
  LyriaApiModelId,
  ProviderSelection,
  QualityTier
} from "../core/types.js";
import { probeVideoMetadata } from "../core/video.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runGenerateCommand(options: {
  provider: ProviderSelection;
  tier?: QualityTier;
  prompt: string;
  title?: string;
  bgmPreset?: BgmPresetId;
  duration?: number;
  fitDuration?: boolean;
  matchVideo?: string;
  matchImage?: string;
  referenceAudio?: string;
  apiModel?: LyriaApiModelId;
  previousInteractionId?: string;
  savePlan?: boolean;
  seamlessLoop?: boolean;
  loopCrossfade?: boolean;
  targetLufs?: number;
  variants?: number;
  dryRun?: boolean;
  instrumental?: boolean;
  out?: string;
  outDir?: string;
  format?: AudioFormat;
  estimatedCredits?: number;
  allowPaidApi?: boolean;
  noSpend?: boolean;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({
    noSpend: options.noSpend,
    allowPaidApi: options.allowPaidApi,
    userDataDir: options.userDataDir
  });
  const budget = new BudgetGuard({
    noSpend: config.noSpend,
    maxCredits: config.maxCredits,
    maxUsd: config.maxUsd
  });
  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry(config);
  const localBrowser = detectLocalBrowser(config.chromePath);
  const route = resolveProviderRoute({
    provider: options.provider,
    tier: options.tier,
    format: options.format,
    outputPath: options.out,
    variants: options.variants,
    maxCredits: config.maxCredits,
    noSpend: config.noSpend,
    estimatedCreditsOverride: options.estimatedCredits,
    hasGeminiApiKey: Boolean(config.geminiApiKey),
    hasLocalBrowser: Boolean(localBrowser),
    hasImageReference: Boolean(options.matchImage),
    hasAudioReference: Boolean(options.referenceAudio),
    allowPaidApi: config.allowPaidApi
  });
  const resolvedProvider = route.resolvedProvider;
  const adapter = registry.get(resolvedProvider);

  const estimatedCredits =
    options.estimatedCredits ?? route.estimatedCreditsPerTrack ?? getDefaultEstimatedCredits(resolvedProvider);
  let resolvedDuration = options.duration;
  let resolvedFitDuration = options.fitDuration;
  if (options.matchVideo) {
    const videoMeta = await probeVideoMetadata(options.matchVideo);
    resolvedDuration = videoMeta.durationSeconds;
    resolvedFitDuration = true;
  }

  const request: GenerateMusicRequest = {
    provider: resolvedProvider,
    prompt: options.prompt,
    title: options.title,
    bgmPreset: options.bgmPreset,
    durationSeconds: resolvedDuration,
    fitDuration: resolvedFitDuration,
    matchVideoPath: options.matchVideo,
    matchImagePath: options.matchImage,
    referenceAudioPath: options.referenceAudio,
    apiModel: options.apiModel,
    previousInteractionId: options.previousInteractionId,
    savePlan: options.savePlan,
    seamlessLoop: options.seamlessLoop,
    loopCrossfade: options.loopCrossfade,
    targetLufs: options.targetLufs,
    variants: options.variants,
    dryRun: options.dryRun,
    instrumental: options.instrumental,
    outputPath: options.out,
    outputDir: options.outDir,
    format: options.format,
    estimatedCredits
  };

  if (options.dryRun) {
    const preview = buildGenerateDryRunReport({
      allowedOutputDir: config.allowedOutputDir,
      budget,
      request,
      estimatedCredits,
      operationLabel: `cli_generate:${resolvedProvider}`
    });
    if (options.provider === "auto" || options.tier) {
      preview.routing = route;
    }
    process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    return;
  }

  const result = await runTrackedGenerationBatch({
    ledgerPath: config.jobsLedgerPath,
    libraryPath: config.libraryPath,
    allowedOutputDir: config.allowedOutputDir,
    budget,
    request,
    estimatedCredits,
    operationLabel: `cli_generate:${resolvedProvider}`,
    executeVariant: (variantRequest, variantIndex) =>
      queue.enqueue({
        label: `generate:${resolvedProvider}:v${variantIndex}`,
        billed: true,
        run: async () => {
          if (adapter.requiresBrowser === false) {
            return await adapter.generate(null as unknown as Page, variantRequest);
          }
          const session = await launchPersistentBrowser({
            userDataDir: config.userDataDir,
            proxy: config.proxy,
            chromePath: config.chromePath,
            cdpUrl: config.cdpUrl,
            headless: !options.headed
          });
          try {
            const page = await resolveWorkingPage(session);
            return await adapter.generate(page, variantRequest);
          } finally {
            await session.close().catch(() => {});
          }
        }
      })
  });

  if (options.provider === "auto" || options.tier) {
    result.routing = route;
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
