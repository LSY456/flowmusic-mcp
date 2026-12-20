import fs from "node:fs";
import path from "node:path";
import { FlowMusicError } from "./errors.js";
import { validateInputFilePath } from "./media.js";
import type { CueSegmentInput } from "./score.js";
import type { BgmPresetId } from "./types.js";
import { probeVideoMetadata } from "./video.js";

const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".webm"]);

export interface ParsedGflowScene {
  id: string;
  title: string;
  prompt: string;
  musicPrompt?: string;
  videoPath?: string;
  durationSeconds?: number;
}

export interface ParsedGflowManifest {
  manifestPath: string;
  title?: string;
  outputDir?: string;
  scenes: ParsedGflowScene[];
}

export interface LoadedGflowManifestScore {
  manifestPath: string;
  title?: string;
  clipPaths: string[];
  segments: CueSegmentInput[];
}

/**
 * 去掉 TOML 行尾注释（保留引号内的 # 字符）。
 */
function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inDouble && !inSingle && ch === "#") {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

/**
 * 解析常见 TOML 标量值（双引号/单引号字符串、数字、布尔值），零外部依赖。
 */
function parseTomlScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === "true") {
    return true;
  }
  if (trimmed === "false") {
    return false;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    return inner;
  }
  const num = Number(trimmed);
  if (trimmed.length > 0 && Number.isFinite(num)) {
    return num;
  }
  return trimmed;
}

/**
 * 轻量解析 gflow-cli 的 movie.toml（仅支持顶层键值与 [[scenes]] 数组表，含三引号多行字符串）。
 */
export function parseGflowMovieToml(tomlText: string, manifestPath: string): ParsedGflowManifest {
  const lines = tomlText.split(/\r?\n/);
  const root: Record<string, string | number | boolean> = {};
  const rawScenes: Array<Record<string, string | number | boolean>> = [];

  let currentTarget: Record<string, string | number | boolean> | null = root;
  let multilineKey: string | null = null;
  let multilineQuote: '"""' | "'''" | null = null;
  let multilineBuf: string[] = [];

  for (const rawLine of lines) {
    if (multilineKey && multilineQuote) {
      const endIdx = rawLine.indexOf(multilineQuote);
      if (endIdx !== -1) {
        multilineBuf.push(rawLine.slice(0, endIdx));
        if (currentTarget) {
          currentTarget[multilineKey] = multilineBuf.join("\n").trim();
        }
        multilineKey = null;
        multilineQuote = null;
        multilineBuf = [];
      } else {
        multilineBuf.push(rawLine);
      }
      continue;
    }

    const line = stripTomlInlineComment(rawLine);
    if (!line) {
      continue;
    }

    if (line.startsWith("[[") && line.endsWith("]]")) {
      const tableName = line.slice(2, -2).trim().toLowerCase();
      if (tableName === "scenes" || tableName === "scene" || tableName === "shots") {
        const sceneObj: Record<string, string | number | boolean> = {};
        rawScenes.push(sceneObj);
        currentTarget = sceneObj;
      } else {
        // 忽略其他数组表（如 [[characters]] / [[instructions]]），避免字段串入场景
        currentTarget = null;
      }
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      // 忽略子表头（如 [defaults]），不覆盖顶层已读字段
      currentTarget = null;
      continue;
    }

    if (!currentTarget) {
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }

    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const valRaw = line.slice(eqIdx + 1).trim();

    if (valRaw.startsWith('"""') || valRaw.startsWith("'''")) {
      const quote: '"""' | "'''" = valRaw.startsWith('"""') ? '"""' : "'''";
      const rest = valRaw.slice(3);
      const closeIdx = rest.indexOf(quote);
      if (closeIdx !== -1) {
        currentTarget[key] = rest.slice(0, closeIdx).trim();
      } else {
        multilineKey = key;
        multilineQuote = quote;
        multilineBuf = rest ? [rest] : [];
      }
      continue;
    }

    currentTarget[key] = parseTomlScalar(valRaw);
  }

  const scenes: ParsedGflowScene[] = [];
  for (let i = 0; i < rawScenes.length; i += 1) {
    const item = rawScenes[i]!;
    const id = String(item.id ?? item.name ?? `scene-${i + 1}`).trim() || `scene-${i + 1}`;
    const title = String(item.title ?? item.name ?? item.id ?? `Scene ${i + 1}`).trim() || `Scene ${i + 1}`;
    const prompt = String(item.prompt ?? item.description ?? "").trim();
    const musicPromptRaw = item.music_prompt ?? item.bgm_prompt;
    const musicPrompt = typeof musicPromptRaw === "string" && musicPromptRaw.trim() ? musicPromptRaw.trim() : undefined;
    const videoRaw = item.video_path ?? item.video ?? item.clip ?? item.output ?? item.file;
    const videoPath = typeof videoRaw === "string" && videoRaw.trim() ? videoRaw.trim() : undefined;
    const durRaw = item.duration_seconds ?? item.duration;
    const durationSeconds = typeof durRaw === "number" && Number.isFinite(durRaw) && durRaw > 0 ? durRaw : undefined;

    scenes.push({
      id,
      title,
      prompt,
      ...(musicPrompt ? { musicPrompt } : {}),
      ...(videoPath ? { videoPath } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {})
    });
  }

  return {
    manifestPath: path.resolve(manifestPath),
    ...(typeof root.title === "string" && root.title.trim() ? { title: root.title.trim() } : {}),
    ...(typeof root.output_dir === "string" && root.output_dir.trim() ? { outputDir: root.output_dir.trim() } : {}),
    scenes
  };
}

/**
 * 尝试从 movie.toml 同目录的 state.json / handoff.json / manifest.json 中提取各场景已落盘的视频路径映射。
 */
function loadSidecarSceneVideoMap(manifestDir: string): Map<string, string> {
  const result = new Map<string, string>();
  const candidates = ["state.json", "handoff.json", "manifest.json"];

  for (const name of candidates) {
    const full = path.join(manifestDir, name);
    if (!fs.existsSync(full)) {
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as {
        scenes?: Array<Record<string, unknown>>;
      };
      if (!Array.isArray(parsed?.scenes)) {
        continue;
      }
      for (let i = 0; i < parsed.scenes.length; i += 1) {
        const entry = parsed.scenes[i];
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const rawPath =
          (typeof entry.video_path === "string" && entry.video_path) ||
          (typeof entry.path === "string" && entry.path) ||
          (typeof entry.file === "string" && entry.file) ||
          (typeof entry.output === "string" && entry.output) ||
          "";
        if (!rawPath) {
          continue;
        }
        const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(manifestDir, rawPath);
        if (!fs.existsSync(resolved)) {
          continue;
        }
        const key = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `index:${i}`;
        result.set(key, resolved);
        result.set(`index:${i}`, resolved);
      }
    } catch {
      // 侧车状态文件格式不匹配时静默忽略，回退目录扫描
    }
  }

  return result;
}

const GENERATED_OUTPUT_NAME_PATTERN =
  /(^|[_\-\s])(pv|final|mixed|scored|beatcut|beat-cut|assembled|output)([_\-\s.]|$)/i;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 判断视频文件名主干是否精确匹配场景 ID（词边界匹配，避免 "act1" 误命中 "act10.mp4"）。
 */
function matchesSceneId(filePath: string, sceneId: string): boolean {
  const stem = path.parse(filePath).name.toLowerCase();
  const target = sceneId.trim().toLowerCase();
  if (!target) {
    return false;
  }
  if (stem === target) {
    return true;
  }
  const boundaryRe = new RegExp(`(^|[^a-z0-9])${escapeRegExp(target)}([^a-z0-9]|$)`);
  return boundaryRe.test(stem);
}

function listVideosInDir(dirPath: string, excludePath?: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const resolvedExclude = excludePath ? path.resolve(excludePath) : null;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (resolvedExclude && path.resolve(full) === resolvedExclude) {
      continue;
    }
    if (GENERATED_OUTPUT_NAME_PATTERN.test(path.parse(entry.name).name)) {
      continue;
    }
    files.push(full);
  }
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

/**
 * 读取 gflow-cli 的 movie.toml，定位所有已生成的分镜视频并用 ffprobe 探测真实时长，
 * 生成可直接交给 planCueSheet / executeCueSheetScore 的分镜配乐输入。
 */
export async function loadGflowManifestForScore(options: {
  manifestPath: string;
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
  promptOverride?: string;
  excludeOutputPath?: string;
  ffmpegPath?: string;
}): Promise<LoadedGflowManifestScore> {
  const resolvedManifest = validateInputFilePath(options.manifestPath);
  if (!fs.existsSync(resolvedManifest)) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `gflow movie manifest does not exist: ${resolvedManifest}`,
      charged: "no",
      next_action: "Verify the --gflow-manifest / gflowManifestPath path to movie.toml and retry."
    });
  }

  const parsed = parseGflowMovieToml(fs.readFileSync(resolvedManifest, "utf8"), resolvedManifest);
  if (parsed.scenes.length === 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `gflow movie manifest "${resolvedManifest}" contains no [[scenes]] entries.`,
      charged: "no",
      next_action: "Ensure your movie.toml defines one or more [[scenes]] blocks."
    });
  }

  const manifestDir = path.dirname(resolvedManifest);
  const searchDirs = [manifestDir];
  if (parsed.outputDir) {
    const resolvedOutDir = path.isAbsolute(parsed.outputDir)
      ? parsed.outputDir
      : path.resolve(manifestDir, parsed.outputDir);
    if (!searchDirs.includes(resolvedOutDir)) {
      searchDirs.unshift(resolvedOutDir);
    }
  }

  const sidecarMap = loadSidecarSceneVideoMap(manifestDir);
  const discoveredVideos = searchDirs.flatMap((dir) => listVideosInDir(dir, options.excludeOutputPath));
  const usedVideos = new Set<string>();

  const clipPaths: string[] = [];
  const segments: CueSegmentInput[] = [];
  const missingScenes: string[] = [];

  for (let i = 0; i < parsed.scenes.length; i += 1) {
    const scene = parsed.scenes[i]!;
    let resolvedVideo: string | undefined;

    if (scene.videoPath) {
      for (const baseDir of searchDirs) {
        const candidate = path.isAbsolute(scene.videoPath)
          ? scene.videoPath
          : path.resolve(baseDir, scene.videoPath);
        if (fs.existsSync(candidate)) {
          resolvedVideo = candidate;
          break;
        }
      }
    }

    if (!resolvedVideo) {
      resolvedVideo = sidecarMap.get(scene.id) ?? sidecarMap.get(`index:${i}`);
    }

    if (!resolvedVideo) {
      resolvedVideo = discoveredVideos.find(
        (file) => !usedVideos.has(file) && matchesSceneId(file, scene.id)
      );
    }

    if (!resolvedVideo && discoveredVideos.length === parsed.scenes.length) {
      const candidate = discoveredVideos[i];
      if (candidate && !usedVideos.has(candidate)) {
        resolvedVideo = candidate;
      }
    }

    if (!resolvedVideo) {
      missingScenes.push(scene.id);
      continue;
    }

    const safeVideo = validateInputFilePath(resolvedVideo);
    usedVideos.add(safeVideo);
    const meta = await probeVideoMetadata(safeVideo, options.ffmpegPath);
    clipPaths.push(meta.videoPath);

    const basePrompt =
      options.promptOverride?.trim() ||
      scene.musicPrompt ||
      (scene.prompt
        ? `cinematic background music matching scene: ${scene.prompt.slice(0, 220)}`
        : `cinematic background music for ${scene.title}`);

    segments.push({
      id: scene.id,
      title: scene.title,
      prompt: basePrompt,
      durationSeconds: Math.max(1, Math.round(meta.durationSeconds * 100) / 100),
      ...(options.bgmPreset ? { bgmPreset: options.bgmPreset } : {}),
      instrumental: options.instrumental ?? true
    });
  }

  if (missingScenes.length > 0) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `gflow manifest "${resolvedManifest}" is missing rendered video clip(s) for scene(s): ${missingScenes.join(", ")}.`,
      charged: "no",
      next_action: `Run \`gflow movie run "${resolvedManifest}"\` first so all scene clips exist on disk, then re-run \`flowmusic score --gflow-manifest\`.`
    });
  }

  return {
    manifestPath: resolvedManifest,
    ...(parsed.title ? { title: parsed.title } : {}),
    clipPaths,
    segments
  };
}
