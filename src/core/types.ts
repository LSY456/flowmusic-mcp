import type { ChargedStatus } from "./errors.js";

export type ProviderId = "flowmusic" | "gemini-music";

export type AudioFormat = "mp3" | "wav";

/** 面向视频配乐的常用风格预设 */
export type BgmPresetId = "vlog" | "cinematic" | "upbeat" | "ambient";

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  baseUrl: string;
  protocolReady: boolean;
  notes: string;
}

export interface CreditsInfo {
  provider: ProviderId;
  creditsRemaining: number | null;
  raw?: Record<string, unknown>;
}

export interface TrackSummary {
  trackId: string;
  provider: ProviderId;
  title: string;
  durationSeconds?: number;
  createdAt?: string;
  soundPrompt?: string;
  instrumental?: boolean;
  conversationId?: string;
  operationId?: string;
  audioUrl?: string;
  wavUrl?: string;
}

/**
 * 与 gflow-cli（如 gflow_video_assemble / gflow_movie_run）直接对接的音频交接字段。
 */
export interface GflowAudioHandoff {
  audioPath: string;
  trackId: string;
  title: string;
  format: AudioFormat;
  mimeType: string;
  durationSeconds?: number;
  instrumental?: boolean;
  provider: ProviderId;
}

export interface GenerateMusicRequest {
  provider: ProviderId;
  prompt: string;
  title?: string;
  bgmPreset?: BgmPresetId;
  durationSeconds?: number;
  instrumental?: boolean;
  outputDir?: string;
  outputPath?: string;
  format?: AudioFormat;
  estimatedCredits?: number;
  pollTimeoutMs?: number;
}

export interface GeneratedTrack {
  trackId: string;
  provider: ProviderId;
  title?: string;
  mimeType?: string;
  localPath?: string;
  durationSeconds?: number;
  operationId?: string;
  conversationId?: string;
  instrumental?: boolean;
}

export interface GenerateMusicResult {
  provider: ProviderId;
  tracks: GeneratedTrack[];
  creditsUsed?: number;
  creditsRemaining?: number | null;
  gflowAudio?: GflowAudioHandoff;
}

export interface DownloadTrackRequest {
  provider: ProviderId;
  trackId: string;
  outputPath: string;
  format?: AudioFormat;
}

export interface DownloadTrackResult {
  provider: ProviderId;
  trackId: string;
  outputPath: string;
  bytesWritten: number;
  mimeType?: string;
  gflowAudio?: GflowAudioHandoff;
}

export interface AuthSessionStatus {
  provider: ProviderId;
  authenticated: boolean;
  checkedUrl: string;
  detail: string;
}

/** 零积分金丝雀探测的结论：DRIFT 表示已验证的接口 / 页面锚点已变化 */
export type ProviderHealthStatus = "PASS" | "DRIFT" | "AUTH_REQUIRED" | "NETWORK_ERROR" | "ERROR";

export interface ProviderHealthCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProviderHealthReport {
  provider: ProviderId;
  status: ProviderHealthStatus;
  checks: ProviderHealthCheck[];
}

export type QueueTaskState = "queued" | "running" | "succeeded" | "failed";

export interface QueueTaskRecord {
  id: string;
  label: string;
  billed: boolean;
  state: QueueTaskState;
  attempts: number;
  enqueuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  errorCode?: string;
}

export interface QueueSnapshot {
  running: QueueTaskRecord | null;
  pendingCount: number;
  completedCount: number;
  failedCount: number;
  recentHistory: QueueTaskRecord[];
}

export type JobLedgerStatus = "submitted" | "succeeded" | "failed" | "recovered";

export interface JobLedgerRecord {
  jobKey: string;
  provider: ProviderId;
  status: JobLedgerStatus;
  prompt: string;
  title: string;
  instrumental: boolean;
  estimatedCredits: number;
  createdAt: string;
  updatedAt: string;
  trackId?: string;
  operationId?: string;
  conversationId?: string;
  localPath?: string;
  creditsUsed?: number;
  errorCode?: string;
  errorMessage?: string;
  charged?: ChargedStatus;
}

export interface RecoverCandidate {
  job: JobLedgerRecord;
  matchedTrack: TrackSummary;
  matchReason: "track_id" | "operation_id" | "title_and_time";
  downloadedPath?: string;
}
