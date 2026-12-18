import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";
import { FlowMusicAdapter, detectFlowMusicDomainMigration } from "../src/adapters/flowmusic.js";
import { installFlowMusicPlugin } from "../src/commands/plugin.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-v13-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Flow Music domain migration early warning (v1.3)", () => {
  it("accepts flowmusic.app and Google OAuth sign-in redirects without false alarms", () => {
    expect(detectFlowMusicDomainMigration("https://www.flowmusic.app/create").migrated).toBe(false);
    expect(detectFlowMusicDomainMigration("https://flowmusic.app/").migrated).toBe(false);
    expect(
      detectFlowMusicDomainMigration("https://accounts.google.com/v3/signin/identifier").migrated
    ).toBe(false);
  });

  it("flags cross-domain redirect to flow.google.com or labs.google as migration drift", () => {
    const flowMerge = detectFlowMusicDomainMigration("https://flow.google.com/music");
    expect(flowMerge.migrated).toBe(true);
    expect(flowMerge.currentHost).toBe("flow.google.com");

    const labsMerge = detectFlowMusicDomainMigration("https://labs.google/fx/tools/flow");
    expect(labsMerge.migrated).toBe(true);
    expect(labsMerge.currentHost).toBe("labs.google");
  });

  it("reports DRIFT in FlowMusicAdapter.healthCheck when page redirects to flow.google.com", async () => {
    const adapter = new FlowMusicAdapter();
    const fakePage = {
      url: () => "https://flow.google.com/music",
      goto: async () => null,
      evaluate: async () => ({ token: null, expired: false }),
      on: () => {},
      off: () => {},
      waitForTimeout: async () => {},
      context: () => ({
        request: {
          get: async () => ({
            status: () => 404,
            ok: () => false,
            headers: () => ({}),
            json: async () => ({})
          })
        }
      })
    } as unknown as Page;

    const report = await adapter.healthCheck(fakePage);
    expect(report.status).toBe("DRIFT");
    const migrationCheck = report.checks.find((c) => c.name === "domain.migration");
    expect(migrationCheck?.ok).toBe(false);
    expect(migrationCheck?.detail).toContain("flow.google.com");
  });
});

describe("One-command plugin assembly (flowmusic plugin install, v1.3)", () => {
  it("supports dry-run, dir install with --no-spend, overwrite protection, and claude skill install", () => {
    const dir = createTempDir();
    const pluginDir = path.join(dir, "bundle");

    const dry = installFlowMusicPlugin({ target: "dir", dir: pluginDir, dryRun: true, noSpend: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.filesWritten).toHaveLength(4);
    expect(fs.existsSync(pluginDir)).toBe(false);

    const installed = installFlowMusicPlugin({ target: "dir", dir: pluginDir, noSpend: true });
    expect(installed.dryRun).toBe(false);
    expect(fs.existsSync(path.join(pluginDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "assets", "logo.svg"))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, "skills", "flowmusic-bgm", "SKILL.md"))).toBe(true);

    const mcpConfig = JSON.parse(
      fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8")
    ) as { mcpServers: { "flowmusic-mcp": { args: string[] } } };
    expect(mcpConfig.mcpServers["flowmusic-mcp"].args).toContain("--no-spend");

    // 默认禁止静默覆盖，必须显式传 --force
    expect(() => installFlowMusicPlugin({ target: "dir", dir: pluginDir })).toThrow(/already contains 4 file/i);
    const forced = installFlowMusicPlugin({ target: "dir", dir: pluginDir, force: true });
    expect(forced.filesWritten).toHaveLength(4);

    // Claude target 只装 Skill 并返回 mcpConfigSnippet
    const claudeHome = path.join(dir, "fake-home");
    const claudeRes = installFlowMusicPlugin({ target: "claude", homeDir: claudeHome });
    expect(fs.existsSync(path.join(claudeHome, ".claude", "skills", "flowmusic-bgm", "SKILL.md"))).toBe(true);
    expect(claudeRes.mcpConfigSnippet).toBeDefined();
  });
});
