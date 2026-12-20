#!/usr/bin/env node
import { Command } from "commander";
import { runAuthLogin, runAuthStatus } from "./commands/auth.js";
import { runBeatCutCommand } from "./commands/beat-cut.js";
import { runBeatsCommand } from "./commands/beats.js";
import { runCreditsCommand } from "./commands/credits.js";
import { runDoctor } from "./commands/doctor.js";
import { runDownloadCommand } from "./commands/download.js";
import { runGenerateCommand } from "./commands/generate.js";
import { runHistoryCommand } from "./commands/history.js";
import {
  runLibraryListCommand,
  runLibrarySearchCommand,
  runLibrarySyncCommand,
  runLibraryTagCommand
} from "./commands/library.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runMixCommand } from "./commands/mix.js";
import { runPluginInstallCommand, type PluginInstallTarget } from "./commands/plugin.js";
import { runPreviewCommand } from "./commands/preview.js";
import { runProbe } from "./commands/probe.js";
import { runRecoverCommand } from "./commands/recover.js";
import { runScoreCommand } from "./commands/score.js";
import {
  PACKAGE_VERSION,
  parseCliNonNegativeInt,
  parseCliNonNegativeNumber,
  parseCliPositiveInt,
  parseCliTargetLufs
} from "./config/env.js";
import { isFlowMusicError } from "./core/errors.js";
import type {
  AudioFormat,
  BgmPresetId,
  LyriaApiModelId,
  ProviderId,
  ProviderSelection,
  QualityTier
} from "./core/types.js";

function parseProvider(value: string): ProviderId {
  if (value === "flowmusic" || value === "gemini-music" || value === "gemini-api") {
    return value;
  }
  throw new Error(`Unsupported provider "${value}". Use "flowmusic", "gemini-music", or "gemini-api".`);
}

function parseProviderSelection(value: string): ProviderSelection {
  if (value === "flowmusic" || value === "gemini-music" || value === "gemini-api" || value === "auto") {
    return value;
  }
  throw new Error(`Unsupported provider "${value}". Use "flowmusic", "gemini-music", "gemini-api", or "auto".`);
}

function parseLyriaApiModel(value: string): LyriaApiModelId {
  if (value === "lyria-3-clip-preview" || value === "lyria-3.5" || value === "lyria-4") {
    return value;
  }
  throw new Error(`Unsupported API model "${value}". Use "lyria-3-clip-preview", "lyria-3.5", or "lyria-4".`);
}

function parseQualityTier(value: string): QualityTier {
  if (value === "draft" || value === "studio") {
    return value;
  }
  throw new Error(`Unsupported tier "${value}". Use "draft" or "studio".`);
}

function parseFormat(value: string): AudioFormat {
  if (value === "mp3" || value === "wav") {
    return value;
  }
  throw new Error(`Unsupported format "${value}". Use "mp3" or "wav".`);
}

function parseBgmPreset(value: string): BgmPresetId {
  if (value === "vlog" || value === "cinematic" || value === "upbeat" || value === "ambient") {
    return value;
  }
  throw new Error(`Unsupported bgm preset "${value}". Use "vlog", "cinematic", "upbeat", or "ambient".`);
}

function parsePluginTarget(value: string): PluginInstallTarget {
  if (value === "antigravity" || value === "claude" || value === "cursor" || value === "dir") {
    return value;
  }
  throw new Error(`Unsupported plugin target "${value}". Use "antigravity", "claude", "cursor", or "dir".`);
}

const program = new Command();

program
  .name("flowmusic")
  .description("Unofficial CLI & MCP Server for Google Flow Music and Gemini Music (Lyria 3.5)")
  .version(PACKAGE_VERSION);

program
  .command("doctor")
  .description("Check Node.js, local Chrome/Edge, proxy reachability, and profile configuration")
  .option("--json", "Output report as JSON", false)
  .option("--deep", "Also run zero-credit, read-only canary checks against Flow Music and Gemini Music", false)
  .option("-p, --provider <provider>", "Limit --deep checks to one provider: flowmusic | gemini-music", parseProvider)
  .option("--headed", "Show the browser window during --deep checks", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .option("--no-spend", "Evaluate config with --no-spend enabled")
  .action(
    async (opts: {
      json: boolean;
      deep: boolean;
      provider?: ProviderId;
      headed: boolean;
      userDataDir?: string;
      spend: boolean;
    }) => {
      const report = await runDoctor({
        json: opts.json,
        noSpend: opts.spend === false,
        deep: opts.deep,
        provider: opts.provider,
        headed: opts.headed,
        userDataDir: opts.userDataDir
      });
      if (!report.ok) {
        process.exitCode = 1;
      }
    }
  );

const authCmd = program.command("auth").description("Manage persistent browser login state");

authCmd
  .command("login")
  .description("Open local Chrome/Edge with persistent profile to sign in interactively")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; userDataDir?: string }) => {
    await runAuthLogin(opts);
  });

authCmd
  .command("status")
  .description("Check whether the persistent profile appears authenticated for a provider")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--headed", "Show browser window during check", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; headed: boolean; userDataDir?: string }) => {
    await runAuthStatus(opts);
  });

program
  .command("credits")
  .description("Check remaining credits for a provider (zero credit cost)")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--headed", "Show browser window during check", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; headed: boolean; userDataDir?: string }) => {
    await runCreditsCommand(opts);
  });

program
  .command("history")
  .description("List recent generated tracks and clip IDs (zero credit cost)")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-l, --limit <n>", "Maximum number of tracks to list", (v) => parseCliPositiveInt(v, "--limit"), 20)
  .option("--offset <n>", "Pagination offset", (v) => parseCliNonNegativeInt(v, "--offset"), 0)
  .option("--headed", "Show browser window during fetch", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      provider: ProviderId;
      limit: number;
      offset: number;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runHistoryCommand(opts);
    }
  );

program
  .command("generate")
  .description("Generate music via Flow Music (protected by BudgetGuard, local ledger, and non-retrying serial queue)")
  .requiredOption("--prompt <text>", "Musical style/mood/instrumentation prompt")
  .option(
    "-p, --provider <provider>",
    "Target provider: flowmusic | gemini-music | gemini-api | auto",
    parseProviderSelection,
    "flowmusic"
  )
  .option("--tier <tier>", "Quality/cost tier for --provider auto: draft (0 credits) | studio (Flow Music)", parseQualityTier)
  .option("--api-model <model>", "Official Gemini API Lyria model: lyria-3-clip-preview | lyria-3.5 | lyria-4", parseLyriaApiModel)
  .option("--previous-interaction-id <id>", "Previous Gemini API interaction ID for multi-turn track editing (lyria-4)")
  .option("--title <title>", "Optional track title")
  .option("--bgm-preset <preset>", "Optional video BGM preset: vlog | cinematic | upbeat | ambient", parseBgmPreset)
  .option("--duration <seconds>", "Optional target track duration in seconds", (v) =>
    parseCliPositiveInt(v, "--duration")
  )
  .option("--fit-duration", "Trim and fade out downloaded audio to exact --duration using local ffmpeg", false)
  .option("--match-video <file>", "Inspect local video duration via ffprobe and auto-fit audio to match it")
  .option("--match-image <file>", "Pass a local reference image (.jpg/.png/.webp) for multimodal BGM generation on gemini-api")
  .option("--reference-audio <file>", "Pass a local purely instrumental reference clip (.wav/.mp3, 3s..300s) for lyria-4 on gemini-api")
  .option("--save-plan", "Save structured Markdown Song Plan & lyrics sidecar (<out>.plan.md) when returned by lyria-4", false)
  .option("--seamless-loop", "Create a tail-to-head crossfaded seamless loop (ideal for live wallpapers & 3D loops)", false)
  .option("--loop-crossfade", "Loop and crossfade short tracks to reach a longer target duration", false)
  .option(
    "--target-lufs <lufs>",
    "Normalize downloaded audio loudness to target LUFS (-40..-5, e.g. --target-lufs=-20 for voiceover BGM)",
    (v) => parseCliTargetLufs(v, "--target-lufs")
  )
  .option("--variants <n>", "Generate N sequential variants (1..5), checked as total budget before starting", (v) =>
    parseCliPositiveInt(v, "--variants")
  )
  .option("--dry-run", "Validate options, output sandbox, budget, and ffmpeg without launching browser or spending", false)
  .option("--instrumental", "Request instrumental-only track")
  .option("-o, --out <file>", "Optional local file path to auto-download the generated track")
  .option("--out-dir <dir>", "Optional directory to auto-download without overwriting existing files")
  .option("-f, --format <format>", "Download format: mp3 | wav", parseFormat)
  .option(
    "--estimated-credits <n>",
    "Estimated credit cost per track for BudgetGuard (default: 5 for flowmusic, 0 for gemini-music)",
    (v) => parseCliNonNegativeNumber(v, "--estimated-credits")
  )
  .option("--allow-paid-api", "Explicitly allow --provider auto to route to paid official gemini-api", false)
  .option("--no-spend", "Block credit-spending execution")
  .option("--headed", "Show browser window during generation", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      provider: ProviderSelection;
      tier?: QualityTier;
      prompt: string;
      title?: string;
      bgmPreset?: BgmPresetId;
      duration?: number;
      fitDuration: boolean;
      matchVideo?: string;
      matchImage?: string;
      referenceAudio?: string;
      apiModel?: LyriaApiModelId;
      previousInteractionId?: string;
      savePlan: boolean;
      seamlessLoop: boolean;
      loopCrossfade: boolean;
      targetLufs?: number;
      variants?: number;
      dryRun: boolean;
      instrumental?: boolean;
      out?: string;
      outDir?: string;
      format?: AudioFormat;
      estimatedCredits?: number;
      allowPaidApi: boolean;
      spend: boolean;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runGenerateCommand({
        provider: opts.provider,
        tier: opts.tier,
        prompt: opts.prompt,
        title: opts.title,
        bgmPreset: opts.bgmPreset,
        duration: opts.duration,
        fitDuration: opts.fitDuration,
        matchVideo: opts.matchVideo,
        matchImage: opts.matchImage,
        referenceAudio: opts.referenceAudio,
        apiModel: opts.apiModel,
        previousInteractionId: opts.previousInteractionId,
        savePlan: opts.savePlan,
        seamlessLoop: opts.seamlessLoop,
        loopCrossfade: opts.loopCrossfade,
        targetLufs: opts.targetLufs,
        variants: opts.variants,
        dryRun: opts.dryRun,
        instrumental: opts.instrumental,
        out: opts.out,
        outDir: opts.outDir,
        format: opts.format,
        estimatedCredits: opts.estimatedCredits,
        allowPaidApi: opts.allowPaidApi,
        noSpend: opts.spend === false,
        headed: opts.headed,
        userDataDir: opts.userDataDir
      });
    }
  );

program
  .command("recover")
  .description("Check local job ledger against remote history to recover tracks without spending credits again")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-l, --limit <n>", "Remote track history fetch limit", (v) => parseCliPositiveInt(v, "--limit"), 30)
  .option("--download-dir <dir>", "Auto-download matched tracks into this directory without overwriting")
  .option("-f, --format <format>", "Download format when --download-dir is set: mp3 | wav", parseFormat, "mp3")
  .option("--headed", "Show browser window during recovery", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      provider: ProviderId;
      limit: number;
      downloadDir?: string;
      format: AudioFormat;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runRecoverCommand(opts);
    }
  );

program
  .command("download")
  .description("Download an existing generated track to a local audio file (zero credit cost)")
  .requiredOption("-t, --track-id <id>", "Track / clip UUID to download")
  .requiredOption("-o, --out <file>", "Destination local file path (e.g. ./track.mp3 or ./track.wav)")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-f, --format <format>", "Audio format: mp3 | wav (inferred from --out extension if omitted)", parseFormat)
  .option("--fit-duration <seconds>", "Trim and fade out downloaded audio to exact seconds using local ffmpeg", (v) =>
    parseCliPositiveInt(v, "--fit-duration")
  )
  .option("--match-video <file>", "Inspect local video duration via ffprobe and auto-fit audio to match it")
  .option("--seamless-loop", "Create a tail-to-head crossfaded seamless loop", false)
  .option("--loop-crossfade", "Loop short tracks to reach a longer target duration", false)
  .option(
    "--target-lufs <lufs>",
    "Normalize downloaded audio loudness to target LUFS (-40..-5, e.g. --target-lufs=-20)",
    (v) => parseCliTargetLufs(v, "--target-lufs")
  )
  .option("--headed", "Show browser window during download", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      provider: ProviderId;
      trackId: string;
      out: string;
      format?: AudioFormat;
      fitDuration?: number;
      matchVideo?: string;
      seamlessLoop: boolean;
      loopCrossfade: boolean;
      targetLufs?: number;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runDownloadCommand(opts);
    }
  );

program
  .command("mix")
  .description("Mix a local video with BGM (and optional voiceover) using ffmpeg with optional sidechain ducking (zero credits)")
  .requiredOption("--video <file>", "Input local video file (.mp4/.mov/.mkv/.webm)")
  .requiredOption("--bgm <file>", "Input BGM audio file (.mp3/.wav/...)")
  .requiredOption("-o, --out <file>", "Destination video output path (.mp4/.mov/.mkv/.webm)")
  .option("--voiceover <file>", "Optional voiceover audio track (triggers sidechain ducking on BGM)")
  .option("--replace-audio", "Mute original video audio and replace it cleanly with BGM", false)
  .option("--no-duck", "Disable automatic sidechain ducking")
  .option("--bgm-volume <n>", "BGM gain multiplier (default: 1.0 for --replace-audio, 0.35 otherwise)", (v) =>
    parseCliNonNegativeNumber(v, "--bgm-volume")
  )
  .option("--clip-volume <n>", "Original video audio gain multiplier (default: 1.0)", (v) =>
    parseCliNonNegativeNumber(v, "--clip-volume")
  )
  .option("--voiceover-volume <n>", "Voiceover audio gain multiplier (default: 1.0)", (v) =>
    parseCliNonNegativeNumber(v, "--voiceover-volume")
  )
  .action(
    async (opts: {
      video: string;
      bgm: string;
      out: string;
      voiceover?: string;
      replaceAudio: boolean;
      duck: boolean;
      bgmVolume?: number;
      clipVolume?: number;
      voiceoverVolume?: number;
    }) => {
      await runMixCommand({
        video: opts.video,
        bgm: opts.bgm,
        out: opts.out,
        voiceover: opts.voiceover,
        replaceAudio: opts.replaceAudio,
        duck: opts.duck,
        bgmVolume: opts.bgmVolume,
        clipVolume: opts.clipVolume,
        voiceoverVolume: opts.voiceoverVolume
      });
    }
  );

const libraryCmd = program
  .command("library")
  .description("Manage and search the local reusable BGM asset library (zero credit cost)");

libraryCmd
  .command("list")
  .description("List indexed tracks in the local BGM library")
  .option("-p, --provider <provider>", "Filter by provider: flowmusic | gemini-music", parseProvider)
  .option("--bgm-preset <preset>", "Filter by BGM preset: vlog | cinematic | upbeat | ambient", parseBgmPreset)
  .option("--local-only", "Only show tracks whose local audio file still exists on disk", false)
  .option("--favorite", "Only show favorite tracks", false)
  .option("-l, --limit <n>", "Maximum number of tracks to list", (v) => parseCliPositiveInt(v, "--limit"), 30)
  .action(
    async (opts: {
      provider?: ProviderId;
      bgmPreset?: BgmPresetId;
      localOnly: boolean;
      favorite: boolean;
      limit: number;
    }) => {
      await runLibraryListCommand({
        provider: opts.provider,
        bgmPreset: opts.bgmPreset,
        localOnly: opts.localOnly,
        favoriteOnly: opts.favorite,
        limit: opts.limit
      });
    }
  );

libraryCmd
  .command("search <query>")
  .description("Search the local BGM library by Chinese/English mood, style, instrument, or tags (zero credits)")
  .option("-p, --provider <provider>", "Filter by provider: flowmusic | gemini-music", parseProvider)
  .option("--bgm-preset <preset>", "Filter by BGM preset: vlog | cinematic | upbeat | ambient", parseBgmPreset)
  .option("--tags <tags>", "Comma-separated required tags (e.g. piano,loop)")
  .option("--instrumental", "Filter instrumental tracks only")
  .option("--min-duration <seconds>", "Minimum track duration in seconds", (v) =>
    parseCliPositiveInt(v, "--min-duration")
  )
  .option("--max-duration <seconds>", "Maximum track duration in seconds", (v) =>
    parseCliPositiveInt(v, "--max-duration")
  )
  .option("--local-only", "Only return tracks whose local audio file still exists on disk", false)
  .option("--favorite", "Only return favorite tracks", false)
  .option("-l, --limit <n>", "Maximum number of results", (v) => parseCliPositiveInt(v, "--limit"), 10)
  .action(
    async (
      query: string,
      opts: {
        provider?: ProviderId;
        bgmPreset?: BgmPresetId;
        tags?: string;
        instrumental?: boolean;
        minDuration?: number;
        maxDuration?: number;
        localOnly: boolean;
        favorite: boolean;
        limit: number;
      }
    ) => {
      await runLibrarySearchCommand({
        query,
        provider: opts.provider,
        bgmPreset: opts.bgmPreset,
        tags: opts.tags,
        instrumental: opts.instrumental,
        minDuration: opts.minDuration,
        maxDuration: opts.maxDuration,
        localOnly: opts.localOnly,
        favoriteOnly: opts.favorite,
        limit: opts.limit
      });
    }
  );

libraryCmd
  .command("tag <trackId>")
  .description("Add/remove tags or toggle favorite status for a track in the local library")
  .option("-p, --provider <provider>", "Disambiguate provider: flowmusic | gemini-music", parseProvider)
  .option("--add <tags>", "Comma-separated tags to add (e.g. anime,wallpaper)")
  .option("--remove <tags>", "Comma-separated tags to remove")
  .option("--favorite", "Mark this track as favorite")
  .option("--unfavorite", "Remove favorite mark from this track")
  .action(
    async (
      trackId: string,
      opts: {
        provider?: ProviderId;
        add?: string;
        remove?: string;
        favorite?: boolean;
        unfavorite?: boolean;
      }
    ) => {
      let favorite: boolean | undefined;
      if (opts.favorite) {
        favorite = true;
      } else if (opts.unfavorite) {
        favorite = false;
      }
      await runLibraryTagCommand({
        trackId,
        provider: opts.provider,
        add: opts.add,
        remove: opts.remove,
        favorite
      });
    }
  );

libraryCmd
  .command("sync")
  .description("Import succeeded tracks from local jobs.jsonl (and optionally remote history) into the local library")
  .option("--remote", "Also fetch recent remote history via browser (zero credits)", false)
  .option("-p, --provider <provider>", "Remote provider when --remote is set: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-l, --limit <n>", "Remote track history fetch limit", (v) => parseCliPositiveInt(v, "--limit"), 50)
  .option("--headed", "Show browser window during --remote sync", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      remote: boolean;
      provider: ProviderId;
      limit: number;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runLibrarySyncCommand({
        remote: opts.remote,
        provider: opts.provider,
        limit: opts.limit,
        headed: opts.headed,
        userDataDir: opts.userDataDir
      });
    }
  );

program
  .command("beats <audio>")
  .description("Detect musical beat / onset timestamps from a local audio file using local ffmpeg (zero credits)")
  .option("-o, --out <file>", "Optional path to write beats.json")
  .option("--min-interval <seconds>", "Minimum interval between adjacent beats in seconds (default: 0.28)", (v) =>
    parseCliNonNegativeNumber(v, "--min-interval")
  )
  .option("--sensitivity <n>", "Adaptive onset threshold sensitivity multiplier (default: 1.35)", (v) =>
    parseCliNonNegativeNumber(v, "--sensitivity")
  )
  .option("--max-beats <n>", "Optional maximum number of beat markers to return", (v) =>
    parseCliPositiveInt(v, "--max-beats")
  )
  .action(
    async (
      audio: string,
      opts: {
        out?: string;
        minInterval?: number;
        sensitivity?: number;
        maxBeats?: number;
      }
    ) => {
      await runBeatsCommand({
        audio,
        out: opts.out,
        minInterval: opts.minInterval,
        sensitivity: opts.sensitivity,
        maxBeats: opts.maxBeats
      });
    }
  );

program
  .command("beat-cut")
  .description("Auto-cut and assemble multiple video clips synced to BGM beat/downbeat timestamps via local ffmpeg (zero credits)")
  .requiredOption("--clips <files>", "Comma-separated local video clips (e.g. a.mp4,b.mp4,c.mp4)")
  .requiredOption("--bgm <file>", "Input BGM audio file (.mp3/.wav/...)")
  .requiredOption("-o, --out <file>", "Destination video output path (.mp4/.mov/.mkv/.webm)")
  .option("--min-cut-interval <seconds>", "Minimum seconds between adjacent video cuts (default: 1.5)", (v) =>
    parseCliNonNegativeNumber(v, "--min-cut-interval")
  )
  .option("--downbeats-only", "Cut video clips only on strong downbeats (every 4th beat)", false)
  .option("--max-duration <seconds>", "Optional maximum output duration in seconds", (v) =>
    parseCliPositiveInt(v, "--max-duration")
  )
  .option("--sensitivity <n>", "Adaptive onset threshold sensitivity multiplier (default: 1.35)", (v) =>
    parseCliNonNegativeNumber(v, "--sensitivity")
  )
  .option(
    "--target-lufs <lufs>",
    "Optional BGM loudness normalization target LUFS (-40..-5, e.g. --target-lufs=-16)",
    (v) => parseCliTargetLufs(v, "--target-lufs")
  )
  .action(
    async (opts: {
      clips: string;
      bgm: string;
      out: string;
      minCutInterval?: number;
      downbeatsOnly: boolean;
      maxDuration?: number;
      sensitivity?: number;
      targetLufs?: number;
    }) => {
      await runBeatCutCommand({
        clips: opts.clips,
        bgm: opts.bgm,
        out: opts.out,
        minCutInterval: opts.minCutInterval,
        downbeatsOnly: opts.downbeatsOnly,
        maxDuration: opts.maxDuration,
        sensitivity: opts.sensitivity,
        targetLufs: opts.targetLufs
      });
    }
  );

program
  .command("score")
  .description("Orchestrate a multi-scene Cue Sheet (or --clips video list) into one crossfaded BGM track & optional PV video")
  .option("--plan <file>", "Path to JSON cue sheet plan file")
  .option("--clips <files>", "Comma-separated local video clips (e.g. a.mp4,b.mp4,c.mp4) to auto-probe durations & stitch PV")
  .option("--gflow-manifest <file>", "Path to a gflow-cli movie.toml manifest to auto-discover rendered scene clips and prompts")
  .option("--single-arc", "Collapse all scenes into one unified single-track musical arc (saves credits & keeps consistent key/BPM)", false)
  .option("--prompt <text>", "Optional prompt for --clips / --gflow-manifest mode (use '|' to separate per-clip prompts)")
  .option("--bgm-preset <preset>", "Optional default BGM preset for --clips mode: vlog | cinematic | upbeat | ambient", parseBgmPreset)
  .option("--instrumental", "Request instrumental-only cues in --clips mode")
  .requiredOption("-o, --out <file>", "Destination stitched audio file path (.mp3 or .wav)")
  .option("-p, --provider <provider>", "Default provider for generated segments: auto | flowmusic | gemini-music | gemini-api", parseProviderSelection)
  .option("--tier <tier>", "Default quality tier when provider is auto: draft | studio", parseQualityTier)
  .option("--crossfade <seconds>", "Crossfade duration between adjacent scenes in seconds (0..5, default 1.5)", (v) =>
    parseCliNonNegativeNumber(v, "--crossfade")
  )
  .option(
    "--target-lufs <lufs>",
    "Normalize final stitched score loudness to target LUFS (-40..-5, e.g. --target-lufs=-20)",
    (v) => parseCliTargetLufs(v, "--target-lufs")
  )
  .option("-f, --format <format>", "Audio format: mp3 | wav", parseFormat)
  .option("--no-reuse-local", "Skip zero-credit local library reuse and generate all non-local segments fresh")
  .option("--video <file>", "Optional input video to mix the final stitched score into")
  .option("--video-out <file>", "Output video path when --video or --clips is provided")
  .option("--replace-audio", "Mute original video audio when mixing with --video", false)
  .option("--no-duck", "Disable automatic sidechain ducking when mixing with --video")
  .option("--dry-run", "Preview routing, local reuse hits, and total budget without launching browser or spending", false)
  .option("--allow-paid-api", "Explicitly allow --provider auto to route to paid official gemini-api", false)
  .option("--no-spend", "Block credit-spending execution")
  .option("--headed", "Show browser window during generation", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      plan?: string;
      clips?: string;
      gflowManifest?: string;
      singleArc: boolean;
      prompt?: string;
      bgmPreset?: BgmPresetId;
      instrumental?: boolean;
      out: string;
      provider?: ProviderSelection;
      tier?: QualityTier;
      crossfade?: number;
      targetLufs?: number;
      format?: AudioFormat;
      reuseLocal: boolean;
      video?: string;
      videoOut?: string;
      replaceAudio: boolean;
      duck: boolean;
      dryRun: boolean;
      allowPaidApi: boolean;
      spend: boolean;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runScoreCommand({
        plan: opts.plan,
        clips: opts.clips,
        gflowManifest: opts.gflowManifest,
        singleArc: opts.singleArc,
        prompt: opts.prompt,
        bgmPreset: opts.bgmPreset,
        instrumental: opts.instrumental,
        out: opts.out,
        provider: opts.provider,
        tier: opts.tier,
        crossfade: opts.crossfade,
        targetLufs: opts.targetLufs,
        format: opts.format,
        reuseLocal: opts.reuseLocal,
        video: opts.video,
        videoOut: opts.videoOut,
        replaceAudio: opts.replaceAudio,
        duck: opts.duck,
        dryRun: opts.dryRun,
        allowPaidApi: opts.allowPaidApi,
        noSpend: opts.spend === false,
        headed: opts.headed,
        userDataDir: opts.userDataDir
      });
    }
  );

program
  .command("probe")
  .description("Capture sanitized network requests and audio download hints into ./.probe-logs/")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-o, --out <dir>", "Output directory for sanitized probe logs", ".probe-logs")
  .option("-d, --duration <seconds>", "Optional auto-stop duration in seconds", (v) =>
    parseCliPositiveInt(v, "--duration")
  )
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; out: string; duration?: number; userDataDir?: string }) => {
    await runProbe({
      provider: opts.provider,
      outDir: opts.out,
      durationSec: opts.duration,
      userDataDir: opts.userDataDir
    });
  });

const pluginCmd = program
  .command("plugin")
  .description("Assemble and install the bundled flowmusic-mcp plugin & Agent Skill");

pluginCmd
  .command("install")
  .description("Install bundled plugin.json, mcp_config.json, logo, and SKILL.md into Antigravity, Claude, Cursor, or a custom directory")
  .option("-t, --target <target>", "Install target: antigravity | claude | cursor | dir", parsePluginTarget, "antigravity")
  .option("--dir <path>", "Explicit destination directory (required for --target dir)")
  .option("--no-spend", "Write mcp_config.json with --no-spend enabled")
  .option("--dry-run", "Preview target directory and files without writing to disk", false)
  .option("--force", "Overwrite existing plugin files in destination directory", false)
  .action(
    async (opts: {
      target: PluginInstallTarget;
      dir?: string;
      spend: boolean;
      dryRun: boolean;
      force: boolean;
    }) => {
      await runPluginInstallCommand({
        target: opts.target,
        dir: opts.dir,
        noSpend: opts.spend === false,
        dryRun: opts.dryRun,
        force: opts.force
      });
    }
  );

program
  .command("preview")
  .description("Start a zero-dependency local web UI to search, audition, and favorite tracks in your local BGM library")
  .option("--host <host>", "Host interface to bind (default: 127.0.0.1)", "127.0.0.1")
  .option("--port <port>", "TCP port to listen on (default: 3848)", (v) => parseCliNonNegativeInt(v, "--port"), 3848)
  .action(async (opts: { host: string; port: number }) => {
    await runPreviewCommand({
      host: opts.host,
      port: opts.port
    });
  });

program
  .command("mcp")
  .description("Start the MCP server (stdio by default, or Streamable HTTP with --http)")
  .option("--no-spend", "Disable and omit all credit-spending MCP tools")
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .option("--http", "Run as a Streamable HTTP MCP server instead of stdio", false)
  .option("--host <host>", "HTTP bind host when --http is set (default: 127.0.0.1)", "127.0.0.1")
  .option("--port <port>", "HTTP bind port when --http is set (default: 3847)", (v) => parseCliNonNegativeInt(v, "--port"), 3847)
  .option("--token <secret>", "Optional Bearer token for HTTP MCP authentication (required for non-loopback hosts)")
  .action(
    async (opts: {
      spend: boolean;
      userDataDir?: string;
      http: boolean;
      host: string;
      port: number;
      token?: string;
    }) => {
      await runMcpCommand({
        noSpend: opts.spend === false,
        userDataDir: opts.userDataDir,
        http: opts.http,
        host: opts.host,
        port: opts.port,
        token: opts.token
      });
    }
  );

program.parseAsync(process.argv).catch((err: unknown) => {
  if (isFlowMusicError(err)) {
    process.stderr.write(`${JSON.stringify(err.toStructuredError(), null, 2)}\n`);
  } else {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.exitCode = 1;
});
