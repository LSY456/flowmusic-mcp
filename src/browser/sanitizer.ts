const SENSITIVE_HEADER_RE =
  /^(cookie|set-cookie|authorization|proxy-authorization|x-goog-.*|x-api-key|x-csrf-token|x-xsrf-token|x-client-data)$/i;
const SENSITIVE_NAME_RE = /(token|auth|cookie|secret|key|session|sig|ticket|credential|pass|jwt|bearer)/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|opus|flac|aac)(\?|$)/i;
const NON_AUDIO_MIME_RE = /^(text\/(css|html|javascript)|application\/(javascript|x-javascript|wasm)|image\/|font\/)/i;
const NON_AUDIO_EXT_RE = /\.(css|js|mjs|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|wasm|tflite)(\b|"|'|\?|$)/i;

export interface DownloadHint {
  isLikelyAudio: boolean;
  reasons: string[];
}

export interface SanitizedProbeEntry {
  timestamp: string;
  method: string;
  url: string;
  host: string;
  pathname: string;
  rpcids: string | null;
  status: number;
  resourceType: string;
  contentType: string | null;
  contentLength: string | null;
  contentDisposition: string | null;
  requestHeaderKeys: string[];
  responseHeaderKeys: string[];
  requestJsonTopLevel: Record<string, string> | string | null;
  jsonTopLevel: Record<string, string> | string | null;
  downloadHint: DownloadHint;
}

/**
 * 提取 Google batchexecute 等接口 URL 中的 rpcids 查询参数，便于排查内部 RPC 调用。
 */
export function extractRpcIds(rawUrl: string): string | null {
  if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    const rpcids = parsed.searchParams.get("rpcids");
    if (!rpcids) {
      return null;
    }
    const trimmed = rpcids.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function sanitizeUrl(rawUrl: string): { url: string; host: string; pathname: string } {
  if (rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
    const scheme = rawUrl.slice(0, rawUrl.indexOf(":") + 1);
    return {
      url: `${scheme}[REDACTED_LOCAL_URI]`,
      host: scheme,
      pathname: ""
    };
  }

  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    for (const [key] of parsed.searchParams.entries()) {
      if (SENSITIVE_NAME_RE.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return {
      url: parsed.toString(),
      host: parsed.host,
      pathname: parsed.pathname
    };
  } catch {
    return { url: "[UNPARSEABLE_URL]", host: "", pathname: "" };
  }
}

export function extractSafeHeaderKeys(headers: Record<string, string>): string[] {
  return Object.keys(headers)
    .filter((name) => !SENSITIVE_HEADER_RE.test(name) && !SENSITIVE_NAME_RE.test(name))
    .sort();
}

export function summarizeJsonTopLevel(rawBody: string): Record<string, string> | string | null {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return null;
  }

  // 剥离 Google 接口常见的防 XSSI 前缀 )]}'
  const cleaned = trimmed.replace(/^\)\]\}'\s*/, "");
  if (!cleaned.startsWith("{") && !cleaned.startsWith("[")) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return `array(length=${parsed.length})`;
    }
    if (parsed && typeof parsed === "object") {
      const summary: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (SENSITIVE_NAME_RE.test(key)) {
          summary[key] = "[REDACTED_FIELD]";
        } else if (value === null) {
          summary[key] = "null";
        } else if (Array.isArray(value)) {
          summary[key] = `array(length=${value.length})`;
        } else {
          summary[key] = typeof value;
        }
      }
      return summary;
    }
    return typeof parsed;
  } catch {
    return "unparseable-json";
  }
}

export function detectDownloadHint(
  rawUrl: string,
  contentType: string | null,
  contentDisposition: string | null
): DownloadHint {
  const reasons: string[] = [];
  const isNonAudioMime = Boolean(contentType && NON_AUDIO_MIME_RE.test(contentType));

  if (rawUrl.startsWith("blob:")) {
    reasons.push("blob-url");
  }
  if (contentType && /^audio\//i.test(contentType)) {
    reasons.push(`content-type:${contentType.split(";")[0]?.trim()}`);
  }
  if (
    contentDisposition &&
    /attachment/i.test(contentDisposition) &&
    !isNonAudioMime &&
    !NON_AUDIO_EXT_RE.test(contentDisposition)
  ) {
    reasons.push("content-disposition-attachment");
  }
  if (AUDIO_EXT_RE.test(rawUrl)) {
    reasons.push("audio-extension");
  }
  if (!isNonAudioMime && !NON_AUDIO_EXT_RE.test(rawUrl)) {
    try {
      const { pathname } = new URL(rawUrl);
      if (/\/(download\/audio|audio-create-song|clips|lyria)/i.test(pathname)) {
        reasons.push("url-keyword");
      }
    } catch {
      // 无法解析为标准 URL 时跳过路径关键字匹配
    }
  }

  return {
    isLikelyAudio: reasons.length > 0,
    reasons
  };
}
