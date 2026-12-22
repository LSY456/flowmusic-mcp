# flowmusic-mcp

[English](./README.md) | **简体中文**

[![CI](https://github.com/LSY456/flowmusic-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LSY456/flowmusic-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/LSY456/flowmusic-mcp)](https://github.com/LSY456/flowmusic-mcp/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

> **非官方声明（Unofficial Notice）**：`flowmusic-mcp` 是独立开源社区项目，与 Google、Google DeepMind、Flow Music 或 Gemini 无任何官方关联、背书或合作关系。请严格遵守目标服务的使用条款，并妥善保管个人登录态。

开源 TypeScript **CLI 与 MCP Server**，定位为 **计费安全的视频感知型 AI 配乐编排器**：既可通过本机已安装的 Chrome / Edge（`playwright-core` CDP 协议）驱动 **Google Flow Music** (`https://www.flowmusic.app`，5 积分，MP3/WAV) 与 **Gemini Music** (`https://gemini.google.com/music`，0 积分，MP3)，也可免浏览器直连官方无头 **Gemini Interactions API**（`/v1beta/interactions`，`Lyria 3.5` / `Lyria 4` 原生 WAV + Song Plan），并深度打通 `gflow-cli` `movie.toml` 多镜头配乐与 `beat-cut` 节拍自动卡点混剪。

---

## 实机成片演示（Live Showcase）

由 **Antigravity + `gflow-cli` + `flowmusic-mcp`** 端到端实机生成（`1280×720`、`24 fps`、`8.0s`、`48 kHz` AAC、`-16 LUFS` 纯音乐 BGM 替换原视频杂音）：

[![动态壁纸配乐实机演示](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_showcase_cover.jpg)](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_wallpaper_v3_raw_with_bgm.mp4)

> 点击上方预览图（或直接 [查看 / 下载 8 秒带配乐 MP4 成片](https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.1/elysia_wallpaper_v3_raw_with_bgm.mp4)）试听由 `flowmusic-mcp` 替换后的高品质配乐效果。

**24 秒原创长音频实机试听（纯音频，`-16 LUFS`、`48 kHz`）**：
- **整首 24 秒交响主配乐（Flow Music Studio）**：[在线试听 / 下载 `celestial_observatory_symphony_24s.mp3`](https://github.com/LSY456/flowmusic-mcp/releases/download/v1.3.0/celestial_observatory_symphony_24s.mp3)
- **三幕自动交叉淡化 24 秒长配乐（`flowmusic score --clips`，Gemini Music 0 积分生成）**：[在线试听 / 下载 `celestial_score_3acts_24s.mp3`](https://github.com/LSY456/flowmusic-mcp/releases/download/v1.3.0/celestial_score_3acts_24s.mp3)

---

## 核心特性

- **零本地 C++ 编译依赖**：纯 Node.js 22+ ESM + TypeScript，跨 Windows / macOS / Linux 开箱即用。
- **三引擎融合（`flowmusic`、`gemini-music` 与官方无头 `gemini-api`）**：
  - 浏览器通道复用本机 Chrome / Edge（独立持久化 `~/.flowmusic-mcp/chrome-profile`，免下载 150MB Chromium）接入 **Flow Music**（`5 积分`，MP3/WAV）与 **Gemini Music**（`0 积分`，MP3）。
  - 官方无头 **Gemini Interactions API**（`/v1beta/interactions`，配置 `GEMINI_API_KEY` 免浏览器运行）：支持 `lyria-3-clip-preview`、`lyria-3.5`（`--match-image` 多模态看图生曲）及 **`lyria-4`**（原生 `audio/wav` 输出契约、`--reference-audio` 纯器乐参考扩写、`--previous-interaction-id` 多轮精修、结构化 `songPlan` 与 `--save-plan` 侧车落盘、`estimatedUsdCost` 美元成本预估与 SynthID/C2PA `provenance` 溯源标签）。
- **统一代理与凭据脱敏**：按 `FLOW_MUSIC_PROXY` → `GFLOW_CLI_BROWSER_PROXY` → `HTTPS_PROXY` 优先级走代理，日志、`doctor` 与 MCP 输出自动脱敏代理账号密码。
- **积分与并发安全内核**：
  - 单 Worker 串行队列（`SerialTaskQueue`），对 `billed: true` 任务**严格禁止自动重试**。
  - 结构化 `FlowMusicError`，包含 `code`、`charged: "yes" | "no" | "maybe"`、`next_action`。
  - 支持 `--no-spend`（物理不注册任何消耗积分的 MCP 工具）、`FLOW_MUSIC_MAX_CREDITS` 单次总预算拦截与 `--dry-run` 零扣费预检。
  - 本地 JSONL 任务账本（`~/.flowmusic-mcp/jobs.jsonl`，支持原子瘦身）与零积分 `recover` 找回，防止中途超时后重复扣费。
- **视频配乐后处理（零新增 npm 依赖）**：
  - 内置 `--bgm-preset`（`vlog` / `cinematic` / `upbeat` / `ambient`）与 `--variants <1..5>` 串行多变体防覆盖落盘。
  - 基于本机 `ffmpeg` / `ffprobe` 实现 `--fit-duration`（精准裁剪 + 平滑末尾淡出）、`--target-lufs`（人声配乐响度规范化，如 `-20 LUFS`，单次转码锁定 `48 kHz`）以及自动时长回填。
- **抗漂移探测与 MCP 生态体验**：
  - `flowmusic doctor --deep`：零积分只读金丝雀探测（`PASS` / `DRIFT` / `AUTH_REQUIRED` / `NETWORK_ERROR`）。
  - 15 个带标准 `ToolAnnotations`（`readOnlyHint` / `destructiveHint`）的 MCP 工具（`--no-spend` 下保留 12 个零花费工具），支持 Streamable HTTP MCP（`flowmusic mcp --http`）、本地资产试听网页（`flowmusic preview`）、异步 `flowmusic_submit` + `flowmusic_job_status`、多片段 PV 自动分镜配乐（`flowmusic score --clips` / `--gflow-manifest` / `--single-arc`）、零依赖节拍点检测（`flowmusic beats`）与节拍自动卡点混剪（`flowmusic beat-cut`）。
  - 随发布包内置 Agent Skill（[`skills/flowmusic-bgm/SKILL.md`](./skills/flowmusic-bgm/SKILL.md)）。

---

## 架构与安全链路

```mermaid
flowchart LR
  A["CLI / Stdio & HTTP MCP"] --> B["BudgetGuard (积分 + 美元双控) + dry-run + 读写双沙箱"]
  B --> L["library.json (零积分本地复用)"]
  B --> C["SerialTaskQueue (单 Worker / 禁自动重试)"]
  C --> D["jobs.jsonl 账本 + AsyncJobStore"]
  C --> E["BrowserSessionPool (本机 Chrome/Edge + 统一代理)"]
  C --> F3["GeminiApiAdapter (官方无头 REST / Lyria 3.5 & Lyria 4 WAV + Song Plan)"]
  E --> F1["Flow Music (5 积分 / MP3 & WAV)"]
  E --> F2["Gemini Music (0 积分 / MP3)"]
  L --> G["FFmpeg 音画引擎 (fit-duration / seamless-loop / loudnorm / score / beats / beat-cut / mix)"]
  F1 --> G
  F2 --> G
  F3 --> G
  G --> H["gflowAudio / 完整卡点成片 PV (movie.toml + beat-cut)"]
```

---

## 快速开始

### 从 GitHub Release 直接安装 / 运行（无需克隆仓库）

```bash
# 免克隆直接运行
npx -y https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.1/flowmusic-mcp-2.1.1.tgz doctor

# 或全局安装
npm install -g https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.1/flowmusic-mcp-2.1.1.tgz

# 或一键拉取运行官方无头 GHCR Docker 镜像（内置 Node 22 + FFmpeg，免浏览器运行 gemini-api 与本地剪辑/混音工具）
docker pull ghcr.io/lsy456/flowmusic-mcp:latest
docker run --rm -p 3847:3847 -e FLOW_MUSIC_MCP_TOKEN=change-me -e GEMINI_API_KEY=$GEMINI_API_KEY -v "${PWD}/out:/workspace" ghcr.io/lsy456/flowmusic-mcp:latest
```

### 从源码本地构建

```bash
git clone https://github.com/LSY456/flowmusic-mcp.git
cd flowmusic-mcp
npm ci
npm run build
```

### 可选依赖 `ffmpeg` 版本对齐与无 `ffmpeg` 降级运行策略

- **推荐版本**：建议配合本机 **FFmpeg `>= 5.0`**（实机验证版本：**FFmpeg `7.x`**，含 `ffprobe`）使用，以解锁 `--fit-duration` 精准裁剪淡出、`--target-lufs` 人声响度规范化与自动时长回填。
- **无 `ffmpeg` 用户的运行策略**：不安装 `ffmpeg` 时，所有核心能力（`doctor`、`auth`、`credits`、`history`、原始 MP3/WAV `generate` 与 `download`、`recover`、MCP 异步 `flowmusic_submit` / `flowmusic_job_status`）均 **100% 正常可用**。只需不传 `--fit-duration` 与 `--target-lufs`，直接获取高质量原始音频后交给 `gflow_video_assemble`、剪映或 Premiere 合成即可。
- **一行安装 `ffmpeg`（推荐）**：
  - Windows：`winget install Gyan.FFmpeg`
  - macOS：`brew install ffmpeg`
  - Ubuntu/Debian：`sudo apt install ffmpeg`

---

## CLI 使用指南

### 1. 环境诊断与零积分金丝雀探测

```bash
# 检查 Node.js、本机浏览器、代理与预算配置
flowmusic doctor

# 零积分只读金丝雀：核对 Flow Music / Gemini 的线上接口与页面锚点（不提交生成）
flowmusic doctor --deep
flowmusic doctor --deep --provider gemini-music --json
```

### 2. 登录持久化浏览器 Profile

```powershell
# Windows PowerShell 示例（macOS/Linux 请使用 export）
$env:FLOW_MUSIC_PROXY = "http://127.0.0.1:7897"
flowmusic auth login --provider flowmusic
flowmusic auth login --provider gemini-music
```

### 3. 查积分、查历史、生成配乐与账本找回

```powershell
# 查看 Flow Music 剩余积分与历史音轨（零积分消耗）
flowmusic credits --provider flowmusic
flowmusic history --provider flowmusic --limit 10

# 1) 零扣费预检：校验参数、预设展开、总预算、沙箱路径与本机 ffmpeg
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

# 2) 串行生成 2 个变体，自动裁剪淡出至 30s 并压低人声配乐响度至 -20 LUFS（48 kHz）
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

# 3) 使用 Flow Music 生成（5 积分/首，支持 --format mp3 或 wav）
flowmusic generate `
  --provider flowmusic `
  --title "Vlog Sunset BGM" `
  --bgm-preset vlog `
  --prompt "warm acoustic guitar and soft piano, 92 bpm" `
  --duration 30 `
  --fit-duration `
  --target-lufs=-20 `
  --out-dir ./bgm-output

# 4) 对已有音轨零积分重新下载并做裁剪/响度处理
flowmusic download --provider flowmusic --track-id <clip_id> --out ./bgm-15s.mp3 --fit-duration 15 --target-lufs=-20

# 5) 若生成途中超时或中断，先用本地账本找回已生成音轨（零积分消耗，避免重复扣费）
flowmusic recover --provider flowmusic --download-dir ./bgm-output
```

---

## 与 `gflow-cli` / `ffmpeg` 视频合成交接

`generate` 与 `download` 输出均包含标准 `gflowAudio` 对象（`audioPath`、`trackId`、`title`、`format`、`mimeType`、`durationSeconds`、`instrumental`、`provider`），可直接传给 `gflow_video_assemble`：

```json
{
  "clips": ["C:/path/to/video-clip.mp4"],
  "music": "<gflowAudio.audioPath>",
  "music_volume": 0.35,
  "duck": true,
  "out_file": "final-with-bgm.mp4"
}
```

> **提示**：`gflow_video_assemble` 要求 `out_file` 为 `gflow-cli` 输出目录内的相对路径，且依赖可选扩展 `pip install gflow-cli[chain]`（PyAV）。若未安装 PyAV，可直接用本机 `ffmpeg` 零依赖合成：
> ```bash
> ffmpeg -y -i clip.mp4 -i <audioPath> -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k -shortest final.mp4
> ```

---

## MCP 客户端配置示例

### Antigravity / Cursor / Claude Desktop

```json
{
  "mcpServers": {
    "flowmusic": {
      "command": "npx",
      "args": [
        "-y",
        "https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.1/flowmusic-mcp-2.1.1.tgz",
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

只读 / 禁扣费安全模式（在 `args` 末尾追加 `"--no-spend"`，物理移除 `flowmusic_generate`、`flowmusic_submit` 与 `flowmusic_score_video`，保留全部 12 个零花费工具）：

```json
{
  "mcpServers": {
    "flowmusic-readonly": {
      "command": "npx",
      "args": [
        "-y",
        "https://github.com/LSY456/flowmusic-mcp/releases/download/v2.1.1/flowmusic-mcp-2.1.1.tgz",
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

### MCP 工具一览

| 工具名 | 消耗积分 | 核心 Annotations | 用途 |
| :--- | :---: | :--- | :--- |
| `flowmusic_doctor` | 否 | `readOnlyHint: true` | 检查 Node.js、浏览器、代理、会话池、读写双沙箱与预算配置 |
| `flowmusic_list_providers` | 否 | `readOnlyHint: true` | 列出支持的三大音乐引擎（`flowmusic`、`gemini-music`、`gemini-api`）与协议状态 |
| `flowmusic_queue_status` | 否 | `readOnlyHint: true` | 查看单 Worker 串行队列状态与近期历史 |
| `flowmusic_job_status` | 否 | `readOnlyHint: true` | 轮询异步 `submit` / `score_video(async:true)` 任务进度与结果（重启后自动回查 `jobs.jsonl`） |
| `flowmusic_credits` | 否 | `readOnlyHint: true` | 只读查询剩余积分 |
| `flowmusic_list_tracks` | 否 | `readOnlyHint: true` | 列出历史已生成音轨 |
| `flowmusic_recover` | 否 | `destructiveHint: false` | 对账未完成任务并可选零积分补下载 |
| `flowmusic_download` | 否 | `destructiveHint: false` | 零积分下载已有音轨（支持裁剪、无缝循环与响度规范化） |
| `flowmusic_mix` | 否 | `destructiveHint: false` | 零积分本地视频 + BGM（+ 可选旁白）原声替换或侧链闪避混音 |
| `flowmusic_library_search` | 否 | `readOnlyHint: true` | 零积分检索本地可复用 BGM 资产库（`~/.flowmusic-mcp/library.json`），支持中英文同义词与标签过滤 |
| `flowmusic_beats` | 否 | `readOnlyHint: true` | 零积分本地音频节拍点与 BPM 检测（输出 `beats.json` 供画面卡点剪辑） |
| `flowmusic_beat_cut` | 否 | `destructiveHint: false` | 零积分按音乐节拍 / 重拍自动裁剪拼接多段视频并混入母带 BGM |
| `flowmusic_generate` | 是 | `destructiveHint: true` | 同步生成配乐（支持 `dryRun`、`variants`、`fitDuration`、`targetLufs`、`Lyria 4` 参数与进度通知） |
| `flowmusic_submit` | 是 | `destructiveHint: true` | 异步提交单曲/多变体生成并立即返回 `jobId`，彻底规避客户端超时 |
| `flowmusic_score_video` | 是 | `destructiveHint: true` | 多场景 Cue Sheet 编排（`segments` / `clipPaths` / `gflowManifestPath` + `singleArc`、进度流与 `async: true`） |

---

## 内置 Agent Skill 与 Antigravity Plugin

仓库与发布包内置完整的 Antigravity 插件清单（[`plugin.json`](./plugin.json)、[`mcp_config.json`](./mcp_config.json)、[`assets/logo.svg`](./assets/logo.svg) 与 [`skills/flowmusic-bgm/SKILL.md`](./skills/flowmusic-bgm/SKILL.md)），支持通过 `flowmusic plugin install --target antigravity` 一键装配；同时支持 Streamable HTTP MCP（`flowmusic mcp --http --port 3847`）与零依赖本地网页资产库试听（`flowmusic preview --port 3848`）。

---

## 环境变量

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `FLOW_MUSIC_PROXY` | 浏览器与网络请求代理（最高优先级） | 无 |
| `GFLOW_CLI_BROWSER_PROXY` | 代理回退（兼容 `gflow-cli`） | 无 |
| `HTTPS_PROXY` | 代理回退 | 无 |
| `FLOW_MUSIC_USER_DATA_DIR` | 持久化 Chrome/Edge Profile 目录 | `~/.flowmusic-mcp/chrome-profile` |
| `FLOW_MUSIC_LEDGER_PATH` | 本地计费任务 JSONL 账本路径 | `~/.flowmusic-mcp/jobs.jsonl` |
| `FLOW_MUSIC_BROWSER_IDLE_MS` | MCP 浏览器会话空闲自动回收时间（毫秒，`0` 表示用完即关） | `180000` |
| `FLOW_MUSIC_CHROME_PATH` | 手动指定本机 Chrome/Edge 可执行文件路径 | 自动探测 |
| `FLOW_MUSIC_CDP_URL` | 可选：附着到已启动的 Chrome CDP 地址 | 无 |
| `FLOW_MUSIC_FFMPEG_PATH` | 手动指定本机 `ffmpeg` 路径（供 `--fit-duration` / `--target-lufs` 使用） | 系统 `PATH` 中的 `ffmpeg` |
| `FLOW_MUSIC_FFPROBE_PATH` | 手动指定本机 `ffprobe` 路径（用于精准回填真实音频时长） | 同目录或系统 `PATH` 中的 `ffprobe` |
| `FLOW_MUSIC_ALLOWED_OUTPUT_DIR` | 可选：限制本地音视频落盘目录的沙箱根路径 | 不限制 |
| `FLOW_MUSIC_ALLOWED_INPUT_DIR` | 可选：限制允许读取的本地输入文件目录白名单（逗号/分号分隔） | 不限制 |
| `FLOW_MUSIC_MAX_CREDITS` | 单次命令/调用允许消耗的最大积分数 | `10` |
| `FLOW_MUSIC_MAX_USD` | 单次官方 `gemini-api` 调用允许消耗的最大预估美元额度 | `1.0` |
| `FLOW_MUSIC_ALLOW_PAID_API` | 设为 `1`/`true` 时才允许 `--provider auto` 自动路由至付费 `gemini-api` | `false` |
| `FLOW_MUSIC_NO_SPEND` | 设为 `1`/`true` 时禁用所有消耗积分工具 | `false` |
| `GEMINI_API_KEY` | 可选：Paid Tier Google AI Studio API Key，用于无头调用官方 `gemini-api`（`Lyria 3.5` / `Lyria 4`） | 无 |
| `FLOW_MUSIC_LIBRARY_PATH` | 本地可复用 BGM 资产库 JSON 索引路径 | `~/.flowmusic-mcp/library.json` |
| `FLOW_MUSIC_MCP_TOKEN` | `flowmusic mcp --http` 的 Bearer 鉴权密钥（非回环地址监听时必填） | 无 |

---

## 脱敏协议探针

```bash
flowmusic probe --provider flowmusic
flowmusic probe --provider gemini-music
```

探针日志保存在 `./.probe-logs/`（已加入 `.gitignore` 与 `.npmignore`，自动剥离 Cookie、`Authorization` 与敏感查询参数）。

---

## 文档与社区

- 架构与协议规格：[`SPEC.md`](./SPEC.md)
- 变更日志：[`CHANGELOG.md`](./CHANGELOG.md)
- 贡献指南与 OIDC 发版说明：[`CONTRIBUTING.md`](./CONTRIBUTING.md)
- 安全策略：[`SECURITY.md`](./SECURITY.md)
- 开源协议：[MIT](./LICENSE)
