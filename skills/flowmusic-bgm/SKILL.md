---
name: flowmusic-bgm
description: Safe video background music (BGM) orchestration workflow using flowmusic-mcp (Google Flow Music, Gemini Music, and official headless Gemini API Lyria 3.5 / Lyria 4) with gflow-cli movie.toml scoring and beat-cut PV editing. Use when generating, trimming, scoring, beat-cutting, or recovering background music for videos while preventing duplicate credit charges and client timeouts.
---

# flowmusic-mcp Video BGM Workflow

Use this skill whenever an agent generates background music via `flowmusic-mcp` (especially together with `gflow-cli` video assembly tools).

## Non-Negotiable Billing Safety Rules

1. **Never auto-retry a failed or timed-out generation.** If `charged` is `"yes"` or `"maybe"`, call `flowmusic_recover` (or `flowmusic_list_tracks`) first to locate the already-created track and download it with `flowmusic_download` (0 credits).
2. **Always run a zero-cost preflight before spending credits.** Check `flowmusic_doctor` (or `flowmusic_credits`) and run `flowmusic_submit` / `flowmusic_generate` with `dryRun: true` first to validate output paths, total budget (`FLOW_MUSIC_MAX_CREDITS`), and local `ffmpeg`.
3. **Prefer async submission (`flowmusic_submit` or `flowmusic_score_video` with `async: true`) + `flowmusic_job_status` for MCP calls.** Single-track and multi-scene music generation frequently take 40–180 seconds; async submission returns a `jobId` immediately after zero-cost preflight validation and avoids MCP client tool timeouts.

## Provider Selection

- **`gemini-music`** (0 credits, default `estimatedCredits: 0`): Best for free BGM drafts and rapid iteration. Note that Gemini often produces ~60s tracks regardless of `durationSeconds`; pass `fitDuration: true` with `durationSeconds` to trim and fade out cleanly using local `ffmpeg`.
- **`flowmusic`** (5 credits/track): Best for higher-precision styling, WAV output (`format: "wav"`), and built-in track history (`flowmusic_list_tracks`).
- **`gemini-api`** (headless official Gemini Interactions API `/v1beta/interactions` via `GEMINI_API_KEY`, Paid Tier required): Zero browser / zero DOM drift; sends native `response_format` (`audio/wav` or `audio/mp3`), reports `estimatedUsdCost`, and supports `lyria-3-clip-preview` (<=30s clips, `$0.04`), `lyria-3.5` (multimodal `matchImagePath` or auto-extracted video frame + text, `$0.08`), and `lyria-4` (`$0.10/turn`, full songs, `referenceAudioPath` 3s..300s instrumental audio conditioning, `previousInteractionId` multi-turn editing, and structured Markdown `songPlan` + `savePlan` sidecar).
- **`auto`** (`tier: "draft" | "studio"`): Pre-submit policy router (never retries or switches providers after spend). Refuses to silently route to paid `gemini-api` unless `allowPaidApi: true` (`--allow-paid-api` or `FLOW_MUSIC_ALLOW_PAID_API=true`) is explicitly set; otherwise defaults to free `gemini-music` for `draft` and `flowmusic` for `studio` / WAV. Paid API calls are also guarded by `FLOW_MUSIC_MAX_USD` (default `$1.00`).
- **Multi-scene videos & `gflow-cli` projects**: Use `flowmusic_score_video` (always with `dryRun: true` first, then `async: true` + `flowmusic_job_status` for multi-act runs) with `segments`, `clipPaths`, or `gflowManifestPath` (`movie.toml`); pass `singleArc: true` on `<=60s` PVs to score all scenes in a single unified track (consistent key/BPM, 1 track cost). Pair with `flowmusic_beat_cut` (0 credits) to cut multiple video clips directly on musical downbeats.

## Standard End-to-End Flow

0. **Check local reusable BGM library first (0 credits)**:
   - Call `flowmusic_library_search` with mood/style/instrument keywords (and optional `localOnly: true` or `bgmPreset`) before generating a new track.
   - If a matching track has `fileExists: true`, reuse its `localPath` directly in `flowmusic_mix` or `gflow_video_assemble` (0 credits, instant). If `fileExists: false`, re-download it for free via `flowmusic_download`.
1. **Environment & balance check (0 credits)**:
   - Call `flowmusic_doctor` (and `flowmusic_credits` when using `flowmusic`).
2. **Preflight check (0 credits)**:
   - Call `flowmusic_submit` with `dryRun: true`, desired `provider`, `bgmPreset` (`vlog` | `cinematic` | `upbeat` | `ambient`), `durationSeconds`, `fitDuration: true`, optional `targetLufs: -20` (for voiceover-friendly BGM), `variants` (`1..5`), and `outputDir` or `outputPath`.
3. **Submit async generation**:
   - Call `flowmusic_submit` with `dryRun: false` (omit `dryRun`) and save the returned `jobId`.
4. **Poll until terminal state**:
   - Poll `flowmusic_job_status` with `{ "jobId": "<jobId>" }` every 10–15 seconds until `status` is `"succeeded"` or `"failed"`.
   - If the MCP server restarted mid-run, `flowmusic_job_status` automatically falls back to the local `~/.flowmusic-mcp/jobs.jsonl` ledger using the same `jobId`.
5. **Handoff to `gflow-cli` or native `flowmusic_mix`**:
   - For zero-dependency local video + BGM muxing (replacing noisy original audio or sidechain-ducking under voiceover), call `flowmusic_mix` (`videoPath`, `bgmPath: result.gflowAudio.audioPath`, `outputPath`, `replaceAudio: true` for live wallpapers or `voiceoverPath` + `duck: true` for narrated videos).
   - Or call `gflow_video_assemble` with `clips`, `music: result.gflowAudio.audioPath`, `music_volume`, `duck`, and relative `out_file`.

## Failure & Drift Handling

- `AUTH_REQUIRED`: Ask the user to run `flowmusic auth login --provider <provider>`.
- `SITE_DRIFT`: Ask the user to run `flowmusic doctor --deep` to confirm whether the web UI/API changed.
- `INSUFFICIENT_CREDITS` / `BUDGET_LIMIT_EXCEEDED`: Switch to `gemini-music` (0 credits) or ask the user before raising `FLOW_MUSIC_MAX_CREDITS`.
- `TASK_FAILED` with `charged: "yes" | "maybe"`: Call `flowmusic_recover` first; never blindly resubmit.
