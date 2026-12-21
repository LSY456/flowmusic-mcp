# flowmusic-mcp

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/LSY456/flowmusic-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LSY456/flowmusic-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LSY456/flowmusic-mcp)](https://github.com/LSY456/flowmusic-mcp/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

> **Unofficial Notice**: `flowmusic-mcp` is an independent open-source community project and is **not** affiliated with, endorsed by, or sponsored by Google, Google DeepMind, Flow Music, or Gemini. Please comply with the target services' terms of service and safeguard your personal session state.

An open-source TypeScript **CLI & MCP Server** acting as a **Billing-Safe, Video-Aware BGM Orchestrator** across **Google Flow Music** (`https://www.flowmusic.app`, 5 credits, MP3/WAV), **Gemini Music** (`https://gemini.google.com/music`, 0 credits, MP3) via your local Chrome/Edge browser (`playwright-core` CDP), and the official headless **Gemini Interactions API** (`/v1beta/interactions`, `Lyria 3.5` & `Lyria 4` WAV/MP3 + Song Plan) — purpose-built for AI video scoring, native [`gflow-cli`](https://github.com/google-gemini) `movie.toml` cue sheets, and beat-synced PV editing.

---

## Live Showcase

Generated end-to-end with **Antigravity + `gflow-cli` + `flowmusic-mcp`** (`1280×720`, `24 fps`, `8.0s`, `48 kHz` AAC, `-16 LUFS` instrumental BGM replacing the raw video audio):

[![Live Wallpaper BGM Showcase](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_showcase_cover.jpg)](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_wallpaper_v3_raw_with_bgm.mp4)

> Click the preview above (or [download/play the 8s MP4 showcase](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_wallpaper_v3_raw_with_bgm.mp4)) to hear the replaced `flowmusic-mcp` soundtrack.

**24s Original Long-Audio Showcases (Audio Only, `-16 LUFS`, `48 kHz`)**:
- **Single-Track 24s Symphony (Flow Music Studio)**: [Play / Download `celestial_observatory_symphony_24s.mp3`](https://github.com/LSY456/flowmusic-mcp/releases/download/v1.3.0/celestial_observatory_symphony_24s.mp3)
- **3-Act Auto-Crossfaded 24s Cue Score (`flowmusic score --clips`, 0 credits via Gemini Music)**: [Play / Download `celestial_score_3acts_24s.mp3`](https://github.com/LSY456/flowmusic-mcp/releases/download/v1.3.0/celestial_score_3acts_24s.mp3)

---

## Key Features

- **Zero Native C++ Dependencies**: Pure Node.js 22+ ESM + TypeScript; works out of the box across Windows, macOS, and Linux.
- **Three Providers (`flowmusic`, `gemini-music`, and Headless `gemini-api`)**:
  - Browser-driven **Flow Music** (`5 credits`, MP3/WAV) and **Gemini Music** (`0 credits`, MP3) reusing your installed Chrome/Edge (`~/.flowmusic-mcp/chrome-profile`, no 150 MB Chromium download).
  - Official headless **Gemini Interactions API** (`/v1beta/interactions` via `GEMINI_API_KEY`, zero browser): supports `lyria-3-clip-preview`, `lyria-3.5` (`--match-image` multimodal scoring), and **`lyria-4`** (native `audio/wav` `response_format`, `--reference-audio` instrumental conditioning, `--previous-interaction-id` multi-turn edits, Markdown `songPlan` + `--save-plan`, `estimatedUsdCost`, and SynthID/C2PA `provenance`).
- **Unified Proxy Chain**: Reads `FLOW_MUSIC_PROXY` → `GFLOW_CLI_BROWSER_PROXY` → `HTTPS_PROXY` with automatic credential redaction in logs, `doctor`, and MCP outputs.
- **Billing & Concurrency Safety Kernel**:
  - Single-worker `SerialTaskQueue`: **never auto-retries** `billed: true` tasks.
  - Structured `FlowMusicError` with `code`, `charged: "yes" | "no" | "maybe"`, and `next_action`.
  - `--no-spend` physically omits all credit-spending MCP tools; `FLOW_MUSIC_MAX_CREDITS` blocks over-budget runs up front; `--dry-run` validates everything at zero cost.
  - Local append-only JSONL ledger (`~/.flowmusic-mcp/jobs.jsonl`) with atomic compaction and zero-cost `recover` to reclaim already-generated tracks without paying twice.
- **Video BGM Post-Processing (Zero Extra npm Dependencies)**:
  - `--bgm-preset` (`vlog`, `cinematic`, `upbeat`, `ambient`), `--variants <1..5>` sequential generation with non-colliding filenames.
  - `--fit-duration` (trim + smooth fade-out) & `--target-lufs` (voiceover-friendly loudness normalization, e.g. `-20 LUFS`, pinned to `48 kHz` in a single `ffmpeg` pass) plus automatic `ffprobe` duration backfill.
- **Drift Detection & MCP Ergonomics**:
  - `flowmusic doctor --deep`: zero-credit read-only canary checks (`PASS` / `DRIFT` / `AUTH_REQUIRED` / `NETWORK_ERROR`).
  - 15 MCP tools (12 under `--no-spend`) with standard `ToolAnnotations` (`readOnlyHint`, `destructiveHint`), Streamable HTTP MCP (`flowmusic mcp --http`), local library preview UI (`flowmusic preview`), async `flowmusic_submit` + `flowmusic_job_status`, multi-clip PV scoring (`flowmusic score --clips` / `--gflow-manifest` / `--single-arc`), zero-dep beat detection (`flowmusic beats`), and beat-synced auto-cut (`flowmusic beat-cut`).
  - Built-in Agent Skill ([`skills/flowmusic-bgm/SKILL.md`](./skills/flowmusic-bgm/SKILL.md)) shipped inside the release tarball.

---

## Architecture & Safety Flow

```mermaid
flowchart LR
  A["CLI / Stdio & HTTP MCP"] --> B["BudgetGuard (Credits + USD) + dry-run + Dual Path Sandbox"]
  B --> L["library.json (0-credit Local Reuse)"]
  B --> C["SerialTaskQueue (Single Worker / No Auto-Retry)"]
  C --> D["jobs.jsonl Ledger + AsyncJobStore"]
  C --> E["BrowserSessionPool (Local Chrome/Edge + Proxy)"]
  C --> F3["GeminiApiAdapter (Headless REST / Lyria 3.5 & Lyria 4 WAV + Song Plan)"]
  E --> F1["Flow Music (5 credits / MP3 & WAV)"]
  E --> F2["Gemini Music (0 credits / MP3)"]
  L --> G["FFmpeg Engine (fit-duration / seamless-loop / loudnorm / score / beats / beat-cut / mix)"]
  F1 --> G
  F2 --> G
  F3 --> G
  G --> H["gflowAudio / Scored PV (movie.toml + beat-cut)"]
```

---

## Quick Start

### Install or Run from GitHub Release (No Clone Required)

```bash
# Run directly via npx
npx -y https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.0/flowmusic-mcp-2.1.0.tgz doctor

# Or install globally
npm install -g https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.0/flowmusic-mcp-2.1.0.tgz

# Or pull & run the official headless GHCR container (Node 22 + FFmpeg, zero browser, for gemini-api & local FFmpeg tools)
docker pull ghcr.io/lsy456/flowmusic-mcp:latest
docker run --rm -p 3847:3847 -e FLOW_MUSIC_MCP_TOKEN=change-me -e GEMINI_API_KEY=$GEMINI_API_KEY -v "${PWD}/out:/workspace" ghcr.io/lsy456/flowmusic-mcp:latest
```

### Build from Source

```bash
git clone https://github.com/LSY456/flowmusic-mcp.git
cd flowmusic-mcp
npm ci
npm run build
```

### Optional `ffmpeg` Alignment & Fallback Strategy (No `ffmpeg` Required for Core Usage)

- **Recommended version**: **FFmpeg `>= 5.0`** (tested on **FFmpeg `7.x`**, bundled with `ffprobe`) for `--fit-duration`, `--target-lufs`, and automatic duration backfill.
- **Running without `ffmpeg`**: All core features (`doctor`, `auth`, `credits`, `history`, `generate`, `download`, `recover`, and async MCP `flowmusic_submit` / `flowmusic_job_status`) work **100% without `ffmpeg`**. Simply omit `--fit-duration` and `--target-lufs` to receive the raw high-quality MP3/WAV track, then trim or mix in `gflow_video_assemble`, CapCut, or Premiere.
- **Quick install (recommended)**:
  - Windows: `winget install Gyan.FFmpeg`
  - macOS: `brew install ffmpeg`
  - Ubuntu/Debian: `sudo apt install ffmpeg`

---

## CLI Usage

### 1. Environment & Canary Diagnostics (0 Credits)

```bash
# Local environment, browser, proxy, and budget check
flowmusic doctor

# Zero-credit read-only canary against live Flow Music & Gemini Music anchors
flowmusic doctor --deep
flowmusic doctor --deep --provider gemini-music --json
```

### 2. Sign In to Persistent Browser Profile

```powershell
# Windows PowerShell example (use export on macOS/Linux)
$env:FLOW_MUSIC_PROXY = "http://127.0.0.1:7897"
flowmusic auth login --provider flowmusic
flowmusic auth login --provider gemini-music
```

### 3. Credits, History, Generation & Recovery

```powershell
# Inspect Flow Music credits and track history (0 credits)
flowmusic credits --provider flowmusic
flowmusic history --provider flowmusic --limit 10

# 1) Zero-cost preflight: check prompt preset, total budget, sandbox, and local ffmpeg
flowmusic generate `
  --provider gemini-music `
  --title "Product Launch 30s" `
  --bgm-preset cinematic `
  --prompt "modern ambient synth pulse" `
  --duration 30 `
  --fit-duration `
  --target-lufs=-20 `
  --variants 2 `
  --out ./bgm-output/launch.mp3 `
  --dry-run

# 2) Generate 2 sequential variants, trim + fade to 30s, normalize to -20 LUFS (48 kHz)
flowmusic generate `
  --provider gemini-music `
  --title "Product Launch 30s" `
  --bgm-preset cinematic `
  --prompt "modern ambient synth pulse" `
  --duration 30 `
  --fit-duration `
  --target-lufs=-20 `
  --variants 2 `
  --out ./bgm-output/launch.mp3

# 3) Generate on Flow Music (5 credits/track, supports --format wav or mp3)
flowmusic generate `
  --provider flowmusic `
  --title "Vlog Sunset BGM" `
  --bgm-preset vlog `
  --prompt "warm acoustic guitar and soft piano, 92 bpm" `
  --duration 30 `
  --fit-duration `
  --target-lufs=-20 `
  --out-dir ./bgm-output

# 4) Download & post-process an existing track at 0 credits
flowmusic download --provider flowmusic --track-id <clip_id> --out ./bgm-15s.mp3 --fit-duration 15 --target-lufs=-20

# 5) Recover interrupted jobs from local ledger without spending credits again
flowmusic recover --provider flowmusic --download-dir ./bgm-output
```

---

## Video BGM Handoff (`gflow-cli` & `ffmpeg`)

Both `generate` and `download` return a standardized `gflowAudio` object (`audioPath`, `trackId`, `title`, `format`, `mimeType`, `durationSeconds`, `instrumental`, `provider`) ready for `gflow_video_assemble`:

```json
{
  "clips": ["C:/path/to/video-clip.mp4"],
  "music": "<gflowAudio.audioPath>",
  "music_volume": 0.35,
  "duck": true,
  "out_file": "final-with-bgm.mp4"
}
```

> **Note**: `gflow_video_assemble` expects `out_file` to be a relative path inside `gflow-cli`'s configured output directory and requires `pip install gflow-cli[chain]` (PyAV). Without PyAV, you can mux locally with `ffmpeg`:
> ```bash
> ffmpeg -y -i clip.mp4 -i <audioPath> -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k -shortest final.mp4
> ```

---

## MCP Server Configuration

### Antigravity / Cursor / Claude Desktop

```json
{
  "mcpServers": {
    "flowmusic": {
      "command": "npx",
      "args": [
        "-y",
        "https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.0/flowmusic-mcp-2.1.0.tgz",
        "mcp"
      ],
      "env": {
        "FLOW_MUSIC_PROXY": "http://127.0.0.1:7897",
        "FLOW_MUSIC_MAX_CREDITS": "10",
        "FLOW_MUSIC_MAX_USD": "1.0"
      }
    }
  }
}
```

Read-only / zero-spend mode (append `"--no-spend"` to `args`; physically omits `flowmusic_generate`, `flowmusic_submit`, and `flowmusic_score_video`, keeping all 12 zero-spend tools):

```json
{
  "mcpServers": {
    "flowmusic-readonly": {
      "command": "npx",
      "args": [
        "-y",
        "https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.0/flowmusic-mcp-2.1.0.tgz",
        "mcp",
        "--no-spend"
      ],
      "env": {
        "FLOW_MUSIC_PROXY": "http://127.0.0.1:7897"
      }
    }
  }
}
```

### MCP Tools Overview

| Tool | Spends Credits | Key Annotations | Purpose |
| :--- | :---: | :--- | :--- |
| `flowmusic_doctor` | No | `readOnlyHint: true` | Inspect Node.js, browser, proxy, pool, sandboxes, and budget config |
| `flowmusic_list_providers` | No | `readOnlyHint: true` | List supported providers (`flowmusic`, `gemini-music`, `gemini-api`) and protocol readiness |
| `flowmusic_queue_status` | No | `readOnlyHint: true` | Inspect serial task queue state and recent history |
| `flowmusic_job_status` | No | `readOnlyHint: true` | Poll async `submit` / `score_video(async:true)` job status & result (with `jobs.jsonl` restart fallback) |
| `flowmusic_credits` | No | `readOnlyHint: true` | Query remaining credits |
| `flowmusic_list_tracks` | No | `readOnlyHint: true` | List recent generated tracks |
| `flowmusic_recover` | No | `destructiveHint: false` | Match unfinished ledger jobs to remote tracks & optionally download |
| `flowmusic_download` | No | `destructiveHint: false` | Download an existing track (+ optional trim/loop/loudnorm) |
| `flowmusic_mix` | No | `destructiveHint: false` | Mix local video + BGM (+ optional voiceover) with replace-audio or sidechain ducking |
| `flowmusic_library_search` | No | `readOnlyHint: true` | Search local reusable BGM asset library (`~/.flowmusic-mcp/library.json`) by mood/tags/duration |
| `flowmusic_beats` | No | `readOnlyHint: true` | Detect beat/onset timestamps & estimated BPM from local audio via `ffmpeg` (`beats.json`) |
| `flowmusic_beat_cut` | No | `destructiveHint: false` | Auto-cut and assemble multiple video clips synced to BGM beat/downbeat markers via `ffmpeg` |
| `flowmusic_generate` | Yes | `destructiveHint: true` | Synchronous generation (+ `dryRun`, `variants`, `fitDuration`, `targetLufs`, `Lyria 4` options, progress) |
| `flowmusic_submit` | Yes | `destructiveHint: true` | Async single/variant submission returning `jobId` immediately to prevent client timeouts |
| `flowmusic_score_video` | Yes | `destructiveHint: true` | Multi-scene Cue Sheet (`segments` / `clipPaths` / `gflowManifestPath` + `singleArc`, progress & `async: true`) |

---

## Built-in Agent Skill & Antigravity Plugin

The repository and release tarball ship [`plugin.json`](./plugin.json), [`mcp_config.json`](./mcp_config.json), [`assets/logo.svg`](./assets/logo.svg), and [`skills/flowmusic-bgm/SKILL.md`](./skills/flowmusic-bgm/SKILL.md) as a ready-to-load Antigravity Plugin bundle (install in one step via `flowmusic plugin install --target antigravity`). You can also run Streamable HTTP MCP (`flowmusic mcp --http --port 3847`) or audition your local BGM library in a zero-dependency web UI (`flowmusic preview --port 3848`).

---

## Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `FLOW_MUSIC_PROXY` | Browser & network proxy URL (highest priority) | None |
| `GFLOW_CLI_BROWSER_PROXY` | Proxy fallback (compatible with `gflow-cli`) | None |
| `HTTPS_PROXY` | Proxy fallback | None |
| `FLOW_MUSIC_USER_DATA_DIR` | Persistent Chrome/Edge profile directory | `~/.flowmusic-mcp/chrome-profile` |
| `FLOW_MUSIC_LEDGER_PATH` | Local billing job JSONL ledger path | `~/.flowmusic-mcp/jobs.jsonl` |
| `FLOW_MUSIC_BROWSER_IDLE_MS` | MCP browser pool idle TTL in ms (`0` = close immediately) | `180000` |
| `FLOW_MUSIC_CHROME_PATH` | Explicit local Chrome/Edge executable path | Auto-detect |
| `FLOW_MUSIC_CDP_URL` | Optional existing Chrome CDP URL to attach to | None |
| `FLOW_MUSIC_FFMPEG_PATH` | Explicit `ffmpeg` binary path (`--fit-duration` / `--target-lufs`) | `ffmpeg` in `PATH` |
| `FLOW_MUSIC_FFPROBE_PATH` | Explicit `ffprobe` binary path (duration backfill) | Sibling of `ffmpeg` or `PATH` |
| `FLOW_MUSIC_ALLOWED_OUTPUT_DIR` | Optional sandbox root directory for local audio/video writes | Unrestricted |
| `FLOW_MUSIC_ALLOWED_INPUT_DIR` | Optional allowlist (comma/semicolon-separated) for local input file reads | Unrestricted |
| `FLOW_MUSIC_MAX_CREDITS` | Max estimated credits allowed per command/call | `10` |
| `FLOW_MUSIC_MAX_USD` | Max estimated USD allowed per official `gemini-api` call | `1.0` |
| `FLOW_MUSIC_ALLOW_PAID_API` | Allow `--provider auto` to route to paid `gemini-api` (`1` / `true`) | `false` |
| `FLOW_MUSIC_NO_SPEND` | Set to `1` / `true` to disable all credit-spending tools | `false` |
| `GEMINI_API_KEY` | Optional Paid Tier Google AI Studio API key for headless `gemini-api` (`Lyria 3.5` / `Lyria 4`) | None |
| `FLOW_MUSIC_LIBRARY_PATH` | Local reusable BGM asset library JSON path | `~/.flowmusic-mcp/library.json` |
| `FLOW_MUSIC_MCP_TOKEN` | Bearer token for `flowmusic mcp --http` (required on non-loopback hosts) | None |

---

## Protocol Probe (Sanitized Diagnostics)

```bash
flowmusic probe --provider flowmusic
flowmusic probe --provider gemini-music
```

Sanitized network logs are written to `./.probe-logs/` (excluded in `.gitignore` and `.npmignore`; cookies, `Authorization` headers, and sensitive query tokens are stripped automatically).

---

## Documentation & Community

- Architecture & protocol specification: [`SPEC.md`](./SPEC.md)
- Release history: [`CHANGELOG.md`](./CHANGELOG.md)
- Contributing & OIDC release guide: [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- Security policy: [`SECURITY.md`](./SECURITY.md)
- License: [MIT](./LICENSE)
