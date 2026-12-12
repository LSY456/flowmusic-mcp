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

export const FLOW_MUSIC_BASE_URL = "https://www.flowmusic.app";

/**
 * Google Flow Music (https://www.flowmusic.app) 适配器骨架。
 *
 * 注意：在完成 `flowmusic probe --provider flowmusic` 实机抓包前，
 * 本文件严禁编造或猜测任何内部私有 API 路径或页面 DOM 选择器。
 * 抓包完成后，请对照 `./.probe-logs/` 中的脱敏记录补全下列 TODO。
 */
export class FlowMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "flowmusic",
    name: "Google Flow Music",
    baseUrl: FLOW_MUSIC_BASE_URL,
    protocolReady: false,
    notes: "Skeleton only. Run `flowmusic probe --provider flowmusic` to capture live endpoints and DOM selectors."
  };

  async checkAuth(page: Page): Promise<AuthSessionStatus> {
    await page.goto(FLOW_MUSIC_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const currentUrl = page.url();

    // TODO(probe): 根据实机抓包确认已登录态的稳定特征（例如特定页面元素或 session 接口响应）。
    // 当前仅通过是否被重定向到 accounts.google.com 做保守初步判断。
    const redirectedToGoogleAuth = /accounts\.google\.com/i.test(currentUrl);
    return {
      provider: "flowmusic",
      authenticated: !redirectedToGoogleAuth,
      checkedUrl: currentUrl,
      detail: redirectedToGoogleAuth
        ? "Redirected to Google Sign-In; run `flowmusic auth login --provider flowmusic`."
        : "Loaded Flow Music without immediate Google Sign-In redirect (verify interactively in browser)."
    };
  }

  async generate(_page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    // TODO(probe): 填入实机抓包确认的以下协议细节：
    // 1. 页面 prompt 输入框与提交按钮选择器（或经抓包确认的提交接口）
    // 2. 生成任务轮询 / 流式完成信号与 trackId 提取逻辑
    // 3. 积分消耗确认逻辑（用于准确标记 charged 状态）
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Flow Music generate() is not yet wired to live protocol (prompt length=${request.prompt.length}).`,
      charged: "no",
      next_action: "Run `flowmusic probe --provider flowmusic` to capture live endpoints, then implement FlowMusicAdapter.generate()."
    });
  }

  async download(_page: Page, request: DownloadTrackRequest): Promise<DownloadTrackResult> {
    // TODO(probe): 填入实机抓包确认的音频下载触发方式或媒体流拦截逻辑，
    // 并将音频二进制写入 request.outputPath。
    throw new FlowMusicError({
      code: "ADAPTER_NOT_IMPLEMENTED",
      message: `Flow Music download() is not yet wired to live protocol (trackId=${request.trackId}).`,
      charged: "no",
      next_action: "Run `flowmusic probe --provider flowmusic` to capture audio download patterns, then implement FlowMusicAdapter.download()."
    });
  }
}
