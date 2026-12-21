# Magpie 社区目录后端 API（只读）

> 适用范围：v1.0.240 之后的本分支。本文只描述目录读取与刷新；**AIGX 当前没有
> Magpie 脚本宿主**，目录条目不能安装、启用或执行（见下方「诚实边界」）。
> 前端插件页（Magpie 目录面板）按本契约对接；历史审计与旧 Bun 宿主结论见
> [MAGPIE-PLUGIN-PARITY.md](./MAGPIE-PLUGIN-PARITY.md)。

## 1. 远端 feed 与安全边界

| 项 | 值 |
|---|---|
| 固定远端 URL | `https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json` |
| URL 来源 | 编译期常量，**不接受任何调用方传入的 URL** |
| HTTP 客户端 | `https_only(true)`、不跟随重定向（`redirect::Policy::none()`） |
| 超时 | connect 5s、单次刷新总超时 30s（超时映射 504） |
| 响应体上限 | 8 MiB，流式累计，超限立即拒绝（映射 502） |
| 解析规则 | 顶层必须是 JSON object，`schemaVersion == 1`，`entries` 必须是数组且 ≤ 2000 条 |

实现位置：

- 解析/归一化/KV 存储：`src/plugin_package/magpie_catalog.rs`
- HTTP handler：`src/api/admin/plugin_catalog/magpie_catalog.rs`
- 路由：`src/app/router.rs`（`/api/plugins/magpie/catalog` 与 `/api/plugins/magpie/catalog/refresh`）
- OpenAPI 文档：`src/api/admin/openapi.rs`（`插件` tag）

## 2. 归一化策略（条数 / 截断 / 遗漏）

每条 feed 条目归一化为以下输出字段（缺省值固定，不省略键，缺失显示 `null`）：

```json
{
  "id": "name（同名多源时为 name|source）",
  "name": "string",
  "label": "string（空/缺失回退 name，截断到 256 字节）",
  "version": "string",
  "providers": ["string"],
  "source": "string",
  "selector": "string | null",
  "publisher": "official | recommended | third-party",
  "tier": "official | recommended | community",
  "kind": "string（缺失为 unknown）",
  "installable": true,
  "unavailable_reason": "string | null",
  "repository": "string | null",
  "repository_url": "string | null",
  "stars": 123,
  "downloads": 456,
  "summary": {"en": "string", "zh": "string"},
  "icon_url": "https://... | null",
  "blocked_reason": "script_host_unavailable",
  "aigx_install_supported": false
}
```

规则与上限：

- **必填并决定去留的字段**：`name`（去首尾空白后非空，≤ 180 字节）、
  `publisher`（≤ 64 字节）、`source`（≤ 512 字节）。`version`（≤ 80 字节）允许
  缺失或空串：feed 中尚未声明有效版本（`"version": ""`）的条目**保留**为
  `"version": ""`（通常同时 `installable: false` 并带 `unavailable_reason`）；
  非字符串、超长或含控制字符仍按非法跳过。
  - 缺失/空白/超长/含控制字符，或条目不是 JSON object → **跳过该条并计入 `omitted`**。
  - `name` 在 feed 中重复时**不丢弃**（社区 feed 常见多个仓库同名 fork，`source` 不同）：
    这些条目的 `id` 取 `name|source` 保证唯一；`name` 唯一的条目 `id` 仍等于 `name`。
    若 `name|source` 仍碰撞（极端的截断后重复），按出现顺序追加 `|2`、`|3` 后缀。
  - `publisher` 归一：`official` → `official`；`recommended` → `recommended`；
    其他任何非空值（未知 publisher）→ `third-party`。`tier` 随之
    `official` / `recommended` / `community`。
- `providers`：必须是数组（缺失或非数组视为空数组）；只保留非空字符串、每个
  ≤ 128 字节，最多前 64 个，无效元素跳过。
- `summary`：只保留字符串值；语言键按字典序排序，最多保留前 8 个键（键 ≤ 32 字节，
  跳过空值/控制字符）；每个值 trim 后按 UTF-8 字符边界截断到 ≤ 4096 字节。
- `iconSources`：**丢弃 `data:` URI 和所有非 https/超长值**；只保留首个合法
  `https://` URL（≤ 512 字节、无空白/控制字符、可解析出 host）作为 `icon_url`；
  没有则 `null`。
- 可选字段 `selector`（≤ 512）、`repository`（≤ 256）、`repositoryUrl`（≤ 512）、
  `unavailableReason`（≤ 512）、`kind`（≤ 32）超长或非字符串时置 `null`
  （`kind` 缺失回退 `unknown`）。
- `stars` / `downloads`：仅接受非负 JSON 整数（`u64`），否则 `null`。
- `installable`：仅接受 JSON bool，否则 `false`（保留 feed 原值语义）。
- `blocked_reason` 恒为 `"script_host_unavailable"`，`aigx_install_supported` 恒为
  `false`（见「诚实边界」）。
- 快照总序列化大小上限 8 MiB；超过时整份 feed 视为无效（防止单 KV key 膨胀）。
- 顶层 `updatedAt` / `lastSyncedAt` / `policyRevision` 归一为有界字符串（标量转
  字符串，≤ 128 字节，缺失/非法为 `null`）。

### 计数口径

- `counts.total`：**归一化后入库条目数**（不是 feed 原始数组长度）。
- `counts.official` / `recommended` / `community`：按 `tier` 计数。
- `counts.installable`：`installable == true` 的入库条目数（仅反映 feed 声明）。
- `omitted`：被跳过的 feed 原始条目数（缺必填字段、非法 shape）。

## 3. 快照结构与存储

```json
{
  "schema": 1,
  "source": "https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json",
  "fetched_at_utc_ms": 1766300000000,
  "updated_at": "2026-12-20T10:00:00Z",
  "last_synced_at": "2026-12-21T01:02:03Z",
  "policy_revision": "7",
  "counts": {"total": 5, "official": 2, "recommended": 1, "community": 2, "installable": 3},
  "omitted": 0,
  "runtime": {
    "available": false,
    "reason": "script_host_unavailable",
    "message": "AIGX does not provide a Magpie script host; catalog entries are read-only and cannot be installed or enabled."
  },
  "entries": []
}
```

快照以单 JSON 文档存放在 `state.alert_store` 的 KV key `plugin_magpie_catalog:v1`
（`FileStore::get/put`，SQLite / PostgreSQL / JSON 后端都可用，不依赖
`is_local_sqlite()` 或插件中心 PG 门禁）。`empty_snapshot()` 的
`fetched_at_utc_ms` 为 `0`，表示从未成功拉取。

## 4. API 契约（admin only）

两个端点都先过 `verify_admin_principal`（与插件中心相同），响应头统一
`Cache-Control: no-store`，成功响应形状为 `{"success": true, "data": ...}`。

### `GET /api/plugins/magpie/catalog`

- 有快照：返回 `{"success":true,"data": <snapshot>}`。
- 尚无快照：返回 200 + 空快照（上面的完整字段，`entries: []`、
  `counts` 全 0、`fetched_at_utc_ms: 0`），并额外带 `"refreshing": true`；
  同时在后台触发一次刷新（进程内 `tokio::sync::Semaphore` single-flight，
  重复请求不会并发拉多次），不阻塞响应。
- `?refresh=1` 被忽略；主动刷新请用 POST。
- 存储读取失败返回 500 `{"success":false,"error":...}`。

### `POST /api/plugins/magpie/catalog/refresh`

- 同步执行：拉取 → 解析校验 → 写入 KV，成功返回 `{"success":true,"data": <snapshot>}`。
- 已有刷新在跑：429 `{"success":false,"error":"A Magpie catalog refresh is already in progress"}`。
- 远端/解析失败：**保留旧快照不变**，返回清晰错误（不泄露地址细节）：
  - 502：请求失败/重定向被拒/非 2xx/响应超限/feed 非法 JSON 或不满足 schema
  - 504：请求超时
- KV 写入失败：500（旧快照保留）。

刷新示例：

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  "$AIGX_BASE_URL/api/plugins/magpie/catalog/refresh"
```

## 5. 诚实边界（当前不做）

- AIGX 本分支**没有 Magpie 脚本宿主**（旧 Bun 宿主已在 `252b057e1` 删除），因此：
  - `runtime.available = false`、`runtime.reason = "script_host_unavailable"`；
  - 每条目带 `blocked_reason: "script_host_unavailable"` 与
    `aigx_install_supported: false`；
  - 本 API 仅提供只读目录元数据，**不提供 install / enable / upgrade / uninstall**，
    也不伪造“可安装”或运行证据。
- 目录 `providers` / `installable` 是 feed 声明，不等于 AIGX 能运行；后续若引入脚本
  宿主，应另行实现安装链路与 runtime 授权，而不是复用本只读快照的 JSON 结构伪造。
- feed 的 `iconSources` 中体积巨大的 base64 `data:` URI 一律丢弃，不落 KV、不进响应。

## 6. 本地验证

- 单测（模块内）：`src/plugin_package/magpie_catalog.rs` 覆盖真实形状 fixture、
  tier/计数/省略、data URI 丢弃、summary 截断、非法输入不 panic、providers 上限、
  FileStore KV 往返；`src/api/admin/plugin_catalog/magpie_catalog.rs` 覆盖
  single-flight、空快照 runtime 字段与解析错误映射。
- 路由闸门：`python tools/extract_routes.py .`（OpenAPI 文档 + 豁免表双向对账）；
  Rust 侧 `src/agent/registry/tests.rs` 的 `EXEMPT_PREFIXES` 已登记
  `/api/plugins/magpie/catalog`（前缀覆盖 catalog 与 catalog/refresh）。
