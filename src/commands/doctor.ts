import fs from "node:fs";
import net from "node:net";
import { detectLocalBrowser } from "../browser/chrome.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { createDefaultRegistry } from "../mcp/server.js";

export interface DoctorReport {
  ok: boolean;
  node: { version: string; major: number; supported: boolean };
  platform: NodeJS.Platform;
  browser: { found: boolean; name?: string; executablePath?: string };
  proxy: { configured: boolean; url?: string; source?: string; hasAuth?: boolean; reachable?: boolean };
  profile: { userDataDir: string; exists: boolean };
  budget: { maxCredits: number; noSpend: boolean };
  providers: ReturnType<ReturnType<typeof createDefaultRegistry>["listDescriptors"]>;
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

export async function runDoctor(options: { json?: boolean; noSpend?: boolean } = {}): Promise<DoctorReport> {
  const config = resolveRuntimeConfig({ noSpend: options.noSpend });
  const major = Number(process.versions.node.split(".")[0] ?? 0);
  const browser = detectLocalBrowser(config.chromePath);
  const registry = createDefaultRegistry();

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

  const report: DoctorReport = {
    ok: major >= 22 && Boolean(browser) && proxyReachable !== false,
    node: { version: process.version, major, supported: major >= 22 },
    platform: process.platform,
    browser: browserSummary,
    proxy: proxySummary,
    profile: {
      userDataDir: config.userDataDir,
      exists: fs.existsSync(config.userDataDir)
    },
    budget: {
      maxCredits: config.maxCredits,
      noSpend: config.noSpend
    },
    providers: registry.listDescriptors()
  };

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
    `  Budget  : maxCredits=${report.budget.maxCredits}, noSpend=${report.budget.noSpend}`,
    "  Providers:"
  ];
  for (const provider of report.providers) {
    lines.push(`    - ${provider.id} (${provider.baseUrl}) [protocolReady=${provider.protocolReady}]`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return report;
}
