import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FlowMusicError } from "../core/errors.js";

export type PluginInstallTarget = "antigravity" | "claude" | "cursor" | "dir";

export interface PluginInstallOptions {
  target?: PluginInstallTarget;
  dir?: string;
  noSpend?: boolean;
  dryRun?: boolean;
  force?: boolean;
  packageRootDir?: string;
  homeDir?: string;
}

export interface PluginInstallResult {
  target: PluginInstallTarget;
  dryRun: boolean;
  installDir: string;
  filesWritten: string[];
  mcpConfigSnippet?: Record<string, unknown>;
  nextSteps: string[];
}

function resolvePackageRootDir(explicitRoot?: string): string {
  if (explicitRoot) {
    return path.resolve(explicitRoot);
  }
  const currentFile = fileURLToPath(import.meta.url);
  // dist/commands/plugin.js 或 src/commands/plugin.ts 向上两级均为包根目录
  return path.resolve(path.dirname(currentFile), "..", "..");
}

function resolveInstallDir(
  target: PluginInstallTarget,
  explicitDir: string | undefined,
  homeDir: string
): string {
  if (target === "dir") {
    if (!explicitDir?.trim()) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'Target "dir" requires --dir <path>.',
        charged: "no",
        next_action: "Pass --dir ./my-plugin-dir when using --target dir."
      });
    }
    return path.resolve(explicitDir);
  }
  if (explicitDir?.trim()) {
    return path.resolve(explicitDir);
  }
  if (target === "claude") {
    return path.join(homeDir, ".claude", "skills", "flowmusic-bgm");
  }
  if (target === "cursor") {
    return path.join(homeDir, ".cursor", "skills", "flowmusic-bgm");
  }
  return path.join(homeDir, ".gemini", "config", "plugins", "flowmusic-mcp");
}

function buildMcpConfigContent(sourcePath: string, noSpend: boolean): Record<string, unknown> {
  const parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8")) as {
    mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
  };
  if (noSpend && parsed.mcpServers?.["flowmusic-mcp"]) {
    const args = parsed.mcpServers["flowmusic-mcp"].args ?? ["-y", "flowmusic-mcp", "mcp"];
    if (!args.includes("--no-spend")) {
      parsed.mcpServers["flowmusic-mcp"].args = [...args, "--no-spend"];
    }
  }
  return parsed as Record<string, unknown>;
}

/**
 * 一键将 flowmusic-mcp 的插件清单、Logo、Agent Skill 与 MCP 配置装配到目标客户端目录。
 * 安全原则：绝不直接改写宿主的全局 config.json，仅输出独立插件/Skill 目录与推荐配置片段。
 */
export function installFlowMusicPlugin(options: PluginInstallOptions = {}): PluginInstallResult {
  const target: PluginInstallTarget = options.target ?? "antigravity";
  const packageRoot = resolvePackageRootDir(options.packageRootDir);
  const homeDir = options.homeDir ?? os.homedir();
  const installDir = resolveInstallDir(target, options.dir, homeDir);

  const skillSource = path.join(packageRoot, "skills", "flowmusic-bgm", "SKILL.md");
  const pluginJsonSource = path.join(packageRoot, "plugin.json");
  const mcpConfigSource = path.join(packageRoot, "mcp_config.json");
  const logoSource = path.join(packageRoot, "assets", "logo.svg");

  if (!fs.existsSync(skillSource) || !fs.existsSync(mcpConfigSource)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Bundled plugin assets were not found under "${packageRoot}".`,
      charged: "no",
      next_action: "Reinstall flowmusic-mcp or run from the repository root."
    });
  }

  const mcpConfigObj = buildMcpConfigContent(mcpConfigSource, Boolean(options.noSpend));
  const plannedFiles: Array<{ dest: string; content: Buffer }> = [];

  if (target === "antigravity" || target === "dir") {
    if (!fs.existsSync(pluginJsonSource) || !fs.existsSync(logoSource)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Missing plugin.json or assets/logo.svg in "${packageRoot}".`,
        charged: "no",
        next_action: "Verify the package installation includes plugin.json and assets/logo.svg."
      });
    }
    plannedFiles.push(
      { dest: path.join(installDir, "plugin.json"), content: fs.readFileSync(pluginJsonSource) },
      {
        dest: path.join(installDir, "mcp_config.json"),
        content: Buffer.from(`${JSON.stringify(mcpConfigObj, null, 2)}\n`, "utf8")
      },
      { dest: path.join(installDir, "assets", "logo.svg"), content: fs.readFileSync(logoSource) },
      {
        dest: path.join(installDir, "skills", "flowmusic-bgm", "SKILL.md"),
        content: fs.readFileSync(skillSource)
      }
    );
  } else {
    plannedFiles.push({
      dest: path.join(installDir, "SKILL.md"),
      content: fs.readFileSync(skillSource)
    });
  }

  if (!options.force) {
    const existing = plannedFiles.filter((f) => fs.existsSync(f.dest)).map((f) => f.dest);
    if (existing.length > 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Plugin target already contains ${existing.length} file(s) (first: "${existing[0]}").`,
        charged: "no",
        next_action: "Re-run with --force to overwrite existing plugin files, or inspect the directory first."
      });
    }
  }

  if (!options.dryRun) {
    for (const item of plannedFiles) {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      fs.writeFileSync(item.dest, item.content);
    }
  }

  const nextSteps: string[] = [];
  if (target === "antigravity") {
    nextSteps.push(
      "Open Antigravity Customizations -> Plugins to verify/enable flowmusic-mcp (global config.json was not modified).",
      "Run `flowmusic doctor` to verify Chrome/Edge, proxy, or GEMINI_API_KEY."
    );
  } else if (target === "dir") {
    nextSteps.push(`Plugin bundle assembled in "${installDir}".`);
  } else {
    nextSteps.push(
      `Skill installed to "${installDir}".`,
      "Add the printed mcpConfigSnippet into your client's MCP configuration file."
    );
  }

  return {
    target,
    dryRun: Boolean(options.dryRun),
    installDir,
    filesWritten: plannedFiles.map((f) => f.dest),
    ...(target === "claude" || target === "cursor" ? { mcpConfigSnippet: mcpConfigObj } : {}),
    nextSteps
  };
}

export async function runPluginInstallCommand(options: {
  target?: PluginInstallTarget;
  dir?: string;
  noSpend?: boolean;
  dryRun?: boolean;
  force?: boolean;
}): Promise<void> {
  const result = installFlowMusicPlugin(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
