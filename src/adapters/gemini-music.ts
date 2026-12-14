import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page, Response } from "playwright-core";
import { FlowMusicError, toFlowMusicError } from "../core/errors.js";
import {
  applyBgmPreset,
  buildGflowAudioHandoff,
  resolveUniqueAudioOutputPath,
  validateAudioOutputPath,
  writeAudioFileAtomic
} from "../core/media.js";
import type {
  AudioFormat,
  AuthSessionStatus,
  DownloadTrackRequest,
  DownloadTrackResult,
  GeneratedTrack,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor,
  ProviderHealthCheck,
  ProviderHealthReport
} from "../core/types.js";
import type { MusicProviderAdapter } from "./base.js";

export const GEMINI_MUSIC_BASE_URL = "https://gemini.google.com/music";
export const GEMINI_APP_BASE_URL = "https://gemini.google.com/app";

/** 经实机 DOM 核实的 Gemini Web 关键选择器（含多候选兜底，抵御 @Google Flow 更新带来的 UI 漂移） */
const PROMPT_TEXTBOX_SELECTOR = 'div[role="textbox"][contenteditable="true"]';
const TOOLS_BUTTON_SELECTOR =
  'button[aria-label="Upload & tools"], button[aria-label*="tools" i], button[aria-label*="工具"]';
const CREATE_MUSIC_MENU_SELECTOR = '[role="menuitemcheckbox"]';
/** “Create music” 菜单项文案（含中文界面），生成流程与金丝雀探测共用 */
const CREATE_MUSIC_LABEL_RE = /create music|创作音乐|音乐/i;
const SEND_BUTTON_SELECTOR = 'button[aria-label*="Send" i], button[aria-label*="发送"]';
const DOWNLOAD_TRACK_BUTTON_SELECTOR =
  'button[aria-label="Download track"], button[aria-label*="Download" i], a[download], button[aria-label*="下载"]';
const OVERLAY_MENU_ITEM_SELECTOR = '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button';
const SIGN_IN_LINK_SELECTOR = 'a[href*="accounts.google.com/ServiceLogin"]';
const ACCOUNT_AVATAR_SELECTOR = 'a[aria-label*="Google Account"], img[src*="googleusercontent.com"]';

/** 合法的 Gemini 对话 / 音轨 ID 格式，防止路径穿越或恶意 URL 拼接 */
const SAFE_GEMINI_TRACK_ID_RE = /^(gemini-)?[a-zA-Z0-9_-]{8,64}$/;
const MIN_MEDIA_BYTES = 4096;
const DEFAULT_GENERATE_TIMEOUT_MS = 180_000;
const POLL_STEP_MS = 2000;

interface CapturedAudioPayload {
  buffer: Buffer;
  mimeType: string;
  sourceUrl: string;
}

/**
 * 组合发往 Gemini Music 的最终文本提示词。
 * Gemini 网页端通过自然语言与“Create music”模式共同控制编曲、纯音乐和时长。
 */
export function buildGeminiMusicPrompt(request: GenerateMusicRequest): {
  prompt: string;
  instrumental: boolean;
} {
  const prepared = applyBgmPreset(request.prompt, request.bgmPreset, request.instrumental);
  const parts: string[] = [prepared.prompt];

  if (prepared.instrumental) {
    parts.push("instrumental only, no vocals");
  }
  if (request.durationSeconds && request.durationSeconds > 0) {
    parts.push(`target duration around ${request.durationSeconds} seconds`);
  }
  if (request.title && request.title.trim()) {
    parts.push(`title: "${request.title.trim()}"`);
  }

  return {
    prompt: parts.join(". "),
    instrumental: prepared.instrumental
  };
}

/**
 * 从 Gemini 对话页面 URL（例如 https://gemini.google.com/app/<id>）提取会话 ID。
 */
export function extractGeminiConversationId(pageUrl: string): string | null {
  try {
    const parsed = new URL(pageUrl);
    const match = parsed.pathname.match(/^\/app\/([a-zA-Z0-9_-]{8,64})/);
    if (!match || !match[1]) {
      return null;
    }
    return match[1];
  } catch {
    return null;
  }
}

/**
 * 从播放器文本（如 "0:00 / 0:32"）解析总时长（秒）。
 */
export function parsePlayerDurationSeconds(playerText: string): number | undefined {
  const match = playerText.match(/\/\s*(\d+):(\d{2})/);
  if (!match || !match[1] || !match[2]) {
    return undefined;
  }
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return undefined;
  }
  const totalSeconds = minutes * 60 + seconds;
  return totalSeconds > 0 ? totalSeconds : undefined;
}

/**
 * 判断网络响应是否为可保存的纯音频二进制流（排除 206 分片响应以免截断文件）。
 */
export function isAudioResponse(contentType: string | null | undefined, url: string): boolean {
  if (contentType && /^audio\//i.test(contentType)) {
    return true;
  }
  if (/\.(mp3|wav|m4a|ogg|aac)(\?|$)/i.test(url)) {
    return true;
  }
  return false;
}

function inferFormatFromMimeOrPath(mimeType: string, outputPath?: string, explicit?: AudioFormat): AudioFormat {
  if (explicit) {
    return explicit;
  }
  if (outputPath && outputPath.toLowerCase().endsWith(".wav")) {
    return "wav";
  }
  if (/wav/i.test(mimeType)) {
    return "wav";
  }
  return "mp3";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 读取页面上最新音轨播放器的时长文本（如 "0:00 / 0:32"）。
 */
async function readLatestPlayerDuration(page: Page): Promise<number | undefined> {
  const text = await page
    .evaluate(() => {
      const players = Array.from(document.querySelectorAll("video-player"));
      if (players.length === 0) {
        return "";
      }
      const last = players[players.length - 1];
      return (last?.textContent || "").trim();
    })
    .catch(() => "");

  return parsePlayerDurationSeconds(text);
}

/**
 * 通过页面“Download track”按钮下载纯 MP3 音频。
 * 实机核实：点击“Download track”后会弹出含“Audio only / MP3 track”与“Video / Audio with cover art”的菜单。
 */
async function downloadViaTrackButton(
  page: Page,
  targetPath: string,
  settleMs: number
): Promise<{ bytesWritten: number; mimeType: string } | null> {
  const downloadButtons = page.locator(DOWNLOAD_TRACK_BUTTON_SELECTOR);
  const count = await downloadButtons.count().catch(() => 0);
  if (count === 0) {
    return null;
  }

  const lastButton = downloadButtons.nth(count - 1);
  const visible = await lastButton.isVisible().catch(() => false);
  if (!visible) {
    return null;
  }

  // 同时监听直接下载事件：若点击一次就直接触发下载，无需再点子菜单
  let directDownloadPromise = page.waitForEvent("download", { timeout: 15_000 }).catch(() => null);
  await lastButton.click();
  await sleep(settleMs);

  // 检查是否弹出了包含“Audio only / MP3 track”的下载菜单
  const menuItems = page.locator(OVERLAY_MENU_ITEM_SELECTOR);
  const menuCount = await menuItems.count().catch(() => 0);
  let clickedAudioMenuItem = false;

  for (let i = 0; i < menuCount; i += 1) {
    const item = menuItems.nth(i);
    const labelText = (await item.textContent().catch(() => "")) ?? "";
    if (!/audio only|mp3|仅音频/i.test(labelText)) {
      continue;
    }

    directDownloadPromise = page.waitForEvent("download", { timeout: 30_000 }).catch(() => null);
    await item.click();
    clickedAudioMenuItem = true;
    break;
  }

  // 若菜单中未命中纯音频项，则关闭残留浮层
  if (menuCount > 0 && !clickedAudioMenuItem) {
    await page.keyboard.press("Escape").catch(() => {});
  }

  const download = await directDownloadPromise;
  if (!download) {
    return null;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await download.saveAs(tempPath);
    const stat = fs.statSync(tempPath);
    if (stat.size < MIN_MEDIA_BYTES) {
      fs.unlinkSync(tempPath);
      return null;
    }
    fs.renameSync(tempPath, targetPath);

    const suggested = download.suggestedFilename().toLowerCase();
    let mimeType = "audio/mpeg";
    if (suggested.endsWith(".wav")) {
      mimeType = "audio/wav";
    } else if (suggested.endsWith(".mp4")) {
      mimeType = "video/mp4";
    }

    return {
      bytesWritten: stat.size,
      mimeType
    };
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

/**
 * 兜底：从当前页面中最新出现的 <audio> 或 <video> 元素读取媒体二进制。
 */
async function readMediaFromPageElement(
  page: Page,
  knownSrcs: Set<string>
): Promise<CapturedAudioPayload | null> {
  const candidates = await page
    .evaluate(() => {
      const elements = Array.from(document.querySelectorAll("audio, video"));
      const urls: string[] = [];
      for (const el of elements) {
        const mediaEl = el as HTMLMediaElement;
        if (mediaEl.src) {
          urls.push(mediaEl.src);
          continue;
        }
        const source = el.querySelector("source");
        if (source && source.src) {
          urls.push(source.src);
        }
      }
      return urls;
    })
    .catch(() => [] as string[]);

  let targetSrc: string | null = null;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const src = candidates[i];
    if (!src) {
      continue;
    }
    if (!knownSrcs.has(src)) {
      targetSrc = src;
      break;
    }
  }

  if (!targetSrc) {
    return null;
  }

  if (targetSrc.startsWith("http://") || targetSrc.startsWith("https://")) {
    const res = await page.context().request.get(targetSrc, { timeout: 60_000 }).catch(() => null);
    if (!res || !res.ok()) {
      return null;
    }
    const buffer = await res.body();
    if (buffer.byteLength < MIN_MEDIA_BYTES) {
      return null;
    }
    const contentType = res.headers()["content-type"] ?? "audio/mpeg";
    return {
      buffer,
      mimeType: contentType.split(";")[0]?.trim() || "audio/mpeg",
      sourceUrl: targetSrc
    };
  }

  if (targetSrc.startsWith("blob:") || targetSrc.startsWith("data:")) {
    const extracted = await page
      .evaluate(async (mediaUrl: string) => {
        const response = await fetch(mediaUrl);
        if (!response.ok) {
          return null;
        }
        const blob = await response.blob();
        const arrayBuffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        let binary = "";
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          const slice = bytes.subarray(i, i + chunkSize);
          binary += String.fromCharCode(...slice);
        }
        return {
          base64: btoa(binary),
          mimeType: blob.type || "audio/mpeg"
        };
      }, targetSrc)
      .catch(() => null);

    if (!extracted || !extracted.base64) {
      return null;
    }

    const buffer = Buffer.from(extracted.base64, "base64");
    if (buffer.byteLength < MIN_MEDIA_BYTES) {
      return null;
    }
    return {
      buffer,
      mimeType: extracted.mimeType,
      sourceUrl: targetSrc
    };
  }

  return null;
}

const TOOLS_BUTTON_WAIT_MS = 8_000;
const TOOLS_MENU_WAIT_MS = 4_000;

/**
 * 等待“Upload & tools”按钮可见：Gemini 网页常在输入框挂载 1–2 秒后才异步渲染底部工具栏，
 * 直接 0ms 调用 isVisible() 会引发偶发假 DRIFT 或漏勾选 Create music。
 */
async function waitForToolsButtonVisible(page: Page, timeoutMs = TOOLS_BUTTON_WAIT_MS): Promise<boolean> {
  const toolsButton = page.locator(TOOLS_BUTTON_SELECTOR).first();
  if (typeof toolsButton.waitFor === "function") {
    await toolsButton.waitFor({ state: "visible", timeout: timeoutMs }).catch(() => {});
  }
  return toolsButton.isVisible().catch(() => false);
}

/**
 * 打开“Upload & tools”菜单并勾选“Create music”模式。
 */
async function selectCreateMusicTool(page: Page, settleMs: number): Promise<boolean> {
  const toolsVisible = await waitForToolsButtonVisible(page);
  if (!toolsVisible) {
    return false;
  }

  const toolsButton = page.locator(TOOLS_BUTTON_SELECTOR).first();
  await toolsButton.click();

  const menuItems = page.locator(CREATE_MUSIC_MENU_SELECTOR);
  if (typeof menuItems.first === "function" && typeof menuItems.first().waitFor === "function") {
    await menuItems.first().waitFor({ state: "visible", timeout: TOOLS_MENU_WAIT_MS }).catch(() => {});
  }
  await sleep(settleMs);

  const itemCount = await menuItems.count().catch(() => 0);
  for (let i = 0; i < itemCount; i += 1) {
    const item = menuItems.nth(i);
    const labelText = (await item.textContent().catch(() => "")) ?? "";
    if (!CREATE_MUSIC_LABEL_RE.test(labelText)) {
      continue;
    }

    const alreadyChecked = (await item.getAttribute("aria-checked").catch(() => null)) === "true";
    if (!alreadyChecked) {
      await item.click();
      await sleep(settleMs);
    }
    return true;
  }

  await page.keyboard.press("Escape").catch(() => {});
  return false;
}

/**
 * Gemini Music (https://gemini.google.com/music) 适配器。
 *
 * 实机核实链路：
 * - 访问 gemini.google.com/music 跳转至 gemini.google.com/app；
 * - 勾选“Upload & tools -> Create music”并提交提示词；
 * - 生成完成后页面渲染 <video-player> 与“Download track”按钮；
 * - 点击“Download track -> Audio only (MP3 track)”可直接下载纯 MP3 音轨。
 */
export class GeminiMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "gemini-music",
    name: "Gemini Music (Lyria 3.5)",
    baseUrl: GEMINI_MUSIC_BASE_URL,
    protocolReady: true,
    notes:
      "Verified Playwright UI flow on gemini.google.com/music (Create music tool -> Download track -> Audio only MP3)."
  };

  private readonly pollIntervalMs: number;

  constructor(options: { pollIntervalMs?: number } = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_STEP_MS;
  }

  async checkAuth(page: Page): Promise<AuthSessionStatus> {
    await page.goto(GEMINI_MUSIC_BASE_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
    const currentUrl = page.url();

    if (/accounts\.google\.com/i.test(currentUrl)) {
      return {
        provider: "gemini-music",
        authenticated: false,
        checkedUrl: currentUrl,
        detail: "Redirected to Google Sign-In; run `flowmusic auth login --provider gemini-music`."
      };
    }

    await page
      .waitForSelector(`${PROMPT_TEXTBOX_SELECTOR}, ${SIGN_IN_LINK_SELECTOR}`, { timeout: 15_000 })
      .catch(() => {});

    const authSignals = await page.evaluate(
      (selectors: { signIn: string; avatar: string; textbox: string }) => {
        return {
          hasSignInLink: Boolean(document.querySelector(selectors.signIn)),
          hasAccountAvatar: Boolean(document.querySelector(selectors.avatar)),
          hasPromptTextbox: Boolean(document.querySelector(selectors.textbox))
        };
      },
      {
        signIn: SIGN_IN_LINK_SELECTOR,
        avatar: ACCOUNT_AVATAR_SELECTOR,
        textbox: PROMPT_TEXTBOX_SELECTOR
      }
    );

    if (authSignals.hasSignInLink || !authSignals.hasAccountAvatar) {
      return {
        provider: "gemini-music",
        authenticated: false,
        checkedUrl: page.url(),
        detail: "Google Account session not detected on Gemini; run `flowmusic auth login --provider gemini-music`."
      };
    }

    return {
      provider: "gemini-music",
      authenticated: true,
      checkedUrl: page.url(),
      detail: authSignals.hasPromptTextbox
        ? "Verified active Google Gemini session with prompt editor ready."
        : "Verified Google Account avatar on Gemini (prompt editor still loading)."
    };
  }

  /**
   * 零积分金丝雀：只打开“Upload & tools”菜单确认 Create music 选项存在，不勾选、不提交提示词。
   * 下载按钮只在已有生成结果的对话中出现，因此不在此检查。
   */
  async healthCheck(page: Page): Promise<ProviderHealthReport> {
    const auth = await this.checkAuth(page);
    const checks: ProviderHealthCheck[] = [{ name: "auth.session", ok: auth.authenticated, detail: auth.detail }];
    if (!auth.authenticated) {
      return { provider: "gemini-music", status: "AUTH_REQUIRED", checks };
    }

    const textboxVisible = await page
      .locator(PROMPT_TEXTBOX_SELECTOR)
      .first()
      .isVisible()
      .catch(() => false);
    checks.push({
      name: "dom.promptTextbox",
      ok: textboxVisible,
      detail: textboxVisible ? "Prompt textbox is visible." : `No visible element for ${PROMPT_TEXTBOX_SELECTOR}.`
    });

    const toolsButton = page.locator(TOOLS_BUTTON_SELECTOR).first();
    const toolsVisible = await waitForToolsButtonVisible(page);
    checks.push({
      name: "dom.toolsButton",
      ok: toolsVisible,
      detail: toolsVisible ? "Upload & tools button is visible." : `No visible element for ${TOOLS_BUTTON_SELECTOR}.`
    });

    let createMusicFound = false;
    if (toolsVisible) {
      const settleMs = Math.min(this.pollIntervalMs, 600);
      await toolsButton.click();

      const menuItems = page.locator(CREATE_MUSIC_MENU_SELECTOR);
      if (typeof menuItems.first === "function" && typeof menuItems.first().waitFor === "function") {
        await menuItems.first().waitFor({ state: "visible", timeout: TOOLS_MENU_WAIT_MS }).catch(() => {});
      }
      await sleep(settleMs);

      const itemCount = await menuItems.count().catch(() => 0);
      for (let i = 0; i < itemCount; i += 1) {
        const labelText = (await menuItems.nth(i).textContent().catch(() => "")) ?? "";
        if (CREATE_MUSIC_LABEL_RE.test(labelText)) {
          createMusicFound = true;
          break;
        }
      }
      await page.keyboard.press("Escape").catch(() => {});
    }
    checks.push({
      name: "dom.createMusicMenuItem",
      ok: createMusicFound,
      detail: createMusicFound ? "Create music menu item found." : "Create music menu item not found in tools menu."
    });

    const allOk = checks.every((check) => check.ok);
    return { provider: "gemini-music", status: allOk ? "PASS" : "DRIFT", checks };
  }

  async generate(page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
    if (request.outputPath) {
      validateAudioOutputPath(request.outputPath);
    }

    const authStatus = await this.checkAuth(page);
    if (!authStatus.authenticated) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: authStatus.detail,
        charged: "no",
        next_action: "Run `flowmusic auth login --provider gemini-music` before generating music."
      });
    }

    const textbox = page.locator(PROMPT_TEXTBOX_SELECTOR).first();
    const textboxVisible = await textbox.isVisible().catch(() => false);
    if (!textboxVisible) {
      throw new FlowMusicError({
        code: "SITE_DRIFT",
        message: "Could not locate Gemini prompt textbox on the page.",
        charged: "no",
        next_action:
          "Run `flowmusic doctor --deep` to check whether the Gemini page layout changed; if auth is fine, upgrade flowmusic-mcp or open an issue."
      });
    }

    // 记录提交前已存在的下载按钮数量与媒体地址，避免误识别历史对话产物
    const initialDownloadButtonCount = await page
      .locator(DOWNLOAD_TRACK_BUTTON_SELECTOR)
      .count()
      .catch(() => 0);
    const existingMediaSrcs = new Set<string>(
      await page
        .evaluate(() =>
          Array.from(document.querySelectorAll("audio, video"))
            .map((el) => (el as HTMLMediaElement).src)
            .filter(Boolean)
        )
        .catch(() => [] as string[])
    );

    let interceptedAudio: CapturedAudioPayload | null = null;
    const onResponse = (response: Response) => {
      if (interceptedAudio) {
        return;
      }
      if (response.status() !== 200) {
        return;
      }
      const headers = response.headers();
      const contentType = headers["content-type"] ?? null;
      const url = response.url();
      if (!isAudioResponse(contentType, url)) {
        return;
      }

      void response
        .body()
        .then((buffer) => {
          if (interceptedAudio || buffer.byteLength < MIN_MEDIA_BYTES) {
            return;
          }
          interceptedAudio = {
            buffer,
            mimeType: contentType ? contentType.split(";")[0]?.trim() || "audio/mpeg" : "audio/mpeg",
            sourceUrl: url
          };
        })
        .catch(() => {});
    };

    if (typeof page.on === "function") {
      page.on("response", onResponse);
    }

    let submitted = false;
    const settleMs = Math.min(this.pollIntervalMs, 600);

    try {
      const musicToolSelected = await selectCreateMusicTool(page, settleMs);
      if (!musicToolSelected) {
        throw new FlowMusicError({
          code: "SITE_DRIFT",
          message: 'Failed to enable "Create music" in Gemini "Upload & tools" menu before submitting prompt.',
          charged: "no",
          next_action:
            "Run `flowmusic doctor --deep --provider gemini-music` to verify Gemini UI anchors, then retry."
        });
      }

      const prepared = buildGeminiMusicPrompt(request);
      await textbox.click();
      await textbox.fill(prepared.prompt);

      const sendButton = page.locator(SEND_BUTTON_SELECTOR).first();
      const sendVisible = await sendButton.isVisible().catch(() => false);
      if (sendVisible) {
        await sendButton.click();
      } else {
        await page.keyboard.press("Enter");
      }
      submitted = true;

      // 等待新音轨的“Download track”按钮出现，或截获纯音频响应
      const deadline = Date.now() + (request.pollTimeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS);
      let trackReadyOnPage = false;

      while (Date.now() < deadline) {
        if (interceptedAudio) {
          trackReadyOnPage = true;
          break;
        }

        const currentDownloadButtons = await page
          .locator(DOWNLOAD_TRACK_BUTTON_SELECTOR)
          .count()
          .catch(() => 0);
        if (currentDownloadButtons > initialDownloadButtonCount) {
          trackReadyOnPage = true;
          break;
        }

        await sleep(this.pollIntervalMs);
      }

      const conversationId = extractGeminiConversationId(page.url());
      const trackId = conversationId
        ? `gemini-${conversationId}`
        : `gemini-${crypto.randomUUID().slice(0, 12)}`;
      const title = request.title?.trim() || "Gemini Music Track";

      if (!trackReadyOnPage) {
        let nextAction = "Check your Gemini history in browser before manually retrying to avoid duplicate usage.";
        if (conversationId) {
          nextAction = `Open https://gemini.google.com/app/${conversationId} or run \`flowmusic download --provider gemini-music --track-id ${trackId} --out ./track.mp3\` once ready.`;
        }
        throw new FlowMusicError({
          code: "TASK_FAILED",
          message: `Timed out waiting for Gemini Music track card (conversationId=${conversationId ?? "unknown"}).`,
          charged: "maybe",
          next_action: nextAction,
          details: conversationId ? { trackId, conversationId } : { trackId }
        });
      }

      const durationSeconds = await readLatestPlayerDuration(page);
      const format = inferFormatFromMimeOrPath("audio/mpeg", request.outputPath, request.format);
      const targetPath = resolveUniqueAudioOutputPath({
        outputPath: request.outputPath,
        outputDir: request.outputDir,
        title,
        trackId,
        format
      });

      const track: GeneratedTrack = {
        trackId,
        provider: "gemini-music",
        title,
        durationSeconds,
        conversationId: conversationId ?? undefined,
        instrumental: prepared.instrumental
      };

      let gflowAudio;
      if (targetPath) {
        // 优先走官方“Download track -> Audio only (MP3 track)”按钮以获取纯净 MP3
        const downloadedViaBtn = await downloadViaTrackButton(page, targetPath, settleMs);
        if (downloadedViaBtn) {
          track.localPath = targetPath;
          track.mimeType = downloadedViaBtn.mimeType;
        } else if (interceptedAudio) {
          const audioData: CapturedAudioPayload = interceptedAudio;
          writeAudioFileAtomic(targetPath, audioData.buffer);
          track.localPath = targetPath;
          track.mimeType = audioData.mimeType;
        } else {
          const fromMediaEl = await readMediaFromPageElement(page, existingMediaSrcs);
          if (!fromMediaEl) {
            throw new FlowMusicError({
              code: "TASK_FAILED",
              message: `Gemini created track ${trackId}, but automatic local download failed.`,
              charged: "yes",
              next_action: `Run \`flowmusic download --provider gemini-music --track-id ${trackId} --out "${targetPath}"\` to retry downloading without regenerating.`,
              details: conversationId ? { trackId, conversationId } : { trackId }
            });
          }
          writeAudioFileAtomic(targetPath, fromMediaEl.buffer);
          track.localPath = targetPath;
          track.mimeType = fromMediaEl.mimeType;
        }

        gflowAudio = buildGflowAudioHandoff({
          audioPath: targetPath,
          trackId,
          title,
          format,
          mimeType: track.mimeType,
          durationSeconds,
          instrumental: prepared.instrumental,
          provider: "gemini-music"
        });
      }

      return {
        provider: "gemini-music",
        tracks: [track],
        ...(gflowAudio ? { gflowAudio } : {})
      };
    } catch (err) {
      if (err instanceof FlowMusicError) {
        throw err;
      }
      let failureNextAction = "Run `flowmusic doctor` and retry.";
      if (submitted) {
        failureNextAction = "Check your Gemini history in browser before retrying manually.";
      }
      throw toFlowMusicError(err, {
        code: "TASK_FAILED",
        charged: submitted ? "maybe" : "no",
        next_action: failureNextAction
      });
    } finally {
      if (typeof page.off === "function") {
        page.off("response", onResponse);
      }
    }
  }

  async download(page: Page, request: DownloadTrackRequest): Promise<DownloadTrackResult> {
    if (!SAFE_GEMINI_TRACK_ID_RE.test(request.trackId)) {
      throw new FlowMusicError({
        code: "INVALID_CONFIG",
        message: `Invalid Gemini Music track/conversation ID: "${request.trackId}".`,
        charged: "no",
        next_action: "Pass a valid Gemini trackId (e.g. gemini-<conversationId>)."
      });
    }

    const resolvedOutput = validateAudioOutputPath(request.outputPath);
    const conversationId = request.trackId.replace(/^gemini-/, "");
    const targetUrl = `${GEMINI_APP_BASE_URL}/${encodeURIComponent(conversationId)}`;

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    if (/accounts\.google\.com/i.test(page.url())) {
      throw new FlowMusicError({
        code: "AUTH_REQUIRED",
        message: "Redirected to Google Sign-In while opening Gemini conversation.",
        charged: "no",
        next_action: "Run `flowmusic auth login --provider gemini-music` and retry."
      });
    }

    await page
      .waitForSelector(`${DOWNLOAD_TRACK_BUTTON_SELECTOR}, audio, video`, { timeout: 25_000 })
      .catch(() => {});

    const format = inferFormatFromMimeOrPath("audio/mpeg", resolvedOutput, request.format);
    const durationSeconds = await readLatestPlayerDuration(page);
    const settleMs = Math.min(this.pollIntervalMs, 600);

    // 优先通过“Download track -> Audio only (MP3 track)”下载纯音频
    const downloadedViaBtn = await downloadViaTrackButton(page, resolvedOutput, settleMs);
    if (downloadedViaBtn) {
      return {
        provider: "gemini-music",
        trackId: request.trackId,
        outputPath: resolvedOutput,
        bytesWritten: downloadedViaBtn.bytesWritten,
        mimeType: downloadedViaBtn.mimeType,
        gflowAudio: buildGflowAudioHandoff({
          audioPath: resolvedOutput,
          trackId: request.trackId,
          format,
          mimeType: downloadedViaBtn.mimeType,
          durationSeconds,
          provider: "gemini-music"
        })
      };
    }

    // 兜底：读取页面 <audio>/<video> 元素媒体源
    const fromElement = await readMediaFromPageElement(page, new Set<string>());
    if (fromElement) {
      writeAudioFileAtomic(resolvedOutput, fromElement.buffer);
      return {
        provider: "gemini-music",
        trackId: request.trackId,
        outputPath: resolvedOutput,
        bytesWritten: fromElement.buffer.byteLength,
        mimeType: fromElement.mimeType,
        gflowAudio: buildGflowAudioHandoff({
          audioPath: resolvedOutput,
          trackId: request.trackId,
          format,
          mimeType: fromElement.mimeType,
          durationSeconds,
          provider: "gemini-music"
        })
      };
    }

    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `No downloadable track button or media element found in Gemini conversation ${conversationId}.`,
      charged: "no",
      next_action: `Verify ${targetUrl} contains a generated music track in your browser.`
    });
  }
}
