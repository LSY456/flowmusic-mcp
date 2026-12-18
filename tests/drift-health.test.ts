import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { FlowMusicAdapter } from "../src/adapters/flowmusic.js";
import { GeminiMusicAdapter } from "../src/adapters/gemini-music.js";
import {
  buildHttpFailureError,
  isFlowMusicError,
  isNetworkErrorMessage,
  toFlowMusicError
} from "../src/core/errors.js";

interface MockResponseDef {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
}

function toResponse(def: MockResponseDef) {
  const status = def.status ?? 200;
  return {
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => def.headers ?? {},
    text: async () => JSON.stringify(def.json ?? {}),
    json: async () => def.json ?? {}
  };
}

/** 按 URL 路由返回响应的 Flow Music 页面 mock，未命中的路径返回 404 */
function createFlowPage(routes: Record<string, MockResponseDef | (() => never)>) {
  const getMock = vi.fn().mockImplementation(async (url: string) => {
    const matchedKey = Object.keys(routes).find((key) => url.includes(key));
    if (!matchedKey) {
      return toResponse({ status: 404 });
    }
    const route = routes[matchedKey];
    if (typeof route === "function") {
      return route();
    }
    return toResponse(route);
  });
  const postMock = vi.fn().mockResolvedValue(toResponse({ status: 429 }));

  const page = {
    url: () => "https://www.flowmusic.app/",
    evaluate: vi.fn().mockResolvedValue("mock-supabase-access-token"),
    context: () => ({ request: { get: getMock, post: postMock } })
  } as unknown as Page;

  return { page, getMock, postMock };
}

const HEALTHY_CLIP_ID = "85860a08-1e7e-44a8-b547-aba559f0e08f";

function healthyFlowRoutes(): Record<string, MockResponseDef> {
  return {
    "/__api/billing/credits": { json: { data: { credits_remaining: 510 } } },
    "/__api/clips/auth-user": { json: [{ id: HEALTHY_CLIP_ID }] },
    "/__api/download/audio/": { status: 206, headers: { "content-type": "audio/mpeg" } }
  };
}

describe("error classification", () => {
  it("maps HTTP status codes to AUTH_REQUIRED / SITE_DRIFT / RATE_LIMITED / TASK_FAILED", () => {
    const base = {
      what: "Request failed",
      charged: "no" as const,
      loginCommand: "flowmusic auth login --provider flowmusic",
      fallbackNextAction: "retry"
    };

    expect(buildHttpFailureError({ ...base, status: 401 }).code).toBe("AUTH_REQUIRED");
    expect(buildHttpFailureError({ ...base, status: 404 }).code).toBe("SITE_DRIFT");
    expect(buildHttpFailureError({ ...base, status: 429 }).code).toBe("RATE_LIMITED");

    const generic = buildHttpFailureError({ ...base, status: 500 });
    expect(generic.code).toBe("TASK_FAILED");
    expect(generic.next_action).toBe("retry");
  });

  it("classifies proxy/network failures as NETWORK_ERROR and keeps recovery hints when charged=maybe", () => {
    expect(isNetworkErrorMessage("page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://x")).toBe(true);
    expect(isNetworkErrorMessage("Timed out waiting for track")).toBe(false);

    const error = toFlowMusicError(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"), {
      code: "TASK_FAILED",
      charged: "maybe",
      next_action: "Check your Gemini history before retrying."
    });
    expect(error.code).toBe("NETWORK_ERROR");
    expect(error.charged).toBe("maybe");
    expect(error.next_action).toContain("Check your Gemini history before retrying.");
    expect(error.next_action).toContain("FLOW_MUSIC_PROXY");
  });
});

describe("FlowMusicAdapter drift handling", () => {
  it("reports SITE_DRIFT when the history endpoint no longer exists", async () => {
    const routes = healthyFlowRoutes();
    delete routes["/__api/clips/auth-user"];
    const { page } = createFlowPage(routes);

    await expect(new FlowMusicAdapter().listTracks(page)).rejects.toMatchObject({
      code: "SITE_DRIFT",
      charged: "no"
    });
  });

  it("blocks generation with INSUFFICIENT_CREDITS before submitting when balance is 0", async () => {
    const { page, postMock } = createFlowPage({
      "/__api/billing/credits": { json: { data: { credits_remaining: 0 } } }
    });

    await expect(
      new FlowMusicAdapter().generate(page, { provider: "flowmusic", prompt: "calm piano" })
    ).rejects.toMatchObject({ code: "INSUFFICIENT_CREDITS", charged: "no" });
    expect(postMock).not.toHaveBeenCalled();
  });

  it("reports RATE_LIMITED with charged=no when the submit request gets HTTP 429", async () => {
    const { page } = createFlowPage({
      "/__api/billing/credits": { json: { data: { credits_remaining: 100 } } }
    });

    await expect(
      new FlowMusicAdapter().generate(page, { provider: "flowmusic", prompt: "calm piano" })
    ).rejects.toMatchObject({ code: "RATE_LIMITED", charged: "no" });
  });
});

describe("FlowMusicAdapter.healthCheck", () => {
  it("returns PASS and probes download with a Range header (no new generation)", async () => {
    const { page, getMock, postMock } = createFlowPage(healthyFlowRoutes());

    const report = await new FlowMusicAdapter().healthCheck(page);

    expect(report.status).toBe("PASS");
    expect(report.checks.map((check) => check.name)).toEqual([
      "domain.migration",
      "auth.session",
      "billing.credits",
      "clips.history",
      "download.audio"
    ]);
    expect(postMock).not.toHaveBeenCalled();
    const downloadCall = getMock.mock.calls.find(([url]) => String(url).includes("/__api/download/audio/"));
    expect(downloadCall?.[1]).toMatchObject({ headers: { range: "bytes=0-0" } });
  });

  it("prefers HEAD for download canary to save bandwidth and falls back to Range GET on HTTP 405", async () => {
    const routes = healthyFlowRoutes();
    const disposeMock = vi.fn().mockResolvedValue(undefined);
    const headMock = vi.fn().mockResolvedValue({
      status: () => 200,
      ok: () => true,
      headers: () => ({ "content-type": "audio/mpeg" }),
      dispose: disposeMock
    });
    const getMock = vi.fn().mockImplementation(async (url: string) => {
      const matchedKey = Object.keys(routes).find((key) => url.includes(key));
      return toResponse(matchedKey ? routes[matchedKey]! : { status: 404 });
    });
    const page = {
      url: () => "https://www.flowmusic.app/",
      evaluate: vi.fn().mockResolvedValue("mock-supabase-access-token"),
      context: () => ({ request: { get: getMock, head: headMock } })
    } as unknown as Page;

    const report = await new FlowMusicAdapter().healthCheck(page);
    expect(report.status).toBe("PASS");
    expect(headMock).toHaveBeenCalledTimes(1);
    expect(disposeMock).toHaveBeenCalledTimes(1);
    expect(getMock.mock.calls.some(([url]) => String(url).includes("/__api/download/audio/"))).toBe(false);

    // HEAD 返回 405 时自动回退到 Range GET
    headMock.mockResolvedValueOnce({
      status: () => 405,
      ok: () => false,
      headers: () => ({}),
      dispose: disposeMock
    });
    const fallbackReport = await new FlowMusicAdapter().healthCheck(page);
    expect(fallbackReport.status).toBe("PASS");
    expect(getMock.mock.calls.some(([url]) => String(url).includes("/__api/download/audio/"))).toBe(true);
  });

  it("returns DRIFT when the history response shape changes", async () => {
    const routes = healthyFlowRoutes();
    routes["/__api/clips/auth-user"] = { json: { items: [] } };
    const { page } = createFlowPage(routes);

    const report = await new FlowMusicAdapter().healthCheck(page);

    expect(report.status).toBe("DRIFT");
    const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
    expect(failed).toEqual(["clips.history"]);
  });

  it("returns DRIFT when credits no longer expose data.credits_remaining", async () => {
    const routes = healthyFlowRoutes();
    routes["/__api/billing/credits"] = { json: { data: { balance: 510 } } };
    const { page } = createFlowPage(routes);

    const report = await new FlowMusicAdapter().healthCheck(page);

    expect(report.status).toBe("DRIFT");
    expect(report.checks.find((check) => check.name === "billing.credits")?.ok).toBe(false);
  });

  it("returns AUTH_REQUIRED when the session check is rejected", async () => {
    const routes = healthyFlowRoutes();
    routes["/__api/billing/credits"] = { status: 401 };
    const { page } = createFlowPage(routes);

    const report = await new FlowMusicAdapter().healthCheck(page);

    expect(report.status).toBe("AUTH_REQUIRED");
  });

  it("lets network failures propagate so the runner can report NETWORK_ERROR", async () => {
    const routes: Record<string, MockResponseDef | (() => never)> = {
      "/__api/billing/credits": { json: { data: { credits_remaining: 510 } } },
      "/__api/clips/auth-user": () => {
        throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
      }
    };
    const { page } = createFlowPage(routes);

    await expect(new FlowMusicAdapter().healthCheck(page)).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
    const wrapped = toFlowMusicError(new Error("net::ERR_PROXY_CONNECTION_FAILED"), {
      code: "TASK_FAILED",
      charged: "no",
      next_action: "retry"
    });
    expect(isFlowMusicError(wrapped) && wrapped.code).toBe("NETWORK_ERROR");
  });
});

function createGeminiLocator(options: { visible?: boolean; count?: number; text?: string }) {
  const loc = {
    first: () => loc,
    nth: () => loc,
    isVisible: vi.fn().mockResolvedValue(options.visible ?? true),
    count: vi.fn().mockResolvedValue(options.count ?? 1),
    textContent: vi.fn().mockResolvedValue(options.text ?? ""),
    click: vi.fn().mockResolvedValue(undefined)
  };
  return loc;
}

function createGeminiPage(options: {
  hasAccountAvatar?: boolean;
  textboxVisible?: boolean;
  menuText?: string;
}) {
  const textbox = createGeminiLocator({ visible: options.textboxVisible ?? true });
  const tools = createGeminiLocator({ visible: true });
  const menu = createGeminiLocator({ count: 1, text: options.menuText ?? "Create music" });
  const press = vi.fn().mockResolvedValue(undefined);

  const page = {
    goto: vi.fn().mockResolvedValue(null),
    url: () => "https://gemini.google.com/app",
    waitForSelector: vi.fn().mockResolvedValue(null),
    keyboard: { press },
    evaluate: vi.fn().mockResolvedValue({
      hasSignInLink: false,
      hasAccountAvatar: options.hasAccountAvatar ?? true,
      hasPromptTextbox: true
    }),
    locator: vi.fn((selector: string) => {
      if (selector.includes('role="textbox"')) {
        return textbox;
      }
      if (selector.includes("Upload & tools")) {
        return tools;
      }
      return menu;
    })
  } as unknown as Page;

  return { page, tools, press };
}

describe("GeminiMusicAdapter.healthCheck", () => {
  it("returns PASS and only opens/closes the tools menu without enabling Create music", async () => {
    const { page, tools, press } = createGeminiPage({});

    const report = await new GeminiMusicAdapter({ pollIntervalMs: 5 }).healthCheck(page);

    expect(report.status).toBe("PASS");
    expect(tools.click).toHaveBeenCalledTimes(1);
    expect(press).toHaveBeenCalledWith("Escape");
  });

  it("returns DRIFT when the Create music menu item disappears", async () => {
    const { page } = createGeminiPage({ menuText: "Something else" });

    const report = await new GeminiMusicAdapter({ pollIntervalMs: 5 }).healthCheck(page);

    expect(report.status).toBe("DRIFT");
    expect(report.checks.find((check) => check.name === "dom.createMusicMenuItem")?.ok).toBe(false);
  });

  it("returns DRIFT when the prompt textbox selector no longer matches", async () => {
    const { page } = createGeminiPage({ textboxVisible: false });

    const report = await new GeminiMusicAdapter({ pollIntervalMs: 5 }).healthCheck(page);

    expect(report.status).toBe("DRIFT");
    expect(report.checks.find((check) => check.name === "dom.promptTextbox")?.ok).toBe(false);
  });

  it("returns AUTH_REQUIRED when no Google account is detected", async () => {
    const { page } = createGeminiPage({ hasAccountAvatar: false });

    const report = await new GeminiMusicAdapter({ pollIntervalMs: 5 }).healthCheck(page);

    expect(report.status).toBe("AUTH_REQUIRED");
  });

  it("waits for lazily mounted Upload & tools button before declaring DRIFT", async () => {
    let mounted = false;
    const textbox = createGeminiLocator({ visible: true });
    const tools = {
      first: () => tools,
      waitFor: vi.fn().mockImplementation(async () => {
        mounted = true;
      }),
      isVisible: vi.fn().mockImplementation(async () => mounted),
      click: vi.fn().mockResolvedValue(undefined)
    };
    const menu = createGeminiLocator({ count: 1, text: "Create music" });
    const page = {
      goto: vi.fn().mockResolvedValue(null),
      url: () => "https://gemini.google.com/app",
      waitForSelector: vi.fn().mockResolvedValue(null),
      keyboard: { press: vi.fn().mockResolvedValue(undefined) },
      evaluate: vi.fn().mockResolvedValue({
        hasSignInLink: false,
        hasAccountAvatar: true,
        hasPromptTextbox: true
      }),
      locator: vi.fn((selector: string) => {
        if (selector.includes('role="textbox"')) return textbox;
        if (selector.includes("Upload & tools")) return tools;
        return menu;
      })
    } as unknown as Page;

    const report = await new GeminiMusicAdapter({ pollIntervalMs: 5 }).healthCheck(page);
    expect(tools.waitFor).toHaveBeenCalledTimes(1);
    expect(report.status).toBe("PASS");
  });
});
