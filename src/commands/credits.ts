import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";
import type { ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runCreditsCommand(options: {
  provider: ProviderId;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({ userDataDir: options.userDataDir });
  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  if (!adapter.getCredits) {
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Provider "${options.provider}" does not support credits inspection yet.`,
      charged: "no",
      next_action: 'Use "--provider flowmusic" to check credits.'
    });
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
    const credits = await adapter.getCredits(page);
    process.stdout.write(`${JSON.stringify(credits, null, 2)}\n`);
  } finally {
    await session.close().catch(() => {});
  }
}
