---
name: flowmusic-bgm
description: Safe video background music (BGM) generation workflow using flowmusic-mcp (Google Flow Music & Gemini Music Lyria 3.5) and handoff to gflow-cli. Use when generating, trimming, or recovering background music for videos while preventing duplicate credit charges and client timeouts.
---

# flowmusic-mcp Video BGM Workflow

Use this skill whenever an agent generates background music via `flowmusic-mcp` (especially together with `gflow-cli` video assembly tools).

## Non-Negotiable Billing Safety Rules

1. **Never auto-retry a failed or timed-out generation.** If `charged` is `"yes"` or `"maybe"`, call `flowmusic_recover` (or `flowmusic_list_tracks`) first to locate the already-created track and download it with `flowmusic_download` (0 credits).
2. **Always run a zero-cost preflight before spending credits.** Check `flowmusic_doctor` (or `flowmusic_credits`) and run `flowmusic_submit` / `flowmusic_generate` with `dryRun: true` first to validate output paths, total budget (`FLOW_MUSIC_MAX_CREDITS`), and local `ffmpeg`.
3. **Prefer `flowmusic_submit` + `flowmusic_job_status` for MCP calls.** Music generation frequently takes 40–90 seconds; async submission returns a `jobId` immediately and avoids MCP client tool timeouts.

## Provider Selection

- **`gemini-music`** (0 credits, default `estimatedCredits: 0`): Best for free BGM drafts and rapid iteration. Note that Gemini often produces ~60s tracks regardless of `durationSeconds`; pass `fitDuration: true` with `durationSeconds` to trim and fade out cleanly using local `ffmpeg`.
- **`flowmusic`** (5 credits/track): Best for higher-precision styling, WAV output (`format: "wav"`), and built-in track history (`flowmusic_list_tracks`).

## Standard End-to-End Flow

1. **Environment & balance check (0 credits)**:
   - Call `flowmusic_doctor` (and `flowmusic_credits` when using `flowmusic`).
2. **Preflight check (0 credits)**:
   - Call `flowmusic_submit` with `dryRun: true`, desired `provider`, `bgmPreset` (`vlog` | `cinematic` | `upbeat` | `ambient`), `durationSeconds`, `fitDuration: true`, optional `targetLufs: -20` (for voiceover-friendly BGM), `variants` (`1..5`), and `outputDir` or `outputPath`.
3. **Submit async generation**:
   - Call `flowmusic_submit` with `dryRun: false` (omit `dryRun`) and save the returned `jobId`.
4. **Poll until terminal state**:
   - Poll `flowmusic_job_status` with `{ "jobId": "<jobId>" }` every 10–15 seconds until `status` is `"succeeded"` or `"failed"`.
   - If the MCP server restarted mid-run, `flowmusic_job_status` automatically falls back to the local `~/.flowmusic-mcp/jobs.jsonl` ledger using the same `jobId`.
5. **Handoff to `gflow-cli` (`gflow_video_assemble`)**:
   - Call `gflow_video_assemble` with:
     - `clips`: array of local video file paths or catalog video IDs;
     - `music`: `result.gflowAudio.audioPath` (or `result.tracks[i].localPath` for multi-variant picks);
     - `music_volume`: `0.3`–`0.35` (default `0.3`), `duck: true` when combining with `voiceover`;
     - `out_file`: **relative filename** inside `gflow-cli`'s configured output directory (do not pass an absolute path outside it).
   - If `gflow_video_assemble` reports PyAV is missing (`pip install gflow-cli[chain]`), fall back locally with zero-cost `ffmpeg`:
     `ffmpeg -y -i <clip.mp4> -i <gflowAudio.audioPath> -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k -shortest <out.mp4>`

## Failure & Drift Handling

- `AUTH_REQUIRED`: Ask the user to run `flowmusic auth login --provider <provider>`.
- `SITE_DRIFT`: Ask the user to run `flowmusic doctor --deep` to confirm whether the web UI/API changed.
- `INSUFFICIENT_CREDITS` / `BUDGET_LIMIT_EXCEEDED`: Switch to `gemini-music` (0 credits) or ask the user before raising `FLOW_MUSIC_MAX_CREDITS`.
- `TASK_FAILED` with `charged: "yes" | "maybe"`: Call `flowmusic_recover` first; never blindly resubmit.
