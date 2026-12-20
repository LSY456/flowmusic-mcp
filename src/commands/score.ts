import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { FlowMusicError } from "../core/errors.js";
import { loadGflowManifestForScore } from "../core/gflow-manifest.js";
import { validateInputFilePath } from "../core/media.js";
import { SerialTaskQueue } from "../core/queue.js";
import {
  buildCueSegmentsFromClips,
  executeCueSheetScore,
  planCueSheet,
  type CueSegmentInput,
  type CueSheetRequest
} from "../core/score.js";
import type { AudioFormat, BgmPresetId, ProviderSelection, QualityTier } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

function loadCueSegmentsFromPlanFile(planPath: string): {
  segments: CueSegmentInput[];
  crossfadeSeconds?: number;
  targetLufs?: number;
  provider?: ProviderSelection;
  tier?: QualityTier;
  format?: AudioFormat;
  reuseLocal?: boolean;
} {
  const resolved = validateInputFilePath(planPath);
  if (!fs.existsSync(resolved)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Cue sheet plan file does not exist: ${resolved}`,
      charged: "no",
      next_action: "Verify the --plan JSON file path and retry."
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Cue sheet plan file "${resolved}" is not valid JSON.`,
      charged: "no",
      next_action: "Fix the JSON syntax in your cue sheet file and retry.",
      cause: err
    });
  }

  if (Array.isArray(parsed)) {
    return { segments: parsed as CueSegmentInput[] };
  }
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { segments?: unknown }).segments)) {
    const obj = parsed as Record<string, unknown>;
    return {
      segments: obj.segments as CueSegmentInput[],
      crossfadeSeconds: typeof obj.crossfadeSeconds === "number" ? obj.crossfadeSeconds : undefined,
      targetLufs: typeof obj.targetLufs === "number" ? obj.targetLufs : undefined,
      provider:
        obj.provider === "flowmusic" ||
        obj.provider === "gemini-music" ||
        obj.provider === "gemini-api" ||
        obj.provider === "auto"
          ? obj.provider
          : undefined,
      tier: obj.tier === "draft" || obj.tier === "studio" ? obj.tier : undefined,
      format: obj.format === "mp3" || obj.format === "wav" ? obj.format : undefined,
      reuseLocal: typeof obj.reuseLocal === "boolean" ? obj.reuseLocal : undefined
    };
  }

  throw new FlowMusicError({
    code: "INVALID_CONFIG",
    message: `Cue sheet plan "${resolved}" must be a JSON array of segments or an object with a "segments" array.`,
    charged: "no",
    next_action: 'Format the plan file as { "segments": [{ "prompt": "...", "durationSeconds": 10 }] }.'
  });
}

export async function runScoreCommand(options: {
  plan?: string;
  clips?: string;
  gflowManifest?: string;
  singleArc?: boolean;
  prompt?: string;
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
  out: string;
  provider?: ProviderSelection;
  tier?: QualityTier;
  crossfade?: number;
  targetLufs?: number;
  format?: AudioFormat;
  reuseLocal?: boolean;
  video?: string;
  videoOut?: string;
  replaceAudio?: boolean;
  duck?: boolean;
  dryRun?: boolean;
  allowPaidApi?: boolean;
  noSpend?: boolean;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  if (!options.plan && !options.clips && !options.gflowManifest) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: "Either --plan <cue.json>, --clips <a.mp4,b.mp4,...>, or --gflow-manifest <movie.toml> is required.",
      charged: "no",
      next_action: "Pass --plan ./cue.json, --clips ./clip1.mp4,./clip2.mp4, or --gflow-manifest ./movie.toml."
    });
  }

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

  let clipPaths: string[] | undefined;
  let planFile: ReturnType<typeof loadCueSegmentsFromPlanFile>;
  if (options.gflowManifest) {
    const loaded = await loadGflowManifestForScore({
      manifestPath: options.gflowManifest,
      bgmPreset: options.bgmPreset,
      instrumental: options.instrumental,
      promptOverride: options.prompt,
      excludeOutputPath: options.videoOut
    });
    clipPaths = loaded.clipPaths;
    planFile = { segments: loaded.segments };
  } else if (options.plan) {
    planFile = loadCueSegmentsFromPlanFile(options.plan);
  } else {
    clipPaths = (options.clips ?? "")
      .split(/[,;]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const prompts = options.prompt
      ? options.prompt.split("|").map((p) => p.trim()).filter(Boolean)
      : undefined;
    const segments = await buildCueSegmentsFromClips({
      clipPaths,
      prompts,
      bgmPreset: options.bgmPreset,
      instrumental: options.instrumental
    });
    planFile = { segments };
  }

  const request: CueSheetRequest = {
    segments: planFile.segments,
    outputPath: options.out,
    crossfadeSeconds: options.crossfade ?? planFile.crossfadeSeconds,
    targetLufs: options.targetLufs ?? planFile.targetLufs,
    provider: options.provider ?? planFile.provider ?? "auto",
    tier: options.tier ?? planFile.tier,
    format: options.format ?? planFile.format,
    reuseLocal: options.reuseLocal ?? planFile.reuseLocal ?? true,
    singleArc: options.singleArc,
    allowPaidApi: config.allowPaidApi,
    clipPaths,
    videoPath: options.video,
    mixedVideoOutputPath: options.videoOut,
    replaceAudio: options.replaceAudio,
    duck: options.duck,
    dryRun: options.dryRun
  };

  if (options.dryRun) {
    const report = planCueSheet({
      request,
      budget,
      libraryPath: config.libraryPath,
      allowedOutputDir: config.allowedOutputDir,
      operationLabel: "cli_score"
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry(config);

  const result = await executeCueSheetScore({
    request,
    ledgerPath: config.jobsLedgerPath,
    libraryPath: config.libraryPath,
    allowedOutputDir: config.allowedOutputDir,
    budget,
    operationLabel: "cli_score",
    executeGenerate: (provider, variantReq, segmentIndex) =>
      queue.enqueue({
        label: `score:${provider}:seg${segmentIndex}`,
        billed: true,
        run: async () => {
          const adapter = registry.get(provider);
          if (adapter.requiresBrowser === false) {
            return await adapter.generate(null as unknown as Page, variantReq);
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
            return await adapter.generate(page, variantReq);
          } finally {
            await session.close().catch(() => {});
          }
        }
      })
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
