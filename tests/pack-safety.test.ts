import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PACKAGE_VERSION } from "../src/config/env.js";

const ROOT_DIR = process.cwd();

describe("npm package release & tarball safety", () => {
  it("ships LICENSE, README, SPEC, and built dist/ while excluding local logs, audio, and secrets", () => {
    const licensePath = path.join(ROOT_DIR, "LICENSE");
    expect(fs.existsSync(licensePath)).toBe(true);
    expect(fs.readFileSync(licensePath, "utf8")).toContain("MIT License");

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8")) as {
      name: string;
      version: string;
      files: string[];
      bin: Record<string, string>;
      engines: { node: string };
      publishConfig?: { registry?: string; access?: string };
    };
    expect(pkg.name).toBe("flowmusic-mcp");
    expect(PACKAGE_VERSION).toBe(pkg.version);
    expect(pkg.publishConfig?.registry).toBe("https://registry.npmjs.org/");
    expect(pkg.publishConfig?.access).toBe("public");
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "skills", "README.md", "SPEC.md", "LICENSE"]));
    expect(pkg.bin.flowmusic).toBe("./dist/cli.js");
    expect(pkg.bin["flowmusic-mcp"]).toBe("./dist/cli.js");

    const stdout =
      process.platform === "win32"
        ? execFileSync("cmd.exe", ["/d", "/s", "/c", "npm pack --dry-run --json"], {
            cwd: ROOT_DIR,
            encoding: "utf8"
          })
        : execFileSync("npm", ["pack", "--dry-run", "--json"], {
            cwd: ROOT_DIR,
            encoding: "utf8"
          });
    const parsed = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
    const packedPaths = (parsed[0]?.files ?? []).map((f) => f.path);

    expect(packedPaths).toContain("package.json");
    expect(packedPaths).toContain("LICENSE");
    expect(packedPaths).toContain("README.md");
    expect(packedPaths).toContain("SPEC.md");
    expect(packedPaths).toContain("dist/cli.js");
    expect(packedPaths).toContain("dist/index.js");
    expect(packedPaths).toContain("skills/flowmusic-bgm/SKILL.md");
    expect(packedPaths).toContain("plugin.json");
    expect(packedPaths).toContain("mcp_config.json");
    expect(packedPaths).toContain("assets/logo.svg");

    for (const filePath of packedPaths) {
      expect(filePath).not.toMatch(/\.probe-logs/i);
      expect(filePath).not.toMatch(/^test\.txt$/i);
      expect(filePath).not.toMatch(/^\.env/i);
      expect(filePath).not.toMatch(/\.(mp3|wav|m4a)$/i);
      expect(filePath).not.toMatch(/^(src|tests)\//i);
    }
  }, 30_000);
});
