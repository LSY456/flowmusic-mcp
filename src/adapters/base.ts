import type { Page } from "playwright-core";
import { FlowMusicError } from "../core/errors.js";
import type {
  AuthSessionStatus,
  CreditsInfo,
  DownloadTrackRequest,
  DownloadTrackResult,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor,
  ProviderId,
  ProviderHealthReport,
  TrackSummary
} from "../core/types.js";

/**
 * 音乐站点适配器统一契约。
 *
 * 所有站点实现必须遵守：
 * 1. 不在未实机抓包前硬编码或猜测 Google 内部私有接口或 DOM 选择器。
 * 2. 任何网络动作通过传入的 Playwright Page 执行，自动复用统一代理与持久化登录态。
 */
export interface MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  /** 为 false 时表示纯 HTTP API 适配器，调用时跳过启动本地 Chrome 浏览器 */
  readonly requiresBrowser?: boolean;

  /**
   * 检查当前浏览器持久化上下文是否已登录目标站点。
   */
  checkAuth(page: Page): Promise<AuthSessionStatus>;

  /**
   * 只读查询账号剩余积分（不消耗积分）。
   */
  getCredits?(page: Page): Promise<CreditsInfo>;

  /**
   * 只读列出账号历史已生成音轨（不消耗积分）。
   */
  listTracks?(page: Page, options?: { limit?: number; offset?: number }): Promise<TrackSummary[]>;

  /**
   * 触发 Lyria 3.5 音乐生成（由上层 BudgetGuard 与 SerialTaskQueue 保护）。
   */
  generate(page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult>;

  /**
   * 下载已生成音轨到本地路径（不触发新扣费）。
   */
  download(page: Page, request: DownloadTrackRequest): Promise<DownloadTrackResult>;

  /**
   * 零积分金丝雀探测：只读核对已验证的接口形状 / 页面锚点是否仍然存在，
   * 用于在用户花积分前发现站点改版（绝不提交生成请求）。
   */
  healthCheck?(page: Page): Promise<ProviderHealthReport>;
}

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, MusicProviderAdapter>();

  register(adapter: MusicProviderAdapter): void {
    this.adapters.set(adapter.descriptor.id, adapter);
  }

  get(id: ProviderId): MusicProviderAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) {
      throw new FlowMusicError({
        code: "PROVIDER_NOT_FOUND",
        message: `Unknown music provider: "${id}".`,
        charged: "no",
        next_action: `Use one of the supported providers: ${Array.from(this.adapters.keys()).join(", ")}.`
      });
    }
    return adapter;
  }

  listDescriptors(): ProviderDescriptor[] {
    return Array.from(this.adapters.values()).map((adapter) => ({ ...adapter.descriptor }));
  }
}
