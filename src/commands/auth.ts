import readline from "node:readline";
import type { Page } from "playwright-core";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import type { ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

function waitForEnterOrContextClose(
  onContextClose: (cb: () => void) => void
): Promise<"enter" | "browser-closed"> {
  return new Promise((resolve) => {
    let settled = false;
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });

    const finish = (reason: "enter" | "browser-closed") => {
      if (settled) {
        return;
      }
      settled = true;
      rl.close();
      resolve(reason);
    };

    onContextClose(() => finish("browser-closed"));
    rl.question("Complete Google sign-in in the browser, then press Enter here (or close the browser) to save session...\n", () => {
      finish("enter");
    });
  });
}

export async function runAuthLogin(options: { provider: ProviderId; userDataDir?: string }): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const registry = createDefaultRegistry(config);
  const adapter = registry.get(options.provider);

  if (adapter.requiresBrowser === false) {
    process.stdout.write(
      `[auth login] Provider "${options.provider}" uses GEMINI_API_KEY (headless REST) and does not require a browser login.\n`
    );
    return;
  }

  process.stdout.write(
    `[auth login] Launching local browser for ${adapter.descriptor.name} (${adapter.descriptor.baseUrl})\n` +
      `  profile : ${config.userDataDir}\n` +
      `  proxy   : ${config.proxy ? `${config.proxy.url} (${config.proxy.source})` : "none"}\n`
  );

  const session = await launchPersistentBrowser({
    userDataDir: config.userDataDir,
    proxy: config.proxy,
    chromePath: config.chromePath,
    cdpUrl: config.cdpUrl,
    headless: false
  });

  try {
    const page = await resolveWorkingPage(session);
    await page.goto(adapter.descriptor.baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const reason = await waitForEnterOrContextClose((cb) => session.context.once("close", cb));
    process.stdout.write(`[auth login] Session saved to ${config.userDataDir} (exit=${reason}).\n`);
  } finally {
    await session.close().catch(() => {});
  }
}

export async function runAuthStatus(options: {
  provider: ProviderId;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const registry = createDefaultRegistry(config);
  const adapter = registry.get(options.provider);

  if (adapter.requiresBrowser === false) {
    const status = await adapter.checkAuth(null as unknown as Page);
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  const session = await launchPersistentBrowser({
    userDataDir: config.userDataDir,
    proxy: config.proxy,
    chromePath: config.chromePath,
    cdpUrl: config.cdpUrl,
    headless: !options.headed
  });

  try {
    const page = await resolveWorkingPage(session);
    const status = await adapter.checkAuth(page);
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
