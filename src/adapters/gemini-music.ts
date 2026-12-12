import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page, Response } from "playwright-core";
import { FlowMusicError } from "../core/errors.js";
import {
  applyBgmPreset,
  buildGflowAudioHandoff,
  resolveUniqueAudioOutputPath
} from "../core/media.js";
import type {
  AudioFormat,
  AuthSessionStatus,
  DownloadTrackRequest,
  DownloadTrackResult,
  GeneratedTrack,
  GenerateMusicRequest,
  GenerateMusicResult,
  ProviderDescriptor
} from "../core/types.js";
import type { MusicProviderAdapter } from "./base.js";

export const GEMINI_MUSIC_BASE_URL = "https://gemini.google.com/music";
export const GEMINI_APP_BASE_URL = "https://gemini.google.com/app";

/** 经实机 DOM 核实的 Gemini Web 关键选择器 */
const PROMPT_TEXTBOX_SELECTOR = 'div[role="textbox"][contenteditable="true"]';
const TOOLS_BUTTON_SELECTOR = 'button[aria-label="Upload & tools"]';
const CREATE_MUSIC_MENU_SELECTOR = '[role="menuitemcheckbox"]';
const SEND_BUTTON_SELECTOR = 'button[aria-label*="Send" i], button[aria-label*="发送"]';
const DOWNLOAD_BUTTON_SELECTOR = 'button[aria-label*="Download" i], a[download], button[aria-label*="下载"]';
const SIGN_IN_LINK_SELECTOR = 'a[href*="accounts.google.com/ServiceLogin"]';
const ACCOUNT_AVATAR_SELECTOR = 'a[aria-label*="Google Account"], img[src*="googleusercontent.com"]';

/** 合法的 Gemini 对话 / 音轨 ID 格式，防止路径穿越或恶意 URL 拼接 */
const SAFE_GEMINI_TRACK_ID_RE = /^(gemini-)?[a-zA-Z0-9_-]{8,64}$/;
const MIN_AUDIO_BYTES = 4096;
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
 * 根据响应的 Content-Type 判断是否为可保存的音频二进制流。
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
 * 尝试从当前页面中最新出现的 <audio> 元素提取音频二进制数据。
 * 支持普通 HTTPS 媒体地址（经浏览器上下文请求）和页面内 blob:/data: 地址。
 */
async function readAudioFromPageElement(
  page: Page,
  knownSrcs: Set<string>
): Promise<CapturedAudioPayload | null> {
  const candidates = await page
    .evaluate(() => {
      const elements = Array.from(document.querySelectorAll("audio"));
      const urls: string[] = [];
      for (const el of elements) {
        if (el.src) {
          urls.push(el.src);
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
    if (buffer.byteLength < MIN_AUDIO_BYTES) {
      return null;
    }
    const contentType = res.headers()["content-type"] ?? "audio/mpeg";
    return {
      buffer,
      mimeType: contentType.split(";")[0]?.trim() || "audio/mpeg",
      sourceUrl: targetSrc
    };
  }

  // 页面内生成的 blob: 或 data: 音频只能在浏览器上下文中通过 fetch 读取
  if (targetSrc.startsWith("blob:") || targetSrc.startsWith("data:")) {
    const extracted = await page
      .evaluate(async (audioUrl: string) => {
        const response = await fetch(audioUrl);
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
    if (buffer.byteLength < MIN_AUDIO_BYTES) {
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

/**
 * 尝试点击页面上的音频下载按钮，借由 Playwright 下载事件将文件保存到本地路径。
 */
async function tryDownloadViaPageButton(page: Page, targetPath: string): Promise<number | null> {
  const downloadButtons = page.locator(DOWNLOAD_BUTTON_SELECTOR);
  const count = await downloadButtons.count().catch(() => 0);
  if (count === 0) {
    return null;
  }

  const lastButton = downloadButtons.nth(count - 1);
  const visible = await lastButton.isVisible().catch(() => false);
  if (!visible) {
    return null;
  }

  try {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 20_000 }),
      lastButton.click()
    ]);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    await download.saveAs(targetPath);
    const stat = fs.statSync(targetPath);
    return stat.size;
  } catch {
    return null;
  }
}

/**
 * 打开“Upload & tools”菜单并勾选“Create music”模式。
 * 若菜单项不可见则回退到直接提交带音乐生成意图的提示词（Gemini 客户端内置 media_intent 分类器）。
 */
async function selectCreateMusicTool(page: Page, settleMs: number): Promise<boolean> {
  const toolsButton = page.locator(TOOLS_BUTTON_SELECTOR).first();
  const toolsVisible = await toolsButton.isVisible().catch(() => false);
  if (!toolsVisible) {
    return false;
  }

  await toolsButton.click();
  await sleep(settleMs);

  const menuItems = page.locator(CREATE_MUSIC_MENU_SELECTOR);
  const itemCount = await menuItems.count().catch(() => 0);
  for (let i = 0; i < itemCount; i += 1) {
    const item = menuItems.nth(i);
    const labelText = (await item.textContent().catch(() => "")) ?? "";
    if (!/create music|创作音乐|音乐/i.test(labelText)) {
      continue;
    }

    const alreadyChecked = (await item.getAttribute("aria-checked").catch(() => null)) === "true";
    if (!alreadyChecked) {
      await item.click();
      await sleep(settleMs);
    }
    return true;
  }

  // 若未找到音乐菜单项，按 Escape 关闭浮层以免遮挡输入框
  await page.keyboard.press("Escape").catch(() => {});
  return false;
}

/**
 * Gemini Music (https://gemini.google.com/music) 适配器。
 *
 * 设计说明：
 * Google BardChatUi 的 batchexecute RPC 编号和嵌套报文随前端发版频繁变化，
 * 因此采用“Playwright 页面真实交互 + 音频网络流 / DOM 产物混合拦截”策略：
 * - 认证检查：校验账号头像、输入框与登录重定向；
 * - 音乐生成：勾选“Create music”工具并提交提示词，监听 audio/* 响应或 <audio> 产物并落盘；
 * - 历史下载：打开对应对话页面，复用下载按钮或 <audio> 元素保存音频（零新增扣费）。
 */
export class GeminiMusicAdapter implements MusicProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "gemini-music",
    name: "Gemini Music (Lyria 3.5)",
    baseUrl: GEMINI_MUSIC_BASE_URL,
    protocolReady: true,
    notes:
      "Hybrid Playwright UI + audio stream/DOM capture wired on gemini.google.com/music (redirects to /app with Create music tool)."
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

    // 等待输入框或登录按钮渲染，避免首屏尚未完成水合就误判
    await page.waitForSelector(`${PROMPT_TEXTBOX_SELECTOR}, ${SIGN_IN_LINK_SELECTOR}`, {
      timeout: 15_000
    }).catch(() => {});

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

  async generate(page: Page, request: GenerateMusicRequest): Promise<GenerateMusicResult> {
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
        code: "TASK_FAILED",
        message: "Could not locate Gemini prompt textbox on the page.",
        charged: "no",
        next_action: "Run `flowmusic auth login --provider gemini-music` to inspect the page interactively."
      });
    }

    // 记录提交前已存在的 <audio> 地址，防止误把历史音频当成本次生成结果
    const existingAudioSrcs = new Set<string>(
      await page
        .evaluate(() =>
          Array.from(document.querySelectorAll("audio"))
            .map((el) => el.src)
            .filter(Boolean)
        )
        .catch(() => [] as string[])
    );

    let interceptedAudio: CapturedAudioPayload | null = null;
    const onResponse = (response: Response) => {
      if (interceptedAudio) {
        return;
      }
      const headers = response.headers();
      const contentType = headers["content-type"] ?? null;
      const url = response.url();
      if (!response.ok() || !isAudioResponse(contentType, url)) {
        return;
      }

      void response
        .body()
        .then((buffer) => {
          if (interceptedAudio || buffer.byteLength < MIN_AUDIO_BYTES) {
            return;
          }
          interceptedAudio = {
            buffer,
            mimeType: contentType ? contentType.split(";")[0]?.trim() || "audio/mpeg" : "audio/mpeg",
            sourceUrl: url
          };
        })
        .catch(() => {
          // 响应体不可读时由 DOM <audio> 兜底，此处忽略即可
        });
    };

    if (typeof page.on === "function") {
      page.on("response", onResponse);
    }

    let submitted = false;
    try {
      await selectCreateMusicTool(page, Math.min(this.pollIntervalMs, 600));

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

      const deadline = Date.now() + (request.pollTimeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS);
      let captured: CapturedAudioPayload | null = null;

      while (Date.now() < deadline) {
        if (interceptedAudio) {
          captured = interceptedAudio;
          break;
        }

        const fromDom = await readAudioFromPageElement(page, existingAudioSrcs);
        if (fromDom) {
          captured = fromDom;
          break;
        }

        await sleep(this.pollIntervalMs);
      }

      const conversationId = extractGeminiConversationId(page.url());
      const trackId = conversationId
        ? `gemini-${conversationId}`
        : `gemini-${crypto.randomUUID().slice(0, 12)}`;
      const title = request.title?.trim() || "Gemini Music Track";

      if (!captured) {
        // 若未截获音频字节，但指定了落盘路径，最后尝试一次页面下载按钮
        const fallbackFormat = request.format ?? "mp3";
        const fallbackPath = resolveUniqueAudioOutputPath({
          outputPath: request.outputPath,
          outputDir: request.outputDir,
          title,
          trackId,
          format: fallbackFormat
        });

        if (fallbackPath) {
          const savedBytes = await tryDownloadViaPageButton(page, fallbackPath);
          if (savedBytes && savedBytes >= MIN_AUDIO_BYTES) {
            const mimeType = fallbackFormat === "wav" ? "audio/wav" : "audio/mpeg";
            const track: GeneratedTrack = {
              trackId,
              provider: "gemini-music",
              title,
              mimeType,
              localPath: fallbackPath,
              conversationId: conversationId ?? undefined,
              instrumental: prepared.instrumental
            };
            return {
              provider: "gemini-music",
              tracks: [track],
              gflowAudio: buildGflowAudioHandoff({
                audioPath: fallbackPath,
                trackId,
                title,
                format: fallbackFormat,
                mimeType,
                instrumental: prepared.instrumental,
                provider: "gemini-music"
              })
            };
          }
        }

        throw new FlowMusicError({
          code: "TASK_FAILED",
          message: `Timed out waiting for Gemini Music audio output (conversationId=${conversationId ?? "unknown"}).`,
          charged: "maybe",
          next_action: conversationId
            ? `Open https://gemini.google.com/app/${conversationId} or run \`flowmusic download --provider gemini-music --track-id ${trackId} --out ./track.mp3\` once ready.`
            : "Check your Gemini history in browser before manually retrying to avoid duplicate usage."
        });
      }

      const format = inferFormatFromMimeOrPath(captured.mimeType, request.outputPath, request.format);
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
        mimeType: captured.mimeType,
        conversationId: conversationId ?? undefined,
        instrumental: prepared.instrumental
      };

      let gflowAudio;
      if (targetPath) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, captured.buffer);
        track.localPath = targetPath;
        gflowAudio = buildGflowAudioHandoff({
          audioPath: targetPath,
          trackId,
          title,
          format,
          mimeType: captured.mimeType,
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
      throw new FlowMusicError({
        code: "TASK_FAILED",
        message: err instanceof Error ? err.message : String(err),
        charged: submitted ? "maybe" : "no",
        next_action: submitted
          ? "Check your Gemini history in browser before retrying manually."
          : "Run `flowmusic doctor` and retry.",
        cause: err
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
      .waitForSelector(`audio, ${DOWNLOAD_BUTTON_SELECTOR}`, { timeout: 20_000 })
      .catch(() => {});

    const resolvedOutput = path.resolve(request.outputPath);
    const format = inferFormatFromMimeOrPath("audio/mpeg", resolvedOutput, request.format);

    // 优先通过页面 <audio> 元素直接提取二进制，其次尝试点击页面下载按钮
    const fromElement = await readAudioFromPageElement(page, new Set<string>());
    if (fromElement) {
      fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
      fs.writeFileSync(resolvedOutput, fromElement.buffer);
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
          provider: "gemini-music"
        })
      };
    }

    const downloadedBytes = await tryDownloadViaPageButton(page, resolvedOutput);
    if (downloadedBytes && downloadedBytes >= MIN_AUDIO_BYTES) {
      const mimeType = format === "wav" ? "audio/wav" : "audio/mpeg";
      return {
        provider: "gemini-music",
        trackId: request.trackId,
        outputPath: resolvedOutput,
        bytesWritten: downloadedBytes,
        mimeType,
        gflowAudio: buildGflowAudioHandoff({
          audioPath: resolvedOutput,
          trackId: request.trackId,
          format,
          mimeType,
          provider: "gemini-music"
        })
      };
    }

    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `No downloadable audio element found in Gemini conversation ${conversationId}.`,
      charged: "no",
      next_action: `Verify ${targetUrl} contains a generated music track in your browser.`
    });
  }
}
