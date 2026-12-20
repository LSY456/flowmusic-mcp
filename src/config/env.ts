import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { FlowMusicError } from "../core/errors.js";
import type { ProviderId } from "../core/types.js";

const requireJson = createRequire(import.meta.url);
const rawPackageJson = requireJson("../../package.json") as { version?: unknown };

/** 从 package.json 读取的单一包版本号真源，避免 CLI 与 MCP Server 硬编码失步 */
export const PACKAGE_VERSION =
  typeof rawPackageJson.version === "string" && rawPackageJson.version.length > 0
    ? rawPackageJson.version
    : "0.1.0";

export interface ProxyConfig {
  /** 不含账号密码的纯净代理地址（如 http://127.0.0.1:7897），安全用于日志展示与 --proxy-server 参数 */
  url: string;
  source: "FLOW_MUSIC_PROXY" | "GFLOW_CLI_BROWSER_PROXY" | "HTTPS_PROXY" | "https_proxy";
  username?: string;
  password?: string;
}

export interface RuntimeConfig {
  proxy: ProxyConfig | null;
  userDataDir: string;
  chromePath: string | null;
  cdpUrl: string | null;
  maxCredits: number;
  maxUsd: number;
  allowPaidApi: boolean;
  noSpend: boolean;
  probeLogDir: string;
  jobsLedgerPath: string;
  libraryPath: string;
  browserIdleTtlMs: number;
  allowedOutputDir: string | null;
  allowedInputDirs: string[] | null;
  geminiApiKey: string | null;
  geminiApiBaseUrl: string;
}

/** Flow Music 实机核实的单首歌曲默认消耗积分 */
export const DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK = 5;

/** 官方 Gemini API Lyria 单次调用的默认预算计量单位（用于纳入 BudgetGuard 与 --no-spend 保护） */
export const DEFAULT_GEMINI_API_CREDITS_PER_TRACK = 1;

/**
 * 按 Provider 返回单首生成的默认预估积分（Gemini Music 免费返回 0，Gemini API 返回 1，Flow Music 默认 5）。
 */
export function getDefaultEstimatedCredits(provider: ProviderId): number {
  if (provider === "gemini-music") {
    return 0;
  }
  if (provider === "gemini-api") {
    return DEFAULT_GEMINI_API_CREDITS_PER_TRACK;
  }
  return DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK;
}

/** 默认单次预算上限（可覆盖 2 首 Flow Music 生成，超出需显式调高） */
export const DEFAULT_MAX_CREDITS = 10;

/** 默认官方付费 Gemini API 单次调用美元预估上限（USD） */
export const DEFAULT_MAX_USD = 1.0;

/** MCP 浏览器会话默认空闲回收时间（3 分钟） */
export const DEFAULT_BROWSER_IDLE_TTL_MS = 180_000;

/**
 * 掩码字符串中可能内嵌的 URL 账号密码，避免报错消息泄露敏感凭据。
 */
function maskUrlCredentials(raw: string): string {
  return raw.replace(/(\/\/)([^/@\s]+)@/g, "$1[REDACTED]@");
}

/**
 * 按优先级解析代理配置，并将认证信息从 URL 中剥离，防止密码泄漏到日志或进程参数。
 */
export function resolveProxy(env: NodeJS.ProcessEnv = process.env): ProxyConfig | null {
  const candidates: Array<ProxyConfig["source"]> = [
    "FLOW_MUSIC_PROXY",
    "GFLOW_CLI_BROWSER_PROXY",
    "HTTPS_PROXY",
    "https_proxy"
  ];

  for (const source of candidates) {
    const raw = env[source]?.trim();
    if (!raw) {
      continue;
    }

    try {
      const parsed = new URL(raw);
      if (!["http:", "https:", "socks5:", "socks4:"].includes(parsed.protocol)) {
        throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
      }

      const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
      const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
      parsed.username = "";
      parsed.password = "";

      const cleanServerUrl = parsed.toString().replace(/\/$/, "");
      const config: ProxyConfig = {
        url: cleanServerUrl,
        source
      };
      if (username !== undefined) {
        config.username = username;
      }
      if (password !== undefined) {
        config.password = password;
      }
      return config;
    } catch (err) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid proxy URL in ${source}: "${maskUrlCredentials(raw)}"`,
        charged: "no",
        next_action: `Set ${source} to a valid proxy URL such as http://127.0.0.1:7897.`,
        cause: err
      });
    }
  }
  return null;
}

export function resolveUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FLOW_MUSIC_USER_DATA_DIR?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".flowmusic-mcp", "chrome-profile");
}

/**
 * 解析本地计费任务账本路径（纯 JSONL 文件，避免引入原生 SQLite 依赖）。
 */
export function resolveJobsLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FLOW_MUSIC_LEDGER_PATH?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".flowmusic-mcp", "jobs.jsonl");
}

/**
 * 解析本地 BGM 资产库索引路径（纯 JSON 文件，零原生依赖）。
 */
export function resolveLibraryPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FLOW_MUSIC_LIBRARY_PATH?.trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(os.homedir(), ".flowmusic-mcp", "library.json");
}

export function resolveMaxCredits(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FLOW_MUSIC_MAX_CREDITS?.trim();
  if (!raw) {
    return DEFAULT_MAX_CREDITS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid FLOW_MUSIC_MAX_CREDITS value: "${raw}"`,
      charged: "no",
      next_action: "Set FLOW_MUSIC_MAX_CREDITS to a non-negative number (e.g. 10)."
    });
  }
  return parsed;
}

export function resolveMaxUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FLOW_MUSIC_MAX_USD?.trim();
  if (!raw) {
    return DEFAULT_MAX_USD;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid FLOW_MUSIC_MAX_USD value: "${raw}"`,
      charged: "no",
      next_action: "Set FLOW_MUSIC_MAX_USD to a non-negative USD number (e.g. 1.0 or 0.5)."
    });
  }
  return Math.round(parsed * 1000) / 1000;
}

export function resolveAllowPaidApi(cliAllowPaidApi = false, env: NodeJS.ProcessEnv = process.env): boolean {
  if (cliAllowPaidApi) {
    return true;
  }
  const raw = env.FLOW_MUSIC_ALLOW_PAID_API?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function resolveNoSpend(cliNoSpend = false, env: NodeJS.ProcessEnv = process.env): boolean {
  if (cliNoSpend) {
    return true;
  }
  const raw = env.FLOW_MUSIC_NO_SPEND?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * 解析 MCP 浏览器会话空闲回收毫秒数（设为 0 表示每次调用后立即关闭）。
 */
export function resolveBrowserIdleTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FLOW_MUSIC_BROWSER_IDLE_MS?.trim();
  if (!raw) {
    return DEFAULT_BROWSER_IDLE_TTL_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid FLOW_MUSIC_BROWSER_IDLE_MS value: "${raw}"`,
      charged: "no",
      next_action: "Set FLOW_MUSIC_BROWSER_IDLE_MS to a non-negative integer in milliseconds (e.g. 180000 or 0)."
    });
  }
  return Math.floor(parsed);
}

/**
 * 解析可选的输出目录沙箱边界（配置后仅允许在该目录内写入音频文件）。
 */
export function resolveAllowedOutputDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const custom = env.FLOW_MUSIC_ALLOWED_OUTPUT_DIR?.trim();
  if (!custom) {
    return null;
  }
  return path.resolve(custom);
}

/**
 * 解析可选的输入文件目录白名单（支持逗号或分号分隔多个允许读取的根目录，防范被注入的 MCP 代理外传本机敏感文件）。
 */
export function resolveAllowedInputDirs(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = env.FLOW_MUSIC_ALLOWED_INPUT_DIR?.trim();
  if (!raw) {
    return null;
  }
  const dirs = raw
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => path.resolve(item));
  return dirs.length > 0 ? dirs : null;
}

/**
 * 按优先级解析官方 Gemini API Key（绝不在日志或 doctor 报告中打印明文）。
 */
export function resolveGeminiApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key =
    env.FLOW_MUSIC_GEMINI_API_KEY?.trim() ||
    env.GEMINI_API_KEY?.trim() ||
    env.GOOGLE_API_KEY?.trim() ||
    "";
  return key.length > 0 ? key : null;
}

export function resolveGeminiApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.FLOW_MUSIC_GEMINI_API_BASE_URL?.trim();
  if (custom) {
    return custom.replace(/\/+$/, "");
  }
  return "https://generativelanguage.googleapis.com";
}

/**
 * 校验 CLI 正整数参数（如 --duration、--limit），拒绝带单位字符串（如 "30s"）或非正数，防止静默忽略参数。
 */
export function parseCliPositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid integer value "${raw}" for ${flagName}.`,
      charged: "no",
      next_action: `Pass a positive integer to ${flagName} (e.g. 30).`
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `${flagName} must be a positive integer (>= 1), received "${raw}".`,
      charged: "no",
      next_action: `Pass an integer >= 1 to ${flagName}.`
    });
  }
  return parsed;
}

/**
 * 校验 CLI 非负整数参数（如 --offset）。
 */
export function parseCliNonNegativeInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid non-negative integer "${raw}" for ${flagName}.`,
      charged: "no",
      next_action: `Pass a non-negative integer to ${flagName} (e.g. 0).`
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `${flagName} must be a non-negative integer, received "${raw}".`,
      charged: "no",
      next_action: `Pass an integer >= 0 to ${flagName}.`
    });
  }
  return parsed;
}

/**
 * 校验 CLI 非负数字参数（如 --estimated-credits）。
 */
export function parseCliNonNegativeNumber(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid numeric value "${raw}" for ${flagName}.`,
      charged: "no",
      next_action: `Pass a non-negative number to ${flagName} (e.g. 5).`
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `${flagName} must be a finite non-negative number, received "${raw}".`,
      charged: "no",
      next_action: `Pass a non-negative number to ${flagName}.`
    });
  }
  return parsed;
}

/**
 * 校验 CLI 响度目标参数（单位 LUFS，合理区间 -40 到 -5，视频配音推荐 -22 至 -18）。
 */
export function parseCliTargetLufs(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid LUFS value "${raw}" for ${flagName}.`,
      charged: "no",
      next_action: `Pass a numeric LUFS target between -40 and -5 (e.g. ${flagName}=-20).`
    });
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < -40 || parsed > -5) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `${flagName} must be between -40 and -5 LUFS, received "${raw}".`,
      charged: "no",
      next_action: `Pass a value between -40 and -5 (e.g. ${flagName}=-20 for voiceover-friendly BGM).`
    });
  }
  return parsed;
}

export function resolveRuntimeConfig(
  options: {
    noSpend?: boolean;
    allowPaidApi?: boolean;
    userDataDir?: string;
    probeLogDir?: string;
    jobsLedgerPath?: string;
    libraryPath?: string;
    browserIdleTtlMs?: number;
    allowedOutputDir?: string | null;
    allowedInputDirs?: string[] | null;
    geminiApiKey?: string | null;
    geminiApiBaseUrl?: string;
  } = {},
  env: NodeJS.ProcessEnv = process.env
): RuntimeConfig {
  let jobsLedgerPath = resolveJobsLedgerPath(env);
  if (options.jobsLedgerPath) {
    jobsLedgerPath = path.resolve(options.jobsLedgerPath);
  }

  let libraryPath = resolveLibraryPath(env);
  if (options.libraryPath) {
    libraryPath = path.resolve(options.libraryPath);
  }

  let browserIdleTtlMs = resolveBrowserIdleTtlMs(env);
  if (options.browserIdleTtlMs !== undefined) {
    browserIdleTtlMs = options.browserIdleTtlMs;
  }

  let allowedOutputDir = resolveAllowedOutputDir(env);
  if (options.allowedOutputDir !== undefined) {
    allowedOutputDir = options.allowedOutputDir ? path.resolve(options.allowedOutputDir) : null;
  }

  let allowedInputDirs = resolveAllowedInputDirs(env);
  if (options.allowedInputDirs !== undefined) {
    allowedInputDirs =
      options.allowedInputDirs && options.allowedInputDirs.length > 0
        ? options.allowedInputDirs.map((d) => path.resolve(d))
        : null;
  }

  let userDataDir = resolveUserDataDir(env);
  if (options.userDataDir) {
    userDataDir = path.resolve(options.userDataDir);
  }

  return {
    proxy: resolveProxy(env),
    userDataDir,
    chromePath: env.FLOW_MUSIC_CHROME_PATH?.trim() || env.CHROME_PATH?.trim() || null,
    cdpUrl: env.FLOW_MUSIC_CDP_URL?.trim() || null,
    maxCredits: resolveMaxCredits(env),
    maxUsd: resolveMaxUsd(env),
    allowPaidApi: resolveAllowPaidApi(Boolean(options.allowPaidApi), env),
    noSpend: resolveNoSpend(Boolean(options.noSpend), env),
    probeLogDir: path.resolve(options.probeLogDir ?? ".probe-logs"),
    jobsLedgerPath,
    libraryPath,
    browserIdleTtlMs,
    allowedOutputDir,
    allowedInputDirs,
    geminiApiKey:
      options.geminiApiKey !== undefined ? options.geminiApiKey : resolveGeminiApiKey(env),
    geminiApiBaseUrl: (options.geminiApiBaseUrl ?? resolveGeminiApiBaseUrl(env)).replace(/\/+$/, "")
  };
}
