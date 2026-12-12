export type ProviderId = "flowmusic" | "gemini-music";

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  baseUrl: string;
  protocolReady: boolean;
  notes: string;
}

export interface GenerateMusicRequest {
  provider: ProviderId;
  prompt: string;
  durationSeconds?: number;
  instrumental?: boolean;
  outputDir?: string;
  estimatedCredits?: number;
}

export interface GeneratedTrack {
  trackId: string;
  provider: ProviderId;
  title?: string;
  mimeType?: string;
  localPath?: string;
  durationSeconds?: number;
}

export interface GenerateMusicResult {
  provider: ProviderId;
  tracks: GeneratedTrack[];
  creditsUsed?: number;
}

export interface DownloadTrackRequest {
  provider: ProviderId;
  trackId: string;
  outputPath: string;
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
