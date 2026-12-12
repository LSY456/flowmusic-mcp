import { launchPersistentBrowser } from "../browser/chrome.js";
import { resolveRuntimeConfig } from "../config/env.js";
import { BudgetGuard } from "../core/budget.js";
import { SerialTaskQueue } from "../core/queue.js";
import type { AudioFormat, ProviderId } from "../core/types.js";
import { createDefaultRegistry } from "../mcp/server.js";

export async function runGenerateCommand(options: {
  provider: ProviderId;
  prompt: string;
  title?: string;
  duration?: number;
  instrumental?: boolean;
  out?: string;
  outDir?: string;
  format?: AudioFormat;
  estimatedCredits?: number;
  noSpend?: boolean;
  headed?: boolean;
  userDataDir?: string;
}): Promise<void> {
  const config = resolveRuntimeConfig({
    noSpend: options.noSpend,
    userDataDir: options.userDataDir
  });
  const budget = new BudgetGuard({
    noSpend: config.noSpend,
    maxCredits: config.maxCredits
  });
  const queue = new SerialTaskQueue();
  const registry = createDefaultRegistry();

  const estimatedCredits = options.estimatedCredits ?? 1;
  budget.assertCanSpend(estimatedCredits, `cli_generate:${options.provider}`);
  const adapter = registry.get(options.provider);

  const result = await queue.enqueue({
    label: `generate:${options.provider}`,
    billed: true,
    run: async () => {
      const session = await launchPersistentBrowser({
        userDataDir: config.userDataDir,
        proxy: config.proxy,
        chromePath: config.chromePath,
        cdpUrl: config.cdpUrl,
        headless: !options.headed
      });
      try {
        const page = session.context.pages()[0] ?? (await session.context.newPage());
        return await adapter.generate(page, {
          provider: options.provider,
          prompt: options.prompt,
          title: options.title,
          durationSeconds: options.duration,
          instrumental: options.instrumental,
          outputPath: options.out,
          outputDir: options.outDir,
          format: options.format,
          estimatedCredits
        });
      } finally {
        await session.close().catch(() => {});
      }
    }
  });

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
