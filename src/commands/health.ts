import type { Page } from "playwright-core";
import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveWorkingPage } from "../browser/session-pool.js";
import type { RuntimeConfig } from "../config/env.js";
import { isFlowMusicError, isNetworkErrorMessage } from "../core/errors.js";
import type { ProviderHealthReport, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

/**
 * 对指定 Provider 执行零积分金丝雀探测，共用同一个浏览器会话。
 *
 * 单个 Provider 的异常会被归类为 NETWORK_ERROR / AUTH_REQUIRED / ERROR，
 * 不会影响其他 Provider 的探测。
 */
export async function runProviderHealthChecks(options: {
  config: RuntimeConfig;
  providerIds: ProviderId[];
  headed?: boolean;
}): Promise<ProviderHealthReport[]> {
  const registry = createDefaultRegistry(options.config);
  const reports: ProviderHealthReport[] = [];

  const needsBrowser = options.providerIds.some(
    (id) => registry.get(id).requiresBrowser !== false
  );
  const session = needsBrowser
    ? await launchPersistentBrowser({
        userDataDir: options.config.userDataDir,
        proxy: options.config.proxy,
        chromePath: options.config.chromePath,
        cdpUrl: options.config.cdpUrl,
        headless: !options.headed
      })
    : null;

  try {
    const page = session ? await resolveWorkingPage(session) : (null as unknown as Page);

    for (const providerId of options.providerIds) {
      const adapter = registry.get(providerId);
      if (!adapter.healthCheck) {
        reports.push({
          provider: providerId,
          status: "ERROR",
          checks: [{ name: "healthCheck", ok: false, detail: "Adapter does not implement healthCheck." }]
        });
        continue;
      }

      try {
        reports.push(await adapter.healthCheck(page));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        let status: ProviderHealthReport["status"] = "ERROR";
        if (isFlowMusicError(error) && error.code === "AUTH_REQUIRED") {
          status = "AUTH_REQUIRED";
        } else if (isNetworkErrorMessage(message)) {
          status = "NETWORK_ERROR";
        }
        reports.push({
          provider: providerId,
          status,
          checks: [{ name: "healthCheck", ok: false, detail: message }]
        });
      }
    }
  } finally {
    if (session) {
      await session.close().catch(() => {});
    }
  }

  return reports;
}
