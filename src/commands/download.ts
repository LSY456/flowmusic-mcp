import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveRuntimeConfig } from "../config/env.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runDownloadCommand(options: {
  provider: ProviderId;
  trackId: string;
  out: string;
  format?: AudioFormat;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  const session = await launchPersistentBrowser({
    userDataDir: config.userDataDir,
    proxy: config.proxy,
    chromePath: config.chromePath,
    cdpUrl: config.cdpUrl,
    headless: !options.headed
  });

  try {
    const page = session.context.pages()[0] ?? (await session.context.newPage());
    const result = await adapter.download(page, {
      provider: options.provider,
      trackId: options.trackId,
      outputPath: options.out,
      format: options.format
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
