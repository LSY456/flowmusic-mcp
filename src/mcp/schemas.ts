import { z } from "zod";
import { DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK, getDefaultEstimatedCredits } from "../config/env.js";

export const ProviderIdSchema = z.enum(["flowmusic", "gemini-music", "gemini-api"]);
export const ProviderSelectionSchema = z.enum(["flowmusic", "gemini-music", "gemini-api", "auto"]);
export const QualityTierSchema = z.enum(["draft", "studio"]);
export const LyriaApiModelSchema = z.enum(["lyria-3-clip-preview", "lyria-3.5", "lyria-4"]);
export const AudioFormatSchema = z.enum(["mp3", "wav"]);
export const BgmPresetSchema = z.enum(["vlog", "cinematic", "upbeat", "ambient"]);

export const DoctorInputShape = {};
export const ListProvidersInputShape = {};
export const QueueStatusInputShape = {};

export const JobStatusInputShape = {
  jobId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Job ID returned by an async music or multi-scene score submission (omit to list recent async jobs)"
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of recent async jobs to return when jobId is omitted")
};

export const CreditsInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider")
};

export const ListTracksInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of tracks to return"),
  offset: z.number().int().min(0).default(0).describe("Pagination offset")
};

export const RecoverInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  limit: z.number().int().min(1).max(100).default(30).describe("Remote track history limit to inspect"),
  downloadDir: z
    .string()
    .min(1)
    .optional()
    .describe("Optional directory to auto-download recovered tracks without overwriting existing files"),
  format: AudioFormatSchema.default("mp3").describe("Audio format when downloadDir is provided: mp3 or wav")
};

export const GenerateMusicInputShape = {
  provider: ProviderSelectionSchema.default("flowmusic").describe(
    "Target music provider: flowmusic, gemini-music, or auto (pre-submit routing by tier/format/budget)"
  ),
  tier: QualityTierSchema.optional().describe(
    "Optional quality/cost tier for provider='auto': draft (0 credits gemini-music) or studio (Flow Music)"
  ),
  prompt: z.string().min(1).max(2000).describe("Music generation prompt describing style, mood, instruments, and tempo"),
  title: z.string().min(1).max(120).optional().describe("Optional track title"),
  bgmPreset: BgmPresetSchema.optional().describe("Optional video BGM preset: vlog, cinematic, upbeat, or ambient"),
  durationSeconds: z.number().int().min(5).max(300).optional().describe("Target track duration in seconds"),
  fitDuration: z
    .boolean()
    .optional()
    .describe("Trim and fade out downloaded audio to exact durationSeconds using local ffmpeg"),
  matchVideoPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional local video path: auto-probe its duration via ffprobe and enable fitDuration"),
  matchImagePath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional local reference image (.jpg/.png/.webp) for multimodal image-to-music via official gemini-api"),
  referenceAudioPath: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional local purely instrumental reference audio (.wav/.mp3, 3s..300s) for Lyria 4 conditioning via official gemini-api"
    ),
  apiModel: LyriaApiModelSchema.optional().describe(
    "Optional official Gemini API Lyria model when provider is gemini-api: lyria-3-clip-preview, lyria-3.5, or lyria-4"
  ),
  previousInteractionId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional previous interaction ID for multi-turn track editing on official gemini-api (lyria-4)"),
  savePlan: z
    .boolean()
    .optional()
    .describe(
      "If true and outputPath/outputDir is set, save Lyria 4's structured Markdown Song Plan & lyrics to <audio>.plan.md"
    ),
  seamlessLoop: z
    .boolean()
    .optional()
    .describe("Create a tail-to-head crossfaded seamless loop (ideal for live wallpapers & 3D loops)"),
  loopCrossfade: z
    .boolean()
    .optional()
    .describe("Loop and crossfade shorter tracks to reach a longer target duration"),
  targetLufs: z
    .number()
    .min(-40)
    .max(-5)
    .optional()
    .describe("Optional: normalize audio loudness to target LUFS (-40..-5, e.g. -20 for voiceover-friendly BGM)"),
  variants: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe("Number of sequential variants to generate (1..5); total estimated credits are checked up front"),
  dryRun: z
    .boolean()
    .optional()
    .describe("Validate options, output sandbox, budget, and ffmpeg without launching browser or spending credits"),
  allowPaidApi: z
    .boolean()
    .optional()
    .describe(
      "Explicitly allow provider='auto' to route to paid official gemini-api (default false; prevents silent USD spend)"
    ),
  instrumental: z.boolean().optional().describe("Whether to request instrumental-only output"),
  outputDir: z
    .string()
    .min(1)
    .optional()
    .describe("Local directory for auto-downloaded audio (unique non-overwriting filename)"),
  outputPath: z.string().min(1).optional().describe("Explicit local file path for auto-downloaded audio"),
  format: AudioFormatSchema.optional().describe("Audio format when auto-downloading: mp3 or wav"),
  estimatedCredits: z
    .number()
    .nonnegative()
    .optional()
    .describe(
      `Estimated credits per track (default: ${DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK} for flowmusic, 0 for gemini-music), validated against FLOW_MUSIC_MAX_CREDITS`
    )
};

export const DownloadTrackInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  trackId: z.string().min(1).describe("Track identifier returned by a previous generation"),
  outputPath: z.string().min(1).describe("Destination local file path for the downloaded audio"),
  format: AudioFormatSchema.optional().describe("Audio format: mp3 (default) or wav"),
  fitDurationSeconds: z
    .number()
    .int()
    .min(1)
    .max(600)
    .optional()
    .describe("Optional: trim and fade out the downloaded audio to exact seconds using local ffmpeg"),
  matchVideoPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional local video path: auto-probe its duration via ffprobe and fit audio to match"),
  seamlessLoop: z
    .boolean()
    .optional()
    .describe("Create a tail-to-head crossfaded seamless loop"),
  loopCrossfade: z
    .boolean()
    .optional()
    .describe("Loop shorter tracks to reach a longer target duration"),
  targetLufs: z
    .number()
    .min(-40)
    .max(-5)
    .optional()
    .describe("Optional: normalize downloaded audio loudness to target LUFS (-40..-5, e.g. -20 for voiceover BGM)")
};

export const MixVideoAudioInputShape = {
  videoPath: z.string().min(1).describe("Input local video file path (.mp4/.mov/.mkv/.webm)"),
  bgmPath: z.string().min(1).describe("Input BGM audio file path (.mp3/.wav/...)"),
  outputPath: z.string().min(1).describe("Destination local video output path (.mp4/.mov/.mkv/.webm)"),
  voiceoverPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional voiceover audio track (triggers sidechain ducking on BGM)"),
  replaceAudio: z
    .boolean()
    .optional()
    .describe("Mute original video audio and replace it cleanly with BGM"),
  duck: z
    .boolean()
    .optional()
    .describe("Enable automatic sidechain ducking on BGM under voiceover or original audio (default true)"),
  bgmVolume: z.number().nonnegative().max(4).optional().describe("BGM gain multiplier"),
  clipVolume: z.number().nonnegative().max(4).optional().describe("Original video audio gain multiplier"),
  voiceoverVolume: z.number().nonnegative().max(4).optional().describe("Voiceover audio gain multiplier")
};

export const LibrarySearchInputShape = {
  query: z
    .string()
    .max(500)
    .optional()
    .describe("Optional Chinese/English search query for mood, style, instrument, or title (omit to list recent tracks)"),
  provider: ProviderIdSchema.optional().describe("Optional filter by provider: flowmusic or gemini-music"),
  bgmPreset: BgmPresetSchema.optional().describe("Optional filter by BGM preset: vlog, cinematic, upbeat, or ambient"),
  tags: z.array(z.string().min(1)).max(20).optional().describe("Optional list of required tags"),
  instrumental: z.boolean().optional().describe("Optional filter for instrumental-only tracks"),
  minDurationSeconds: z.number().nonnegative().optional().describe("Optional minimum track duration in seconds"),
  maxDurationSeconds: z.number().positive().optional().describe("Optional maximum track duration in seconds"),
  localOnly: z
    .boolean()
    .optional()
    .describe("If true, only return tracks whose local audio file currently exists on disk"),
  favoriteOnly: z.boolean().optional().describe("If true, only return favorite tracks"),
  limit: z.number().int().min(1).max(50).default(10).describe("Maximum number of matching tracks to return")
};

export const CueSegmentInputSchema = z.object({
  id: z.string().min(1).max(64).optional().describe("Optional scene segment ID"),
  title: z.string().min(1).max(120).optional().describe("Optional scene segment title"),
  prompt: z.string().max(2000).optional().describe("Musical prompt for this scene (required unless audioPath is set)"),
  durationSeconds: z.number().min(1).max(600).describe("Target scene duration in seconds (1..600)"),
  bgmPreset: BgmPresetSchema.optional().describe("Optional BGM preset for this scene"),
  instrumental: z.boolean().optional().describe("Whether to request instrumental-only output for this scene"),
  provider: ProviderSelectionSchema.optional().describe("Optional per-segment provider override"),
  tier: QualityTierSchema.optional().describe("Optional per-segment quality tier override"),
  reuseLocal: z
    .boolean()
    .optional()
    .describe("Check local BGM library for zero-credit reuse before generating (default true)"),
  audioPath: z.string().min(1).optional().describe("Optional existing local audio file to reuse directly (0 credits)")
});

export const BeatsInputShape = {
  audioPath: z.string().min(1).describe("Input local audio file path (.mp3/.wav/.m4a/...)"),
  outputJsonPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional destination .json file path to save beat markers (e.g. ./beats.json)"),
  minIntervalSeconds: z
    .number()
    .min(0.1)
    .max(5)
    .optional()
    .describe("Minimum interval between adjacent beats in seconds (default 0.28)"),
  sensitivity: z
    .number()
    .min(0.2)
    .max(5)
    .optional()
    .describe("Adaptive onset threshold sensitivity multiplier (default 1.35)"),
  maxBeats: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional()
    .describe("Optional maximum number of beat markers to return")
};

export const BeatCutInputShape = {
  clipPaths: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe("Ordered list of 1..20 local video clips to cut and sync to the BGM beats"),
  bgmPath: z.string().min(1).describe("Input BGM audio file path (.mp3/.wav/...)"),
  outputPath: z.string().min(1).describe("Destination local video output path (.mp4/.mov/.mkv/.webm)"),
  minCutIntervalSeconds: z
    .number()
    .min(0.3)
    .max(30)
    .optional()
    .describe("Minimum seconds between adjacent video cuts (default: 1.5)"),
  downbeatsOnly: z
    .boolean()
    .optional()
    .describe("Cut video clips only on strong downbeats (every 4th beat)"),
  maxDurationSeconds: z
    .number()
    .positive()
    .max(600)
    .optional()
    .describe("Optional maximum duration in seconds for the output video"),
  sensitivity: z
    .number()
    .min(0.2)
    .max(5)
    .optional()
    .describe("Adaptive onset threshold sensitivity multiplier (default: 1.35)"),
  targetLufs: z
    .number()
    .min(-40)
    .max(-5)
    .optional()
    .describe("Optional BGM loudness normalization target LUFS (-40..-5, e.g. -16)")
};

export const ScoreVideoInputShape = {
  segments: z
    .array(CueSegmentInputSchema)
    .min(1)
    .max(12)
    .optional()
    .describe("Ordered list of 1..12 video scene music cues (optional if clipPaths is provided)"),
  clipPaths: z
    .array(z.string().min(1))
    .min(1)
    .max(12)
    .optional()
    .describe("Optional ordered list of 1..12 local video clips to auto-probe durations and stitch into a full PV"),
  gflowManifestPath: z
    .string()
    .min(1)
    .optional()
    .describe("Optional path to a gflow-cli movie.toml manifest to auto-discover rendered scene clips and prompts"),
  singleArc: z
    .boolean()
    .optional()
    .describe("Collapse all scenes into one unified single-track musical arc (saves credits & keeps consistent key/BPM)"),
  prompts: z
    .array(z.string().min(1))
    .max(12)
    .optional()
    .describe("Optional per-clip musical prompts when clipPaths is provided"),
  bgmPreset: BgmPresetSchema.optional().describe("Optional default BGM preset when clipPaths is provided"),
  instrumental: z.boolean().optional().describe("Optional default instrumental flag when clipPaths is provided"),
  outputPath: z.string().min(1).describe("Destination local file path for the final stitched score (.mp3 or .wav)"),
  crossfadeSeconds: z
    .number()
    .min(0)
    .max(5)
    .optional()
    .describe("Crossfade duration between adjacent scenes in seconds (default 1.5)"),
  targetLufs: z
    .number()
    .min(-40)
    .max(-5)
    .optional()
    .describe("Optional loudness normalization target LUFS for the final stitched score (-40..-5)"),
  provider: ProviderSelectionSchema.default("auto").describe(
    "Default provider for segments that need generation (default: auto)"
  ),
  tier: QualityTierSchema.optional().describe("Default quality tier when provider is auto: draft or studio"),
  format: AudioFormatSchema.optional().describe("Audio format: mp3 or wav"),
  reuseLocal: z
    .boolean()
    .optional()
    .describe("Default zero-credit local library reuse flag for segments (default true)"),
  videoPath: z.string().min(1).optional().describe("Optional local video to mix the final stitched score into"),
  mixedVideoOutputPath: z
    .string()
    .min(1)
    .optional()
    .describe("Output video path when videoPath is provided (.mp4/.mov/.mkv/.webm)"),
  replaceAudio: z.boolean().optional().describe("Mute original video audio when mixing into videoPath"),
  duck: z.boolean().optional().describe("Enable sidechain ducking when mixing into videoPath (default true)"),
  dryRun: z
    .boolean()
    .optional()
    .describe("Preview routing, local reuse hits, and total budget without launching browser or spending"),
  async: z
    .boolean()
    .optional()
    .describe(
      "Submit multi-scene scoring asynchronously and return a jobId immediately (poll with flowmusic_job_status to avoid client timeouts)"
    ),
  allowPaidApi: z
    .boolean()
    .optional()
    .describe("Explicitly allow provider='auto' to route to paid official gemini-api (default false)")
};

export const GenerateMusicInputSchema = z.object(GenerateMusicInputShape).transform((val) => {
  const defaultCredits =
    val.provider === "auto"
      ? val.referenceAudioPath || val.matchImagePath
        ? getDefaultEstimatedCredits("gemini-api")
        : val.tier === "studio" || val.format === "wav"
          ? DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK
          : 0
      : getDefaultEstimatedCredits(val.provider);
  return {
    ...val,
    estimatedCredits: val.estimatedCredits ?? defaultCredits
  };
});
export const DownloadTrackInputSchema = z.object(DownloadTrackInputShape);
