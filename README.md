# flowmusic-mcp

> **非官方声明（Unofficial Notice）**：`flowmusic-mcp` 是独立开源社区项目，与 Google、Google DeepMind、Flow Music 或 Gemini 无任何官方关联、背书或合作关系。请严格遵守目标服务的使用条款，并妥善保管个人登录态。

通过本机已安装的 Chrome / Edge（基于 `playwright-core` CDP 协议）接入 **Google Flow Music** (`https://www.flowmusic.app`) 与 **Gemini Music** (`https://gemini.google.com/music`) 的 Lyria 3.5 网页音乐生成与本地下载能力，提供 CLI 与 MCP Server 两种形态，方便与 `gflow-cli` 协同完成视频配乐。

## 核心特性

- **零本地 C++ 编译依赖**：纯 Node.js 22+ ESM + TypeScript，跨 Windows / macOS / Linux `npx -y flowmusic-mcp` 开箱即用。
- **复用本机 Chrome / Edge**：使用 `playwright-core` 连接本机浏览器与独立持久化 `--user-data-dir`，不自动下载 150MB Chromium。
- **统一代理链路**：优先读取 `FLOW_MUSIC_PROXY`，依次回退 `GFLOW_CLI_BROWSER_PROXY`、`HTTPS_PROXY`，确保浏览器与页面所有网络请求统一走代理。
- **积分与并发安全**：
  - 单 Worker 串行队列，`billed: true` 任务**严禁自动重试**。
  - 结构化错误包含 `code`、`charged: "yes" | "no" | "maybe"`、`next_action`。
  - 支持 `--no-spend`（不注册任何消耗积分的 MCP 工具）与 `FLOW_MUSIC_MAX_CREDITS` 单次积分上限保护。
- **脱敏协议探针**：内置 `flowmusic probe`，自动将脱敏后的网络请求与音频下载特征记录到 `./.probe-logs/`（不记录 Cookie/Token）。

## 快速开始

### 从 GitHub Release 直接安装 / 运行

```bash
# 免克隆直接运行指定版本的离线包
npx -y https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.0/flowmusic-mcp-0.3.0.tgz doctor

# 或全局安装
npm install -g https://github.com/LSY456/flowmusic-mcp/releases/download/v0.3.0/flowmusic-mcp-0.3.0.tgz
```

### 从源码本地构建

```bash
npm install
npm run build
```

### 1. 环境诊断

```bash
npx flowmusic doctor

# 零积分金丝雀探测：只读核对 Flow Music / Gemini 的接口形状与页面锚点（不提交生成）
npx flowmusic doctor --deep
npx flowmusic doctor --deep --provider gemini-music --json
```

`--deep` 的结果为 `PASS`（正常）、`DRIFT`（站点改版，接口或页面元素已变化）、`AUTH_REQUIRED`（登录过期）、`NETWORK_ERROR`（代理或网络不可达）、`ERROR`（其他异常），非 `PASS` 时进程退出码为 1。

### 2. 登录持久化浏览器 Profile

```bash
# Windows PowerShell 示例
$env:FLOW_MUSIC_PROXY="http://127.0.0.1:7897"
npx flowmusic auth login --provider flowmusic
```

### 3. 查询积分、历史与生成配乐（支持 `gflow-cli` 协同）

```powershell
# 查看剩余积分与历史音轨（零积分消耗）
npx flowmusic credits --provider flowmusic
npx flowmusic history --provider flowmusic --limit 10

# 生成 30 秒 Vlog 纯音乐配乐并自动落盘（默认估算 5 积分，防覆盖命名）
npx flowmusic generate `
  --provider flowmusic `
  --title "Vlog Sunset BGM" `
  --bgm-preset vlog `
  --prompt "warm lo-fi acoustic guitar and soft piano, 92 bpm" `
  --duration 30 `
  --out-dir ./bgm-output

# 切换到 Gemini Music（Lyria 3.5）引擎生成并自动下载
npx flowmusic auth status --provider gemini-music
npx flowmusic generate `
  --provider gemini-music `
  --title "Sci-Fi Intro" `
  --bgm-preset cinematic `
  --prompt "atmospheric synth strings and gentle pulse" `
  --duration 30 `
  --out-dir ./bgm-output

# 若生成途中超时或中断，先用本地账本找回已生成的音轨（零积分消耗，避免重复扣费）
npx flowmusic recover --provider flowmusic --download-dir ./bgm-output
```

### 3.1 与 `gflow-cli` 协同视频配乐工作流（预检 → 时长对齐 → 多变体挑选）

```powershell
# 1) 零扣费预检：校验参数、预设展开、总预算与本机 ffmpeg 可用性
npx flowmusic generate `
  --provider gemini-music `
  --title "Product Launch 30s" `
  --bgm-preset cinematic `
  --prompt "modern ambient synth pulse" `
  --duration 30 `
  --fit-duration `
  --variants 2 `
  --out ./bgm-output/launch.mp3 `
  --dry-run

# 2) 实际串行生成 2 个变体并用本机 ffmpeg 精准裁剪 + 末尾淡出至 30s + 压低人声配乐响度至 -20 LUFS
npx flowmusic generate `
  --provider gemini-music `
  --title "Product Launch 30s" `
  --bgm-preset cinematic `
  --prompt "modern ambient synth pulse" `
  --duration 30 `
  --fit-duration `
  --target-lufs=-20 `
  --variants 2 `
  --out ./bgm-output/launch.mp3

# 3) 对已有音轨零积分重新下载并裁剪对齐至 15s + 规范响度至 -20 LUFS
npx flowmusic download --provider flowmusic --track-id <clip_id> --out ./bgm-15s.mp3 --fit-duration 15 --target-lufs=-20
```

`generate` 与 `download` 输出均包含标准 `gflowAudio` 对象（含绝对路径 `audioPath`、`durationSeconds`、`mimeType`、`trackId`），可直接与 `gflow-cli` 的 `gflow_video_assemble` 对接：

```json
{
  "clips": ["C:/path/to/video-clip.mp4"],
  "music": "<gflowAudio.audioPath>",
  "music_volume": 0.35,
  "duck": true,
  "out_file": "final-with-bgm.mp4"
}
```

> 提示：`gflow_video_assemble` 要求 `out_file` 为 `gflow-cli` 输出目录内的相对路径，且需要 `pip install gflow-cli[chain]`（PyAV）；若未安装 PyAV，可直接用本机 `ffmpeg -y -i clip.mp4 -i <audioPath> -map 0:v -map 1:a -c:v copy -c:a aac -shortest final.mp4` 零依赖合成。

### 4. 采集真实协议（脱敏）

```bash
npx flowmusic probe --provider flowmusic
npx flowmusic probe --provider gemini-music
```

探针日志保存在 `./.probe-logs/`，默认已加入 `.gitignore` 与 `.npmignore`。

## 环境变量

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `FLOW_MUSIC_PROXY` | 浏览器与网络请求代理（最高优先级） | 无 |
| `GFLOW_CLI_BROWSER_PROXY` | 代理回退（兼容 `gflow-cli`） | 无 |
| `HTTPS_PROXY` | 代理回退 | 无 |
| `FLOW_MUSIC_USER_DATA_DIR` | 持久化 Chrome Profile 目录 | `~/.flowmusic-mcp/chrome-profile` |
| `FLOW_MUSIC_LEDGER_PATH` | 本地计费任务 JSONL 账本路径 | `~/.flowmusic-mcp/jobs.jsonl` |
| `FLOW_MUSIC_BROWSER_IDLE_MS` | MCP 浏览器会话空闲自动回收时间（毫秒，`0` 表示用完即关） | `180000` |
| `FLOW_MUSIC_CHROME_PATH` | 手动指定本机 Chrome/Edge 可执行文件路径 | 自动探测 |
| `FLOW_MUSIC_FFMPEG_PATH` | 手动指定本机 `ffmpeg` 路径（供 `--fit-duration` / `--target-lufs` 使用） | 系统 `PATH` 中的 `ffmpeg` |
| `FLOW_MUSIC_FFPROBE_PATH` | 手动指定本机 `ffprobe` 路径（用于精准回填真实音频时长） | 同目录或系统 `PATH` 中的 `ffprobe` |
| `FLOW_MUSIC_ALLOWED_OUTPUT_DIR` | 可选：限制本地音频落盘目录的沙箱根路径 | 不限制 |
| `FLOW_MUSIC_MAX_CREDITS` | 单次生成允许消耗的最大积分数（Flow Music 单首默认 5 积分） | `10` |
| `FLOW_MUSIC_NO_SPEND` | 设为 `1`/`true` 时禁用所有消耗积分工具 | `false` |

## 架构与安全链路

```mermaid
flowchart LR
  A["CLI / MCP Client"] --> B["BudgetGuard + dry-run + 路径沙箱"]
  B --> C["SerialTaskQueue (单 Worker / 禁自动重试)"]
  C --> D["jobs.jsonl 本地账本"]
  C --> E["BrowserSessionPool (本机 Chrome/Edge + 统一代理)"]
  E --> F1["Flow Music (5 积分 / MP3 & WAV)"]
  E --> F2["Gemini Music (0 积分 / MP3)"]
  F1 --> G["可选异步 ffmpeg 裁剪淡出 (--fit-duration)"]
  F2 --> G
  G --> H["gflowAudio -> gflow_video_assemble"]
```

## 内置 Agent Skill（即装即用）

仓库与发布包内置 [skills/flowmusic-bgm/SKILL.md](skills/flowmusic-bgm/SKILL.md)，可直接复制到 Antigravity / Cursor / Claude Code 的 Skills 目录，引导 Agent 自动遵守：
- 扣费前先执行 `dryRun: true` 预检预算、沙箱路径与本机 `ffmpeg`；
- MCP 长任务优先使用 `flowmusic_submit` + `flowmusic_job_status`（支持进程重启后按 `jobId` 回查本地账本），彻底规避客户端超时；
- 异常时先调 `flowmusic_recover`，严禁对 `charged: "yes" | "maybe"` 任务盲目重试。

## MCP 客户端配置示例

### Antigravity / Cursor / Claude Desktop

```json
{
  "mcpServers": {
    "flowmusic": {
      "command": "npx",
      "args": ["-y", "flowmusic-mcp", "mcp"],
      "env": {
        "FLOW_MUSIC_PROXY": "http://127.0.0.1:7897",
        "FLOW_MUSIC_MAX_CREDITS": "10"
      }
    }
  }
}
```

只读 / 禁扣费安全模式（追加 `--no-spend`）：

```json
{
  "mcpServers": {
    "flowmusic-readonly": {
      "command": "npx",
      "args": ["-y", "flowmusic-mcp", "mcp", "--no-spend"],
      "env": {
        "FLOW_MUSIC_PROXY": "http://127.0.0.1:7897"
      }
    }
  }
}
```

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
```
