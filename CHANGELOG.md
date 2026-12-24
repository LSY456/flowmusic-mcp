# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [2.1.2] - 2026-12-24

### Fixed
- Fixed `--single-arc` (`collapseSegmentsToSingleArc` in `src/core/score.ts`) unconditionally setting `reuseLocal: true` on the collapsed segment, which previously overrode top-level `--no-reuse-local` / `reuseLocal: false` and caused `flowmusic score` / `flowmusic_score_video` to reuse cached library tracks instead of generating fresh audio.

## [2.1.1] - 2026-12-22

### Fixed
- Fixed multi-arch `linux/arm64` GHCR container builds hanging under QEMU Node 22 emulation by running `npm ci` and `npm run build` on native `FROM --platform=$BUILDPLATFORM node:22-alpine` stages (`builder` and `prod-deps`, zero native C++ deps) and copying `dist/` + `node_modules/` into the target-arch Alpine runtime stage.
- Added `timeout-minutes: 20` guard to `.github/workflows/release.yml` to prevent stalled release runs.

## [2.1.0] - 2026-12-21

### Added
- **Multi-Scene Score Progress Notifications & Async Anti-Timeout Mode**:
  - `executeCueSheetScore` (`src/core/score.ts`) now emits structured `CueSheetProgressEvent` updates across planning, per-segment reuse/generation, `acrossfade` stitching, and final video muxing, while propagating `<jobId>:seg<n>` keys into `jobs.jsonl`.
  - `flowmusic_score_video` now streams MCP `notifications/progress` in synchronous mode and supports `async: true` (validated up front at zero cost via `planCueSheet()`, returning a `jobId` immediately for polling via `flowmusic_job_status` with restart-resilient ledger fallback — keeping the 15-tool cap intact).
- **Automated Multi-Arch GHCR Official Container Publishing**:
  - `.github/workflows/release.yml` now builds and smoke-tests the headless `Dockerfile` (`doctor`, `ffmpeg`, `/workspace` dry-run) and publishes multi-arch (`linux/amd64`, `linux/arm64`) container images to `ghcr.io/lsy456/flowmusic-mcp:<version>` and `:latest` without requiring an npm account.

### Changed
- Synchronized `package.json`, `plugin.json`, `server.json`, `skills/flowmusic-bgm/SKILL.md`, `README.md`, and `README.zh-CN.md` to `v2.1.0` (updating architecture diagrams, 15-tool inventory including `flowmusic_beat_cut`, `ghcr.io` quick-start instructions, and `v2.0`+ security/budget environment variables).

## [2.0.0] - 2026-12-20

Major ecosystem release consolidating `v1.4`–`v2.0`: full official `Lyria 4` protocol alignment, native `gflow-cli` `movie.toml` manifest integration, single-arc unified scoring, zero-credit beat-synced auto-cut PV editing, headless Docker containerization, and official MCP Registry metadata.

### Added
- **Headless Docker Container & Official MCP Registry Metadata (`v2.0`)**:
  - Added multi-stage `Dockerfile` (`node:22-alpine` + `ffmpeg`, non-root `USER node`, `/healthz` `HEALTHCHECK`, dual input/output `/workspace` sandbox, `FLOW_MUSIC_MCP_TOKEN`) and `.dockerignore` for cloud agents and CI pipelines.
  - Added `server.json` conforming to the official MCP Registry schema (`io.github.LSY456/flowmusic-mcp`) paired with `package.json` `mcpName` ownership field.
  - Hardened security and billing boundaries: added `FLOW_MUSIC_ALLOWED_INPUT_DIR` input-file sandbox (with symlink resolution), `FLOW_MUSIC_MAX_USD` USD budget guard for official `gemini-api`, explicit `--allow-paid-api` / `FLOW_MUSIC_ALLOW_PAID_API` opt-in for `--provider auto` paid routing, conservative `verified: false` provenance notes with official terms URLs, exact word-boundary scene matching in `gflow-manifest`, `MAX_BEAT_CUT_SEGMENTS` (50) cap in `beat-cut`, and `MAX_SINGLE_ARC_PROMPT_CHARS` (1800) truncation protection in `single-arc`.
- **Beat-Synced Auto-Cut PV Editor (`v1.6`)**:
  - Added zero-credit `flowmusic beat-cut --clips a.mp4,b.mp4 --bgm track.mp3 --out pv.mp4` CLI command and `flowmusic_beat_cut` MCP tool (available under `--no-spend`; 15 MCP tools total, 12 under `--no-spend`): detects BGM beats/downbeats via local `ffmpeg`, slices and round-robin schedules video clips with non-repeating source offsets, and renders a unified beat-synced PV in a single `ffmpeg` pass.
- **Native `gflow-cli` `movie.toml` Manifest Integration & Single-Arc Unified Scoring (`v1.5`)**:
  - Added `--gflow-manifest <movie.toml>` (MCP `gflowManifestPath`) on `flowmusic score` / `flowmusic_score_video`: zero-dependency TOML manifest parser (`src/core/gflow-manifest.ts`) that discovers rendered scene clips (from explicit scene paths, sidecar `state.json`/`handoff.json`, or `output_dir`), probes durations via `ffprobe`, and turns scene descriptions into cue prompts.
  - Added `--single-arc` (MCP `singleArc`) on `flowmusic score` / `flowmusic_score_video`: collapses multi-scene cues into one timestamped unified musical arc (`collapseSegmentsToSingleArc`), cutting multi-act credit spend to a single track while guaranteeing consistent key, tempo, and motif across the entire PV.
- **Official `Lyria 4` Full Protocol & Provenance Audit (`v1.4`)**:
  - `GeminiApiAdapter` now sends explicit `response_format: { type: "audio", mime_type: "audio/wav" | "audio/mp3" }` for native 48 kHz WAV / MP3 output (verified against live Google Interactions API gateway), surfaces actionable Paid Tier upgrade diagnostics when a Free Tier key hits `limit: 0` HTTP 429, extracts structured Markdown **Song Plan & lyrics** (`songPlan`) from `steps[].content` text blocks, and optionally saves `<out>.plan.md` sidecars via `--save-plan` / `savePlan`.
  - Added `--reference-audio <wav|mp3>` (MCP `referenceAudioPath`) for purely instrumental reference conditioning on `lyria-4` (with zero-cost 3s..300s duration & model compatibility preflight and `--provider auto` auto-routing).
  - Added `estimatedUsdCost` (`$0.04` / `$0.08` / `$0.10` per turn) in `gemini-api` dry-run and generation results, plus `provenance` (`model`, `synthId: true`, `c2pa`, `commercialHint`) across generated tracks, `gflowAudio` handoff, and `~/.flowmusic-mcp/library.json`.

## [1.3.0] - 2026-12-18

Includes the full `v1.1`–`v1.3` feature wave: official headless `gemini-api` Lyria adapter & multimodal image/video scoring, multi-clip PV auto-scoring (`score --clips`) & zero-dependency beat detection (`beats`), one-command plugin assembly (`plugin install`), and Flow Music domain migration guard.

### Added
- **Official Headless `gemini-api` Provider & Multimodal Image/Video Scoring (`v1.1`)**:
  - `GeminiApiAdapter` (`src/adapters/gemini-api.ts`): zero-dependency REST client (with HTTP `CONNECT` proxy support) for Google's official Gemini Interactions API (`/v1beta/interactions`) supporting `lyria-3-clip-preview`, `lyria-3.5`, and `lyria-4` (including `previousInteractionId` multi-turn edits and `GET /v1beta/interactions/{id}` re-download) without launching Chrome.
  - `--match-image <img_path>` (MCP `matchImagePath`) and automatic single-frame extraction on `--match-video` for multimodal image+text BGM generation on `lyria-3.5` / `lyria-3-clip-preview`.
  - Updated `--provider auto` router to automatically pick `gemini-api` when `GEMINI_API_KEY` is configured alongside `--match-image` or in headless no-browser environments.
- **Multi-Clip PV Auto-Scoring & Zero-Dependency Beat Detection (`v1.2`)**:
  - `flowmusic score --clips a.mp4,b.mp4,c.mp4 --video-out pv.mp4` (and MCP `flowmusic_score_video` `clipPaths`): auto-probes each clip's duration via `ffprobe`, builds a multi-scene Cue Sheet, stitches crossfaded BGM, concatenates heterogeneous video clips with normalized resolution, and mixes the final PV in one command.
  - `flowmusic beats <audio> [--out beats.json]` & MCP `flowmusic_beats` (zero credits, available under `--no-spend`): pure TypeScript onset/beat & BPM detection over local `ffmpeg` PCM stream for video cut synchronization.
- **Ecosystem Packaging & Domain Migration Guard (`v1.3`)**:
  - `flowmusic plugin install [--target antigravity|claude|cursor|dir] [--no-spend] [--dry-run] [--force]`: one-command safe assembly of `plugin.json`, `mcp_config.json`, `assets/logo.svg`, and `skills/flowmusic-bgm/SKILL.md` (never touches host `config.json`).
  - Early-warning Flow Music domain migration detector (`detectFlowMusicDomainMigration`) inside `doctor --deep` to alert immediately if `flowmusic.app` redirects to `flow.google.com` or another merged host.

## [1.0.0] - 2026-12-17

First stable release — evolves `flowmusic-mcp` from a single-track browser bridge into a full **Video-Aware BGM Orchestrator** with local asset reuse, multi-scene Cue Sheets, Streamable HTTP MCP, local web preview, and Antigravity Plugin packaging.

### Added
- **M1 Video-Aware Audio Engine** (zero new npm dependencies, powered by local FFmpeg `>= 5.0`):
  - `--match-video <mp4>` (MCP `matchVideoPath`) on `generate` and `download`: auto-probes local video duration via `ffprobe` and fits generated/downloaded BGM to match.
  - `--seamless-loop` (MCP `seamlessLoop`): creates tail-to-head crossfaded seamless loops ideal for live wallpapers and 3D looping animations without fade-out silence gaps.
  - `--loop-crossfade` (MCP `loopCrossfade`): seamlessly extends tracks shorter than the target video duration.
  - `flowmusic mix` CLI command & `flowmusic_mix` MCP tool (zero credits, available under `--no-spend`): mixes video + BGM (+ optional voiceover) with `--replace-audio` or `sidechaincompress` automatic ducking.
- Hardened Gemini `Upload & tools` selector fallback against upcoming Gemini UI changes.
- **M2 Local Reusable BGM Asset Library** (zero native dependencies, `~/.flowmusic-mcp/library.json`):
  - Auto-indexes generated, downloaded, and listed tracks with automatic style/instrument tagging and mix usage tracking.
  - `flowmusic library list | search <query> | tag <trackId> | sync` CLI commands for offline zero-credit reuse (with Chinese/English synonym expansion and ledger/remote sync).
  - `flowmusic_library_search` read-only MCP tool (registered in both normal and `--no-spend` modes) + updated `flowmusic-bgm` Agent Skill to check local assets before spending credits.
- **M3 Strategy Router & Multi-Scene Cue Sheet**:
  - `--provider auto` + `--tier draft|studio` (`src/core/router.ts`): pre-submit routing by tier, format (WAV), and remaining budget (never auto-retries or switches providers after a spend attempt).
  - `flowmusic score --plan <cue.json> --out <bgm.mp3>` CLI command & `flowmusic_score_video` MCP tool (omitted under `--no-spend`): orchestrates 1..12 video scenes with zero-credit local library reuse, up-front total budget guard, `acrossfade` stitching, and optional direct video mixing.
- **M4 Streamable HTTP MCP, Local Web Preview & Antigravity Plugin**:
  - `flowmusic mcp --http [--port 3847] [--host 127.0.0.1] [--token <secret>]`: Streamable HTTP MCP server sharing the single-worker queue, budget guard, and browser session pool (refuses non-loopback binding without a Bearer token).
  - `flowmusic preview [--port 3848]`: zero-dependency local web UI to search, audition (with HTTP Range streaming), favorite, and copy paths from `~/.flowmusic-mcp/library.json`.
  - Antigravity Plugin packaging (`plugin.json`, `mcp_config.json`, `assets/logo.svg`, plus existing `skills/flowmusic-bgm/SKILL.md`), all included in the npm release tarball.

## [0.3.1] - 2026-12-14

### Fixed
- Wait for Gemini's lazily mounted `Upload & tools` button (up to 8s) and tools menu items (up to 4s) in both `healthCheck()` and `generate()`, and abort with `SITE_DRIFT` (`charged: "no"`) if `Create music` cannot be selected instead of sending a plain chat prompt.

### Changed
- Published formal bilingual documentation: English [`README.md`](./README.md) and Simplified Chinese [`README.zh-CN.md`](./README.zh-CN.md) (both shipped in the release tarball), including Live Showcase media links, FFmpeg `>= 5.0` (verified `7.x`) alignment, and no-FFmpeg fallback instructions.

## [0.3.0] - 2026-12-13

### Added
- `ffprobe` duration probing (`probeAudioDurationSeconds`) to backfill accurate `durationSeconds` on generated/downloaded/post-processed audio (zero new dependencies).
- Voiceover-friendly loudness normalization (`--target-lufs <lufs>` / MCP `targetLufs`, `-40..-5` LUFS) merged into a single `ffmpeg` filter chain with `--fit-duration` to avoid double re-encoding (pins `-ar 48000` to prevent 192 kHz WAV bloat).
- Built-in Agent Skill (`skills/flowmusic-bgm/SKILL.md`, shipped in npm tarball) encoding the billing-safe `dry-run` -> `flowmusic_submit` -> `flowmusic_job_status` -> `gflow_video_assemble` (plus `ffmpeg` fallback) workflow, plus architecture diagram in `README.md`.
- npm OIDC Trusted Publishing support in `.github/workflows/release.yml` (`vars.NPM_TRUSTED_PUBLISHING == "true"`, with `NPM_TOKEN` and GitHub-Release-only fallback) and release guide in `CONTRIBUTING.md`.

### Changed
- Flow Music `doctor --deep` download canary now prefers `HEAD` (falling back to `Range` `GET` on HTTP 405 and calling `dispose()`) to avoid downloading the entire MP3 body during health checks.

### Fixed
- Propagated `flowmusic_submit`'s `jobId` into `jobs.jsonl` (`jobKey` / `<jobId>:v<n>`) so `flowmusic_job_status` accurately recovers both single-variant and multi-variant tracks and errors after an MCP server restart.

## [0.2.0] - 2026-12-13

### Added
- MCP async two-step tools `flowmusic_submit` + `flowmusic_job_status` (with local ledger fallback) to avoid client timeouts on long-running music generations; `flowmusic_submit` is omitted under `--no-spend`.
- MCP standard `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) across all 10 tools (migrated from deprecated `server.tool` to `server.registerTool`) plus optional `notifications/progress` updates on `flowmusic_generate`.
- `generate --fit-duration` / `download --fit-duration <seconds>` (and MCP `fitDuration` / `fitDurationSeconds`): trim and fade out downloaded audio to exact target duration using local `ffmpeg` (atomic replace, preserves original file on error, zero new npm dependencies).
- `generate --dry-run` (and MCP `dryRun: true`): validate arguments, output sandbox, `FLOW_MUSIC_MAX_CREDITS` budget, and local `ffmpeg` without launching a browser or spending credits.
- `generate --variants <n>` (and MCP `variants`, `1..5`): sequential multi-variant generation with up-front total budget checks, `-v1`/`-v2` non-colliding filenames, and partial-success preservation in error details.
- `flowmusic doctor --deep [--provider <id>]`: zero-credit, read-only canary checks that report `PASS` / `DRIFT` / `AUTH_REQUIRED` / `NETWORK_ERROR` per provider.
- Optional `healthCheck()` on provider adapters (Flow Music: credits, history and download shapes; Gemini: prompt textbox, tools button, Create music menu item).
- New structured error codes: `SITE_DRIFT`, `NETWORK_ERROR`, `RATE_LIMITED`, `INSUFFICIENT_CREDITS`.

### Changed
- Upgraded GitHub Actions `actions/checkout` and `actions/setup-node` to `v7` in `ci.yml` and `release.yml` (resolving Node 20 runner deprecation warnings).
- HTTP 404/410 on verified Flow Music endpoints is now `SITE_DRIFT`; HTTP 429 is `RATE_LIMITED`; proxy/network failures are `NETWORK_ERROR` (the `charged` value and recovery hints are preserved).
- Flow Music generation is blocked before submission with `INSUFFICIENT_CREDITS` when the balance is 0.

## [0.1.0] - 2026-12-12

First public release.

### Added
- CLI commands: `auth login|status`, `doctor`, `probe`, `credits`, `history`, `generate`, `download`, `recover`, `mcp`.
- MCP tools: `flowmusic_list_providers`, `flowmusic_doctor`, `flowmusic_credits`, `flowmusic_list_tracks`, `flowmusic_generate`, `flowmusic_download`, `flowmusic_recover`, `flowmusic_queue_status`.
- Flow Music adapter: credits, history, generation (5 credits per song) and MP3/WAV download.
- Gemini Music adapter: generation and MP3 download through the Gemini web UI.
- Billing safety: single-worker serial queue with no automatic retry for billed tasks, `FLOW_MUSIC_MAX_CREDITS` cap, `--no-spend` mode that does not register spending tools.
- Local job ledger (`~/.flowmusic-mcp/jobs.jsonl`) with atomic compaction and `recover` to avoid paying twice.
- `gflowAudio` output block for handoff to `gflow-cli`, plus BGM presets.
- Browser session pool with idle reuse (`FLOW_MUSIC_BROWSER_IDLE_MS`).
- Proxy support (`FLOW_MUSIC_PROXY` > `GFLOW_CLI_BROWSER_PROXY` > `HTTPS_PROXY`) with credential redaction.
- Output path validation and optional `FLOW_MUSIC_ALLOWED_OUTPUT_DIR` sandbox.
- CI on Ubuntu, Windows and macOS (Node 22, plus Node 24 on Ubuntu).

### Known limitations
- Both integrations rely on private web endpoints and DOM selectors that may change without notice.
- Gemini Music ignores `--duration`; a 30 s request returned a 62 s track in live testing.
