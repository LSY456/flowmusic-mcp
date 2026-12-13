# flowmusic-mcp 技术规格说明书（SPEC）

> 非官方社区工具：通过本机 Chrome/Edge CDP 接入 Google Flow Music (`https://www.flowmusic.app`) 与 Gemini Music (`https://gemini.google.com/music`) 的 Lyria 3.5 网页音乐生成与本地下载能力，与 `gflow-cli` 协同完成视频配乐工作流。

## 1. 架构总览

```text
MCP Client (Antigravity / Claude / Cursor) / CLI User
                    │
                    ▼
        ┌───────────────────────┐
        │   CLI / MCP Server    │  (--no-spend 过滤消耗积分工具)
        │  src/cli.ts, src/mcp/ │
        └───────────┬───────────┘
                    │
                    ▼
        ┌───────────────────────┐
        │   Safety Core Kernel  │
        │ - BudgetGuard         │  (FLOW_MUSIC_MAX_CREDITS, no-spend)
        │ - SerialTaskQueue     │  (单 Worker 串行, billed: true 严禁重试)
        │ - FlowMusicError      │  (code, charged, next_action)
        └───────────┬───────────┘
                    │
                    ▼
        ┌───────────────────────┐
        │   Provider Adapters   │  (实机抓包前保持 TODO 契约骨架)
        │ - flowmusic.ts        │  https://www.flowmusic.app
        │ - gemini-music.ts     │  https://gemini.google.com/music
        └───────────┬───────────┘
                    │
                    ▼
        ┌───────────────────────┐
        │  Local Browser Driver │  playwright-core + 本机 Chrome/Edge
        │ - Persistent Profile  │  独立 --user-data-dir
        │ - Unified Proxy       │  FLOW_MUSIC_PROXY > GFLOW_CLI_BROWSER_PROXY > HTTPS_PROXY
        │ - Sanitized Probe     │  ./.probe-logs/ (脱敏、禁止入库/发包)
        └───────────────────────┘
```

## 2. 目录规划

```text
flowmusic-mcp/
├── SPEC.md                     # 本规格文档
├── README.md                   # 使用说明、免责声明与 MCP 客户端配置
├── package.json                # ESM, bin, files 白名单, prepublishOnly
├── tsconfig.json               # TypeScript strict + NodeNext
├── vitest.config.ts            # Vitest 单元测试配置
├── .gitignore                  # 忽略 dist/, node_modules/, .probe-logs/, profiles/
├── .npmignore                  # 仅发布 dist/ 与文档，严禁包含 .probe-logs/
├── src/
│   ├── index.ts                # 包公共导出
│   ├── cli.ts                  # CLI 入口 (flowmusic / flowmusic-mcp)
│   ├── config/env.ts           # 环境变量、代理与目录解析
│   ├── core/
│   │   ├── errors.ts           # 结构化错误 (code, charged, next_action)
│   │   ├── types.ts            # 领域类型与 Adapter 接口契约
│   │   ├── budget.ts           # 积分预算与 --no-spend 守卫
│   │   └── queue.ts            # 单 Worker 串行队列（billed 任务禁止自动重试）
│   ├── browser/
│   │   ├── chrome.ts           # 本机 Chrome/Edge 探测与持久化上下文启动
│   │   └── sanitizer.ts        # 抓包日志脱敏器（剥离 Cookie/Token/敏感参数）
│   ├── adapters/
│   │   ├── base.ts             # MusicProviderAdapter 抽象契约与注册表
│   │   ├── flowmusic.ts        # Flow Music 适配器（待实机抓包填充）
│   │   └── gemini-music.ts     # Gemini Music 适配器（待实机抓包填充）
│   ├── commands/
│   │   ├── auth.ts             # auth login / auth status
│   │   ├── doctor.ts           # doctor 环境与代理诊断
│   │   ├── probe.ts            # probe 实机网络协议抓包探针
│   │   └── mcp.ts              # mcp stdio 服务启动
│   └── mcp/
│       ├── schemas.ts          # Zod 工具入参 Schema
│       ├── tools.ts            # 工具定义与 --no-spend 过滤逻辑
│       └── server.ts           # MCP Server 工厂
└── tests/
    ├── queue.test.ts           # 串行执行与 billed 不重试测试
    ├── budget.test.ts          # 积分上限与 no-spend 拦截测试
    ├── mcp-tools.test.ts       # --no-spend 工具过滤测试
    └── sanitizer.test.ts       # 抓包日志脱敏测试
```

## 3. MCP 工具契约

| 工具名 | 消耗积分 (`spendsCredits`) | `--no-spend` 模式 | 说明 |
| :--- | :---: | :---: | :--- |
| `flowmusic_doctor` | 否 | 注册 | 检查 Node 版本、本机 Chrome/Edge、代理配置与持久化 Profile 目录 |
| `flowmusic_list_providers` | 否 | 注册 | 返回可用音乐站点 (`flowmusic`, `gemini-music`) 及其协议就绪状态 |
| `flowmusic_queue_status` | 否 | 注册 | 返回单 Worker 串行队列当前运行状态与统计 |
| `flowmusic_credits` | 否 | 注册 | 只读查询当前账号剩余积分 |
| `flowmusic_list_tracks` | 否 | 注册 | 只读列出历史已生成音轨（含 `trackId`、时长与 `soundPrompt`） |
| `flowmusic_recover` | 否 | 注册 | 比对本地 `jobs.jsonl` 账本与远端历史，找回中断任务并可选免费下载 |
| `flowmusic_download` | 否 | 注册 | 根据已有 `trackId` 将音频保存到本地路径并返回 `gflowAudio` 交接对象 |
| `flowmusic_generate` | **是** | **不注册** | 触发音乐生成任务（默认估算 5 积分）；受 `BudgetGuard`、本地账本和 `SerialTaskQueue`（`billed: true` 禁止重试）保护 |

## 4. 任务状态机与并发/计费安全边界

### 4.1 队列状态机

```text
queued ──▶ running ──▶ succeeded
              │
              └──▶ failed  (billed: true 时严禁自动回到 queued/running)
```

- **单 Worker 串行**：同一时刻最多运行 1 个任务，避免同一浏览器 Profile 并发操作导致状态错乱或重复扣费。
- **计费任务禁重试**：`SerialTaskQueue` 对 `billed: true` 的任务强制忽略任何重试配置，失败后立即返回带 `charged: "yes" | "no" | "maybe"` 的结构化错误，由上层人工或调用方核实后再决定是否重新发起。

### 4.2 结构化错误契约

所有核心错误统一抛出 `FlowMusicError`：

- `code`: 机器可读错误码（如 `BUDGET_NO_SPEND_ENABLED`, `BUDGET_LIMIT_EXCEEDED`, `ADAPTER_NOT_IMPLEMENTED`, `BROWSER_NOT_FOUND`, `AUTH_REQUIRED`, `SITE_DRIFT`, `NETWORK_ERROR`, `RATE_LIMITED`, `INSUFFICIENT_CREDITS`, `TASK_FAILED`）
  - `AUTH_REQUIRED`：登录过期；`SITE_DRIFT`：已验证的接口路径 / 页面元素消失（站点改版）；`NETWORK_ERROR`：代理 / 网络不可达；`RATE_LIMITED`：服务端限流；`INSUFFICIENT_CREDITS`：余额为 0，未提交生成。
- `charged`: `"yes" | "no" | "maybe"`，明确告知调用方是否可能已产生积分消耗
- `next_action`: 可执行的下一步建议

### 4.3 隐私与抓包安全边界

- `flowmusic probe` 仅记录脱敏后的元数据：URL（剥离 `token`/`key`/`auth`/`session` 等查询参数）、HTTP 方法、状态码、Content-Type、JSON 顶层字段名与类型摘要、音频下载特征。
- 严禁写入 `Cookie`、`Set-Cookie`、`Authorization`、`X-Goog-*` 认证头及完整敏感响应体。
- `./.probe-logs/` 强制加入 `.gitignore` 与 `.npmignore`，防止误提交或误发布到 npm。
