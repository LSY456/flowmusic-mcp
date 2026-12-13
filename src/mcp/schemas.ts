import { z } from "zod";
import { DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK, getDefaultEstimatedCredits } from "../config/env.js";

export const ProviderIdSchema = z.enum(["flowmusic", "gemini-music"]);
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
    .describe("Job ID returned by flowmusic_submit (omit to list recent async jobs)"),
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
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider: flowmusic or gemini-music"),
  prompt: z.string().min(1).max(2000).describe("Music generation prompt describing style, mood, instruments, and tempo"),
  title: z.string().min(1).max(120).optional().describe("Optional track title"),
  bgmPreset: BgmPresetSchema.optional().describe("Optional video BGM preset: vlog, cinematic, upbeat, or ambient"),
  durationSeconds: z.number().int().min(5).max(300).optional().describe("Target track duration in seconds"),
  fitDuration: z
    .boolean()
    .optional()
    .describe("Trim and fade out downloaded audio to exact durationSeconds using local ffmpeg"),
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
  targetLufs: z
    .number()
    .min(-40)
    .max(-5)
    .optional()
    .describe("Optional: normalize downloaded audio loudness to target LUFS (-40..-5, e.g. -20 for voiceover BGM)")
};

export const GenerateMusicInputSchema = z.object(GenerateMusicInputShape).transform((val) => ({
  ...val,
  estimatedCredits: val.estimatedCredits ?? getDefaultEstimatedCredits(val.provider)
}));
export const DownloadTrackInputSchema = z.object(DownloadTrackInputShape);
