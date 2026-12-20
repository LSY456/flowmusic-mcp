import type { ChargedStatus } from "./errors.js";

export type ProviderId = "flowmusic" | "gemini-music" | "gemini-api";

/** 官方 Gemini Interactions API 支持的 Lyria 音乐模型 */
export type LyriaApiModelId = "lyria-3-clip-preview" | "lyria-3.5" | "lyria-4";

/** 允许用户传 "auto" 由前置策略路由器自动选择最优引擎 */
export type ProviderSelection = ProviderId | "auto";

/** 配乐质量/成本档位：draft 优先免费快速出样，studio 优先高质量/WAV 精修 */
export type QualityTier = "draft" | "studio";

export interface RoutingDecision {
  requestedProvider: ProviderSelection;
  resolvedProvider: ProviderId;
  tier: QualityTier;
  estimatedCreditsPerTrack: number;
  reason: string;
}

export type AudioFormat = "mp3" | "wav";

/** 面向视频配乐的常用风格预设 */
export type BgmPresetId = "vlog" | "cinematic" | "upbeat" | "ambient";

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  baseUrl: string;
  protocolReady: boolean;
  requiresBrowser?: boolean;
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
 * 音轨模型溯源、水印与条款参考提示（verified=false 表示基于公开文档的保守提示，非逐曲验签结果）。
 */
export interface TrackProvenance {
  model: string;
  verified: boolean;
  watermarkNote: string;
  commercialHint: string;
  termsUrl: string;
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
  provenance?: TrackProvenance;
}

export interface GenerateMusicRequest {
  provider: ProviderId;
  prompt: string;
  title?: string;
  bgmPreset?: BgmPresetId;
  durationSeconds?: number;
  /** 是否在下载后使用本机 ffmpeg 将音轨裁剪并淡出至 durationSeconds */
  fitDuration?: boolean;
  /** 可选：读取本地视频文件真实时长并自动作为目标时长对齐（配合本机 ffprobe/ffmpeg） */
  matchVideoPath?: string;
  /** 可选：读取本地参考图片（.jpg/.png/.webp）输入给支持多模态的官方 Lyria 模型贴合画面配乐 */
  matchImagePath?: string;
  /** 可选：读取本地纯器乐参考音频（.wav/.mp3，3s..300s）输入给官方 lyria-4 进行旋律扩写或编曲变奏 */
  referenceAudioPath?: string;
  /** 可选：指定官方 Gemini API 的 Lyria 模型（lyria-3-clip-preview | lyria-3.5 | lyria-4） */
  apiModel?: LyriaApiModelId;
  /** 可选：官方 Gemini Interactions API 多轮改曲引用的上一次 interaction ID */
  previousInteractionId?: string;
  /** 可选：当 lyria-4 返回结构化 Song Plan 与歌词时，在输出音频同目录落盘 <out>.plan.md 侧车文件 */
  savePlan?: boolean;
  /** 可选：启用首尾交叉淡化无缝循环（专为动态壁纸与 3D 摇摆动图消除循环接缝） */
  seamlessLoop?: boolean;
  /** 可选：当原曲短于目标时长时，通过交叉淡化循环平滑延展至目标时长 */
  loopCrossfade?: boolean;
  /** 可选：使用本机 ffmpeg loudnorm 将音轨响度规范至目标 LUFS（-40 到 -5，人声配乐推荐 -20） */
  targetLufs?: number;
  /** 串行生成的变体数量（默认 1，范围 1..5），总预估积分受 BudgetGuard 统一拦截 */
  variants?: number;
  /** 仅执行参数、沙箱、预算与 ffmpeg 预检，不启动浏览器且不消耗积分 */
  dryRun?: boolean;
  instrumental?: boolean;
  outputDir?: string;
  outputPath?: string;
  format?: AudioFormat;
  estimatedCredits?: number;
  pollTimeoutMs?: number;
}

export interface GenerateDryRunResult {
  dryRun: true;
  provider: ProviderId;
  routing?: RoutingDecision;
  variants: number;
  estimatedCreditsPerTrack: number;
  totalEstimatedCredits: number;
  maxCredits: number;
  preparedPrompt: string;
  instrumental: boolean;
  durationSeconds?: number;
  fitDuration: boolean;
  matchVideoPath?: string;
  matchImagePath?: string;
  referenceAudioPath?: string;
  apiModel?: LyriaApiModelId;
  previousInteractionId?: string;
  savePlan?: boolean;
  estimatedUsdCost?: number;
  maxUsd?: number;
  seamlessLoop?: boolean;
  loopCrossfade?: boolean;
  targetLufs?: number;
  ffmpegPath?: string;
  outputPath?: string;
  outputDir?: string;
  format: AudioFormat;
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
  songPlan?: string;
  songPlanPath?: string;
  provenance?: TrackProvenance;
}

export interface GenerateMusicResult {
  provider: ProviderId;
  routing?: RoutingDecision;
  tracks: GeneratedTrack[];
  creditsUsed?: number;
  creditsRemaining?: number | null;
  estimatedUsdCost?: number;
  gflowAudio?: GflowAudioHandoff;
}

export interface DownloadTrackRequest {
  provider: ProviderId;
  trackId: string;
  outputPath: string;
  format?: AudioFormat;
  /** 可选：下载完成后使用本机 ffmpeg 裁剪并淡出至指定秒数 */
  fitDurationSeconds?: number;
  /** 可选：自动读取本地视频真实时长并裁剪对齐 */
  matchVideoPath?: string;
  /** 可选：启用首尾交叉淡化无缝循环 */
  seamlessLoop?: boolean;
  /** 可选：原曲短于目标时长时通过交叉淡化循环延展 */
  loopCrossfade?: boolean;
  /** 可选：下载完成后使用本机 ffmpeg loudnorm 规范至目标响度（-40 到 -5 LUFS） */
  targetLufs?: number;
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

/** 本地 BGM 资产库单条音轨记录，用于零积分检索与跨项目复用 */
export interface LibraryTrackRecord {
  trackId: string;
  provider: ProviderId;
  title: string;
  localPath?: string;
  durationSeconds?: number;
  prompt?: string;
  bgmPreset?: BgmPresetId;
  tags: string[];
  instrumental?: boolean;
  lufs?: number;
  format?: AudioFormat;
  provenance?: TrackProvenance;
  favorite: boolean;
  usedCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface LibrarySearchResultItem extends LibraryTrackRecord {
  score: number;
  fileExists: boolean;
  matchedTerms: string[];
}
