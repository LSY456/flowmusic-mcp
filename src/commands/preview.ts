import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PACKAGE_VERSION, resolveRuntimeConfig } from "../config/env.js";
import { FlowMusicError } from "../core/errors.js";
import {
  readLibraryTracks,
  searchLibraryTracks,
  updateLibraryTrackTags
} from "../core/library.js";
import type { BgmPresetId, ProviderId } from "../core/types.js";

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac"
};

export interface PreviewServerOptions {
  libraryPath: string;
  host?: string;
  port?: number;
}

export interface RunningPreviewServer {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function buildPreviewHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>flowmusic-mcp · Local BGM Library Preview</title>
<style>
  :root { color-scheme: dark; --bg: #0f1117; --card: #171a23; --border: #272c3a; --text: #e6e9f2; --muted: #939bb0; --accent: #7c8cff; --ok: #3dd68c; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); }
  header { padding: 20px 24px; border-bottom: 1px solid var(--border); display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
  header h1 { margin: 0; font-size: 18px; letter-spacing: 0.2px; }
  header .meta { font-size: 12px; color: var(--muted); }
  .toolbar { padding: 16px 24px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; border-bottom: 1px solid var(--border); background: #12151e; }
  input[type="search"], select { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; font-size: 14px; }
  input[type="search"] { flex: 1; min-width: 220px; }
  label.check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); cursor: pointer; }
  main { padding: 20px 24px; max-width: 1120px; margin: 0 auto; display: grid; gap: 12px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; display: grid; gap: 10px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .title { font-weight: 600; font-size: 15px; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
  .badge.ok { border-color: rgba(61,214,140,.4); color: var(--ok); }
  .tags { display: flex; flex-wrap: wrap; gap: 6px; }
  .tag { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: rgba(124,140,255,.12); color: #b9c2ff; }
  .prompt { font-size: 12px; color: var(--muted); line-height: 1.45; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button { background: #222736; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 12px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.fav.on { background: rgba(255, 200, 70, 0.16); border-color: #f5c451; color: #f5c451; }
  audio { width: 100%; height: 34px; }
  .empty { text-align: center; color: var(--muted); padding: 48px 16px; border: 1px dashed var(--border); border-radius: 12px; }
</style>
</head>
<body>
  <header>
    <h1>flowmusic-mcp · Local BGM Library</h1>
    <div class="meta" id="summary">Loading...</div>
  </header>
  <section class="toolbar">
    <input id="q" type="search" placeholder="Search mood / style / instrument (中文或英文，如 治愈 钢琴 / epic strings)..." />
    <select id="provider">
      <option value="">All providers</option>
      <option value="flowmusic">flowmusic</option>
      <option value="gemini-music">gemini-music</option>
      <option value="gemini-api">gemini-api</option>
    </select>
    <label class="check"><input id="localOnly" type="checkbox" /> Local file exists</label>
    <label class="check"><input id="favOnly" type="checkbox" /> Favorites</label>
  </section>
  <main id="list"></main>
<script>
const listEl = document.getElementById("list");
const summaryEl = document.getElementById("summary");
const qEl = document.getElementById("q");
const providerEl = document.getElementById("provider");
const localOnlyEl = document.getElementById("localOnly");
const favOnlyEl = document.getElementById("favOnly");

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}

async function load() {
  const params = new URLSearchParams();
  if (qEl.value.trim()) params.set("q", qEl.value.trim());
  if (providerEl.value) params.set("provider", providerEl.value);
  if (localOnlyEl.checked) params.set("localOnly", "1");
  if (favOnlyEl.checked) params.set("favoriteOnly", "1");
  params.set("limit", "50");

  const res = await fetch("/api/library?" + params.toString());
  const data = await res.json();
  summaryEl.textContent = "Indexed: " + data.totalIndexed + " · Showing: " + data.count + " · v" + data.version;

  if (!data.tracks || data.tracks.length === 0) {
    listEl.innerHTML = '<div class="empty">No matching tracks. Run <code>flowmusic library sync</code> or generate a track first.</div>';
    return;
  }

  listEl.innerHTML = data.tracks.map((t) => {
    const dur = t.durationSeconds ? t.durationSeconds + "s" : "unknown";
    const audioHtml = t.fileExists
      ? '<audio controls preload="none" src="/api/audio/' + encodeURIComponent(t.provider) + "/" + encodeURIComponent(t.trackId) + '"></audio>'
      : '<div class="prompt">Local file missing — re-download free via <code>flowmusic download --provider ' + esc(t.provider) + " --track-id " + esc(t.trackId) + " --out ./track.mp3</code></div>";
    const tagsHtml = (t.tags || []).map((tag) => '<span class="tag">' + esc(tag) + "</span>").join("");
    const copyBtn = t.localPath ? '<button data-copy="' + esc(t.localPath) + '">Copy path</button>' : "";
    return '<article class="card">' +
      '<div class="row"><div class="title">' + esc(t.title) + '</div><div class="actions">' +
      '<span class="badge">' + esc(t.provider) + "</span>" +
      '<span class="badge">' + esc(dur) + "</span>" +
      '<span class="badge">used ' + esc(t.usedCount || 0) + "x</span>" +
      (t.fileExists ? '<span class="badge ok">local ready</span>' : "") +
      '<button class="fav ' + (t.favorite ? "on" : "") + '" data-fav="' + esc(t.trackId) + '" data-provider="' + esc(t.provider) + '" data-next="' + (!t.favorite) + '">' + (t.favorite ? "★ Favorited" : "☆ Favorite") + "</button>" +
      copyBtn +
      "</div></div>" +
      (t.prompt ? '<div class="prompt">' + esc(t.prompt) + "</div>" : "") +
      (tagsHtml ? '<div class="tags">' + tagsHtml + "</div>" : "") +
      audioHtml +
      "</article>";
  }).join("");
}

listEl.addEventListener("click", async (e) => {
  const target = e.target;
  if (!(target instanceof HTMLButtonElement)) return;
  if (target.dataset.copy) {
    await navigator.clipboard.writeText(target.dataset.copy);
    target.textContent = "Copied!";
    setTimeout(() => { target.textContent = "Copy path"; }, 1200);
    return;
  }
  if (target.dataset.fav) {
    await fetch("/api/library/" + encodeURIComponent(target.dataset.fav) + "/favorite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: target.dataset.provider, favorite: target.dataset.next === "true" })
    });
    await load();
  }
});

let timer;
qEl.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 180); });
providerEl.addEventListener("change", load);
localOnlyEl.addEventListener("change", load);
favOnlyEl.addEventListener("change", load);
load();
</script>
</body>
</html>`;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 64 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function streamAudioFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string
): void {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = AUDIO_MIME_BY_EXT[ext];
  if (!mimeType || !fs.existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Audio file not found." }));
    return;
  }

  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < stat.size) {
        res.writeHead(206, {
          "Content-Type": mimeType,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Length": String(end - start + 1)
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }

  res.writeHead(200, {
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Content-Length": String(stat.size)
  });
  fs.createReadStream(filePath).pipe(res);
}

/**
 * 启动零依赖本地 BGM 资产库网页预览服务（默认仅监听 127.0.0.1，仅流式访问已入库白名单音频）。
 */
export async function startPreviewServer(
  options: PreviewServerOptions
): Promise<RunningPreviewServer> {
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 3848;

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Invalid preview port (${String(port)}); expected 0..65535.`,
      charged: "no",
      next_action: "Pass --port with a valid TCP port (for example --port 3848)."
    });
  }

  const html = buildPreviewHtml();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/api/library") {
      const providerParam = reqUrl.searchParams.get("provider");
      const presetParam = reqUrl.searchParams.get("preset");
      const limitParam = Number(reqUrl.searchParams.get("limit") ?? "30");
      const result = searchLibraryTracks(options.libraryPath, {
        query: reqUrl.searchParams.get("q") ?? undefined,
        provider:
          providerParam === "flowmusic" ||
          providerParam === "gemini-music" ||
          providerParam === "gemini-api"
            ? (providerParam as ProviderId)
            : undefined,
        bgmPreset:
          presetParam === "vlog" ||
          presetParam === "cinematic" ||
          presetParam === "upbeat" ||
          presetParam === "ambient"
            ? (presetParam as BgmPresetId)
            : undefined,
        localOnly: reqUrl.searchParams.get("localOnly") === "1",
        favoriteOnly: reqUrl.searchParams.get("favoriteOnly") === "1",
        limit: Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30
      });

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          version: PACKAGE_VERSION,
          totalIndexed: result.totalIndexed,
          count: result.tracks.length,
          tracks: result.tracks
        })
      );
      return;
    }

    // 仅允许通过 (provider, trackId) 播放 library.json 中已登记的音频文件，杜绝任意文件读取
    const audioMatch = /^\/api\/audio\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && audioMatch) {
      const provider = decodeURIComponent(audioMatch[1]!);
      const trackId = decodeURIComponent(audioMatch[2]!);
      const tracks = readLibraryTracks(options.libraryPath);
      const found = tracks.find((t) => t.provider === provider && t.trackId === trackId);
      if (!found?.localPath) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Indexed track audio not found." }));
        return;
      }
      streamAudioFile(req, res, found.localPath);
      return;
    }

    const favMatch = /^\/api\/library\/([^/]+)\/favorite$/.exec(pathname);
    if (req.method === "POST" && favMatch) {
      try {
        const trackId = decodeURIComponent(favMatch[1]!);
        const body = await readJsonBody(req);
        const provider =
          body.provider === "flowmusic" ||
          body.provider === "gemini-music" ||
          body.provider === "gemini-api"
            ? body.provider
            : undefined;
        const favorite = typeof body.favorite === "boolean" ? body.favorite : true;
        const updated = updateLibraryTrackTags(options.libraryPath, {
          trackId,
          provider,
          favorite
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, track: updated }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const hostDisplay = host.includes(":") ? `[${host}]` : host;
  const url = `http://${hostDisplay}:${boundPort}`;

  const close = async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { host, port: boundPort, url, close };
}

export async function runPreviewCommand(options: { host?: string; port?: number } = {}): Promise<void> {
  const config = resolveRuntimeConfig();
  const running = await startPreviewServer({
    libraryPath: config.libraryPath,
    host: options.host,
    port: options.port
  });

  process.stdout.write(
    `[flowmusic-mcp] Local BGM Library Preview running at ${running.url} (library: ${config.libraryPath})\nPress Ctrl+C to stop.\n`
  );

  let closing = false;
  const shutdown = () => {
    if (closing) {
      return;
    }
    closing = true;
    void running.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
