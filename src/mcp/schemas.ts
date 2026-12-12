import { z } from "zod";

export const ProviderIdSchema = z.enum(["flowmusic", "gemini-music"]);

export const DoctorInputShape = {};
export const ListProvidersInputShape = {};
export const QueueStatusInputShape = {};

export const GenerateMusicInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider: flowmusic or gemini-music"),
  prompt: z.string().min(1).max(2000).describe("Music generation prompt describing style, mood, instruments, and tempo"),
  durationSeconds: z.number().int().min(5).max(300).optional().describe("Target track duration in seconds"),
  instrumental: z.boolean().default(false).describe("Whether to request instrumental-only output"),
  outputDir: z.string().min(1).optional().describe("Local directory for downloaded audio"),
  estimatedCredits: z
    .number()
    .nonnegative()
    .default(1)
    .describe("Estimated credits for this request, validated against FLOW_MUSIC_MAX_CREDITS")
};

export const DownloadTrackInputShape = {
  provider: ProviderIdSchema.default("flowmusic").describe("Target music provider"),
  trackId: z.string().min(1).describe("Track identifier returned by a previous generation"),
  outputPath: z.string().min(1).describe("Destination local file path for the downloaded audio")
};

export const GenerateMusicInputSchema = z.object(GenerateMusicInputShape);
export const DownloadTrackInputSchema = z.object(DownloadTrackInputShape);
