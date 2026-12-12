import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { executeLedgerRecovery, type RecoverSummary } from "../core/ledger.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

/**
 * 核对本地任务账本与远端历史音轨，找回中断或超时后实际已生成的音轨（零积分消耗）。
 */
export async function runRecoverCommand(options: {
  provider: ProviderId;
  limit?: number;
  downloadDir?: string;
  format?: AudioFormat;
  headed?: boolean;
  userDataDir?: string;
  jobsLedgerPath?: string;
}): Promise<RecoverSummary> {
  const config = resolveRuntimeConfig({
    userDataDir: options.userDataDir,
    jobsLedgerPath: options.jobsLedgerPath
  });
  const registry = createDefaultRegistry();
  const adapter = registry.get(options.provider);

  const result = await executeLedgerRecovery({
    ledgerPath: config.jobsLedgerPath,
    allowedOutputDir: config.allowedOutputDir,
    provider: options.provider,
    limit: options.limit ?? 30,
    downloadDir: options.downloadDir,
    format: options.format ?? "mp3",
    adapter,
    runWithPage: async (fn) => {
      const session = await launchPersistentBrowser({
        userDataDir: config.userDataDir,
        proxy: config.proxy,
        chromePath: config.chromePath,
        cdpUrl: config.cdpUrl,
        headless: !options.headed
      });
      try {
        const page = await resolveWorkingPage(session);
        return await fn(page);
      } finally {
        await session.close().catch(() => {});
      }
    }
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}
