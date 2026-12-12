import { describe, expect, it } from "vitest";
import { resolveProxy, resolveRuntimeConfig } from "../src/config/env.js";
import { BudgetGuard } from "../src/core/budget.js";
import { FlowMusicError, isFlowMusicError } from "../src/core/errors.js";

describe("BudgetGuard & Env config", () => {
  it("allows spend within maxCredits when noSpend is false", () => {
    const guard = new BudgetGuard({ noSpend: false, maxCredits: 10 });
    expect(() => guard.assertCanSpend(1)).not.toThrow();
    expect(() => guard.assertCanSpend(10)).not.toThrow();
  });

  it("blocks spend exceeding FLOW_MUSIC_MAX_CREDITS with charged=no", () => {
    const guard = new BudgetGuard({ noSpend: false, maxCredits: 5 });
    let caught: unknown;
    try {
      guard.assertCanSpend(6, "flowmusic_generate:flowmusic");
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    const err = caught as FlowMusicError;
    expect(err.code).toBe("BUDGET_LIMIT_EXCEEDED");
    expect(err.charged).toBe("no");
    expect(err.next_action).toContain("FLOW_MUSIC_MAX_CREDITS");
  });

  it("blocks all spend when noSpend is enabled", () => {
    const guard = new BudgetGuard({ noSpend: true, maxCredits: 100 });
    let caught: unknown;
    try {
      guard.assertCanSpend(1);
    } catch (err) {
      caught = err;
    }

    expect(isFlowMusicError(caught)).toBe(true);
    const err = caught as FlowMusicError;
    expect(err.code).toBe("BUDGET_NO_SPEND_ENABLED");
    expect(err.charged).toBe("no");
  });

  it("resolves proxy with priority FLOW_MUSIC_PROXY > GFLOW_CLI_BROWSER_PROXY > HTTPS_PROXY", () => {
    expect(
      resolveProxy({
        FLOW_MUSIC_PROXY: "http://127.0.0.1:7897",
        GFLOW_CLI_BROWSER_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:8080"
      })
    ).toEqual({ url: "http://127.0.0.1:7897", source: "FLOW_MUSIC_PROXY" });

    expect(
      resolveProxy({
        GFLOW_CLI_BROWSER_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:8080"
      })
    ).toEqual({ url: "http://127.0.0.1:7890", source: "GFLOW_CLI_BROWSER_PROXY" });

    expect(
      resolveProxy({
        HTTPS_PROXY: "http://127.0.0.1:8080"
      })
    ).toEqual({ url: "http://127.0.0.1:8080", source: "HTTPS_PROXY" });
  });

  it("parses FLOW_MUSIC_MAX_CREDITS and FLOW_MUSIC_NO_SPEND", () => {
    const cfg = resolveRuntimeConfig({}, { FLOW_MUSIC_MAX_CREDITS: "25", FLOW_MUSIC_NO_SPEND: "1" });
    expect(cfg.maxCredits).toBe(25);
    expect(cfg.noSpend).toBe(true);
  });
});
