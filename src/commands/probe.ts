import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { Page, Response } from "playwright-core";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import {
  detectDownloadHint,
  extractRpcIds,
  extractSafeHeaderKeys,
  sanitizeUrl,
  summarizeJsonTopLevel,
  type SanitizedProbeEntry
} from "../browser/sanitizer.js";
import { resolveRuntimeConfig } from "../config/env.js";
import type { ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

const MAX_BODY_INSPECT_BYTES = 512 * 1024;
const IGNORED_RESOURCE_TYPES = new Set(["image", "font", "stylesheet"]);

export interface ProbeOptions {
  provider: ProviderId;
  outDir?: string;
  durationSec?: number;
  userDataDir?: string;
}

function shouldInspectJson(contentType: string | null): boolean {
  if (!contentType) {
    return false;
  }
  return /json|javascript|text\/plain|grpc-web/i.test(contentType);
}

function attachPageProbe(page: Page, entries: SanitizedProbeEntry[]): void {
  page.on("response", (response: Response) => {
    void (async () => {
      try {
        const request = response.request();
        const resourceType = request.resourceType();
        const rawUrl = response.url();
        const responseHeaders = response.headers();
        const contentType = responseHeaders["content-type"] ?? null;
        const contentLength = responseHeaders["content-length"] ?? null;
        const contentDisposition = responseHeaders["content-disposition"] ?? null;
        const downloadHint = detectDownloadHint(rawUrl, contentType, contentDisposition);

        if (IGNORED_RESOURCE_TYPES.has(resourceType) && !downloadHint.isLikelyAudio) {
          return;
        }

        const sanitized = sanitizeUrl(rawUrl);
        const rpcids = extractRpcIds(rawUrl);
        let requestJsonTopLevel: Record<string, string> | string | null = null;
        const postData = request.postData();
        if (postData && postData.length <= MAX_BODY_INSPECT_BYTES) {
          requestJsonTopLevel = summarizeJsonTopLevel(postData);
        }

        let jsonTopLevel: Record<string, string> | string | null = null;

        const numericLength = contentLength ? Number(contentLength) : 0;
        if (
          shouldInspectJson(contentType) &&
          (!numericLength || numericLength <= MAX_BODY_INSPECT_BYTES)
        ) {
          try {
            const text = await response.text();
            if (text.length <= MAX_BODY_INSPECT_BYTES) {
              jsonTopLevel = summarizeJsonTopLevel(text);
            }
          } catch {
            // 响应体不可读取（例如 204、流式响应或已关闭页面），忽略即可
          }
        }

        const entry: SanitizedProbeEntry = {
          timestamp: new Date().toISOString(),
          method: request.method(),
          url: sanitized.url,
          host: sanitized.host,
          pathname: sanitized.pathname,
          rpcids,
          status: response.status(),
          resourceType,
          contentType,
          contentLength,
          contentDisposition,
          requestHeaderKeys: extractSafeHeaderKeys(request.headers()),
          responseHeaderKeys: extractSafeHeaderKeys(responseHeaders),
          requestJsonTopLevel,
          jsonTopLevel,
          downloadHint
        };

        entries.push(entry);

        if (downloadHint.isLikelyAudio || resourceType === "fetch" || resourceType === "xhr") {
          const tag = downloadHint.isLikelyAudio ? "[AUDIO]" : `[${resourceType.toUpperCase()}]`;
          const rpcSuffix = entry.rpcids ? ` [rpcids=${entry.rpcids}]` : "";
          process.stdout.write(
            `  ${tag} ${entry.status} ${entry.method} ${entry.host}${entry.pathname}${rpcSuffix}\n`
          );
        }
      } catch {
        // 单条响应处理异常不应中断抓包会话
      }
    })();
  });
}

export async function runProbe(options: ProbeOptions): Promise<string> {
  const config = resolveRuntimeConfig({
    userDataDir: options.userDataDir,
    probeLogDir: options.outDir
  });
  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  fs.mkdirSync(config.probeLogDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = path.join(config.probeLogDir, `${options.provider}-${timestamp}.json`);
  const entries: SanitizedProbeEntry[] = [];

  process.stdout.write(
    `[probe] Starting sanitized network capture for ${adapter.descriptor.name}\n` +
      `  target  : ${adapter.descriptor.baseUrl}\n` +
      `  profile : ${config.userDataDir}\n` +
      `  proxy   : ${config.proxy ? `${config.proxy.url} (${config.proxy.source})` : "none"}\n` +
      `  output  : ${outFile}\n` +
      "  note    : Cookies, Authorization headers, and sensitive query tokens are stripped automatically.\n"
  );

  const session = await launchPersistentBrowser({
    userDataDir: config.userDataDir,
    proxy: config.proxy,
    chromePath: config.chromePath,
    cdpUrl: config.cdpUrl,
    headless: false
  });

  const writeReport = () => {
    const audioCandidates = entries.filter((e) => e.downloadHint.isLikelyAudio);
    const payload = {
      schemaVersion: 1,
      provider: options.provider,
      baseUrl: adapter.descriptor.baseUrl,
      capturedAt: new Date().toISOString(),
      entryCount: entries.length,
      audioCandidateCount: audioCandidates.length,
      audioCandidates,
      entries
    };
    fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  };

  for (const existingPage of session.context.pages()) {
    attachPageProbe(existingPage, entries);
  }
  session.context.on("page", (newPage) => attachPageProbe(newPage, entries));

  try {
    const page = await resolveWorkingPage(session);
    await page.goto(adapter.descriptor.baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });

    await new Promise<void>((resolve) => {
      let finished = false;
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let timer: NodeJS.Timeout | null = null;

      const done = () => {
        if (finished) {
          return;
        }
        finished = true;
        if (timer) {
          clearTimeout(timer);
        }
        rl.close();
        process.off("SIGINT", done);
        resolve();
      };

      session.context.once("close", done);
      process.once("SIGINT", done);

      if (options.durationSec && options.durationSec > 0) {
        timer = setTimeout(done, options.durationSec * 1000);
        process.stdout.write(
          `[probe] Interact with the page (auto-stop in ${options.durationSec}s, or press Enter / Ctrl+C to finish)...\n`
        );
      } else {
        process.stdout.write(
          "[probe] Interact with the page (generate/play/download a track), then press Enter or Ctrl+C to save sanitized logs...\n"
        );
      }

      rl.once("line", done);
    });
  } finally {
    writeReport();
    await session.close().catch(() => {});
  }

  process.stdout.write(
    `[probe] Saved ${entries.length} sanitized request(s) to ${outFile}\n`
  );
  return outFile;
}
