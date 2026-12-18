import crypto from "node:crypto";
import type { Page, Request } from "playwright-core";
import { buildHttpFailureError, FlowMusicError, isFlowMusicError, isNetworkErrorMessage, type ChargedStatus } from "../core/errors.js";
import {
  applyBgmPreset,
  buildGflowAudioHandoff,
  resolveUniqueAudioOutputPath,
  validateAudioOutputPath,
  writeAudioFileAtomic
} from "../core/media.js";
import type {
  AudioFormat,
  AuthSessionStatus,
  CreditsInfo,
  DownloadTrackRequest,
  DownloadTrackResult,
  GeneratedTrack,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor,
  ProviderHealthCheck,
  ProviderHealthReport,
  TrackSummary
} from "../core/types.js";
import type { MusicProviderAdapter } from "./base.js";

export const FLOW_MUSIC_BASE_URL = "https://www.flowmusic.app";

/**
 * 经实机抓包与前端协议核实的 Flow Music 接口路径。
 */
export const FLOW_MUSIC_ENDPOINTS = {
  authUser: "https://sb.flowmusic.app/auth/v1/user",
  billingCredits: "/__api/billing/credits",
  billingSubscription: "/__api/billing/subscription",
  models: "/__api/models",
  conversations: "/__api/conversations",
  conversationCreate: "/__api/conversation",
  producerToolCall: "/__api/producer/tool-call",
  messageStream: (jobId: string) => `/__api/messages/${encodeURIComponent(jobId)}/stream?last_id=0`,
  createSongStatus: (operationId: string) =>
    `/__api/audio-create-song-status/${encodeURIComponent(operationId)}`,
  clips: "/__api/clips",
  authUserClips: (limit: number, offset: number) =>
    `/__api/clips/auth-user?limit=${encodeURIComponent(String(limit))}&offset=${encodeURIComponent(String(offset))}`,
  downloadAudio: (clipId: string, format: AudioFormat = "mp3") =>
    `/__api/download/audio/${encodeURIComponent(clipId)}?format=${format}`
} as const;

const SAFE_CLIP_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const INSTRUMENTAL_MARKER = "[Instrumental]";
const LYRICS_UUID_NAMESPACE = "b8f9e3a1-7c2d-4f5e-9a8b-1c3d5e7f9a2b";
const TERMINAL_OPERATION_STATUSES = new Set(["complete", "error", "flagged"]);
const DEFAULT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_POLL_TIMEOUT_MS = 180_000;

/**
 * 使用纯 Node.js crypto 计算 RFC 4122 UUIDv5（与 Flow Music 前端 lyricsIdFromLyricsText 一致）。
 */
export function computeLyricsUuidV5(lyricsText: string, namespace = LYRICS_UUID_NAMESPACE): string {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const hash = crypto.createHash("sha1").update(nsBytes).update(Buffer.from(lyricsText, "utf8")).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 构造 POST /__api/producer/tool-call 的 audio__create_song 请求体。
 */
export function buildCreateSongToolCallPayload(request: GenerateMusicRequest): {
  toolCallId: string;
  payload: Record<string, unknown>;
} {
  const toolCallId = crypto.randomUUID();
  const prepared = applyBgmPreset(request.prompt, request.bgmPreset, request.instrumental);
  let lyricsText = "";
  if (prepared.instrumental) {
    lyricsText = INSTRUMENTAL_MARKER;
  }

  if (request.durationSeconds && request.durationSeconds > 0) {
    const mins = Math.floor(request.durationSeconds / 60);
    const secs = Math.floor(request.durationSeconds % 60);
    const endMarker = `[End - ${mins}:${String(secs).padStart(2, "0")}]`;
    if (lyricsText) {
      lyricsText = `${lyricsText}\n${endMarker}`;
    } else {
      lyricsText = endMarker;
    }
  }

  let lyricsId = "";
  if (lyricsText !== INSTRUMENTAL_MARKER && lyricsText.trim() !== "") {
    lyricsId = computeLyricsUuidV5(lyricsText);
  }

  const lyricsIdMap: Record<string, string> = {};
  if (lyricsId && lyricsText) {
    lyricsIdMap[lyricsId] = lyricsText;
  }

  const title = request.title?.trim() || "Untitled";

  return {
    toolCallId,
    payload: {
      conversation_id: null,
      part: {
        tool_name: "audio__create_song",
        args: {
          sound_prompt: prepared.prompt,
          lyrics_id: lyricsId,
          title
        },
        part_kind: "tool-call",
        tool_call_id: toolCallId
      },
      client_context: {
        selected_model: "producer",
        lyrics_id_map: lyricsIdMap,
        ghostwriter_version: "standard",
        client_platform: "web"
      }
    }
  };
}

export interface ParsedToolCallSse {
  conversationId?: string;
  clipId?: string;
  operationId?: string;
  title?: string;
  toolReturnStatus?: string;
  toolReturnMessage?: string;
  error?: { type?: string; message?: string };
}

/**
 * 解析 GET /__api/messages/<job_id>/stream?last_id=0 返回的 SSE 文本。
 */
export function parseToolCallSseEvents(rawSse: string): ParsedToolCallSse {
  const result: ParsedToolCallSse = {};
  const blocks = rawSse.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!block.trim()) {
      continue;
    }
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length === 0) {
      continue;
    }
    const rawData = dataLines.join("\n");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (eventName === "conversation_id" && typeof parsed.id === "string") {
      result.conversationId = parsed.id;
    } else if (eventName === "error") {
      result.error = {
        type: typeof parsed.type === "string" ? parsed.type : undefined,
        message: typeof parsed.message === "string" ? parsed.message : rawData
      };
    } else if (eventName === "message" && parsed.kind === "request" && Array.isArray(parsed.parts)) {
      for (const rawPart of parsed.parts) {
        if (!rawPart || typeof rawPart !== "object") {
          continue;
        }
        const part = rawPart as Record<string, unknown>;
        if (part.part_kind !== "tool-return") {
          continue;
        }

        if (typeof part.content === "string") {
          result.toolReturnMessage = part.content;
        } else if (part.content && typeof part.content === "object") {
          const content = part.content as Record<string, unknown>;
          if (typeof content.clip_id === "string") {
            result.clipId = content.clip_id;
          }
          if (typeof content.operation_id === "string") {
            result.operationId = content.operation_id;
          }
          if (typeof content.title === "string") {
            result.title = content.title;
          }
          if (typeof content.status === "string") {
            result.toolReturnStatus = content.status;
          }
        }
      }
    }
  }

  return result;
}

function isSameOriginUrl(currentUrl: string, targetBaseUrl: string): boolean {
  try {
    return new URL(currentUrl).origin === new URL(targetBaseUrl).origin;
  } catch {
    return false;
  }
}

/**
 * 检测 Flow Music 是否已发生上游域名迁移（例如从 flowmusic.app 重定向至 flow.google.com 或 labs.google）。
 * Google 登录跳转页（accounts.google.com）与初始空白页不视为迁移。
 */
export function detectFlowMusicDomainMigration(
  currentUrl: string,
  expectedBaseUrl = FLOW_MUSIC_BASE_URL
): { migrated: boolean; currentHost?: string; detail: string } {
  if (!currentUrl || currentUrl === "about:blank") {
    return { migrated: false, detail: `No cross-domain redirect detected (expected ${expectedBaseUrl}).` };
  }

  let parsedCurrent: URL;
  let parsedExpected: URL;
  try {
    parsedCurrent = new URL(currentUrl);
    parsedExpected = new URL(expectedBaseUrl);
  } catch {
    return { migrated: false, detail: `Unable to parse page URL "${currentUrl}".` };
  }

  const currentHost = parsedCurrent.hostname.toLowerCase();
  const expectedHost = parsedExpected.hostname.toLowerCase().replace(/^www\./, "");
  if (currentHost === expectedHost || currentHost.endsWith(`.${expectedHost}`)) {
    return {
      migrated: false,
      currentHost,
      detail: `Origin confirmed on ${parsedCurrent.origin}.`
    };
  }

  if (currentHost === "accounts.google.com" || currentHost.endsWith(".accounts.google.com")) {
    return {
      migrated: false,
      currentHost,
      detail: `Redirected to Google sign-in (${currentHost}); session refresh required.`
    };
  }

  return {
    migrated: true,
    currentHost,
    detail: `Flow Music redirected to "${parsedCurrent.origin}" (expected "${parsedExpected.origin}"); Google may have merged Flow Music into ${currentHost}. Check for a newer flowmusic-mcp release.`
  };
}

/**
 * 从页面 localStorage 读取 Supabase 会话 Token，同时校验 expires_at 防止长驻复用过期 JWT。
 */
async function readSupabaseTokenFromStorage(
  page: Page
): Promise<{ token: string | null; expired: boolean }> {
  if (typeof page.evaluate !== "function") {
    return { token: null, expired: false };
  }

  const evaluated: unknown = await page
    .evaluate(() => {
      let sawExpiredToken = false;

      const inspectEntry = (raw: string | null): string | null => {
        if (!raw) {
          return null;
        }
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const nested = parsed.currentSession as Record<string, unknown> | undefined;
          const target = nested && typeof nested === "object" ? nested : parsed;

          const accessToken = target.access_token;
          if (typeof accessToken !== "string" || accessToken.length <= 10) {
            return null;
          }

          const expiresAtRaw = target.expires_at;
          if (typeof expiresAtRaw === "number" && Number.isFinite(expiresAtRaw)) {
            let expiresAtMs = expiresAtRaw;
            if (expiresAtRaw < 1_000_000_000_000) {
              expiresAtMs = expiresAtRaw * 1000;
            }
            // 提前 60 秒视为即将过期，触发页面刷新续期
            if (Date.now() >= expiresAtMs - 60_000) {
              sawExpiredToken = true;
              return null;
            }
          }

          return accessToken;
        } catch {
          // 忽略非 JSON 的 localStorage 键值
          return null;
        }
      };

      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (!key) {
          continue;
        }
        if (/^sb-.*-auth-token$/i.test(key) || /supabase.*auth/i.test(key)) {
          const token = inspectEntry(window.localStorage.getItem(key));
          if (token) {
            return { token, expired: false };
          }
        }
      }

      return { token: null, expired: sawExpiredToken };
    })
    .catch(() => null);

  if (typeof evaluated === "string" && evaluated.length > 0) {
    return { token: evaluated, expired: false };
  }
  if (evaluated && typeof evaluated === "object") {
    const obj = evaluated as { token?: unknown; expired?: unknown };
    return {
      token: typeof obj.token === "string" ? obj.token : null,
      expired: Boolean(obj.expired)
    };
  }
  return { token: null, expired: false };
}

/**
 * 从已打开的 Flow Music 页面内存中提取 Supabase Bearer 认证头。
 * 安全边界：Token 仅在内存中短期透传给当次请求，严禁落盘、打印或返回给调用方。
 */
async function resolveInMemoryAuthHeader(page: Page): Promise<string | null> {
  let capturedAuth: string | null = null;
  const onRequest = (req: Request) => {
    if (capturedAuth) {
      return;
    }
    const url = req.url();
    if (!url.includes("flowmusic.app/__api/") && !url.includes("sb.flowmusic.app/auth/v1/")) {
      return;
    }
    const auth = req.headers()["authorization"];
    if (auth && /^bearer\s+\S+/i.test(auth)) {
      capturedAuth = auth;
    }
  };

  if (typeof page.on === "function") {
    page.on("request", onRequest);
  }

  try {
    const alreadyOnFlowMusic = isSameOriginUrl(page.url(), FLOW_MUSIC_BASE_URL);
    if (!alreadyOnFlowMusic) {
      await page.goto(FLOW_MUSIC_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }

    if (/accounts\.google\.com/i.test(page.url())) {
      return null;
    }

    let storageState = await readSupabaseTokenFromStorage(page);
    if (storageState.token) {
      return `Bearer ${storageState.token}`;
    }

    // 长驻会话池中若页面长时间未刷新且缓存 JWT 已过期，主动刷新一次页面触发前端静默续期
    if (alreadyOnFlowMusic && storageState.expired && typeof page.reload === "function") {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      if (/accounts\.google\.com/i.test(page.url())) {
        return null;
      }
      storageState = await readSupabaseTokenFromStorage(page);
      if (storageState.token) {
        return `Bearer ${storageState.token}`;
      }
    }

    if (capturedAuth) {
      return capturedAuth;
    }

    // 若 localStorage 未命中，短暂等待页面自身发出带 Authorization 头的 __api 或 Supabase 请求
    if (typeof page.waitForRequest === "function") {
      const authReq = await page
        .waitForRequest(
          (req) => {
            const url = req.url();
            if (!url.includes("flowmusic.app/__api/") && !url.includes("sb.flowmusic.app/auth/v1/")) {
              return false;
            }
            const auth = req.headers()["authorization"];
            return Boolean(auth && /^bearer\s+\S+/i.test(auth));
          },
          { timeout: 8_000 }
        )
        .catch(() => null);

      if (authReq) {
        return authReq.headers()["authorization"] ?? null;
      }
    }

    return capturedAuth;
  } finally {
    if (typeof page.off === "function") {
      page.off("request", onRequest);
    }
  }
}

function buildApiHeaders(authHeader: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    referer: `${FLOW_MUSIC_BASE_URL}/`
  };
  if (authHeader) {
    headers.authorization = authHeader;
  }
  return headers;
}

function inferAudioFormat(request: DownloadTrackRequest): AudioFormat {
  if (request.format) {
    return request.format;
  }
  if (request.outputPath.toLowerCase().endsWith(".wav")) {
    return "wav";
  }
  return "mp3";
}

function determineChargedStatus(before: number | null, after: number | null): ChargedStatus {
  if (before === null || after === null) {
    return "maybe";
  }
  if (after < before) {
    return "yes";
  }
  return "no";
}

/**
 * Google Flow Music (https://www.flowmusic.app) 适配器。
 *
 * 完整支持：
 * - checkAuth() / getCredits() / listTracks()（零扣费只读）
 * - generate()（直连 /__api/producer/tool-call + SSE + /__api/audio-create-song-status 轮询 + 可选自动下载）
 * - download()（/__api/download/audio/<clip_id>?format=mp3|wav）
 */
export class FlowMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "flowmusic",
    name: "Google Flow Music",
    baseUrl: FLOW_MUSIC_BASE_URL,
    protocolReady: true,
    notes: "Full end-to-end protocol wired (credits, history, generate via audio__create_song, and mp3/wav download)."
  };

  private readonly pollIntervalMs: number;

  constructor(options: { pollIntervalMs?: number } = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  async checkAuth(page: Page): Promise<AuthSessionStatus> {
    const authHeader = await resolveInMemoryAuthHeader(page);
    const currentUrl = page.url();

    if (/accounts\.google\.com/i.test(currentUrl)) {
      return {
        provider: "flowmusic",
        authenticated: false,
        checkedUrl: currentUrl,
        detail: "Redirected to Google Sign-In; run `flowmusic auth login --provider flowmusic`."
      };
    }

    const creditsUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.billingCredits}`;
    const res = await page.context().request.get(creditsUrl, {
      headers: buildApiHeaders(authHeader),
      timeout: 15_000
    });

    if (res.status() === 200) {
      return {
        provider: "flowmusic",
        authenticated: true,
        checkedUrl: currentUrl,
        detail: "Verified active Flow Music session via /__api/billing/credits (200 OK)."
      };
    }

    return {
      provider: "flowmusic",
      authenticated: false,
      checkedUrl: currentUrl,
      detail: `Session check via /__api/billing/credits returned HTTP ${res.status()} (bearerDetected=${Boolean(authHeader)}); run \`flowmusic auth login --provider flowmusic\`.`
    };
  }

  async getCredits(page: Page): Promise<CreditsInfo> {
    const authHeader = await resolveInMemoryAuthHeader(page);
    return this.fetchCreditsWithHeader(page, authHeader);
  }

  /**
   * 零积分金丝雀：只做 GET 请求，核对已实机验证的接口形状。
   * 任一检查失败即判定 DRIFT；网络类异常向上抛出，由调用方归类为 NETWORK_ERROR。
   */
  async healthCheck(page: Page): Promise<ProviderHealthReport> {
    const auth = await this.checkAuth(page);
    const currentUrl = typeof page.url === "function" ? page.url() : "";
    const migration = detectFlowMusicDomainMigration(currentUrl);
    const checks: ProviderHealthCheck[] = [
      { name: "domain.migration", ok: !migration.migrated, detail: migration.detail },
      { name: "auth.session", ok: auth.authenticated, detail: auth.detail }
    ];
    if (migration.migrated) {
      return { provider: "flowmusic", status: "DRIFT", checks };
    }
    if (!auth.authenticated) {
      return { provider: "flowmusic", status: "AUTH_REQUIRED", checks };
    }

    const authHeader = await resolveInMemoryAuthHeader(page);
    const headers = buildApiHeaders(authHeader);
    const request = page.context().request;

    // 1. 积分接口：必须返回 data.credits_remaining 数字
    try {
      const credits = await this.fetchCreditsWithHeader(page, authHeader);
      if (credits.creditsRemaining === null) {
        checks.push({ name: "billing.credits", ok: false, detail: "Response has no numeric data.credits_remaining." });
      } else {
        checks.push({ name: "billing.credits", ok: true, detail: `credits_remaining=${credits.creditsRemaining}` });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isFlowMusicError(error) && isNetworkErrorMessage(message)) {
        throw error;
      }
      checks.push({ name: "billing.credits", ok: false, detail: message });
    }

    // 2. 历史接口：必须返回数组或 { clips: [] }
    let firstClipId: string | undefined;
    const historyRes = await request.get(`${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.authUserClips(1, 0)}`, {
      headers,
      timeout: 20_000
    });
    if (!historyRes.ok()) {
      checks.push({ name: "clips.history", ok: false, detail: `HTTP ${historyRes.status()}` });
    } else {
      const body = (await historyRes.json().catch(() => null)) as unknown;
      let clips: unknown[] | null = null;
      if (Array.isArray(body)) {
        clips = body;
      } else if (body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).clips)) {
        clips = (body as Record<string, unknown>).clips as unknown[];
      }

      if (clips === null) {
        checks.push({ name: "clips.history", ok: false, detail: "Response is neither an array nor { clips: [] }." });
      } else {
        checks.push({ name: "clips.history", ok: true, detail: `clips returned=${clips.length}` });
        const firstClip = clips[0] as Record<string, unknown> | undefined;
        if (firstClip && typeof firstClip.id === "string") {
          firstClipId = firstClip.id;
        }
      }
    }

    // 3. 下载接口：优先 HEAD 探测响应头省流量，若服务端不支持（405）或 mock 未实现则回退 Range GET 并立即释放响应体
    if (firstClipId === undefined || !SAFE_CLIP_ID_RE.test(firstClipId)) {
      checks.push({ name: "download.audio", ok: true, detail: "Skipped: account has no existing track to probe." });
    } else {
      const downloadUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.downloadAudio(firstClipId, "mp3")}`;
      let downloadRes: Awaited<ReturnType<typeof request.get>> | null = null;
      let probeMethod = "GET";

      if (typeof request.head === "function") {
        const headRes = await request.head(downloadUrl, { headers, timeout: 15_000 });
        if (headRes.status() !== 405) {
          downloadRes = headRes;
          probeMethod = "HEAD";
        } else if (typeof headRes.dispose === "function") {
          await headRes.dispose().catch(() => {});
        }
      }

      if (!downloadRes) {
        downloadRes = await request.get(downloadUrl, {
          headers: { ...headers, range: "bytes=0-0" },
          timeout: 30_000
        });
      }

      const contentType = downloadRes.headers()["content-type"] ?? "";
      const audioLike = /^(audio\/|application\/octet-stream)/i.test(contentType);
      const status = downloadRes.status();
      const ok = downloadRes.ok() && audioLike;

      if (typeof downloadRes.dispose === "function") {
        await downloadRes.dispose().catch(() => {});
      }

      checks.push({
        name: "download.audio",
        ok,
        detail: `${probeMethod} HTTP ${status}, content-type=${contentType || "(none)"}`
      });
    }

    const allOk = checks.every((check) => check.ok);
    return { provider: "flowmusic", status: allOk ? "PASS" : "DRIFT", checks };
  }

  async listTracks(
    page: Page,
    options: { limit?: number; offset?: number } = {}
  ): Promise<TrackSummary[]> {
    const authHeader = await resolveInMemoryAuthHeader(page);
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const url = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.authUserClips(limit, offset)}`;
    const res = await page.context().request.get(url, {
      headers: buildApiHeaders(authHeader),
      timeout: 20_000
    });

    if (res.status() === 401 || res.status() === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Flow Music history endpoint returned HTTP ${res.status()}.`,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` to refresh your session."
      });
    }
    if (!res.ok()) {
      throw buildHttpFailureError({
        status: res.status(),
        what: "Failed to list Flow Music tracks",
        charged: "no",
        loginCommand: "flowmusic auth login --provider flowmusic",
        fallbackNextAction: "Verify proxy connectivity with `flowmusic doctor` and retry."
      });
    }

    const body = (await res.json()) as unknown;
    let rawItems: unknown[] = [];
    if (Array.isArray(body)) {
      rawItems = body;
    } else if (body && typeof body === "object") {
      const maybeClips = (body as Record<string, unknown>).clips;
      if (Array.isArray(maybeClips)) {
        rawItems = maybeClips;
      }
    }

    const tracks: TrackSummary[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const clip = item as Record<string, unknown>;
      if (typeof clip.id !== "string") {
        continue;
      }

      const durationObj = clip.duration as Record<string, unknown> | undefined;
      let durationSeconds: number | undefined;
      if (durationObj && durationObj.value !== undefined && durationObj.value !== null) {
        const parsedDuration = Number(durationObj.value);
        if (Number.isFinite(parsedDuration)) {
          durationSeconds = Math.round(parsedDuration * 100) / 100;
        }
      }

      const lyricsObj = clip.lyrics as Record<string, unknown> | undefined;
      const lyricsVal = lyricsObj?.value as Record<string, unknown> | undefined;
      const lyricsText = typeof lyricsVal?.text === "string" ? lyricsVal.text : undefined;
      const opObj = clip.operation as Record<string, unknown> | undefined;

      let title = "Untitled";
      if (typeof clip.title === "string" && clip.title) {
        title = clip.title;
      }

      let instrumental: boolean | undefined;
      if (lyricsText !== undefined) {
        instrumental = lyricsText.trim() === INSTRUMENTAL_MARKER;
      }

      tracks.push({
        trackId: clip.id,
        provider: "flowmusic",
        title,
        durationSeconds,
        createdAt: typeof clip.created_at === "string" ? clip.created_at : undefined,
        soundPrompt: typeof opObj?.sound_prompt === "string" ? opObj.sound_prompt : undefined,
        instrumental,
        conversationId: typeof opObj?.conversation_id === "string" ? opObj.conversation_id : undefined,
        operationId: typeof clip.op_id === "string" ? clip.op_id : undefined,
        audioUrl: typeof clip.audio_url === "string" ? clip.audio_url : undefined,
        wavUrl: typeof clip.wav_url === "string" ? clip.wav_url : undefined
      });
    }

    return tracks;
  }

  async generate(page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    if (request.outputPath) {
      validateAudioOutputPath(request.outputPath);
    }

    const authHeader = await resolveInMemoryAuthHeader(page);
    if (!authHeader) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: "No active Flow Music session detected before generation.",
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` before generating music."
      });
    }

    const headers = buildApiHeaders(authHeader);
    const creditsBefore = await this.safeReadCreditsRemaining(page, authHeader);

    // 余额已明确为 0 时直接拦截，避免提交必然被服务端拒绝的生成请求。
    if (creditsBefore !== null && creditsBefore <= 0) {
      throw new FlowMusicError({
        code: "INSUFFICIENT_CREDITS",
        message: "Flow Music credit balance is 0; generation was not submitted.",
        charged: "no",
        next_action: "Top up or wait for your Flow Music credits to refresh, then retry."
      });
    }

    // 1. 发起 audio__create_song 工具调用
    const { payload } = buildCreateSongToolCallPayload(request);
    const toolCallUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.producerToolCall}`;
    const submitRes = await page.context().request.post(toolCallUrl, {
      headers: { ...headers, "content-type": "application/json" },
      data: payload,
      timeout: 30_000
    });

    if (submitRes.status() === 401 || submitRes.status() === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Flow Music generation rejected with HTTP ${submitRes.status()}.`,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` and retry."
      });
    }

    const submitStatus = submitRes.status();
    if (submitStatus === 404 || submitStatus === 410 || submitStatus === 429) {
      throw buildHttpFailureError({
        status: submitStatus,
        what: "Flow Music rejected the generation request",
        charged: "no",
        loginCommand: "flowmusic auth login --provider flowmusic",
        fallbackNextAction: "Inspect the prompt/parameters and retry manually."
      });
    }

    if (!submitRes.ok()) {
      const errText = await submitRes.text().catch(() => "");
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Flow Music tool-call submit failed with HTTP ${submitRes.status()}: ${errText.slice(0, 200)}`,
        charged: "no",
        next_action: "Inspect the prompt/parameters and retry manually."
      });
    }

    const submitBody = (await submitRes.json()) as { job_id?: string };
    const jobId = submitBody.job_id;
    if (!jobId) {
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: "Flow Music /__api/producer/tool-call did not return a job_id.",
        charged: "maybe",
        next_action: "Check `flowmusic history` to confirm whether a track was created."
      });
    }

    // 2. 消费 SSE 流以获取 clip_id 与 operation_id
    const streamUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.messageStream(jobId)}`;
    const streamRes = await page.context().request.get(streamUrl, {
      headers: { ...headers, accept: "text/event-stream" },
      timeout: 120_000
    });

    if (!streamRes.ok()) {
      const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Flow Music job stream failed with HTTP ${streamRes.status()} (jobId=${jobId}).`,
        charged: determineChargedStatus(creditsBefore, creditsAfter),
        next_action: "Run `flowmusic history` to verify whether a clip was created before retrying."
      });
    }

    const sseText = await streamRes.text();
    const parsedSse = parseToolCallSseEvents(sseText);

    if (parsedSse.error || !parsedSse.clipId || !parsedSse.operationId) {
      const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message:
          parsedSse.error?.message ||
          parsedSse.toolReturnMessage ||
          `Flow Music did not return clip_id/operation_id for job ${jobId}.`,
        charged: determineChargedStatus(creditsBefore, creditsAfter),
        next_action: "Check `flowmusic history` and `flowmusic credits`, then adjust your prompt if moderated."
      });
    }

    // 3. 轮询 /__api/audio-create-song-status/<operation_id> 直到终态 ("complete" | "error" | "flagged")
    const deadline = Date.now() + (request.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS);
    const statusUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.createSongStatus(parsedSse.operationId)}`;
    let finalClipId = parsedSse.clipId;

    while (true) {
      const statusRes = await page.context().request.get(statusUrl, {
        headers,
        timeout: 15_000
      });

      if (statusRes.ok()) {
        const statusData = (await statusRes.json()) as {
          status?: string;
          clip_id?: string | null;
          error_type?: string | null;
          error_message?: string | null;
        };

        if (typeof statusData.clip_id === "string" && statusData.clip_id) {
          finalClipId = statusData.clip_id;
        }

        if (statusData.status === "complete") {
          break;
        }

        if (
          (statusData.status && TERMINAL_OPERATION_STATUSES.has(statusData.status)) ||
          statusData.error_message ||
          statusData.error_type
        ) {
          const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
          throw new FlowMusicError({
            code: "TASK_FAILED",
            message: `Song generation ended with status="${statusData.status ?? "unknown"}" (${statusData.error_type ?? statusData.error_message ?? "no details"}).`,
            charged: determineChargedStatus(creditsBefore, creditsAfter),
            next_action: "Check `flowmusic credits` and `flowmusic history` before retrying with a simpler prompt."
          });
        }
      }

      if (Date.now() >= deadline) {
        const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
        throw new FlowMusicError({
          code: "TASK_FAILED",
          message: `Timed out waiting for Flow Music operation ${parsedSse.operationId} (clipId=${finalClipId}).`,
          charged: determineChargedStatus(creditsBefore, creditsAfter),
          next_action: `Run \`flowmusic download --track-id ${finalClipId} --out ./track.mp3\` later once generation finishes.`,
          details: {
            trackId: finalClipId,
            operationId: parsedSse.operationId,
            ...(parsedSse.conversationId ? { conversationId: parsedSse.conversationId } : {})
          }
        });
      }

      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }

    // 4. 补全元数据并在指定 outputPath / outputDir 时自动落盘
    const prepared = applyBgmPreset(request.prompt, request.bgmPreset, request.instrumental);
    const track: GeneratedTrack = {
      trackId: finalClipId,
      provider: "flowmusic",
      title: parsedSse.title || request.title || "Untitled",
      operationId: parsedSse.operationId,
      conversationId: parsedSse.conversationId,
      instrumental: prepared.instrumental
    };

    try {
      const recent = await this.listTracks(page, { limit: 10, offset: 0 });
      const matched = recent.find((item) => item.trackId === finalClipId);
      if (matched) {
        track.title = matched.title;
        track.durationSeconds = matched.durationSeconds;
      }
    } catch {
      // 元数据补全失败不影响已生成的音轨结果
    }

    let format: AudioFormat = "mp3";
    if (request.format) {
      format = request.format;
    } else if (request.outputPath && request.outputPath.toLowerCase().endsWith(".wav")) {
      format = "wav";
    }

    const targetPath = resolveUniqueAudioOutputPath({
      outputPath: request.outputPath,
      outputDir: request.outputDir,
      title: track.title,
      trackId: finalClipId,
      format
    });

    let gflowAudio;
    if (targetPath) {
      // 歌曲此时已在服务端生成完毕，若本地下载失败必须保留真实扣费状态并携带 trackId 供 recover 免费找回
      try {
        const downloaded = await this.downloadWithHeader(
          page,
          {
            provider: "flowmusic",
            trackId: finalClipId,
            outputPath: targetPath,
            format
          },
          authHeader
        );
        track.localPath = downloaded.outputPath;
        track.mimeType = downloaded.mimeType;
        gflowAudio = buildGflowAudioHandoff({
          audioPath: downloaded.outputPath,
          trackId: finalClipId,
          title: track.title,
          format,
          mimeType: downloaded.mimeType,
          durationSeconds: track.durationSeconds,
          instrumental: track.instrumental,
          provider: "flowmusic"
        });
      } catch (downloadErr) {
        const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
        const reason = downloadErr instanceof Error ? downloadErr.message : String(downloadErr);
        throw new FlowMusicError({
          code: "TASK_FAILED",
          message: `Track ${finalClipId} was generated, but automatic download failed: ${reason}`,
          charged: determineChargedStatus(creditsBefore, creditsAfter),
          next_action: `Run \`flowmusic recover --provider flowmusic --download-dir ./bgm-output\` or \`flowmusic download --track-id ${finalClipId} --out "${targetPath}"\` without spending credits again.`,
          details: {
            trackId: finalClipId,
            operationId: parsedSse.operationId,
            ...(parsedSse.conversationId ? { conversationId: parsedSse.conversationId } : {})
          },
          cause: downloadErr
        });
      }
    }

    const creditsAfter = await this.safeReadCreditsRemaining(page, authHeader);
    let creditsUsed: number | undefined;
    if (creditsBefore !== null && creditsAfter !== null) {
      creditsUsed = Math.max(0, creditsBefore - creditsAfter);
    }

    return {
      provider: "flowmusic",
      tracks: [track],
      creditsUsed,
      creditsRemaining: creditsAfter,
      ...(gflowAudio ? { gflowAudio } : {})
    };
  }

  async download(page: Page, request: DownloadTrackRequest): Promise<DownloadTrackResult> {
    if (!SAFE_CLIP_ID_RE.test(request.trackId)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid Flow Music clip/track ID: "${request.trackId}".`,
        charged: "no",
        next_action: "Pass a valid Flow Music clip UUID (e.g. 85860a08-1e7e-44a8-b547-aba559f0e08f)."
      });
    }

    validateAudioOutputPath(request.outputPath);
    const authHeader = await resolveInMemoryAuthHeader(page);
    return this.downloadWithHeader(page, request, authHeader);
  }

  private async fetchCreditsWithHeader(page: Page, authHeader: string | null): Promise<CreditsInfo> {
    const creditsUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.billingCredits}`;
    const res = await page.context().request.get(creditsUrl, {
      headers: buildApiHeaders(authHeader),
      timeout: 15_000
    });

    if (res.status() === 401 || res.status() === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Flow Music credits endpoint returned HTTP ${res.status()}.`,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` to refresh your session."
      });
    }
    if (!res.ok()) {
      throw buildHttpFailureError({
        status: res.status(),
        what: "Failed to fetch Flow Music credits",
        charged: "no",
        loginCommand: "flowmusic auth login --provider flowmusic",
        fallbackNextAction: "Verify proxy connectivity with `flowmusic doctor` and retry."
      });
    }

    const json = (await res.json()) as Record<string, unknown>;
    const data = json.data as Record<string, unknown> | undefined;
    let remaining: number | null = null;
    if (typeof data?.credits_remaining === "number") {
      remaining = data.credits_remaining;
    }

    return {
      provider: "flowmusic",
      creditsRemaining: remaining,
      raw: data ? { credits_remaining: remaining } : undefined
    };
  }

  private async safeReadCreditsRemaining(page: Page, authHeader: string | null): Promise<number | null> {
    try {
      const info = await this.fetchCreditsWithHeader(page, authHeader);
      return info.creditsRemaining;
    } catch {
      return null;
    }
  }

  private async downloadWithHeader(
    page: Page,
    request: DownloadTrackRequest,
    authHeader: string | null
  ): Promise<DownloadTrackResult> {
    const resolvedOutput = validateAudioOutputPath(request.outputPath);
    const format = inferAudioFormat(request);
    const downloadUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.downloadAudio(request.trackId, format)}`;
    const res = await page.context().request.get(downloadUrl, {
      headers: buildApiHeaders(authHeader),
      timeout: 60_000
    });

    if (res.status() === 401 || res.status() === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Download rejected with HTTP ${res.status()} for clip ${request.trackId} (bearerDetected=${Boolean(authHeader)}).`,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` to refresh your session."
      });
    }

    if (!res.ok()) {
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Flow Music audio download failed with HTTP ${res.status()} for clip ${request.trackId}.`,
        charged: "no",
        next_action: "Verify the clip ID exists in your account and retry."
      });
    }

    const contentType = res.headers()["content-type"] ?? "";
    if (!/^(audio\/|application\/octet-stream)/i.test(contentType)) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Unexpected content-type "${contentType}" when downloading clip ${request.trackId} (session may have expired).`,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider flowmusic` and retry the download."
      });
    }

    const buffer = await res.body();
    writeAudioFileAtomic(resolvedOutput, buffer);

    let defaultMime = "audio/mpeg";
    if (format === "wav") {
      defaultMime = "audio/wav";
    }
    const mimeType = contentType.split(";")[0]?.trim() || defaultMime;

    return {
      provider: "flowmusic",
      trackId: request.trackId,
      outputPath: resolvedOutput,
      bytesWritten: buffer.byteLength,
      mimeType,
      gflowAudio: buildGflowAudioHandoff({
        audioPath: resolvedOutput,
        trackId: request.trackId,
        format,
        mimeType,
        provider: "flowmusic"
      })
    };
  }
}
