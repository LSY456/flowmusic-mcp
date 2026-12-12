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
  proxy: { configured: boolean; url?: string; source?: string; reachable?: boolean };
  profile: { userDataDir: string; exists: boolean };
  budget: { maxCredits: number; noSpend: boolean };
  providers: ReturnType<ReturnType<typeof createDefaultRegistry>["listDescriptors"]>;
}

function checkTcpReachable(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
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
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      proxyReachable = await checkTcpReachable(parsed.hostname, port);
    } catch {
      proxyReachable = false;
    }
  }

  const report: DoctorReport = {
    ok: major >= 22 && Boolean(browser) && (proxyReachable !== false),
    node: { version: process.version, major, supported: major >= 22 },
    platform: process.platform,
    browser: browser
      ? { found: true, name: browser.name, executablePath: browser.executablePath }
      : { found: false },
    proxy: config.proxy
      ? {
          configured: true,
          url: config.proxy.url,
          source: config.proxy.source,
          reachable: proxyReachable
        }
      : { configured: false },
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

  const lines = [
    "flowmusic-mcp doctor",
    `  Node.js : ${report.node.version} (${report.node.supported ? "OK" : "FAIL: requires >=22"})`,
    `  Browser : ${report.browser.found ? `${report.browser.name} (${report.browser.executablePath})` : "NOT FOUND (set FLOW_MUSIC_CHROME_PATH)"}`,
    `  Proxy   : ${
      report.proxy.configured
        ? `${report.proxy.url} via ${report.proxy.source} (${report.proxy.reachable ? "reachable" : "UNREACHABLE"})`
        : "none (set FLOW_MUSIC_PROXY or GFLOW_CLI_BROWSER_PROXY)"
    }`,
    `  Profile : ${report.profile.userDataDir} (${report.profile.exists ? "exists" : "will be created on first login"})`,
    `  Budget  : maxCredits=${report.budget.maxCredits}, noSpend=${report.budget.noSpend}`,
    "  Providers:"
  ];
  for (const p of report.providers) {
    lines.push(`    - ${p.id} (${p.baseUrl}) [protocolReady=${p.protocolReady}]`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return report;
}
