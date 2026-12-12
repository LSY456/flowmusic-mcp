import os from "node:os";
import path from "node:path";
import { FlowMusicError } from "../core/errors.js";

export interface ProxyConfig {
  url: string;
  source: "FLOW_MUSIC_PROXY" | "GFLOW_CLI_BROWSER_PROXY" | "HTTPS_PROXY" | "https_proxy";
}

export interface RuntimeConfig {
  proxy: ProxyConfig | null;
  userDataDir: string;
  chromePath: string | null;
  cdpUrl: string | null;
  maxCredits: number;
  noSpend: boolean;
  probeLogDir: string;
  jobsLedgerPath: string;
  browserIdleTtlMs: number;
}

/** Flow Music 实机核实的单首歌曲默认消耗积分 */
export const DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK = 5;

/** 默认单次预算上限（可覆盖 2 首 Flow Music 生成，超出需显式调高） */
export const DEFAULT_MAX_CREDITS = 10;

/** MCP 浏览器会话默认空闲回收时间（3 分钟） */
export const DEFAULT_BROWSER_IDLE_TTL_MS = 180_000;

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
      return { url: parsed.toString().replace(/\/$/, ""), source };
    } catch (err) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid proxy URL in ${source}: "${raw}"`,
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

export function resolveRuntimeConfig(
  options: {
    noSpend?: boolean;
    userDataDir?: string;
    probeLogDir?: string;
    jobsLedgerPath?: string;
    browserIdleTtlMs?: number;
  } = {},
  env: NodeJS.ProcessEnv = process.env
): RuntimeConfig {
  return {
    proxy: resolveProxy(env),
    userDataDir: options.userDataDir ? path.resolve(options.userDataDir) : resolveUserDataDir(env),
    chromePath: env.FLOW_MUSIC_CHROME_PATH?.trim() || env.CHROME_PATH?.trim() || null,
    cdpUrl: env.FLOW_MUSIC_CDP_URL?.trim() || null,
    maxCredits: resolveMaxCredits(env),
    noSpend: resolveNoSpend(Boolean(options.noSpend), env),
    probeLogDir: path.resolve(options.probeLogDir ?? ".probe-logs"),
    jobsLedgerPath: options.jobsLedgerPath
      ? path.resolve(options.jobsLedgerPath)
      : resolveJobsLedgerPath(env),
    browserIdleTtlMs:
      options.browserIdleTtlMs !== undefined
        ? options.browserIdleTtlMs
        : resolveBrowserIdleTtlMs(env)
  };
}
