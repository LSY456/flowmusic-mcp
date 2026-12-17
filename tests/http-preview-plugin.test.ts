import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runPreviewCommand, startPreviewServer } from "../src/commands/preview.js";
import { resolveRuntimeConfig } from "../src/config/env.js";
import { upsertLibraryTrack } from "../src/core/library.js";
import { startHttpMcpServer } from "../src/mcp/http-server.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flowmusic-m4-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Streamable HTTP MCP server (M4)", () => {
  it("refuses binding to non-loopback hosts without a bearer token", async () => {
    const config = resolveRuntimeConfig({ noSpend: true }, {});
    await expect(
      startHttpMcpServer(config, { host: "0.0.0.0", port: 0 })
    ).rejects.toThrow(/non-loopback/i);
  });

  it("serves /healthz, enforces Bearer token on /mcp, and answers MCP tools/list", async () => {
    const config = resolveRuntimeConfig({ noSpend: true }, {});
    const running = await startHttpMcpServer(config, {
      host: "127.0.0.1",
      port: 0,
      token: "m4-secret-token"
    });

    try {
      const healthRes = await fetch(running.healthUrl);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        transport: string;
        noSpend: boolean;
        toolsCount: number;
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.transport).toBe("streamable-http");
      expect(healthJson.noSpend).toBe(true);
      expect(healthJson.toolsCount).toBe(10);

      // 未携带 Token 应返回 401
      const unauthRes = await fetch(running.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      });
      expect(unauthRes.status).toBe(401);

      // 携带正确 Bearer Token 请求 tools/list 应返回工具列表且不含计费工具
      const authRes = await fetch(running.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer m4-secret-token"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      });
      expect(authRes.status).toBe(200);
      const bodyText = await authRes.text();
      expect(bodyText).toContain("flowmusic_library_search");
      expect(bodyText).toContain("flowmusic_mix");
      expect(bodyText).not.toContain("flowmusic_generate");
      expect(bodyText).not.toContain("flowmusic_score_video");
    } finally {
      await running.close();
    }
  });
});

describe("Local BGM library preview server (M4)", () => {
  it("serves HTML UI, search API, range-capable whitelisted audio streaming, and favorite toggle", async () => {
    expect(typeof runPreviewCommand).toBe("function");
    const dir = createTempDir();
    const libraryPath = path.join(dir, "library.json");
    const audioPath = path.join(dir, "sample.mp3");
    fs.writeFileSync(audioPath, Buffer.from("ID3-MOCK-MP3-PAYLOAD-0123456789"));

    upsertLibraryTrack(libraryPath, {
      trackId: "preview-1",
      provider: "gemini-music",
      title: "Preview Piano",
      localPath: audioPath,
      prompt: "calm piano loop",
      instrumental: true
    });

    const running = await startPreviewServer({
      libraryPath,
      host: "127.0.0.1",
      port: 0
    });

    try {
      const htmlRes = await fetch(`${running.url}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("flowmusic-mcp");

      const listRes = await fetch(`${running.url}/api/library?q=piano`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { count: number; tracks: Array<{ trackId: string }> };
      expect(listJson.count).toBe(1);
      expect(listJson.tracks[0]?.trackId).toBe("preview-1");

      // Range 请求流式读取白名单音频
      const rangeRes = await fetch(`${running.url}/api/audio/gemini-music/preview-1`, {
        headers: { Range: "bytes=0-2" }
      });
      expect(rangeRes.status).toBe(206);
      expect(await rangeRes.text()).toBe("ID3");

      // 未登记的 trackId 拒绝访问
      const missingRes = await fetch(`${running.url}/api/audio/gemini-music/unknown-id`);
      expect(missingRes.status).toBe(404);

      // 切换收藏
      const favRes = await fetch(`${running.url}/api/library/preview-1/favorite`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "gemini-music", favorite: true })
      });
      expect(favRes.status).toBe(200);
      const favJson = (await favRes.json()) as { ok: boolean; track: { favorite: boolean } };
      expect(favJson.ok).toBe(true);
      expect(favJson.track.favorite).toBe(true);
    } finally {
      await running.close();
    }
  });
});

describe("Antigravity Plugin bundle manifest (M4)", () => {
  it("ships valid plugin.json, mcp_config.json, and logo asset", () => {
    const rootDir = path.resolve(import.meta.dirname, "..");
    const pluginJson = JSON.parse(fs.readFileSync(path.join(rootDir, "plugin.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const allowedKeys = new Set([
      "name",
      "displayName",
      "version",
      "description",
      "logo",
      "author",
      "homepage",
      "repository",
      "suggestedPrompts",
      "disabled"
    ]);
    for (const key of Object.keys(pluginJson)) {
      expect(allowedKeys.has(key)).toBe(true);
    }
    expect(pluginJson.name).toBe("flowmusic-mcp");
    expect(Array.isArray(pluginJson.suggestedPrompts)).toBe(true);
    expect((pluginJson.suggestedPrompts as unknown[]).length).toBe(3);
    expect(fs.existsSync(path.join(rootDir, String(pluginJson.logo)))).toBe(true);

    const mcpConfig = JSON.parse(fs.readFileSync(path.join(rootDir, "mcp_config.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(mcpConfig.mcpServers?.["flowmusic-mcp"]).toBeDefined();
  });
});
