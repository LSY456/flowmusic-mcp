#!/usr/bin/env node
import { Command } from "commander";
import { runAuthLogin, runAuthStatus } from "./commands/auth.js";
import { runDoctor } from "./commands/doctor.js";
import { runDownloadCommand } from "./commands/download.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runProbe } from "./commands/probe.js";
import { isFlowMusicError } from "./core/errors.js";
import type { ProviderId } from "./core/types.js";

function parseProvider(value: string): ProviderId {
  if (value === "flowmusic" || value === "gemini-music") {
    return value;
  }
  throw new Error(`Unsupported provider "${value}". Use "flowmusic" or "gemini-music".`);
}

const program = new Command();

program
  .name("flowmusic")
  .description("Unofficial CLI & MCP Server for Google Flow Music and Gemini Music (Lyria 3.5)")
  .version("0.1.0");

program
  .command("doctor")
  .description("Check Node.js, local Chrome/Edge, proxy reachability, and profile configuration")
  .option("--json", "Output report as JSON", false)
  .option("--no-spend", "Evaluate config with --no-spend enabled")
  .action(async (opts: { json: boolean; spend: boolean }) => {
    // Commander maps --no-spend to opts.spend === false
    const report = await runDoctor({ json: opts.json, noSpend: opts.spend === false });
    if (!report.ok) {
      process.exitCode = 1;
    }
  });

const authCmd = program.command("auth").description("Manage persistent browser login state");

authCmd
  .command("login")
  .description("Open local Chrome/Edge with persistent profile to sign in interactively")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; userDataDir?: string }) => {
    await runAuthLogin(opts);
  });

authCmd
  .command("status")
  .description("Check whether the persistent profile appears authenticated for a provider")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--headed", "Show browser window during check", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; headed: boolean; userDataDir?: string }) => {
    await runAuthStatus(opts);
  });

program
  .command("probe")
  .description("Capture sanitized network requests and audio download hints into ./.probe-logs/")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("-o, --out <dir>", "Output directory for sanitized probe logs", ".probe-logs")
  .option("-d, --duration <seconds>", "Optional auto-stop duration in seconds", (v) => Number(v))
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { provider: ProviderId; out: string; duration?: number; userDataDir?: string }) => {
    await runProbe({
      provider: opts.provider,
      outDir: opts.out,
      durationSec: opts.duration,
      userDataDir: opts.userDataDir
    });
  });

program
  .command("download")
  .description("Download an existing generated track to a local audio file (zero credit cost)")
  .requiredOption("-t, --track-id <id>", "Track / clip UUID to download")
  .requiredOption("-o, --out <file>", "Destination local file path (e.g. ./track.mp3)")
  .option("-p, --provider <provider>", "Target provider: flowmusic | gemini-music", parseProvider, "flowmusic")
  .option("--headed", "Show browser window during download", false)
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(
    async (opts: {
      provider: ProviderId;
      trackId: string;
      out: string;
      headed: boolean;
      userDataDir?: string;
    }) => {
      await runDownloadCommand(opts);
    }
  );

program
  .command("mcp")
  .description("Start the stdio MCP server")
  .option("--no-spend", "Disable and omit all credit-spending MCP tools")
  .option("--user-data-dir <dir>", "Override persistent Chrome user-data-dir")
  .action(async (opts: { spend: boolean; userDataDir?: string }) => {
    await runMcpCommand({
      noSpend: opts.spend === false,
      userDataDir: opts.userDataDir
    });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  if (isFlowMusicError(err)) {
    process.stderr.write(`${JSON.stringify(err.toStructuredError(), null, 2)}\n`);
  } else {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.exitCode = 1;
});
