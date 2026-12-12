import type { Page } from "playwright-core";
import { FlowMusicError } from "../core/errors.js";
import type {
  AuthSessionStatus,
  DownloadTrackRequest,
  DownloadTrackResult,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor
} from "../core/types.js";
import type { MusicProviderAdapter } from "./base.js";

export const GEMINI_MUSIC_BASE_URL = "https://gemini.google.com/music";

/**
 * Gemini Music (https://gemini.google.com/music) 适配器骨架。
 *
 * 注意：在完成 `flowmusic probe --provider gemini-music` 实机抓包前，
 * 本文件严禁编造或猜测任何内部私有 API 路径或页面 DOM 选择器。
 * 抓包完成后，请对照 `./.probe-logs/` 中的脱敏记录补全下列 TODO。
 */
export class GeminiMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "gemini-music",
    name: "Gemini Music (Lyria 3.5)",
    baseUrl: GEMINI_MUSIC_BASE_URL,
    protocolReady: false,
    notes: "Skeleton only. Run `flowmusic probe --provider gemini-music` to capture live endpoints and DOM selectors."
  };

  async checkAuth(page: Page): Promise<AuthSessionStatus> {
    await page.goto(GEMINI_MUSIC_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const currentUrl = page.url();

    // TODO(probe): 根据实机抓包确认 Gemini Music 已登录态的稳定特征。
    const redirectedToGoogleAuth = /accounts\.google\.com/i.test(currentUrl);
    return {
      provider: "gemini-music",
      authenticated: !redirectedToGoogleAuth,
      checkedUrl: currentUrl,
      detail: redirectedToGoogleAuth
        ? "Redirected to Google Sign-In; run `flowmusic auth login --provider gemini-music`."
        : "Loaded Gemini Music without immediate Google Sign-In redirect (verify interactively in browser)."
    };
  }

  async generate(_page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    // TODO(probe): 填入实机抓包确认的以下协议细节：
    // 1. Gemini Music 输入框 / Lyria 3.5 模式选择与触发选择器
    // 2. 生成状态监听与音轨产物提取逻辑
    // 3. 计费/配额边界判断逻辑
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Gemini Music generate() is not yet wired to live protocol (prompt length=${request.prompt.length}).`,
      charged: "no",
      next_action: "Run `flowmusic probe --provider gemini-music` to capture live endpoints, then implement GeminiMusicAdapter.generate()."
    });
  }

  async download(_page: Page, request: DownloadTrackRequest): Promise<DownloadTrackResult> {
    // TODO(probe): 填入实机抓包确认的音频下载方式，并将音频流写入 request.outputPath。
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Gemini Music download() is not yet wired to live protocol (trackId=${request.trackId}).`,
      charged: "no",
      next_action: "Run `flowmusic probe --provider gemini-music` to capture audio download patterns, then implement GeminiMusicAdapter.download()."
    });
  }
}
