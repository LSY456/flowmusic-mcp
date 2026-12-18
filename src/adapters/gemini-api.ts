import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { Page } from "playwright-core";
import type { ProxyConfig } from "../config/env.js";
import { resolveGeminiApiBaseUrl, resolveGeminiApiKey, resolveProxy } from "../config/env.js";
import { FlowMusicError, type ChargedStatus } from "../core/errors.js";
import {
  applyBgmPreset,
  buildGflowAudioHandoff,
  buildTrackProvenance,
  getEstimatedGeminiApiUsdCost,
  probeAudioDurationSeconds,
  readReferenceAudioAsBase64,
  resolveDefaultGeminiApiModel,
  resolveUniqueAudioOutputPath,
  validateAudioOutputPath,
  writeAudioFileAtomic,
  writeTextFileAtomic
} from "../core/media.js";
import type {
  AudioFormat,
  AuthSessionStatus,
  DownloadTrackRequest,
  DownloadTrackResult,
  GenerateMusicRequest,
  GenerateMusicResult,
  LyriaApiModelId,
  ProviderDescriptor,
  ProviderHealthCheck,
  ProviderHealthReport
} from "../core/types.js";
import { extractVideoFrameBase64, readImageFileAsBase64 } from "../core/video.js";
import type { MusicProviderAdapter } from "./base.js";

/** Google Gemini Interactions API 官方修订号 Header */
const GEMINI_INTERACTIONS_API_REVISION = "2026-05-20";

export interface GeminiApiAdapterOptions {
  apiKey?: string | null;
  baseUrl?: string;
  proxy?: ProxyConfig | null;
}

interface HttpJsonResponse {
  status: number;
  bodyText: string;
}

/**
 * 零外部依赖的 HTTP/HTTPS JSON 请求函数，原生支持通过 HTTP CONNECT 代理隧道访问 Google API。
 */
export function requestJsonWithProxy(options: {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  proxy?: ProxyConfig | null;
  timeoutMs?: number;
}): Promise<HttpJsonResponse> {
  const target = new URL(options.url);
  const timeoutMs = options.timeoutMs ?? 300_000;
  const targetPort = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
  const requestPath = `${target.pathname}${target.search}`;

  const reqHeaders: Record<string, string> = {
    ...options.headers,
    Host: target.host
  };
  if (options.body !== undefined) {
    reqHeaders["Content-Length"] = String(Buffer.byteLength(options.body, "utf8"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };
    const finishOk = (res: HttpJsonResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(res);
    };

    const collectResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        finishOk({
          status: res.statusCode ?? 0,
          bodyText: Buffer.concat(chunks).toString("utf8")
        });
      });
      res.on("error", finishError);
    };

    // 仅针对目标为 https: 且配置了 http/https 代理时建立 CONNECT 隧道（本地 127.0.0.1 测试桩始终直连）
    const isLoopbackTarget =
      target.hostname === "127.0.0.1" || target.hostname === "localhost" || target.hostname === "::1";
    if (options.proxy && !isLoopbackTarget && target.protocol === "https:") {
      const proxyUrl = new URL(options.proxy.url);
      if (proxyUrl.protocol === "http:" || proxyUrl.protocol === "https:") {
        const proxyPort = proxyUrl.port
          ? Number(proxyUrl.port)
          : proxyUrl.protocol === "https:"
            ? 443
            : 80;
        const connectHeaders: Record<string, string> = {
          Host: `${target.hostname}:${targetPort}`
        };
        if (options.proxy.username) {
          const auth = Buffer.from(
            `${options.proxy.username}:${options.proxy.password ?? ""}`,
            "utf8"
          ).toString("base64");
          connectHeaders["Proxy-Authorization"] = `Basic ${auth}`;
        }

        const proxyMod = proxyUrl.protocol === "https:" ? https : http;
        const connectReq = proxyMod.request({
          host: proxyUrl.hostname,
          port: proxyPort,
          method: "CONNECT",
          path: `${target.hostname}:${targetPort}`,
          headers: connectHeaders,
          timeout: timeoutMs
        });

        connectReq.once("connect", (connectRes, socket) => {
          if (connectRes.statusCode !== 200) {
            socket.destroy();
            finishError(
              new Error(`Proxy CONNECT to ${target.hostname}:${targetPort} failed with HTTP ${connectRes.statusCode}`)
            );
            return;
          }

          const tlsSocket = tls.connect({
            socket,
            servername: target.hostname
          });

          const req = https.request(
            {
              host: target.hostname,
              port: targetPort,
              method: options.method,
              path: requestPath,
              headers: reqHeaders,
              createConnection: () => tlsSocket,
              timeout: timeoutMs
            },
            collectResponse
          );
          req.on("timeout", () => {
            req.destroy(new Error(`Gemini API request timed out after ${timeoutMs}ms`));
          });
          req.on("error", finishError);
          if (options.body !== undefined) {
            req.write(options.body);
          }
          req.end();
        });

        connectReq.on("timeout", () => {
          connectReq.destroy(new Error(`Proxy CONNECT timed out after ${timeoutMs}ms`));
        });
        connectReq.on("error", finishError);
        connectReq.end();
        return;
      }
    }

    const transportMod = target.protocol === "https:" ? https : http;
    const req = transportMod.request(
      {
        hostname: target.hostname,
        port: targetPort,
        method: options.method,
        path: requestPath,
        headers: reqHeaders,
        timeout: timeoutMs
      },
      collectResponse
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Gemini API request timed out after ${timeoutMs}ms`));
    });
    req.on("error", finishError);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * 从官方 Interactions API 响应（兼容 outputs[] 与 steps[].content[]）中提取首个音频块及可选的结构化 Song Plan 文本。
 */
export function extractAudioFromInteractionPayload(payload: unknown): {
  interactionId: string;
  audioBase64: string;
  mimeType: string;
  songPlan?: string;
} | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const root = payload as Record<string, unknown>;
  const interactionId =
    typeof root.id === "string" && root.id.trim().length > 0 ? root.id.trim() : `gen-${Date.now()}`;

  const blocksToInspect: unknown[] = [];

  if (Array.isArray(root.outputs)) {
    blocksToInspect.push(...root.outputs);
  }

  if (Array.isArray(root.steps)) {
    for (const step of root.steps) {
      if (!step || typeof step !== "object") {
        continue;
      }
      const stepObj = step as Record<string, unknown>;
      if (stepObj.type && stepObj.type !== "model_output") {
        continue;
      }
      if (Array.isArray(stepObj.content)) {
        blocksToInspect.push(...stepObj.content);
      }
    }
  }

  let foundAudio: { audioBase64: string; mimeType: string } | null = null;
  const textSegments: string[] = [];

  for (const item of blocksToInspect) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const block = item as Record<string, unknown>;
    const rawMime =
      typeof block.mime_type === "string"
        ? block.mime_type
        : typeof block.mimeType === "string"
          ? block.mimeType
          : "";
    const isAudioBlock = block.type === "audio" || rawMime.toLowerCase().startsWith("audio/");
    if (isAudioBlock) {
      if (!foundAudio) {
        const data =
          typeof block.data === "string"
            ? block.data
            : typeof (block.inlineData as { data?: unknown } | undefined)?.data === "string"
              ? ((block.inlineData as { data: string }).data)
              : "";
        if (data.trim().length > 0) {
          const normalizedMime =
            !rawMime || rawMime.toLowerCase() === "audio/mp3" ? "audio/mpeg" : rawMime;
          foundAudio = {
            audioBase64: data.trim(),
            mimeType: normalizedMime
          };
        }
      }
      continue;
    }

    if (typeof block.text === "string" && block.text.trim().length > 0) {
      if (!block.type || block.type === "text") {
        textSegments.push(block.text.trim());
      }
    }
  }

  if (!foundAudio) {
    return null;
  }

  const songPlan = textSegments.length > 0 ? textSegments.join("\n\n") : undefined;
  return {
    interactionId,
    audioBase64: foundAudio.audioBase64,
    mimeType: foundAudio.mimeType,
    ...(songPlan ? { songPlan } : {})
  };
}

function normalizeTrackIdToInteractionId(trackId: string): string {
  const trimmed = trackId.trim();
  if (trimmed.startsWith("lyria-")) {
    return trimmed.slice("lyria-".length);
  }
  return trimmed;
}

/**
 * 官方 Google Gemini Interactions API (`/v1beta/interactions`) Lyria 音乐生成适配器。
 *
 * 优势：
 * 1. 纯 HTTP REST 调用，无需启动 Chrome/Edge，可在无头服务器、Docker 与 CI 中直接运行，零 DOM 漂移。
 * 2. 支持 `lyria-3.5` / `lyria-3-clip-preview` 图片+文本多模态看图/看视频生曲，以及 `lyria-4` 全长曲与多轮续改。
 */
export class GeminiApiAdapter implements MusicProviderAdapter {
  readonly requiresBrowser = false;

  readonly descriptor: ProviderDescriptor = {
    id: "gemini-api",
    name: "Google Gemini API (Official Lyria)",
    baseUrl: "https://generativelanguage.googleapis.com",
    protocolReady: true,
    requiresBrowser: false,
    notes:
      "Official headless Gemini Interactions API (/v1beta/interactions) for lyria-3-clip-preview, lyria-3.5 (multimodal image+text), and lyria-4 via GEMINI_API_KEY."
  };

  private readonly options: GeminiApiAdapterOptions;

  constructor(options: GeminiApiAdapterOptions = {}) {
    this.options = options;
  }

  private resolveCredentials(): { apiKey: string; baseUrl: string; proxy: ProxyConfig | null } {
    const apiKey =
      this.options.apiKey !== undefined ? this.options.apiKey : resolveGeminiApiKey();
    if (!apiKey) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: "GEMINI_API_KEY is not configured for provider \"gemini-api\".",
        charged: "no",
        next_action:
          "Set GEMINI_API_KEY (or FLOW_MUSIC_GEMINI_API_KEY) to a valid Google AI Studio API key."
      });
    }

    const baseUrl = (this.options.baseUrl ?? resolveGeminiApiBaseUrl()).replace(/\/+$/, "");
    const proxy = this.options.proxy !== undefined ? this.options.proxy : resolveProxy();
    return { apiKey, baseUrl, proxy };
  }

  async checkAuth(_page?: Page | null): Promise<AuthSessionStatus> {
    const apiKey =
      this.options.apiKey !== undefined ? this.options.apiKey : resolveGeminiApiKey();
    const baseUrl = (this.options.baseUrl ?? resolveGeminiApiBaseUrl()).replace(/\/+$/, "");
    const checkedUrl = `${baseUrl}/v1beta/models`;

    if (!apiKey) {
      return {
        provider: "gemini-api",
        authenticated: false,
        checkedUrl,
        detail: "GEMINI_API_KEY is not set."
      };
    }

    const proxy = this.options.proxy !== undefined ? this.options.proxy : resolveProxy();
    const res = await requestJsonWithProxy({
      method: "GET",
      url: `${checkedUrl}?pageSize=5`,
      headers: {
        "x-goog-api-key": apiKey
      },
      proxy,
      timeoutMs: 20_000
    });

    if (res.status === 200) {
      return {
        provider: "gemini-api",
        authenticated: true,
        checkedUrl,
        detail: "Verified valid GEMINI_API_KEY via GET /v1beta/models (200 OK)."
      };
    }

    return {
      provider: "gemini-api",
      authenticated: false,
      checkedUrl,
      detail: `GET /v1beta/models returned HTTP ${res.status}. Verify GEMINI_API_KEY.`
    };
  }

  async healthCheck(_page?: Page | null): Promise<ProviderHealthReport> {
    const checks: ProviderHealthCheck[] = [];
    const apiKey =
      this.options.apiKey !== undefined ? this.options.apiKey : resolveGeminiApiKey();
    const baseUrl = (this.options.baseUrl ?? resolveGeminiApiBaseUrl()).replace(/\/+$/, "");

    if (!apiKey) {
      return {
        provider: "gemini-api",
        status: "AUTH_REQUIRED",
        checks: [
          {
            name: "api_key",
            ok: false,
            detail: "GEMINI_API_KEY (or FLOW_MUSIC_GEMINI_API_KEY) is not configured."
          }
        ]
      };
    }

    checks.push({ name: "api_key", ok: true, detail: "API key is configured." });
    const proxy = this.options.proxy !== undefined ? this.options.proxy : resolveProxy();

    try {
      const res = await requestJsonWithProxy({
        method: "GET",
        url: `${baseUrl}/v1beta/models?pageSize=50`,
        headers: {
          "x-goog-api-key": apiKey
        },
        proxy,
        timeoutMs: 20_000
      });

      if (res.status === 401 || res.status === 403) {
        checks.push({
          name: "models_endpoint",
          ok: false,
          detail: `HTTP ${res.status} unauthorized/forbidden from /v1beta/models.`
        });
        return { provider: "gemini-api", status: "AUTH_REQUIRED", checks };
      }

      if (res.status !== 200) {
        checks.push({
          name: "models_endpoint",
          ok: false,
          detail: `Unexpected HTTP ${res.status} from /v1beta/models.`
        });
        return { provider: "gemini-api", status: "DRIFT", checks };
      }

      checks.push({
        name: "models_endpoint",
        ok: true,
        detail: "GET /v1beta/models returned HTTP 200."
      });
      return { provider: "gemini-api", status: "PASS", checks };
    } catch (err) {
      checks.push({
        name: "models_endpoint",
        ok: false,
        detail: err instanceof Error ? err.message : String(err)
      });
      return { provider: "gemini-api", status: "NETWORK_ERROR", checks };
    }
  }

  async generate(_page: Page | null, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    const { apiKey, baseUrl, proxy } = this.resolveCredentials();

    let format: AudioFormat = request.format ?? "mp3";
    if (!request.format && request.outputPath?.toLowerCase().endsWith(".wav")) {
      format = "wav";
    }

    // 默认模型策略：多轮改曲或携带器乐参考轨走 lyria-4；<=30s 短片且无图走 lyria-3-clip-preview；其余走 lyria-3.5
    const model: LyriaApiModelId = resolveDefaultGeminiApiModel({
      apiModel: request.apiModel,
      previousInteractionId: request.previousInteractionId,
      referenceAudioPath: request.referenceAudioPath,
      matchImagePath: request.matchImagePath,
      durationSeconds: request.durationSeconds
    });

    if (request.matchImagePath && request.referenceAudioPath) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: "Cannot combine --match-image and --reference-audio in a single Gemini API request.",
        charged: "no",
        next_action: 'Use --match-image with "lyria-3.5" or --reference-audio with "lyria-4", not both.'
      });
    }

    let imageInput: { mimeType: string; data: string } | null = null;
    let audioInput: { mimeType: "audio/wav" | "audio/mpeg"; data: string } | null = null;

    if (request.referenceAudioPath) {
      if (model !== "lyria-4") {
        throw new FlowMusicError({
          code: "INVALID_CONFIG",
          message: `Official model "${model}" does not accept instrumental reference audio; use "lyria-4".`,
          charged: "no",
          next_action: 'Pass --api-model lyria-4 (or omit --api-model) when using --reference-audio.'
        });
      }
      const loadedAudio = readReferenceAudioAsBase64(request.referenceAudioPath);
      const probedDuration = await probeAudioDurationSeconds(loadedAudio.resolvedPath);
      if (probedDuration !== undefined && (probedDuration < 3 || probedDuration > 300)) {
        throw new FlowMusicError({
          code: "INVALID_CONFIG",
          message: `Reference audio duration (${probedDuration}s) is outside Lyria 4's supported 3s..300s window.`,
          charged: "no",
          next_action: "Trim or choose a purely instrumental reference clip between 3 seconds and 5 minutes."
        });
      }
      audioInput = { mimeType: loadedAudio.mimeType, data: loadedAudio.data };
    } else if (request.matchImagePath) {
      if (model === "lyria-4") {
        throw new FlowMusicError({
          code: "INVALID_CONFIG",
          message: 'Official model "lyria-4" does not accept image inputs; use "lyria-3.5" or "lyria-3-clip-preview" with --match-image.',
          charged: "no",
          next_action: 'Pass --api-model lyria-3.5 (or omit --api-model) when using --match-image.'
        });
      }
      const loaded = readImageFileAsBase64(request.matchImagePath);
      imageInput = { mimeType: loaded.mimeType, data: loaded.data };
    } else if (request.matchVideoPath && model !== "lyria-4") {
      imageInput = await extractVideoFrameBase64(request.matchVideoPath);
    }

    const prepared = applyBgmPreset(request.prompt, request.bgmPreset, request.instrumental);
    const segments: string[] = [prepared.prompt];
    if (prepared.instrumental) {
      segments.push("instrumental only, no vocals, no lyrics");
    }
    if (request.durationSeconds && request.durationSeconds > 0) {
      segments.push(`target duration around ${request.durationSeconds} seconds`);
    }
    const finalPrompt = segments.join(", ");

    let interactionInput: unknown = finalPrompt;
    if (audioInput) {
      interactionInput = [
        { type: "text", text: finalPrompt },
        { type: "audio", data: audioInput.data, mime_type: audioInput.mimeType }
      ];
    } else if (imageInput) {
      interactionInput = [
        { type: "text", text: finalPrompt },
        { type: "image", data: imageInput.data, mime_type: imageInput.mimeType }
      ];
    }

    // 实网验证：Google Interactions API 的 response_format.mime_type 仅接受 "audio/mp3" 或 "audio/wav"（传 "audio/mpeg" 会报 HTTP 400）
    const requestedAudioMime = format === "wav" ? "audio/wav" : "audio/mp3";
    const requestPayload: Record<string, unknown> = {
      model,
      input: interactionInput,
      response_format: {
        type: "audio",
        mime_type: requestedAudioMime
      }
    };
    if (request.previousInteractionId) {
      requestPayload.previous_interaction_id = normalizeTrackIdToInteractionId(
        request.previousInteractionId
      );
    }

    let response: HttpJsonResponse;
    try {
      response = await requestJsonWithProxy({
        method: "POST",
        url: `${baseUrl}/v1beta/interactions`,
        headers: {
          "Content-Type": "application/json",
          "Api-Revision": GEMINI_INTERACTIONS_API_REVISION,
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify(requestPayload),
        proxy,
        timeoutMs: request.pollTimeoutMs ?? 300_000
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isConnectFail = msg.includes("Proxy CONNECT") || msg.includes("ECONNREFUSED");
      throw new FlowMusicError({
        code: "NETWORK_ERROR",
        message: `Gemini Interactions API request failed: ${msg}`,
        charged: isConnectFail ? "no" : "maybe",
        next_action:
          "Check network/proxy connectivity and run `flowmusic recover` or inspect Google AI Studio usage before retrying.",
        cause: err
      });
    }

    if (response.status === 401 || response.status === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Gemini Interactions API rejected the key or billing tier (HTTP ${response.status}): ${response.bodyText.slice(0, 240)}`,
        charged: "no",
        next_action:
          "Verify GEMINI_API_KEY and ensure your Google AI Studio project has billing/access enabled for Lyria."
      });
    }
    if (response.status === 429) {
      let upstreamReason = "";
      try {
        const errPayload = JSON.parse(response.bodyText) as { error?: { message?: unknown } };
        if (typeof errPayload?.error?.message === "string") {
          upstreamReason = errPayload.error.message.trim();
        }
      } catch {
        // 非 JSON 429 响应体静默回退默认文案
      }

      const isFreeTierZeroQuota = /free\s*tier|limit:\s*0\b/i.test(upstreamReason);
      if (isFreeTierZeroQuota) {
        throw new FlowMusicError({
          code: "RATE_LIMITED",
          message: `Gemini API Lyria models require a Paid Tier Google AI Studio project (Free Tier quota is 0 for "${model}"): ${upstreamReason.slice(0, 240)}`,
          charged: "no",
          next_action:
            "Upgrade your Google AI Studio project to Paid Tier at https://aistudio.google.com/rate-limit, or switch --provider to free \"gemini-music\" / browser \"flowmusic\"."
        });
      }

      throw new FlowMusicError({
        code: "RATE_LIMITED",
        message: upstreamReason
          ? `Gemini Interactions API rate limit exceeded (HTTP 429): ${upstreamReason.slice(0, 240)}`
          : "Gemini Interactions API rate limit exceeded (HTTP 429).",
        charged: "no",
        next_action: "Wait before retrying or switch --provider to gemini-music / flowmusic."
      });
    }
    if (response.status === 404 || response.status === 410) {
      throw new FlowMusicError({
        code: "SITE_DRIFT",
        message: `Gemini Interactions API endpoint or model "${model}" returned HTTP ${response.status}.`,
        charged: "no",
        next_action: 'Try --api-model lyria-3.5 or verify the model name in Google AI Studio.'
      });
    }
    if (response.status < 200 || response.status >= 300) {
      const charged: ChargedStatus = response.status >= 500 ? "maybe" : "no";
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Gemini Interactions API returned HTTP ${response.status}: ${response.bodyText.slice(0, 300)}`,
        charged,
        next_action: "Inspect the API error details before retrying manually."
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(response.bodyText);
    } catch (err) {
      throw new FlowMusicError({
        code: "SITE_DRIFT",
        message: "Gemini Interactions API returned non-JSON body.",
        charged: "maybe",
        next_action: "Inspect API response compatibility before retrying.",
        cause: err
      });
    }

    const extracted = extractAudioFromInteractionPayload(parsedJson);
    if (!extracted) {
      throw new FlowMusicError({
        code: "SITE_DRIFT",
        message: "Gemini Interactions API response did not contain an audio output block.",
        charged: "maybe",
        next_action: "Check whether the prompt triggered a safety block or unsupported response shape."
      });
    }

    const trackId = extracted.interactionId.startsWith("lyria-")
      ? extracted.interactionId
      : `lyria-${extracted.interactionId}`;
    const audioBuffer = Buffer.from(extracted.audioBase64, "base64");
    if (audioBuffer.length < 256) {
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Decoded audio from Gemini API is unexpectedly small (${audioBuffer.length} bytes).`,
        charged: "maybe",
        next_action: "Inspect the interaction output before retrying."
      });
    }

    const resolvedOut = resolveUniqueAudioOutputPath({
      outputPath: request.outputPath,
      outputDir: request.outputDir,
      title: request.title || "Lyria Track",
      trackId,
      format
    });

    let songPlanPath: string | undefined;
    if (resolvedOut) {
      writeAudioFileAtomic(resolvedOut, audioBuffer);
      if (request.savePlan && extracted.songPlan) {
        songPlanPath = `${resolvedOut}.plan.md`;
        writeTextFileAtomic(songPlanPath, `${extracted.songPlan}\n`);
      }
    }

    const title = request.title?.trim() || "Lyria Track";
    const provenance = buildTrackProvenance("gemini-api", model);
    const estimatedUsdCost = getEstimatedGeminiApiUsdCost(model);
    return {
      provider: "gemini-api",
      tracks: [
        {
          trackId,
          provider: "gemini-api",
          title,
          mimeType: extracted.mimeType,
          ...(resolvedOut ? { localPath: resolvedOut } : {}),
          operationId: extracted.interactionId,
          instrumental: prepared.instrumental,
          ...(extracted.songPlan ? { songPlan: extracted.songPlan } : {}),
          ...(songPlanPath ? { songPlanPath } : {}),
          provenance
        }
      ],
      creditsUsed: request.estimatedCredits ?? 1,
      estimatedUsdCost,
      ...(resolvedOut
        ? {
            gflowAudio: buildGflowAudioHandoff({
              audioPath: resolvedOut,
              trackId,
              title,
              format,
              mimeType: extracted.mimeType,
              instrumental: prepared.instrumental,
              provider: "gemini-api",
              provenance
            })
          }
        : {})
    };
  }

  async download(_page: Page | null, request: DownloadTrackRequest): Promise<DownloadTrackResult> {
    const { apiKey, baseUrl, proxy } = this.resolveCredentials();
    const resolvedOut = validateAudioOutputPath(request.outputPath);
    const interactionId = normalizeTrackIdToInteractionId(request.trackId);

    const response = await requestJsonWithProxy({
      method: "GET",
      url: `${baseUrl}/v1beta/interactions/${encodeURIComponent(interactionId)}`,
      headers: {
        "Api-Revision": GEMINI_INTERACTIONS_API_REVISION,
        "x-goog-api-key": apiKey
      },
      proxy,
      timeoutMs: 60_000
    });

    if (response.status === 401 || response.status === 403) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: `Download rejected with HTTP ${response.status} for interaction "${interactionId}".`,
        charged: "no",
        next_action: "Verify GEMINI_API_KEY matches the project that created this interaction."
      });
    }
    if (response.status !== 200) {
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Failed to fetch stored interaction "${interactionId}" (HTTP ${response.status}).`,
        charged: "no",
        next_action: "Verify the trackId / interaction ID exists and was stored."
      });
    }

    const parsedJson = JSON.parse(response.bodyText) as unknown;
    const extracted = extractAudioFromInteractionPayload(parsedJson);
    if (!extracted) {
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: `Stored interaction "${interactionId}" contains no audio block.`,
        charged: "no",
        next_action: "Verify the interaction ID points to a completed Lyria music generation."
      });
    }

    const audioBuffer = Buffer.from(extracted.audioBase64, "base64");
    writeAudioFileAtomic(resolvedOut, audioBuffer);

    let format: AudioFormat = request.format ?? "mp3";
    if (!request.format && resolvedOut.toLowerCase().endsWith(".wav")) {
      format = "wav";
    }

    return {
      provider: "gemini-api",
      trackId: request.trackId,
      outputPath: resolvedOut,
      bytesWritten: audioBuffer.length,
      mimeType: extracted.mimeType,
      gflowAudio: buildGflowAudioHandoff({
        audioPath: resolvedOut,
        trackId: request.trackId,
        format,
        mimeType: extracted.mimeType,
        provider: "gemini-api"
      })
    };
  }
}
