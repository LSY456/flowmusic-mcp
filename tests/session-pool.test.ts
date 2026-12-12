import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { BrowserSession } from "../src/browser/chrome.js";
import { createBrowserSessionPool, resolveWorkingPage } from "../src/browser/session-pool.js";

function createFakeSession(id: number) {
  let closed = false;
  let closeListener: (() => void) | null = null;
  const fakePage = { id: `page-${id}` } as unknown as Page;

  const session: BrowserSession = {
    browser: null,
    executablePath: "/fake/chrome",
    mode: "persistent",
    context: {
      pages: () => {
        if (closed) {
          throw new Error("Target page, context or browser has been closed");
        }
        return [fakePage];
      },
      newPage: async () => fakePage,
      once: (event: string, cb: () => void) => {
        if (event === "close") {
          closeListener = cb;
        }
      }
    } as unknown as BrowserSession["context"],
    close: vi.fn(async () => {
      closed = true;
      if (closeListener) {
        closeListener();
      }
    })
  };

  return {
    session,
    simulateExternalCrash: () => {
      closed = true;
      if (closeListener) {
        closeListener();
      }
    }
  };
}

const dummyLaunchOptions = {
  userDataDir: "/tmp/profile",
  proxy: null,
  chromePath: null,
  cdpUrl: null,
  headless: true
};

describe("BrowserSessionPool (reuse & idle TTL)", () => {
  it("reuses a single browser session across consecutive calls", async () => {
    let seq = 0;
    const launcher = vi.fn(async () => {
      seq += 1;
      return createFakeSession(seq).session;
    });

    const pool = createBrowserSessionPool({
      launchOptions: dummyLaunchOptions,
      idleTtlMs: 5000,
      launcher
    });

    try {
      const p1 = await pool.withPage(async (page) => (page as unknown as { id: string }).id);
      const p2 = await pool.withPage(async (page) => (page as unknown as { id: string }).id);

      expect(p1).toBe("page-1");
      expect(p2).toBe("page-1");
      expect(launcher).toHaveBeenCalledTimes(1);
      expect(pool.getStatus()).toMatchObject({
        active: true,
        launchCount: 1,
        reuseCount: 1
      });
    } finally {
      await pool.closeNow();
    }
  });

  it("automatically closes idle browser after idleTtlMs and relaunches on next call", async () => {
    let seq = 0;
    const created: Array<ReturnType<typeof createFakeSession>> = [];
    const launcher = vi.fn(async () => {
      seq += 1;
      const item = createFakeSession(seq);
      created.push(item);
      return item.session;
    });

    const pool = createBrowserSessionPool({
      launchOptions: dummyLaunchOptions,
      idleTtlMs: 40,
      launcher
    });

    try {
      await pool.withPage(async () => "first");
      expect(pool.getStatus().active).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(created[0]?.session.close).toHaveBeenCalledTimes(1);
      expect(pool.getStatus().active).toBe(false);

      const second = await pool.withPage(async (page) => (page as unknown as { id: string }).id);
      expect(second).toBe("page-2");
      expect(launcher).toHaveBeenCalledTimes(2);
    } finally {
      await pool.closeNow();
    }
  });

  it("rebuilds session cleanly if browser closes externally between calls", async () => {
    let seq = 0;
    const created: Array<ReturnType<typeof createFakeSession>> = [];
    const launcher = vi.fn(async () => {
      seq += 1;
      const item = createFakeSession(seq);
      created.push(item);
      return item.session;
    });

    const pool = createBrowserSessionPool({
      launchOptions: dummyLaunchOptions,
      idleTtlMs: 5000,
      launcher
    });

    try {
      await pool.withPage(async () => "ok");
      created[0]?.simulateExternalCrash();
      expect(pool.getStatus().active).toBe(false);

      const recoveredId = await pool.withPage(async (page) => (page as unknown as { id: string }).id);
      expect(recoveredId).toBe("page-2");
      expect(launcher).toHaveBeenCalledTimes(2);
    } finally {
      await pool.closeNow();
    }
  });

  it("closes browser immediately after each call when idleTtlMs is 0", async () => {
    const fake = createFakeSession(1);
    const launcher = vi.fn(async () => fake.session);

    const pool = createBrowserSessionPool({
      launchOptions: dummyLaunchOptions,
      idleTtlMs: 0,
      launcher
    });

    await pool.withPage(async () => "done");
    expect(fake.session.close).toHaveBeenCalledTimes(1);
    expect(pool.getStatus().active).toBe(false);
  });

  it("isolates CDP mode onto dedicatedPage without hijacking existingPages[0]", async () => {
    const userTab = { id: "user-active-tab", isClosed: () => false } as unknown as Page;
    const dedicatedTab = { id: "dedicated-mcp-tab", isClosed: () => false } as unknown as Page;

    const cdpSession: BrowserSession = {
      browser: null,
      executablePath: null,
      mode: "cdp",
      dedicatedPage: dedicatedTab,
      context: {
        pages: () => [userTab, dedicatedTab],
        newPage: async () => dedicatedTab
      } as unknown as BrowserSession["context"],
      close: vi.fn(async () => {})
    };

    const chosen = await resolveWorkingPage(cdpSession);
    expect((chosen as unknown as { id: string }).id).toBe("dedicated-mcp-tab");
  });
});
