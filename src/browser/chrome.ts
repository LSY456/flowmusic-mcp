import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import type { ProxyConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";

export interface ChromeCandidate {
  name: string;
  executablePath: string;
}

export interface BrowserSession {
  context: BrowserContext;
  browser: Browser | null;
  executablePath: string | null;
  mode: "persistent" | "cdp";
  close: () => Promise<void>;
}

export interface LaunchBrowserOptions {
  userDataDir: string;
  proxy: ProxyConfig | null;
  chromePath: string | null;
  cdpUrl: string | null;
  headless?: boolean;
}

function getPlatformChromeCandidates(): ChromeCandidate[] {
  if (process.platform === "win32") {
    const programFiles = process.env.PROGRAMFILES ?? "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";

    return [
      {
        name: "Google Chrome",
        executablePath: path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe")
      },
      {
        name: "Google Chrome (x86)",
        executablePath: path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe")
      },
      {
        name: "Google Chrome (User)",
        executablePath: path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
      },
      {
        name: "Microsoft Edge",
        executablePath: path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
      },
      {
        name: "Microsoft Edge (x64)",
        executablePath: path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe")
      }
    ];
  }

  if (process.platform === "darwin") {
    return [
      {
        name: "Google Chrome",
        executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      },
      {
        name: "Microsoft Edge",
        executablePath: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
      },
      {
        name: "Chromium",
        executablePath: "/Applications/Chromium.app/Contents/MacOS/Chromium"
      }
    ];
  }

  return [
    { name: "Google Chrome", executablePath: "/usr/bin/google-chrome" },
    { name: "Google Chrome Stable", executablePath: "/usr/bin/google-chrome-stable" },
    { name: "Chromium", executablePath: "/usr/bin/chromium" },
    { name: "Chromium Browser", executablePath: "/usr/bin/chromium-browser" },
    { name: "Microsoft Edge", executablePath: "/usr/bin/microsoft-edge" }
  ];
}

export function detectLocalBrowser(explicitPath: string | null = null): ChromeCandidate | null {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (fs.existsSync(resolved)) {
      return { name: "Custom Browser", executablePath: resolved };
    }
    return null;
  }

  for (const candidate of getPlatformChromeCandidates()) {
    if (candidate.executablePath && fs.existsSync(candidate.executablePath)) {
      return candidate;
    }
  }
  return null;
}

export async function launchPersistentBrowser(options: LaunchBrowserOptions): Promise<BrowserSession> {
  if (options.cdpUrl) {
    try {
      const browser = await chromium.connectOverCDP(options.cdpUrl);
      const context = browser.contexts()[0] ?? (await browser.newContext());
      return {
        context,
        browser,
        executablePath: null,
        mode: "cdp",
        close: async () => {
          await browser.close();
        }
      };
    } catch (err) {
      throw new FlowMusicError({
        code: "BROWSER_LAUNCH_FAILED",
        message: `Failed to connect to Chrome CDP at ${options.cdpUrl}.`,
        charged: "no",
        next_action: "Verify Chrome is running with --remote-debugging-port or unset FLOW_MUSIC_CDP_URL.",
        cause: err
      });
    }
  }

  const detected = detectLocalBrowser(options.chromePath);
  if (!detected) {
    throw new FlowMusicError({
      code: "BROWSER_NOT_FOUND",
      message: options.chromePath
        ? `Configured browser executable not found: ${options.chromePath}`
        : "Could not locate local Google Chrome or Microsoft Edge.",
      charged: "no",
      next_action: "Install Google Chrome/Edge or set FLOW_MUSIC_CHROME_PATH to the browser executable."
    });
  }

  fs.mkdirSync(options.userDataDir, { recursive: true });

  const args = ["--disable-blink-features=AutomationControlled"];
  if (options.proxy) {
    args.push(`--proxy-server=${options.proxy.url}`);
  }

  try {
    const context = await chromium.launchPersistentContext(options.userDataDir, {
      executablePath: detected.executablePath,
      headless: options.headless ?? false,
      viewport: null,
      proxy: options.proxy ? { server: options.proxy.url } : undefined,
      args
    });

    return {
      context,
      browser: context.browser(),
      executablePath: detected.executablePath,
      mode: "persistent",
      close: async () => {
        await context.close();
      }
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isProfileLocked = /SingletonLock|ProcessSingleton|already in use|user data directory/i.test(rawMsg);
    throw new FlowMusicError({
      code: "BROWSER_LAUNCH_FAILED",
      message: isProfileLocked
        ? `Browser profile is locked by another Chrome/Edge process: ${options.userDataDir}`
        : `Failed to launch ${detected.name} with profile ${options.userDataDir}.`,
      charged: "no",
      next_action: isProfileLocked
        ? "Close the other browser window using this profile, or set FLOW_MUSIC_CDP_URL to reuse an existing Chrome instance."
        : "Close any existing browser window using the same FLOW_MUSIC_USER_DATA_DIR and retry.",
      cause: err
    });
  }
}
