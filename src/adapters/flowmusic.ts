import fs from "node:fs";
import path from "node:path";
import type { Page, Request } from "playwright-core";
import { FlowMusicError } from "../core/errors.js";
import type {
  AuthSessionStatus,
  DownloadTrackRequest,
  DownloadTrackResult,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor
} from "../core/types.js";
import type { MusicProviderAdapter } from "./base.js";

export const FLOW_MUSIC_BASE_URL = "https://www.flowmusic.app";

/**
 * 经实机抓包（.probe-logs/flowmusic-2026-12-12T08-23-53-341Z.json）核实的接口路径。
 */
export const FLOW_MUSIC_ENDPOINTS = {
  authUser: "https://sb.flowmusic.app/auth/v1/user",
  billingCredits: "/__api/billing/credits",
  billingSubscription: "/__api/billing/subscription",
  models: "/__api/models",
  conversations: "/__api/conversations",
  conversationCreate: "/__api/conversation",
  messageStream: (messageId: string) => `/__api/messages/${encodeURIComponent(messageId)}/stream`,
  createSongStatus: (operationId: string) =>
    `/__api/audio-create-song-status/${encodeURIComponent(operationId)}`,
  clips: "/__api/clips",
  downloadAudio: (clipId: string, format: "mp3" = "mp3") =>
    `/__api/download/audio/${encodeURIComponent(clipId)}?format=${format}`
} as const;

const SAFE_CLIP_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

/**
 * 从已打开的 Flow Music 页面内存中提取 Supabase Bearer 认证头。
 * 安全边界：Token 仅在内存中短期透传给当次请求，严禁落盘、打印或返回给调用方。
 */
async function resolveInMemoryAuthHeader(page: Page): Promise<string | null> {
  let capturedAuth: string | null = null;
  const onRequest = (req: Request) => {
    if (capturedAuth) return;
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
    if (!page.url().startsWith(FLOW_MUSIC_BASE_URL)) {
      await page.goto(FLOW_MUSIC_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }

    if (/accounts\.google\.com/i.test(page.url())) {
      return null;
    }

    // 优先从页面 localStorage 中读取 Supabase auth token（零额外网络开销）
    if (typeof page.evaluate === "function") {
      const tokenFromStorage = await page
        .evaluate(() => {
          const extractToken = (raw: string | null): string | null => {
            if (!raw) return null;
            try {
              const parsed = JSON.parse(raw) as Record<string, unknown>;
              if (typeof parsed.access_token === "string" && parsed.access_token.length > 10) {
                return parsed.access_token;
              }
              const nested = parsed.currentSession as Record<string, unknown> | undefined;
              if (nested && typeof nested.access_token === "string" && nested.access_token.length > 10) {
                return nested.access_token;
              }
            } catch {
              // ignore non-JSON storage entries
            }
            return null;
          };

          for (let i = 0; i < window.localStorage.length; i += 1) {
            const key = window.localStorage.key(i);
            if (!key) continue;
            if (/^sb-.*-auth-token$/i.test(key) || /supabase.*auth/i.test(key)) {
              const token = extractToken(window.localStorage.getItem(key));
              if (token) return token;
            }
          }
          return null;
        })
        .catch(() => null);

      if (tokenFromStorage) {
        return `Bearer ${tokenFromStorage}`;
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
  return {
    referer: `${FLOW_MUSIC_BASE_URL}/`,
    ...(authHeader ? { authorization: authHeader } : {})
  };
}

/**
 * Google Flow Music (https://www.flowmusic.app) 适配器。
 *
 * 当前状态：
 * - checkAuth() / download() / getCredits()：已基于实机抓包与 Supabase Bearer 透传实现。
 * - generate()：已确认接口链路（POST /__api/conversation -> SSE stream ->
 *   GET /__api/audio-create-song-status/<op_id> -> GET /__api/download/audio/<clip_id>?format=mp3），
 *   仅待使用升级后的 `flowmusic probe` 补采 POST /__api/conversation 的请求体顶层字段后接入。
 */
export class FlowMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "flowmusic",
    name: "Google Flow Music",
    baseUrl: FLOW_MUSIC_BASE_URL,
    protocolReady: false,
    notes:
      "checkAuth() and download() are wired to verified endpoints with Supabase Bearer pass-through; generate() awaits POST /__api/conversation request schema capture."
  };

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

  async getCredits(page: Page): Promise<Record<string, unknown>> {
    const authHeader = await resolveInMemoryAuthHeader(page);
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
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Failed to fetch Flow Music credits (HTTP ${res.status()}).`,
        charged: "no",
        next_action: "Verify proxy connectivity with `flowmusic doctor` and retry."
      });
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async generate(_page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    // TODO(probe): 仅差补采 POST /__api/conversation 的脱敏请求体顶层字段（现已支持 requestJsonTopLevel），
    // 补采后即可串联已核实的：
    // 1. POST /__api/conversation -> { job_id }
    // 2. GET /__api/messages/<id>/stream?last_id=0&tool_progress=true (SSE)
    // 3. GET /__api/audio-create-song-status/<operation_id> -> { status, clip_id }
    // 4. download() -> GET /__api/download/audio/<clip_id>?format=mp3
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Flow Music generate() awaits POST /__api/conversation request body capture (prompt length=${request.prompt.length}).`,
      charged: "no",
      next_action:
        "Run `flowmusic probe --provider flowmusic` once more to capture requestJsonTopLevel for POST /__api/conversation."
    });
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

    const authHeader = await resolveInMemoryAuthHeader(page);
    const downloadUrl = `${FLOW_MUSIC_BASE_URL}${FLOW_MUSIC_ENDPOINTS.downloadAudio(request.trackId, "mp3")}`;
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
    const resolvedOutput = path.resolve(request.outputPath);
    fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
    fs.writeFileSync(resolvedOutput, buffer);

    return {
      provider: "flowmusic",
      trackId: request.trackId,
      outputPath: resolvedOutput,
      bytesWritten: buffer.byteLength,
      mimeType: contentType.split(";")[0]?.trim() || "audio/mpeg"
    };
  }
}
