import { DEFAULT_MAX_USD } from "../config/env.js";
import { FlowMusicError } from "./errors.js";

export interface BudgetGuardOptions {
  noSpend: boolean;
  maxCredits: number;
  maxUsd?: number;
}

export class BudgetGuard {
  readonly noSpend: boolean;
  readonly maxCredits: number;
  readonly maxUsd: number;

  constructor(options: BudgetGuardOptions) {
    if (!Number.isFinite(options.maxCredits) || options.maxCredits < 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `BudgetGuard maxCredits must be a non-negative finite number, received ${options.maxCredits}.`,
        charged: "no",
        next_action: "Set FLOW_MUSIC_MAX_CREDITS to a non-negative number."
      });
    }
    const maxUsd = options.maxUsd ?? DEFAULT_MAX_USD;
    if (!Number.isFinite(maxUsd) || maxUsd < 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `BudgetGuard maxUsd must be a non-negative finite number, received ${maxUsd}.`,
        charged: "no",
        next_action: "Set FLOW_MUSIC_MAX_USD to a non-negative USD number (e.g. 1.0)."
      });
    }
    this.noSpend = options.noSpend;
    this.maxCredits = options.maxCredits;
    this.maxUsd = maxUsd;
  }

  /**
   * 校验单次计费请求是否被允许执行。
   * 任何拦截均发生在请求发出前，因此 charged 恒为 "no"。
   */
  assertCanSpend(estimatedCredits: number, operationLabel = "music_generate"): void {
    if (this.noSpend) {
      throw new FlowMusicError({
        code: "BUDGET_NO_SPEND_ENABLED",
        message: `Blocked "${operationLabel}": server is running in --no-spend mode.`,
        charged: "no",
        next_action: "Restart without --no-spend and unset FLOW_MUSIC_NO_SPEND to allow credit spending.",
        details: { operationLabel, estimatedCredits }
      });
    }

    if (!Number.isFinite(estimatedCredits) || estimatedCredits < 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid estimatedCredits (${estimatedCredits}) for "${operationLabel}".`,
        charged: "no",
        next_action: "Pass a non-negative numeric estimatedCredits value."
      });
    }

    if (estimatedCredits > this.maxCredits) {
      throw new FlowMusicError({
        code: "BUDGET_LIMIT_EXCEEDED",
        message: `Blocked "${operationLabel}": estimated credits (${estimatedCredits}) exceed FLOW_MUSIC_MAX_CREDITS (${this.maxCredits}).`,
        charged: "no",
        next_action: `Increase FLOW_MUSIC_MAX_CREDITS to at least ${estimatedCredits} or lower the request cost.`,
        details: { operationLabel, estimatedCredits, maxCredits: this.maxCredits }
      });
    }
  }

  /**
   * 校验官方按美元计费 API（gemini-api）的预估花费是否超过 FLOW_MUSIC_MAX_USD。
   * 任何拦截均发生在请求发出前，charged 恒为 "no"。
   */
  assertCanSpendUsd(estimatedUsd: number, operationLabel = "gemini_api_generate"): void {
    if (this.noSpend) {
      throw new FlowMusicError({
        code: "BUDGET_NO_SPEND_ENABLED",
        message: `Blocked "${operationLabel}": server is running in --no-spend mode.`,
        charged: "no",
        next_action: "Restart without --no-spend and unset FLOW_MUSIC_NO_SPEND to allow paid API calls.",
        details: { operationLabel, estimatedUsd }
      });
    }

    if (!Number.isFinite(estimatedUsd) || estimatedUsd < 0) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid estimatedUsd (${estimatedUsd}) for "${operationLabel}".`,
        charged: "no",
        next_action: "Pass a non-negative numeric USD estimate."
      });
    }

    if (estimatedUsd > this.maxUsd + 1e-9) {
      throw new FlowMusicError({
        code: "BUDGET_LIMIT_EXCEEDED",
        message: `Blocked "${operationLabel}": estimated USD cost ($${estimatedUsd.toFixed(2)}) exceeds FLOW_MUSIC_MAX_USD ($${this.maxUsd.toFixed(2)}).`,
        charged: "no",
        next_action: `Increase FLOW_MUSIC_MAX_USD to at least ${estimatedUsd.toFixed(2)} or reduce variants/model cost.`,
        details: { operationLabel, estimatedUsd, maxUsd: this.maxUsd }
      });
    }
  }
}
