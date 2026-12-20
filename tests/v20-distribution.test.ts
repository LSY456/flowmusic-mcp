import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("v2.0: distribution manifests (server.json, plugin.json, package.json) & headless Dockerfile", () => {
  it("keeps package.json, mcpName, plugin.json, and MCP Registry server.json synchronized", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      version: string;
      mcpName?: string;
      files: string[];
    };
    const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8")) as {
      version: string;
    };
    const server = JSON.parse(fs.readFileSync(path.join(ROOT, "server.json"), "utf8")) as {
      name: string;
      version: string;
      packages: Array<{ identifier: string; version: string; registryType: string }>;
    };

    expect(plugin.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(server.name).toBe("io.github.LSY456/flowmusic-mcp");
    expect(pkg.mcpName).toBe(server.name);
    expect(server.packages[0]?.identifier).toBe("flowmusic-mcp");
    expect(server.packages[0]?.version).toBe(pkg.version);
    expect(pkg.files).toContain("server.json");
  });

  it("enforces headless non-root security baseline, HEALTHCHECK, and matching token env var in Dockerfile & READMEs", () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    const httpServerSrc = fs.readFileSync(path.join(ROOT, "src/mcp/http-server.ts"), "utf8");
    const readmeEn = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const readmeZh = fs.readFileSync(path.join(ROOT, "README.zh-CN.md"), "utf8");

    expect(dockerfile).toContain("FROM node:22-alpine");
    expect(dockerfile).toContain("apk add --no-cache ffmpeg");
    expect(dockerfile).toContain("FLOW_MUSIC_ALLOWED_OUTPUT_DIR=/workspace");
    expect(dockerfile).toContain("FLOW_MUSIC_ALLOWED_INPUT_DIR=/workspace");
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("/healthz");
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).not.toMatch(/GEMINI_API_KEY\s*=\s*["']?AQ\./);

    // 校验 Dockerfile 与双语 README 中的 HTTP MCP Token 环境变量名与 http-server.ts 源码严格一致
    expect(httpServerSrc).toContain("FLOW_MUSIC_MCP_TOKEN");
    expect(dockerfile).toContain("FLOW_MUSIC_MCP_TOKEN");
    expect(readmeEn).toContain("FLOW_MUSIC_MCP_TOKEN");
    expect(readmeZh).toContain("FLOW_MUSIC_MCP_TOKEN");
    expect(dockerfile).not.toContain("FLOW_MUSIC_HTTP_TOKEN");
    expect(readmeEn).not.toContain("FLOW_MUSIC_HTTP_TOKEN");
    expect(readmeZh).not.toContain("FLOW_MUSIC_HTTP_TOKEN");
  });
});
