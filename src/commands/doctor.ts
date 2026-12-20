import fs from "node:fs";
import net from "node:net";
import { detectLocalBrowser } from "../browser/chrome.js";
import { resolveRuntimeConfig } from "../config/env.js";
import type { ProviderHealthReport, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";
import { runProviderHealthChecks } from "./health.js";

export interface DoctorReport {
  ok: boolean;
  node: { version: string; major: number; supported: boolean };
  platform: NodeJS.Platform;
  browser: { found: boolean; name?: string; executablePath?: string };
  proxy: { configured: boolean; url?: string; source?: string; hasAuth?: boolean; reachable?: boolean };
  profile: { userDataDir: string; exists: boolean };
  geminiApi: { configured: boolean; baseUrl: string };
  budget: { maxCredits: number; maxUsd: number; allowPaidApi: boolean; noSpend: boolean };
  providers: ReturnType<ReturnType<typeof createDefaultRegistry>["listDescriptors"]>;
  /** 仅在 --deep 且前置环境检查通过时填充 */
  deep?: ProviderHealthReport[];
}

function checkTcpReachable(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function runDoctor(
  options: {
    json?: boolean;
    noSpend?: boolean;
    deep?: boolean;
    provider?: ProviderId;
    headed?: boolean;
    userDataDir?: string;
  } = {}
): Promise<DoctorReport> {
  const config = resolveRuntimeConfig({ noSpend: options.noSpend, userDataDir: options.userDataDir });
  const major = Number(process.versions.node.split(".")[0] ?? 0);
  const browser = detectLocalBrowser(config.chromePath);
  const registry = createDefaultRegistry(config);

  let proxyReachable: boolean | undefined;
  if (config.proxy) {
    try {
      const parsed = new URL(config.proxy.url);
      let defaultPort = 80;
      if (parsed.protocol === "https:") {
        defaultPort = 443;
      }
      const port = parsed.port ? Number(parsed.port) : defaultPort;
      proxyReachable = await checkTcpReachable(parsed.hostname, port);
    } catch {
      proxyReachable = false;
    }
  }

  let browserSummary: DoctorReport["browser"] = { found: false };
  if (browser) {
    browserSummary = {
      found: true,
      name: browser.name,
      executablePath: browser.executablePath
    };
  }

  let proxySummary: DoctorReport["proxy"] = { configured: false };
  if (config.proxy) {
    proxySummary = {
      configured: true,
      url: config.proxy.url,
      source: config.proxy.source,
      hasAuth: Boolean(config.proxy.username),
      reachable: proxyReachable
    };
  }

  const headlessApiReady = Boolean(config.geminiApiKey);
  const report: DoctorReport = {
    ok:
      major >= 22 &&
      (Boolean(browser) || headlessApiReady || options.provider === "gemini-api") &&
      proxyReachable !== false,
    node: { version: process.version, major, supported: major >= 22 },
    platform: process.platform,
    browser: browserSummary,
    proxy: proxySummary,
    profile: {
      userDataDir: config.userDataDir,
      exists: fs.existsSync(config.userDataDir)
    },
    geminiApi: {
      configured: headlessApiReady,
      baseUrl: config.geminiApiBaseUrl
    },
    budget: {
      maxCredits: config.maxCredits,
      maxUsd: config.maxUsd,
      allowPaidApi: config.allowPaidApi,
      noSpend: config.noSpend
    },
    providers: registry.listDescriptors()
  };

  // 深度检查：指定了单个 provider 时只探测该 provider；未指定时探测浏览器 provider 及已配置 Key 的 gemini-api
  if (options.deep && report.ok) {
    let providerIds: ProviderId[] = [];
    if (options.provider) {
      providerIds = [options.provider];
    } else {
      if (browser) {
        providerIds.push("flowmusic", "gemini-music");
      }
      if (headlessApiReady) {
        providerIds.push("gemini-api");
      }
    }
    if (providerIds.length > 0) {
      report.deep = await runProviderHealthChecks({ config, providerIds, headed: options.headed });
      if (report.deep.some((item) => item.status !== "PASS")) {
        report.ok = false;
      }
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  const nodeStatusText = report.node.supported ? "OK" : "FAIL: requires >=22";
  let browserLine = "NOT FOUND (set FLOW_MUSIC_CHROME_PATH)";
  if (report.browser.found) {
    browserLine = `${report.browser.name} (${report.browser.executablePath})`;
  }

  let proxyLine = "none (set FLOW_MUSIC_PROXY or GFLOW_CLI_BROWSER_PROXY)";
  if (report.proxy.configured) {
    const reachText = report.proxy.reachable ? "reachable" : "UNREACHABLE";
    const authSuffix = report.proxy.hasAuth ? ", auth=configured" : "";
    proxyLine = `${report.proxy.url} via ${report.proxy.source} (${reachText}${authSuffix})`;
  }

  const profileStateText = report.profile.exists ? "exists" : "will be created on first login";
  const lines = [
    "flowmusic-mcp doctor",
    `  Node.js : ${report.node.version} (${nodeStatusText})`,
    `  Browser : ${browserLine}`,
    `  Proxy   : ${proxyLine}`,
    `  Profile : ${report.profile.userDataDir} (${profileStateText})`,
    `  GeminiAPI: ${report.geminiApi.configured ? `configured (${report.geminiApi.baseUrl})` : "not configured (optional GEMINI_API_KEY)"}`,
    `  Budget  : maxCredits=${report.budget.maxCredits}, maxUsd=$${report.budget.maxUsd.toFixed(2)}, allowPaidApi=${report.budget.allowPaidApi}, noSpend=${report.budget.noSpend}`,
    "  Providers:"
  ];
  for (const provider of report.providers) {
    lines.push(`    - ${provider.id} (${provider.baseUrl}) [protocolReady=${provider.protocolReady}]`);
  }

  if (options.deep && !report.deep) {
    lines.push("  Deep checks: skipped (fix Node.js / browser / proxy issues above first)");
  }
  if (report.deep) {
    lines.push("  Deep checks (zero-credit, read-only):");
    for (const item of report.deep) {
      lines.push(`    - ${item.provider}: ${item.status}`);
      for (const check of item.checks) {
        let mark = "FAIL";
        if (check.ok) {
          mark = "ok";
        }
        lines.push(`        [${mark}] ${check.name}: ${check.detail}`);
      }
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return report;
}
