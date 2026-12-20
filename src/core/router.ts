import { getDefaultEstimatedCredits } from "../config/env.js";
import { FlowMusicError } from "./errors.js";
import type {
  AudioFormat,
  ProviderId,
  ProviderSelection,
  QualityTier,
  RoutingDecision
} from "./types.js";

export interface ResolveProviderRouteOptions {
  provider: ProviderSelection;
  tier?: QualityTier;
  format?: AudioFormat;
  outputPath?: string;
  variants?: number;
  maxCredits: number;
  noSpend?: boolean;
  estimatedCreditsOverride?: number;
  /** 是否配置了官方 GEMINI_API_KEY（支持无头环境与多模态看图生曲自动路由） */
  hasGeminiApiKey?: boolean;
  /** 本机是否检测到 Chrome/Edge（为 false 且有 API Key 时自动切换至无头 gemini-api） */
  hasLocalBrowser?: boolean;
  /** 是否携带了参考图片（--match-image，仅官方 gemini-api lyria-3.5 / clip 原生支持） */
  hasImageReference?: boolean;
  /** 是否携带了纯器乐参考音频（--reference-audio，仅官方 gemini-api lyria-4 原生支持） */
  hasAudioReference?: boolean;
  /** 是否显式授权 --provider auto 路由至按美元计费的官方 gemini-api（默认 false，严禁静默切付费 API） */
  allowPaidApi?: boolean;
}

function wantsWavOutput(format?: AudioFormat, outputPath?: string): boolean {
  if (format === "wav") {
    return true;
  }
  if (!format && outputPath && outputPath.toLowerCase().endsWith(".wav")) {
    return true;
  }
  return false;
}

/**
 * 发起生成前的纯策略路由决策（绝不在计费失败后自动切换引擎重试）。
 *
 * 决策规则：
 * 1. 显式指定 flowmusic / gemini-music 时严格尊重用户选择。
 * 2. provider === "auto" 时：
 *    - tier === "draft"：走免费 gemini-music（0 积分）；若显式要求 WAV 则零扣费报错提示改用 studio。
 *    - tier === "studio" 或要求 WAV：预算足够时走 flowmusic（5 积分/首）；非 WAV 且预算不足时安全降级为 gemini-music。
 *    - 未指定 tier 时默认免费优先（gemini-music，0 积分），避免意外扣费。
 */
export function resolveProviderRoute(options: ResolveProviderRouteOptions): RoutingDecision {
  const variants = options.variants ?? 1;
  const wavRequested = wantsWavOutput(options.format, options.outputPath);

  if (options.provider !== "auto") {
    const resolvedTier: QualityTier =
      options.tier ?? (options.provider === "gemini-music" ? "draft" : "studio");
    const estimatedCreditsPerTrack =
      options.estimatedCreditsOverride ?? getDefaultEstimatedCredits(options.provider);

    return {
      requestedProvider: options.provider,
      resolvedProvider: options.provider,
      tier: resolvedTier,
      estimatedCreditsPerTrack,
      reason: `Explicit provider "${options.provider}" selected.`
    };
  }

  // 多模态看图/音频参考或无浏览器环境下，仅当用户显式开启 --allow-paid-api 时才允许 --provider auto 路由至按美元计费的 gemini-api
  const apiCreditsPerTrack =
    options.estimatedCreditsOverride ?? getDefaultEstimatedCredits("gemini-api");
  const canAffordApi = !options.noSpend && apiCreditsPerTrack * variants <= options.maxCredits;
  const allowPaidApi = Boolean(options.allowPaidApi);

  if (options.hasAudioReference) {
    if (!options.hasGeminiApiKey) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: '--reference-audio with --provider auto requires GEMINI_API_KEY (supported by official "gemini-api" lyria-4).',
        charged: "no",
        next_action: 'Set GEMINI_API_KEY (or FLOW_MUSIC_GEMINI_API_KEY) and pass --allow-paid-api (or --provider gemini-api).'
      });
    }
    if (!allowPaidApi) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'Refusing to silently route --provider auto with --reference-audio to paid "gemini-api" without explicit opt-in.',
        charged: "no",
        next_action: "Pass --allow-paid-api (or set FLOW_MUSIC_ALLOW_PAID_API=true, or specify --provider gemini-api explicitly)."
      });
    }
    if (canAffordApi) {
      return {
        requestedProvider: "auto",
        resolvedProvider: "gemini-api",
        tier: options.tier ?? "studio",
        estimatedCreditsPerTrack: apiCreditsPerTrack,
        reason: 'Auto router selected headless "gemini-api" (lyria-4) because --reference-audio, GEMINI_API_KEY, and --allow-paid-api are set.'
      };
    }
  }

  if (options.hasImageReference) {
    if (!options.hasGeminiApiKey) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: '--match-image with --provider auto requires GEMINI_API_KEY (supported by official "gemini-api" lyria-3.5).',
        charged: "no",
        next_action: "Set GEMINI_API_KEY and pass --allow-paid-api (or remove --match-image to use free gemini-music)."
      });
    }
    if (!allowPaidApi) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'Refusing to silently route --provider auto with --match-image to paid "gemini-api" without explicit opt-in.',
        charged: "no",
        next_action: "Pass --allow-paid-api (or set FLOW_MUSIC_ALLOW_PAID_API=true, or specify --provider gemini-api explicitly)."
      });
    }
    if (canAffordApi) {
      return {
        requestedProvider: "auto",
        resolvedProvider: "gemini-api",
        tier: options.tier ?? "studio",
        estimatedCreditsPerTrack: apiCreditsPerTrack,
        reason: 'Auto router selected headless "gemini-api" because --match-image, GEMINI_API_KEY, and --allow-paid-api are set.'
      };
    }
  }

  if (options.hasLocalBrowser === false && options.hasGeminiApiKey) {
    if (!allowPaidApi) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'No local Chrome/Edge found, and refusing to silently route --provider auto to paid "gemini-api" without explicit opt-in.',
        charged: "no",
        next_action: "Pass --allow-paid-api (or set FLOW_MUSIC_ALLOW_PAID_API=true, or specify --provider gemini-api explicitly)."
      });
    }
    if (canAffordApi) {
      return {
        requestedProvider: "auto",
        resolvedProvider: "gemini-api",
        tier: options.tier ?? "studio",
        estimatedCreditsPerTrack: apiCreditsPerTrack,
        reason: 'Auto router selected headless "gemini-api" because no local Chrome/Edge was found and --allow-paid-api is set.'
      };
    }
  }

  const effectiveTier: QualityTier = options.tier ?? (wavRequested ? "studio" : "draft");

  if (effectiveTier === "draft") {
    if (wavRequested) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: 'Provider "auto" with tier "draft" routes to gemini-music, which only outputs MP3 (not WAV).',
        charged: "no",
        next_action: 'Use --tier studio (or --provider flowmusic) for WAV output, or change output format to .mp3.'
      });
    }

    const estimatedCreditsPerTrack = options.estimatedCreditsOverride ?? getDefaultEstimatedCredits("gemini-music");
    return {
      requestedProvider: "auto",
      resolvedProvider: "gemini-music",
      tier: "draft",
      estimatedCreditsPerTrack,
      reason: 'Auto router selected free "gemini-music" (0 credits) for draft tier.'
    };
  }

  // studio 档位或显式要求 WAV：优先 Flow Music，预算不足且非 WAV 时自动降级至免费 Gemini
  const flowCreditsPerTrack =
    options.estimatedCreditsOverride ?? getDefaultEstimatedCredits("flowmusic");
  const totalFlowCredits = flowCreditsPerTrack * variants;
  const canAffordFlow = !options.noSpend && totalFlowCredits <= options.maxCredits;

  let resolvedProvider: ProviderId = "flowmusic";
  let reason = `Auto router selected "flowmusic" (${totalFlowCredits} est. credits <= maxCredits ${options.maxCredits}) for studio tier.`;

  if (!canAffordFlow && !wavRequested) {
    resolvedProvider = "gemini-music";
    reason = options.noSpend
      ? 'Auto router fell back to free "gemini-music" because --no-spend is enabled.'
      : `Auto router fell back to free "gemini-music" because studio flowmusic requires ${totalFlowCredits} credits (maxCredits=${options.maxCredits}).`;
  }

  const estimatedCreditsPerTrack =
    resolvedProvider === "flowmusic"
      ? flowCreditsPerTrack
      : options.estimatedCreditsOverride ?? getDefaultEstimatedCredits("gemini-music");

  return {
    requestedProvider: "auto",
    resolvedProvider,
    tier: effectiveTier,
    estimatedCreditsPerTrack,
    reason
  };
}
