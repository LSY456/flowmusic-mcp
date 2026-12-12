import { z } from "zod";

export const ProviderIdSchema = z.enum(["flowmusic", "gemini-music"]);
export const AudioFormatSchema = z.enum(["mp3", "wav"]);

export const DoctorInputShape = {};
export const ListProvidersInputShape = {};
export const QueueStatusInputShape = {};

export const CreditsInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider")
};

export const ListTracksInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of tracks to return"),
  offset: z.number().int().min(0).default(0).describe("Pagination offset")
};

export const GenerateMusicInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider: flowmusic or gemini-music"),
  prompt: z.string().min(1).max(2000).describe("Music generation prompt describing style, mood, instruments, and tempo"),
  title: z.string().min(1).max(120).optional().describe("Optional track title"),
  durationSeconds: z.number().int().min(5).max(300).optional().describe("Target track duration in seconds"),
  instrumental: z.boolean().default(false).describe("Whether to request instrumental-only output"),
  outputDir: z.string().min(1).optional().describe("Local directory for auto-downloaded audio"),
  outputPath: z.string().min(1).optional().describe("Explicit local file path for auto-downloaded audio"),
  format: AudioFormatSchema.optional().describe("Audio format when auto-downloading: mp3 or wav"),
  estimatedCredits: z
    .number()
    .nonnegative()
    .default(1)
    .describe("Estimated credits for this request, validated against FLOW_MUSIC_MAX_CREDITS")
};

export const DownloadTrackInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  trackId: z.string().min(1).describe("Track identifier returned by a previous generation"),
  outputPath: z.string().min(1).describe("Destination local file path for the downloaded audio"),
  format: AudioFormatSchema.optional().describe("Audio format: mp3 (default) or wav")
};

export const GenerateMusicInputSchema = z.object(GenerateMusicInputShape);
export const DownloadTrackInputSchema = z.object(DownloadTrackInputShape);
