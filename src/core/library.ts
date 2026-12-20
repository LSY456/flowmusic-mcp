import fs from "node:fs";
import path from "node:path";
import { FlowMusicError } from "./errors.js";
import type {
  AudioFormat,
  BgmPresetId,
  JobLedgerRecord,
  LibrarySearchResultItem,
  LibraryTrackRecord,
  ProviderId,
  TrackProvenance
} from "./types.js";

interface LibraryStoreFile {
  version: 1;
  updatedAt: string;
  tracks: LibraryTrackRecord[];
}

export interface UpsertLibraryTrackInput {
  trackId: string;
  provider: ProviderId;
  title?: string;
  localPath?: string;
  durationSeconds?: number;
  prompt?: string;
  bgmPreset?: BgmPresetId;
  tags?: string[];
  instrumental?: boolean;
  lufs?: number;
  format?: AudioFormat;
  provenance?: TrackProvenance;
  favorite?: boolean;
  createdAt?: string;
}

export interface SearchLibraryOptions {
  query?: string;
  provider?: ProviderId;
  bgmPreset?: BgmPresetId;
  tags?: string[];
  instrumental?: boolean;
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
  localOnly?: boolean;
  favoriteOnly?: boolean;
  limit?: number;
}

/** 自动标签识别词表：按常见配乐风格、情绪与乐器关键词归类，零外部依赖 */
const AUTO_TAG_PATTERNS: ReadonlyArray<{ tag: string; pattern: RegExp }> = [
  { tag: "vlog", pattern: /\bvlog\b|日常|旅行/i },
  { tag: "cinematic", pattern: /\bcinematic\b|电影|史诗|宏大/i },
  { tag: "upbeat", pattern: /\bupbeat\b|轻快|活力|欢快/i },
  { tag: "ambient", pattern: /\bambient\b|氛围|环境音/i },
  { tag: "lo-fi", pattern: /\blo-?fi\b/i },
  { tag: "piano", pattern: /\bpiano\b|钢琴/i },
  { tag: "guitar", pattern: /\bguitar\b|吉他/i },
  { tag: "strings", pattern: /\bstrings?\b|弦乐/i },
  { tag: "synth", pattern: /\bsynth\b|电子|合成器/i },
  { tag: "orchestral", pattern: /\borchestr(al|a)\b|管弦/i },
  { tag: "anime", pattern: /\banime\b|二次元|动漫/i },
  { tag: "ethereal", pattern: /\bethereal\b|空灵|梦幻/i },
  { tag: "relaxing", pattern: /\b(relaxing|calm|chill|soft|warm|peaceful)\b|治愈|放松|舒缓|温柔/i },
  { tag: "epic", pattern: /\b(epic|dramatic|heroic|trailer)\b|燃|震撼/i },
  { tag: "cyberpunk", pattern: /\b(cyberpunk|sci-?fi|futuristic)\b|赛博|科幻/i },
  { tag: "loop", pattern: /\b(loop|wallpaper|seamless)\b|循环|壁纸/i },
  { tag: "instrumental", pattern: /\binstrumental\b|纯音乐|无人声/i }
];

/** 中英文同义词映射：让中文查询也能召回英文 prompt 生成的 BGM，反之亦然 */
const QUERY_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["治愈", "放松", "舒缓", "温柔", "轻松", "relaxing", "calm", "chill", "warm", "soft", "peaceful", "lo-fi"],
  ["史诗", "电影", "宏大", "震撼", "cinematic", "epic", "orchestral", "dramatic", "trailer"],
  ["二次元", "动漫", "梦幻", "空灵", "奇幻", "anime", "ethereal", "dreamy", "fantasy", "celestial"],
  ["轻快", "活力", "欢快", "开心", "节奏", "upbeat", "energetic", "happy", "bright", "groove"],
  ["氛围", "环境", "静谧", "冥想", "ambient", "atmospheric", "pad", "minimal"],
  ["日常", "旅行", "探店", "vlog", "acoustic", "lo-fi", "sunset"],
  ["赛博", "科幻", "电子", "未来", "cyberpunk", "sci-fi", "synth", "electronic", "futuristic"],
  ["钢琴", "piano"],
  ["吉他", "guitar", "acoustic"],
  ["弦乐", "strings", "violin", "cello"],
  ["纯音乐", "无人声", "背景音乐", "instrumental", "bgm"],
  ["壁纸", "循环", "无缝", "loop", "wallpaper", "seamless"]
];

function makeTrackKey(provider: ProviderId, trackId: string): string {
  return `${provider}:${trackId}`;
}

function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase();
}

function mergeTags(existing: string[], incoming: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of [...existing, ...incoming]) {
    const normalized = normalizeTag(tag);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * 从 prompt、标题、预设与纯音乐标志自动提取规范化标签。
 */
export function extractAutoTags(input: {
  title?: string;
  prompt?: string;
  bgmPreset?: BgmPresetId;
  instrumental?: boolean;
}): string[] {
  const tags: string[] = [];
  if (input.bgmPreset) {
    tags.push(input.bgmPreset);
  }
  if (input.instrumental) {
    tags.push("instrumental");
  }

  const combinedText = `${input.title ?? ""} ${input.prompt ?? ""}`.trim();
  if (!combinedText) {
    return mergeTags([], tags);
  }

  for (const item of AUTO_TAG_PATTERNS) {
    if (item.pattern.test(combinedText)) {
      tags.push(item.tag);
    }
  }
  return mergeTags([], tags);
}

/**
 * 读取本地 BGM 资产库全部记录；文件尚未创建时返回空数组。
 */
export function readLibraryTracks(libraryPath: string): LibraryTrackRecord[] {
  if (!fs.existsSync(libraryPath)) {
    return [];
  }

  const raw = fs.readFileSync(libraryPath, "utf8").trim();
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FlowMusicError({
      code: "INVALID_CONFIG",
      message: `Local BGM library file "${libraryPath}" is corrupted JSON.`,
      charged: "no",
      next_action: `Inspect or repair "${libraryPath}" before retrying.`,
      cause: err
    });
  }

  const rawTracks = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { tracks?: unknown }).tracks)
      ? (parsed as { tracks: unknown[] }).tracks
      : [];

  const tracks: LibraryTrackRecord[] = [];
  for (const item of rawTracks) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as Partial<LibraryTrackRecord>;
    if (typeof candidate.trackId !== "string" || typeof candidate.provider !== "string") {
      continue;
    }
    tracks.push({
      trackId: candidate.trackId,
      provider: candidate.provider,
      title: typeof candidate.title === "string" && candidate.title.trim() ? candidate.title : "Untitled",
      ...(typeof candidate.localPath === "string" ? { localPath: candidate.localPath } : {}),
      ...(typeof candidate.durationSeconds === "number" ? { durationSeconds: candidate.durationSeconds } : {}),
      ...(typeof candidate.prompt === "string" ? { prompt: candidate.prompt } : {}),
      ...(candidate.bgmPreset ? { bgmPreset: candidate.bgmPreset } : {}),
      tags: Array.isArray(candidate.tags)
        ? mergeTags([], candidate.tags.filter((t): t is string => typeof t === "string"))
        : [],
      ...(typeof candidate.instrumental === "boolean" ? { instrumental: candidate.instrumental } : {}),
      ...(typeof candidate.lufs === "number" ? { lufs: candidate.lufs } : {}),
      ...(candidate.format === "mp3" || candidate.format === "wav" ? { format: candidate.format } : {}),
      ...(candidate.provenance &&
      typeof candidate.provenance === "object" &&
      typeof candidate.provenance.model === "string" &&
      typeof candidate.provenance.commercialHint === "string"
        ? {
            provenance: {
              model: candidate.provenance.model,
              verified: candidate.provenance.verified === true,
              watermarkNote:
                typeof candidate.provenance.watermarkNote === "string"
                  ? candidate.provenance.watermarkNote
                  : "AI-generated audio may carry digital watermarking; not verified per file.",
              commercialHint: candidate.provenance.commercialHint,
              termsUrl:
                typeof candidate.provenance.termsUrl === "string"
                  ? candidate.provenance.termsUrl
                  : "https://policies.google.com/terms"
            }
          }
        : {}),
      favorite: Boolean(candidate.favorite),
      usedCount: typeof candidate.usedCount === "number" && candidate.usedCount >= 0 ? candidate.usedCount : 0,
      createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : new Date().toISOString(),
      updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : new Date().toISOString()
    });
  }

  tracks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return tracks;
}

/**
 * 原子写入本地 BGM 资产库文件（先写临时文件再 rename），避免异常退出截断索引。
 */
export function writeLibraryTracks(libraryPath: string, tracks: LibraryTrackRecord[]): void {
  const dir = path.dirname(libraryPath);
  fs.mkdirSync(dir, { recursive: true });

  const sorted = [...tracks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const payload: LibraryStoreFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    tracks: sorted
  };

  const tempPath = `${libraryPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, libraryPath);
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

function mergeOneLibraryRecord(
  existing: LibraryTrackRecord | undefined,
  entry: UpsertLibraryTrackInput,
  now: string
): LibraryTrackRecord {
  const autoTags = extractAutoTags({
    title: entry.title,
    prompt: entry.prompt,
    bgmPreset: entry.bgmPreset,
    instrumental: entry.instrumental
  });
  const mergedTags = mergeTags(existing?.tags ?? [], [...autoTags, ...(entry.tags ?? [])]);

  let resolvedTitle = existing?.title ?? "Untitled";
  const incomingTitle = entry.title?.trim();
  if (incomingTitle && (incomingTitle !== "Untitled" || !existing?.title || existing.title === "Untitled")) {
    resolvedTitle = incomingTitle;
  }

  let resolvedFormat = entry.format ?? existing?.format;
  const resolvedLocalPath = entry.localPath ? path.resolve(entry.localPath) : existing?.localPath;
  if (!resolvedFormat && resolvedLocalPath) {
    const lower = resolvedLocalPath.toLowerCase();
    if (lower.endsWith(".wav")) {
      resolvedFormat = "wav";
    } else if (lower.endsWith(".mp3")) {
      resolvedFormat = "mp3";
    }
  }

  return {
    trackId: entry.trackId,
    provider: entry.provider,
    title: resolvedTitle,
    ...(resolvedLocalPath ? { localPath: resolvedLocalPath } : {}),
    ...(entry.durationSeconds !== undefined
      ? { durationSeconds: entry.durationSeconds }
      : existing?.durationSeconds !== undefined
        ? { durationSeconds: existing.durationSeconds }
        : {}),
    ...(entry.prompt !== undefined
      ? { prompt: entry.prompt }
      : existing?.prompt !== undefined
        ? { prompt: existing.prompt }
        : {}),
    ...(entry.bgmPreset !== undefined
      ? { bgmPreset: entry.bgmPreset }
      : existing?.bgmPreset !== undefined
        ? { bgmPreset: existing.bgmPreset }
        : {}),
    tags: mergedTags,
    ...(entry.instrumental !== undefined
      ? { instrumental: entry.instrumental }
      : existing?.instrumental !== undefined
        ? { instrumental: existing.instrumental }
        : {}),
    ...(entry.lufs !== undefined
      ? { lufs: entry.lufs }
      : existing?.lufs !== undefined
        ? { lufs: existing.lufs }
        : {}),
    ...(resolvedFormat ? { format: resolvedFormat } : {}),
    ...(entry.provenance
      ? { provenance: entry.provenance }
      : existing?.provenance
        ? { provenance: existing.provenance }
        : {}),
    favorite: entry.favorite ?? existing?.favorite ?? false,
    usedCount: existing?.usedCount ?? 0,
    createdAt: existing?.createdAt ?? entry.createdAt ?? now,
    updatedAt: now
  };
}

/**
 * 批量写入或合并音轨记录到本地 BGM 资产库，仅执行一次原子落盘。
 */
export function upsertLibraryTracks(
  libraryPath: string,
  entries: UpsertLibraryTrackInput[]
): LibraryTrackRecord[] {
  if (entries.length === 0) {
    return [];
  }

  const existingTracks = readLibraryTracks(libraryPath);
  const byKey = new Map<string, LibraryTrackRecord>();
  for (const track of existingTracks) {
    byKey.set(makeTrackKey(track.provider, track.trackId), track);
  }

  const now = new Date().toISOString();
  const updatedList: LibraryTrackRecord[] = [];
  for (const entry of entries) {
    if (!entry.trackId.trim()) {
      continue;
    }
    const key = makeTrackKey(entry.provider, entry.trackId);
    const merged = mergeOneLibraryRecord(byKey.get(key), entry, now);
    byKey.set(key, merged);
    updatedList.push(merged);
  }

  if (updatedList.length > 0) {
    writeLibraryTracks(libraryPath, Array.from(byKey.values()));
  }
  return updatedList;
}

/**
 * 写入或合并单条音轨记录到本地 BGM 资产库。
 */
export function upsertLibraryTrack(
  libraryPath: string,
  entry: UpsertLibraryTrackInput
): LibraryTrackRecord {
  const updated = upsertLibraryTracks(libraryPath, [entry]);
  return updated[0]!;
}

/**
 * 尝试按本地音频文件路径递增资产库中对应音轨的使用次数（用于 mix 完成后静默统计）。
 */
export function recordLibraryTrackUsageByPath(libraryPath: string, audioPath: string): boolean {
  if (!fs.existsSync(libraryPath)) {
    return false;
  }

  const resolvedTarget = path.resolve(audioPath);
  const tracks = readLibraryTracks(libraryPath);
  let matched = false;

  for (const track of tracks) {
    if (!track.localPath) {
      continue;
    }
    const isSame =
      process.platform === "win32"
        ? path.resolve(track.localPath).toLowerCase() === resolvedTarget.toLowerCase()
        : path.resolve(track.localPath) === resolvedTarget;
    if (isSame) {
      track.usedCount += 1;
      track.updatedAt = new Date().toISOString();
      matched = true;
      break;
    }
  }

  if (matched) {
    writeLibraryTracks(libraryPath, tracks);
  }
  return matched;
}

/**
 * 手动增删标签或切换收藏状态。
 */
export function updateLibraryTrackTags(
  libraryPath: string,
  options: {
    trackId: string;
    provider?: ProviderId;
    addTags?: string[];
    removeTags?: string[];
    favorite?: boolean;
  }
): LibraryTrackRecord {
  const tracks = readLibraryTracks(libraryPath);
  let target: LibraryTrackRecord | undefined;

  for (const track of tracks) {
    if (track.trackId !== options.trackId) {
      continue;
    }
    if (options.provider && track.provider !== options.provider) {
      continue;
    }
    target = track;
    break;
  }

  if (!target) {
    throw new FlowMusicError({
      code: "TASK_FAILED",
      message: `Track "${options.trackId}" was not found in local BGM library "${libraryPath}".`,
      charged: "no",
      next_action: "Run `flowmusic library list` or `flowmusic library sync` to inspect indexed tracks."
    });
  }

  let nextTags = mergeTags(target.tags, options.addTags ?? []);
  if (options.removeTags && options.removeTags.length > 0) {
    const removeSet = new Set(options.removeTags.map(normalizeTag).filter(Boolean));
    nextTags = nextTags.filter((tag) => !removeSet.has(tag));
  }

  target.tags = nextTags;
  if (options.favorite !== undefined) {
    target.favorite = options.favorite;
  }
  target.updatedAt = new Date().toISOString();

  writeLibraryTracks(libraryPath, tracks);
  return target;
}

/**
 * 将本地 jobs.jsonl 账本记录中已成功或已恢复的音轨零积分导入本地资产库。
 */
export function syncLibraryFromLedgerRecords(
  libraryPath: string,
  records: JobLedgerRecord[]
): { syncedCount: number; totalIndexed: number } {
  const entries: UpsertLibraryTrackInput[] = [];

  for (const record of records) {
    if (!record.trackId) {
      continue;
    }
    if (record.status !== "succeeded" && record.status !== "recovered") {
      continue;
    }
    entries.push({
      trackId: record.trackId,
      provider: record.provider,
      title: record.title,
      localPath: record.localPath,
      prompt: record.prompt,
      instrumental: record.instrumental,
      createdAt: record.createdAt
    });
  }

  if (entries.length > 0) {
    upsertLibraryTracks(libraryPath, entries);
  }
  const totalIndexed = readLibraryTracks(libraryPath).length;
  return { syncedCount: entries.length, totalIndexed };
}

/**
 * 将中英文查询串切分为词元，并按同义词表扩展（保留原词与扩展词区分权重）。
 */
function tokenizeQuery(query: string): { directTerms: string[]; expandedTerms: string[] } {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return { directTerms: [], expandedTerms: [] };
  }

  const rawTokens = trimmed
    .split(/[\s,，、;；/|]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  const directSet = new Set<string>(rawTokens);
  const expandedSet = new Set<string>();

  for (const group of QUERY_SYNONYM_GROUPS) {
    let groupMatched = false;
    for (const term of group) {
      if (trimmed.includes(term)) {
        groupMatched = true;
        directSet.add(term);
      }
    }
    if (groupMatched) {
      for (const synonym of group) {
        if (!directSet.has(synonym)) {
          expandedSet.add(synonym);
        }
      }
    }
  }

  return {
    directTerms: Array.from(directSet),
    expandedTerms: Array.from(expandedSet)
  };
}

/**
 * 零积分检索本地 BGM 资产库：支持中英文关键词、同义词扩展、预设/时长/标签/本地文件存在性过滤。
 */
export function searchLibraryTracks(
  libraryPath: string,
  options: SearchLibraryOptions = {}
): { totalIndexed: number; tracks: LibrarySearchResultItem[] } {
  const allTracks = readLibraryTracks(libraryPath);
  const requiredTags = (options.tags ?? []).map(normalizeTag).filter(Boolean);
  const { directTerms, expandedTerms } = tokenizeQuery(options.query ?? "");
  const hasQuery = directTerms.length > 0;
  const limit = options.limit ?? 20;

  const matched: LibrarySearchResultItem[] = [];

  for (const track of allTracks) {
    if (options.provider && track.provider !== options.provider) {
      continue;
    }
    if (options.bgmPreset && track.bgmPreset !== options.bgmPreset) {
      continue;
    }
    if (options.instrumental !== undefined && track.instrumental !== options.instrumental) {
      continue;
    }
    if (options.favoriteOnly && !track.favorite) {
      continue;
    }
    if (options.minDurationSeconds !== undefined) {
      if (track.durationSeconds === undefined || track.durationSeconds < options.minDurationSeconds) {
        continue;
      }
    }
    if (options.maxDurationSeconds !== undefined) {
      if (track.durationSeconds === undefined || track.durationSeconds > options.maxDurationSeconds) {
        continue;
      }
    }

    const trackTagSet = new Set(track.tags.map(normalizeTag));
    let tagsOk = true;
    for (const reqTag of requiredTags) {
      if (!trackTagSet.has(reqTag)) {
        tagsOk = false;
        break;
      }
    }
    if (!tagsOk) {
      continue;
    }

    const fileExists = Boolean(track.localPath && fs.existsSync(track.localPath));
    if (options.localOnly && !fileExists) {
      continue;
    }

    let score = 0;
    const matchedTerms: string[] = [];

    if (hasQuery) {
      const titleLower = track.title.toLowerCase();
      const promptLower = (track.prompt ?? "").toLowerCase();
      const presetLower = (track.bgmPreset ?? "").toLowerCase();

      for (const term of directTerms) {
        let termScore = 0;
        if (trackTagSet.has(term) || presetLower === term) {
          termScore += 5;
        }
        if (titleLower.includes(term)) {
          termScore += 4;
        }
        if (promptLower.includes(term)) {
          termScore += 2;
        }
        if (termScore > 0) {
          score += termScore;
          matchedTerms.push(term);
        }
      }

      for (const term of expandedTerms) {
        let termScore = 0;
        if (trackTagSet.has(term) || presetLower === term) {
          termScore += 2.5;
        } else if (titleLower.includes(term) || promptLower.includes(term)) {
          termScore += 1.5;
        }
        if (termScore > 0) {
          score += termScore;
          matchedTerms.push(term);
        }
      }

      if (score === 0) {
        continue;
      }

      if (fileExists) {
        score += 1;
      }
      if (track.favorite) {
        score += 1;
      }
    } else {
      if (track.favorite) {
        score += 2;
      }
      if (fileExists) {
        score += 1;
      }
    }

    matched.push({
      ...track,
      score: Math.round(score * 100) / 100,
      fileExists,
      matchedTerms
    });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return {
    totalIndexed: allTracks.length,
    tracks: matched.slice(0, Math.max(1, limit))
  };
}
