# AIGX — AI Gateway Extended

<div align="center">

**用 Rust 写的自托管 AI 网关：把多个上游模型统一成一个 OpenAI 兼容端点**

[![Rust](https://img.shields.io/badge/Rust-1.80%2B-orange)](https://www.rust-lang.org)
[![React](https://img.shields.io/badge/React-18-61DAFB)](https://react.dev)
[![License](https://img.shields.io/badge/License-Source_Available-blue)](#许可证)
[![Version](https://img.shields.io/github/release/ojbkxc/AIGX.svg)](https://github.com/ojbkxc/AIGX/releases/latest)
[![CI](https://github.com/ojbkxc/AIGX/actions/workflows/ci.yml/badge.svg)](https://github.com/ojbkxc/AIGX/actions/workflows/ci.yml)

[English](#english) · [中文](#一句话定位)

</div>

---

## 一句话定位

> **AIGX 是一个用 Rust 写的 AI 中转网关。** 把 Cloudflare Workers AI、OpenAI 兼容上游、Anthropic、Gemini、智谱 Z.AI 等多个上游，统一暴露成**一个 OpenAI / Anthropic 兼容的端点**；并在网关层补齐鉴权、限流、计费、调度、审计。
>
> 如果你要**自托管**，且在意**单二进制零依赖部署**与**渠道多 Key / 断路器的稳定性设计**——AIGX 是 Rust 路线的实现选择。

**它和 new-api / one-api 最不一样的地方：**

| | AIGX | new-api | one-api |
|---|---|---|---|
| 后端 | **Rust**（Axum 0.7 + Tokio） | Go + Gin | Go |
| 交付物 | **单二进制 + 静态前端**，无外部运行时 | 单二进制（前端另需构建/挂载） | 单二进制 + 前端产物 |
| 默认存储 | **bundled SQLite**（rusqlite，编译进二进制） | SQLite / MySQL / PostgreSQL | SQLite / MySQL / PostgreSQL |
| 额外依赖 | **无**（可选切 PostgreSQL / MySQL） | 多节点推荐 Redis | 无 |
| 渠道熔断 | **断路器状态机**（Closed / Open / HalfOpen 单飞租约、失败分级冷却、流式首事件守卫） | 失败自动禁用渠道（`AutoBan`） | 无内建熔断 |
| 渠道凭证 | **单渠道多 Key**，支持密钥级状态、冷却和认证失败切换 | 单渠道多 key（轮询 / 随机两种模式） | 单 key |
| MCP / AI 运维 | **内嵌 MCP server**（可配置工具白名单）+ AI 运维 Agent（风险分级与审批） | 无 | 无 |
| 许可 | Source Available（个人非商业免费） | AGPL-3.0 + 附加条款 | MIT |

> AIGX 的渠道调度与断路器在 [`src/channel/`](src/channel/)；渠道多 Key 和旧版独立账号池是不同功能。

---

## 界面预览

<details>
<summary><b>点击展开：仪表盘</b></summary>

<img src="docs/images/dashboard.png" alt="AIGX 管理后台仪表盘" />

</details>

> **在线 Demo**：（待部署）<!-- 部署只读演示实例后替换：<https://demo.example.com> -->

---

## 快速开始

### 方式一：Docker（最省事）

```bash
docker run -d --name aigx \
  -p 8080:8080 \
  -v aigx-data:/home/aigx/.aigx \
  --restart unless-stopped \
  docker.io/ojbkxc/aigx:latest
```

- 镜像名 `aigx`（与项目同名；2026-11-16 起由历史名 `ds2api` 迁来），**多架构**（linux/amd64 + linux/arm64），压缩后约 30MB。
- 数据全部落在挂载卷 `/home/aigx/.aigx`（`config.toml` + SQLite）。
- 想接 PostgreSQL / MySQL：挂载自己的 `config.toml` 并填 `[database] url`（需按 `--features "sea-orm,postgres"` 编译），详见[部署指南](./DEPLOYMENT.md)。

### 方式二：预编译二进制

从 [GitHub Releases](https://github.com/ojbkxc/AIGX/releases) 下载对应平台二进制：

| 平台 | 资产名 |
|---|---|
| Linux x86_64 | `AIGX-<version>-linux-amd64` |
| Linux ARM64 | `AIGX-<version>-linux-arm64` |
| macOS Intel / Apple Silicon | `AIGX-<version>-macos-x86_64` / `AIGX-<version>-macos-arm64` |
| Windows x86_64 | `AIGX-<version>-windows-amd64.exe` |

```bash
chmod +x AIGX-<version>-linux-amd64
./AIGX-<version>-linux-amd64
```

> ⚠️ **前端是外置目录，不是打进二进制的**：管理面板需要 `static/` 与二进制**同级**。三选一拿到它：
> 1. 用 AIGX 内置的「系统设置 → 更新」解包服务器包（`.upd`，内含 `aigx` + `static/`）；
> 2. 从仓库克隆 `static/` 目录（已入库：`git clone --depth 1 https://github.com/ojbkxc/AIGX && cp -r AIGX/static .`）；
> 3. 用上面的 Docker 镜像（前端已在镜像内）。
>
> 没有 `static/` 时后端照常起，但浏览器访问根路径会 404。

启动后管理面板与数据面共用同一端口（默认 `8080`）：

- 管理面板：`http://127.0.0.1:8080/`
- 数据面入口：`http://127.0.0.1:8080/v1`

> **初始管理员**：首次启动自动创建（用户名 `admin`，邮箱 `admin@gmail.com`），并在服务端日志中打印**随机一次性密码**（`Aigx-...`），首次登录后会**强制跳转改密**。外网暴露请套反向代理 + TLS + 访问控制。

### 方式三：从源码构建

```bash
# 后端（默认 FileStore + bundled SQLite，零外部依赖）
cargo build --release
./target/release/aigx

# 前端（产物输出到仓库根的 static/，由后端同目录托管）
cd frontend
npm install
npm run build
```

### 对接你的应用

网关暴露标准 OpenAI / Anthropic 协议，把应用里的 Base URL 指过去、Key 换成网关「API 密钥」页面创建的令牌：

```text
Base URL: https://your-gateway.example.com/v1
API Key:  sk-xxxxxxxxxxxxxxxx
```

支持 OpenRouter / DeepSeek / Kimi / Claude Code 等主流客户端的 `base_url + api_key` 接入方式。

---

## 渠道多 Key 与断路器

### 渠道多 Key

同一上游渠道可以配置多把 API Key。每把 Key 独立启停，认证或额度失败时可以按密钥进入冷却；渠道选用启用且未冷却的 Key。旧版单 Key 配置仍是兼容路径。

**旧版独立账号池已下线。** 渠道多 Key 不是独立账号池，也不提供旧池的逐账号代理和并发配置。升级前请备份旧配置并核对各渠道凭证；不要假定旧账号会自动迁移。

### 断路器（渠道级熔断）

不是「失败就禁用」，而是一个完整的熔断状态机：

- **状态机**：Closed → Open → HalfOpen，**HalfOpen 单飞探测**（租约机制防止并发冲击，半开期间只放一个探测请求）。
- **失败分级**：认证 / 支付类失败强制**长冷却**；限流类尊重上游返回的 `retry_after`。
- **流式首事件守卫**：SSE 流式请求若上游首事件超时，自动判失败并**切换到下一个渠道**——流式请求也能故障转移（这是很多网关做不到的）。
- **手动重置**：管理端可随时 reset 某个渠道的熔断器。
- **只读快照**：`GET /api/diagnostics/breakers` 暴露全部渠道熔断状态与半开租约。

### 调度链路

```
请求 → 优先级降序 → 同优先级按权重加权随机
     → 断路器状态修正 → 健康状态修正 → 亲和性修正
     → 选择渠道可用 Key → 上游调用
     → 符合重试策略时切换 Key 或渠道
```

### 上游 429：如何确认同模型备路

1. **先区分 Key 故障和资源池限流。** `resource pool instance tpm exhausted` 是资源池吞吐不足的信号，不应当作单把 Key 失效。同渠道增加 Key 不等于增加独立容量。只有明确指向凭证的错误才走 Chat Completions 的同渠道 Key 重试。
2. **逐个模型核对备用渠道。** 用与客户相同的公开模型名和路由组检查候选与排除原因，再核实备用渠道确实映射到相同模型及版本、支持客户使用的协议和输入类型，而且上游确认有独立的授权配额。候选存在不代表备用容量可用；管理面的预演不发请求，也不验证客户 Key 的模型白名单。
3. **用一条请求的历史回放验收。** 验收应看到同一请求 ID 下「主渠道 429 → 备用渠道成功」，并记录总耗时和流式首字延迟。只有一次尝试的失败日志不能证明切换成功，也不能单凭它认定没有备用配置。Chat Completions 跨渠道切换前可能按上游明确给出的 `Retry-After` 等待（受剩余预算限制，最多 10 秒）；流式响应开始输出后不会拼接另一条回复。

**网页聊天和心动梦境不是数据面验收入口。** 两者使用管理面聊天接口 `/api/channels/chat_test`，不运行 `/v1/chat/completions` 的请求处理链，两条入口应分别验收。

**站内聊天的输入内容规则。** 开启护栏并保存输入规则后，自动选渠道的网页聊天和心动梦境（单角色、组队）在发往上游前检查角色设定、历史文字和当前消息文字。命中直接返回 403，在用量日志记零次上游尝试；不改角色提示词、不重发、不扣费，也不记录命中的原文。管理员指定某一渠道的诊断仍保持原样。这里不接破甲预设、输出规则或拒答后换模型。


---

## 完整能力清单

### 数据面（面向下游调用方）

- **OpenAI 兼容**：`/v1/chat/completions`、`/v1/responses`、`/v1/completions`、`/v1/embeddings`、`/v1/rerank`、`/v1/images/generations`、`/v1/audio/*`、`/v1/models`
- **Anthropic 原生协议**：`/v1/messages`，支持 Claude 原生格式与流式响应
- **统一 API Key**：一套密钥访问所有上游，支持模型白名单、过期时间、配额上限与 IP 限制
- **响应缓存**：相同请求命中缓存，降低上游调用成本与延迟
- **Token 估算**：BPE 级统计（`tiktoken-rs`），用于计费与限流

### 渠道与调度

- **多上游类型**：Cloudflare Workers AI（经 cf-ai-gw Worker 的 AI Binding 桥接）、OpenAI 兼容、Anthropic、Gemini、智谱 Z.AI
- **智能调度**：优先级 → 权重 → 断路器 / 健康状态 / 亲和性叠加修正
- **健康巡检**：后台周期探测渠道延迟与可用性，EMA 平滑
- **AIMD 限流协同**：上游限流反馈自适应调整发送速率
- **空响应防护**：连续空响应检测与渠道降权
- **工具调用修复**：跨协议转换时的 `tool_calls` 兼容性修正
- **上游连接加固**：上游调用强制 HTTP/1.1，保证读超时可靠触发，杜绝挂连接

### 管理与计费

- **用户体系**：邮箱注册、角色权限（管理员 / 普通用户）、GitHub / Google OAuth 登录、密码找回
- **用户分组**：分组倍率、分组允许模型
- **定价引擎**：按模型定价（输入 / 输出 / 缓存命中）、模型倍率 × 分组倍率、多币种汇率、价格数据源自动同步
- **计费口径对齐**：token 用量一律取上游 `usage` 原始数据，支持 OpenAI / DeepSeek / Kimi / Anthropic 多厂商缓存字段解析，脏数据按计费恒等式收敛
- **支付充值**：易支付（Epay）与 Stripe，支持支付回调验签、订单状态管理
- **兑换码**：批量生成 / 单码生成 / 兑换充值 / 有效期管理
- **API 令牌**：创建、编辑、禁用、轮换（一次性展示新密钥）、用量重置

### 安全与可观测

- **多维度限流**：全局 / 用户 / 密钥的 RPM 与 TPM，支持窗口配置
- **IP 管理**：全局 IP 白名单 / 黑名单，支持 CIDR 网段
- **关键词护栏**：prompt / 响应关键词过滤
- **破甲控制台**：入站消息治理总控（归一化 / 死区改写 / 同义词 / 降档 / 异源回退 / 技能注入 / 结构化提示 / **按模型自动套用预设**），总闸默认开启；dry-run 预览不落库；内置 62 条第三方公开破甲 prompt 原文预设库（`tools/sync_purge_presets.py` 重新生成，`--check` 幂等校验），支持一键落为结构化模板或写入技能目录；自动预设支持 `head` / `tail` / `both` 注入位置（`both` 尾部为短锚、不重复全文），流式异源探测支持**思考链早停**（reasoning 前缀命中明确拒绝决策即提前换源，默认开、窗口可配）——仅供授权的防御性安全评估使用
- **安全事件**：认证失败、限流触发、IP 拦截、滥用检测、入侵尝试，含严重程度分级
- **日志审计**：请求日志（模型、token、费用、延迟、错误）与管理员操作审计日志，支持 CSV / JSON 导出
- **上游错误脱敏**：错误响应回传前抹除上游密钥痕迹（`sk-***` / `Bearer ***`），上游凭证不泄漏给下游客户端
- **告警通知**：Telegram、SMTP（含 STARTTLS）、Slack、Webhook，后台巡检触发（断路器打开 / 渠道延迟 / 进程内存）
- **系统监控**：CPU / 内存 / 磁盘 / 网络 / 负载 / 进程采集（非 Linux 平台自动降级）
- **Prometheus 指标**：文本格式指标导出

### 架构特性

- **Rust 后端**：Axum 0.7 + Tokio 异步运行时，单二进制交付
- **React 前端**：React 18 + TypeScript（全量类型化）+ Vite，玻璃拟态管理后台，支持中英文切换与暗色主题
- **存储灵活**：默认 FileStore（bundled SQLite KV，零配置）；可选 SeaORM 接入 PostgreSQL / MySQL
- **多平台**：Linux / Windows / macOS，AMD64 / ARM64 预编译产物
- **零依赖部署**：单二进制 + 静态前端，无需外部运行时；Docker / K8s 见[部署指南](./DEPLOYMENT.md)

---

## 用 AI 运维网关（MCP + Agent）

AIGX 自带一条「AI 运维」链路：客户端（Claude Code / codex / CodeArts 等）用对话管理网关，不需要 SSH、不需要翻文档。

### 内嵌 MCP server

MCP server 挂在 `POST /api/mcp`（Streamable HTTP，JSON-RPC 2.0，MCP 2025-03-26），需要管理员身份。工具由同一注册表生成，数量随版本、风险等级和管理员配置变化。以 `tools/list` 返回的当前白名单为准；未注册、高风险或被管理员禁用的工具不会通过该端点开放。

**配置挂载：**

```toml
# codex CLI（~/.codex/config.toml）
[mcp_servers.aigx]
url = "http://your-gateway.example.com:8080/api/mcp"
bearer_token_env_var = "AIGX_MCP_TOKEN"   # 从环境变量读 token，勿写进配置文件
```

```bash
# Claude Code
claude mcp add --transport http aigx http://your-gateway.example.com:8080/api/mcp \
  --header "Authorization: Bearer <你的token>"
```

之后直接说人话：

- "看下系统状态" → `aigx_diagnostics_summary`
- "那个渠道挂了，禁掉它" → `aigx_channel_disable`（完成 + 自动审计留痕）
- "今天谁在用 API" → `aigx_query_logs`
- "那个账号是不是限流了" → `aigx_list_account_sessions` + `aigx_account_session_reset_cooldown`

### AI 运维 Agent（后台工作台）

管理后台内置的 Agent 工作台走的是**自举**路线：Agent 用 AIGX 自己的渠道推理，去运维 AIGX 自己。

- **84 个工具**（覆盖 193 条管理路由），按风险分层：只读 / 低危（自动执行 + 审计）/ 高危（挂起人工审批）
- 写操作可人工回滚，全程审计留痕 + 决策回放
- 配合 `/api/openapi.json`（OpenAPI 3.1 自描述文档，路由变更自动同步）与三个只读诊断端点（`/api/diagnostics/{summary,channels,breakers}`）形成闭环：**自发现 → 看状态 → 动手改 → 有审计**

### 服务器自动更新

管理后台「系统设置 → 更新」与 AI 运维均可检查、应用新版本：

- **检查**：读 GitHub Release（默认 `ojbkxc/AIGX`，可换仓库或自建镜像源），按 semver（含预发布段）与当前版本比较，403/429 按上游 `Retry-After` / `X-RateLimit-Reset` 冷却；
- **应用**：下载 `AIGX-{ver}-server-linux-{arch}.upd` → 校验同名 `.sha256` → 解包（仅允许 `aigx` 与 `static/`，拒绝 `..` / 绝对路径）→ 备份当前程序为 `aigx.bak`、静态目录为 `static.bak` → 写入新文件（0755）→ 延迟 2 秒 `exec` 自重启（同 PID，systemd / Docker 无需额外重启策略）；
- **回滚**：一键把 `aigx.bak` / `static.bak` 换回，重启后生效；
- **平台**：仅 Linux 服务器 / 容器支持原地更新（Windows / macOS 只检查版本）；容器内需程序目录可写。

```toml
[update]
enabled = true          # 关闭后定时任务不再检查（手动检查/更新仍可用）
auto_check = true
auto_apply = false      # 发现新版本后自动下载替换并重启（默认关闭）
interval_hours = 24
repo = "ojbkxc/AIGX"
# api_base = "https://mirror.example.com"  # 自建更新源（返回体与 GitHub API 同形）
# proxy = "http://127.0.0.1:7890"          # 访问 GitHub 的代理
# token = "ghp_xxx"                        # 提高 API 限额（匿名 60 次/小时）
# include_prerelease = false
restart_after_apply = true
```

---

## 项目结构

```text
├── src/               # Rust 后端（axum）
│   ├── api/           #   数据面 + 管理面 handler
│   ├── channel/       #   渠道存储与调度（断路器/健康/亲和/AIMD）
│   ├── egress/        #   出口 Client 复用池（http/https/socks5）
│   ├── agent/         #   AI 运维 Agent（工具/审批/审计/会话）
│   ├── update/        #   服务器自动更新（Release 检测/自解包/替换/exec 自重启）
│   ├── bridge/        #   上游协议适配（cf/openai/anthropic/gemini/zai）
│   ├── pricing/       #   定价目录/汇率/价格同步
│   ├── payment/       #   易支付 + Stripe
│   ├── ratelimit/     #   RPM/TPM 多维度限流
│   ├── notify/        #   告警规则 + Telegram/SMTP/Slack/Webhook
│   └── storage/       #   FileStore / SQLite KV
├── frontend/          # React + Vite 管理后台
├── monitoring/        # 监控配置
├── docs/              # 详细文档
└── static/            # 前端构建产物（随二进制分发）
```

---

## 文档

- [业务全景](./docs/BUSINESS.md) — 模块职责、数据模型、前后端 API 契约
- [API 文档](./docs/api-documentation.md) — 完整 REST API 说明
- [网络层指南](./docs/network-layer-guide.md) — 网络层架构与使用
- [测试指南](./docs/testing-guide.md) — 测试与验证方法
- [部署指南](./DEPLOYMENT.md) — 生产环境部署
- [隐私说明](./PRIVACY.md) — 数据处理规范

---

## 参与共建

欢迎提 Issue 与 Pull Request，尤其欢迎**实际部署踩坑反馈**（不同上游的协议差异、限流行为、渠道调度和 Key 切换的实际表现）。

提交前请确保：

- 后端通过 `cargo fmt` 与 `cargo clippy -- -D warnings`
- 前端通过 `npm run build`（TypeScript 严格检查）
- `static/` 产物与源码同步（CI 有闸门校验）
- 新增功能附带必要的文档更新

---

## 许可证

本项目的源代码以 **源码可用（Source Available）** 方式发布：

- ✅ **允许**：个人学习、研究、自用、非商业用途的部署与修改
- ❌ **禁止**：未经授权的商业使用，包括但不限于对外售卖、SaaS 化服务、集成到商业产品、以本项目为基础提供付费服务
- 📩 **商业授权**：如需将 AIGX 用于商业场景，请通过 [GitHub Issues](https://github.com/ojbkxc/AIGX/issues) 联系作者获取书面授权

> 本说明不构成法律意见。任何超出上述范围的使用，请务必事先与作者确认。

---

## 致谢

本项目参考与使用了以下优秀开源项目：

- [new-api](https://github.com/QuantumNous/new-api) — 功能布局参考
- [aisix](https://github.com/aisix/aisix) — Rust 实现思路参考
- [cf-ai-gw](https://github.com/o-t-w/cf-ai-gw) — UI 风格参考
- [Axum](https://github.com/tokio-rs/axum) — Rust Web 框架
- [SeaORM](https://www.sea-ql.org/SeaORM/) — Rust ORM
- [React](https://react.dev/) — UI 框架

## 免责声明

本软件按“现状”提供，作者不对其可用性、准确性或适用性作任何明示或暗示的担保；因使用本软件造成的任何损失，作者不承担责任。请在生产环境部署前自行完成安全评估与合规审查。

---

<div align="center">

**AIGX · AI Gateway Extended**

</div>

---

## English

**AIGX** is a self-hosted AI gateway written in **Rust**. It aggregates upstream AI services (Cloudflare Workers AI, OpenAI-compatible providers, Anthropic, Gemini, Zhipu Z.AI and other compatible providers) behind a single **OpenAI / Anthropic-compatible endpoint**, adding authentication, rate limiting, group permissions, pricing, multi-channel scheduling, payments, audit logging and security monitoring.

What sets it apart from the Go-based gateways:

- **Multiple API keys per channel** — enabled keys carry independent cooldown state, and the gateway can rotate keys when the retry policy allows. The legacy standalone account pool is no longer available; it is not the same feature.
- **Circuit breaker** — a real Closed / Open / HalfOpen state machine with single-flight half-open probing, failure-tiered cooldowns (auth/payment get long cooldowns, rate limits honour `retry_after`), and a **streaming first-event guard** so SSE requests can fail over to the next channel too.
- **Failover verification** — a shared upstream 429 does not mean a bad Key. Verify that the same model on a backup channel has independently authorized capacity, then use historical request replay to confirm the primary 429 and backup success under one request ID. A routing preview is not a live test, and web chat and Dreamland do not exercise the public Chat Completions request pipeline. See [the verification checklist](#上游-429如何确认同模型备路).
- **AI-native operations** — an embedded MCP server (`POST /api/mcp`, configurable allowlist, fail-closed) plus a built-in ops Agent (risk-based approval controls) — manage the gateway by talking to it.
- **Zero-dependency deployment** — one binary plus the static frontend; SQLite is bundled into the binary. Optional SeaORM backends for PostgreSQL / MySQL.

The source code is **free for personal, educational, research and non-commercial use**. **Commercial use (including resale, SaaS hosting, or integration into commercial products) requires prior written authorization from the author.** See [License](#许可证) for details.

For setup instructions, configuration, and API details, refer to the Chinese sections above and the [docs](./docs) directory.
