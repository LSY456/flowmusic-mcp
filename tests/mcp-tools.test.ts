import { describe, expect, it } from "vitest";
import { DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK, resolveRuntimeConfig } from "../src/config/env.js";
import { GenerateMusicInputSchema } from "../src/mcp/schemas.js";
import { createFlowMusicMcpServer } from "../src/mcp/server.js";
import { ALL_TOOL_METADATA, selectToolsForMode } from "../src/mcp/tools.js";

describe("MCP tool registration & --no-spend filtering", () => {
  it("registers all read-only and credit-spending tools when noSpend is false", () => {
    const config = resolveRuntimeConfig({ noSpend: false }, {});
    const { registeredTools } = createFlowMusicMcpServer(config);

    expect(registeredTools).toContain("flowmusic_generate");
    expect(registeredTools).toContain("flowmusic_submit");
    expect(registeredTools).toContain("flowmusic_score_video");
    expect(registeredTools).toContain("flowmusic_job_status");
    expect(registeredTools).toContain("flowmusic_doctor");
    expect(registeredTools).toContain("flowmusic_list_providers");
    expect(registeredTools).toContain("flowmusic_queue_status");
    expect(registeredTools).toContain("flowmusic_credits");
    expect(registeredTools).toContain("flowmusic_list_tracks");
    expect(registeredTools).toContain("flowmusic_recover");
    expect(registeredTools).toContain("flowmusic_download");
    expect(registeredTools).toContain("flowmusic_mix");
    expect(registeredTools).toContain("flowmusic_library_search");
    expect(registeredTools).toContain("flowmusic_beats");
  });

  it("omits all credit-spending tools while keeping read-only tools when --no-spend is enabled", () => {
    const config = resolveRuntimeConfig({ noSpend: true }, {});
    const { registeredTools } = createFlowMusicMcpServer(config);

    const spendingTools = ALL_TOOL_METADATA.filter((t) => t.spendsCredits).map((t) => t.name);
    for (const toolName of spendingTools) {
      expect(registeredTools).not.toContain(toolName);
    }

    expect(registeredTools).toContain("flowmusic_doctor");
    expect(registeredTools).toContain("flowmusic_list_providers");
    expect(registeredTools).toContain("flowmusic_queue_status");
    expect(registeredTools).toContain("flowmusic_job_status");
    expect(registeredTools).toContain("flowmusic_credits");
    expect(registeredTools).toContain("flowmusic_list_tracks");
    expect(registeredTools).toContain("flowmusic_recover");
    expect(registeredTools).toContain("flowmusic_download");
    expect(registeredTools).toContain("flowmusic_mix");
    expect(registeredTools).toContain("flowmusic_library_search");
    expect(registeredTools).toContain("flowmusic_beats");
    expect(registeredTools).not.toContain("flowmusic_generate");
    expect(registeredTools).not.toContain("flowmusic_submit");
    expect(registeredTools).not.toContain("flowmusic_score_video");
    expect(selectToolsForMode(true).every((t) => !t.spendsCredits)).toBe(true);
  });

  it("annotates read-only vs credit-spending tools for MCP client safety prompts", () => {
    for (const tool of ALL_TOOL_METADATA) {
      if (tool.spendsCredits) {
        expect(tool.annotations.destructiveHint).toBe(true);
        expect(tool.annotations.readOnlyHint).toBe(false);
      } else {
        expect(tool.annotations.destructiveHint).toBe(false);
      }
    }
  });

  it("calibrates default estimatedCredits by provider (5 for flowmusic, 0 for gemini-music)", () => {
    const flowParsed = GenerateMusicInputSchema.parse({ prompt: "calm piano bgm" });
    expect(flowParsed.estimatedCredits).toBe(DEFAULT_FLOW_MUSIC_CREDITS_PER_TRACK);
    expect(flowParsed.estimatedCredits).toBe(5);

    const geminiParsed = GenerateMusicInputSchema.parse({
      provider: "gemini-music",
      prompt: "calm piano bgm"
    });
    expect(geminiParsed.estimatedCredits).toBe(0);
  });
});
