import type { Page } from "playwright-core";
import { launchPersistentBrowser, type BrowserSession, type LaunchBrowserOptions } from "./chrome.js";

export interface BrowserSessionPoolOptions {
  launchOptions: LaunchBrowserOptions;
  /** 空闲回收时间（毫秒）。设为 0 时每次任务结束后立即关闭浏览器。 */
  idleTtlMs: number;
  /** 可选自定义启动函数，方便单元测试注入模拟会话。 */
  launcher?: (options: LaunchBrowserOptions) => Promise<BrowserSession>;
}

export interface BrowserSessionPoolStatus {
  active: boolean;
  idleTtlMs: number;
  launchCount: number;
  reuseCount: number;
}

export interface BrowserSessionPool {
  withPage<T>(task: (page: Page) => Promise<T>): Promise<T>;
  closeNow(): Promise<void>;
  getStatus(): BrowserSessionPoolStatus;
}

function isPageUsable(page: Page | null | undefined): page is Page {
  if (!page) {
    return false;
  }
  if (typeof page.isClosed === "function") {
    return !page.isClosed();
  }
  return true;
}

/**
 * 从会话中获取可供当前任务使用的工作标签页。
 * CDP 模式下强制使用独立专用标签页，避免劫持或覆盖用户已打开的第 1 个网页。
 */
export async function resolveWorkingPage(session: BrowserSession): Promise<Page> {
  if (session.mode === "cdp") {
    if (isPageUsable(session.dedicatedPage)) {
      return session.dedicatedPage;
    }
    const created = await session.context.newPage();
    session.dedicatedPage = created;
    return created;
  }

  const existingPages = session.context.pages();
  if (existingPages.length > 0 && existingPages[0]) {
    return existingPages[0];
  }
  return await session.context.newPage();
}

/**
 * 创建单 Worker 浏览器会话复用池。
 *
 * 设计目的：
 * 1. 连续执行 MCP 工具（如查积分 -> 查历史 -> 生成 -> 下载）时复用同一持久化 Chrome 实例，
 *    避免每次调用都冷启浏览器和争抢 Profile 锁。
 * 2. 空闲超过 idleTtlMs 后自动关闭浏览器释放内存；定时器调用 unref() 避免阻塞进程退出。
 */
export function createBrowserSessionPool(options: BrowserSessionPoolOptions): BrowserSessionPool {
  const launch = options.launcher ?? launchPersistentBrowser;
  let currentSession: BrowserSession | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let launchCount = 0;
  let reuseCount = 0;

  function clearIdleTimer(): void {
    if (!idleTimer) {
      return;
    }
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function isSessionAlive(session: BrowserSession | null): session is BrowserSession {
    if (!session) {
      return false;
    }
    try {
      // 调用 pages() 验证底层 BrowserContext 尚未关闭或崩溃
      session.context.pages();
      return true;
    } catch {
      return false;
    }
  }

  async function closeNow(): Promise<void> {
    clearIdleTimer();
    const sessionToClose = currentSession;
    currentSession = null;
    if (!sessionToClose) {
      return;
    }
    await sessionToClose.close().catch(() => {});
  }

  function scheduleIdleClose(): void {
    clearIdleTimer();
    if (!currentSession) {
      return;
    }
    if (options.idleTtlMs <= 0) {
      void closeNow();
      return;
    }

    idleTimer = setTimeout(() => {
      idleTimer = null;
      void closeNow();
    }, options.idleTtlMs);

    // 避免空闲回收定时器阻止 CLI 或 MCP 进程自然退出
    if (typeof idleTimer.unref === "function") {
      idleTimer.unref();
    }
  }

  async function acquireSession(): Promise<BrowserSession> {
    clearIdleTimer();

    if (isSessionAlive(currentSession)) {
      reuseCount += 1;
      return currentSession;
    }

    currentSession = null;
    const session = await launch(options.launchOptions);
    launchCount += 1;
    currentSession = session;

    // 若浏览器被用户手动关闭或意外退出，及时清空缓存引用以便下次重建
    if (typeof session.context.once === "function") {
      session.context.once("close", () => {
        if (currentSession === session) {
          currentSession = null;
          clearIdleTimer();
        }
      });
    }

    return session;
  }

  async function withPage<T>(task: (page: Page) => Promise<T>): Promise<T> {
    const session = await acquireSession();
    try {
      const page = await resolveWorkingPage(session);
      return await task(page);
    } finally {
      if (options.idleTtlMs <= 0) {
        await closeNow();
      } else if (!isSessionAlive(currentSession)) {
        currentSession = null;
        clearIdleTimer();
      } else {
        scheduleIdleClose();
      }
    }
  }

  function getStatus(): BrowserSessionPoolStatus {
    return {
      active: isSessionAlive(currentSession),
      idleTtlMs: options.idleTtlMs,
      launchCount,
      reuseCount
    };
  }

  return {
    withPage,
    closeNow,
    getStatus
  };
}
