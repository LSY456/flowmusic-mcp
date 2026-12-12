export type ProviderId = "flowmusic" | "gemini-music";

export type AudioFormat = "mp3" | "wav";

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

export interface GenerateMusicRequest {
  provider: ProviderId;
  prompt: string;
  title?: string;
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
}

export interface GenerateMusicResult {
  provider: ProviderId;
  tracks: GeneratedTrack[];
  creditsUsed?: number;
  creditsRemaining?: number | null;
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
}

export interface AuthSessionStatus {
  provider: ProviderId;
  authenticated: boolean;
  checkedUrl: string;
  detail: string;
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
