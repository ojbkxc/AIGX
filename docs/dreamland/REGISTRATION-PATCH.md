# 心动梦境 · 批次 5 后端登记补丁（REGISTRATION-PATCH）

> 作者：dl-backend（team `aigx-dreamland-tavern`）
> 适用：`src/dreamland/mod.rs`（本批新增，已随本提交入库）**需要**在下列共享文件登记，
> 但这些文件当前含他人「订阅订单」未提交改动，**本批不提交它们**，由 lead 在订阅订单
> 落地后按本文逐 hunk 应用，再跑 CI 闸门。
>
> **行号基于 2026-12-02 工作区快照（HEAD + 未提交改动）。应用时以「上下文锚」定位，
> 行号仅供快速跳转；若因订阅订单落地导致行号漂移，按锚文本插入。**
>
> 应用顺序建议：P1–P4（main.rs 四个 hunk）→ P5（state.rs）→ P6（openapi.rs 两处）
> → P7（registry/tests.rs）。P8 **无需改动**。全部应用后跑 CI 验证：
> `cargo test` + route inventory gate（`every_real_route_is_registered` /
> `exempt_prefixes_are_alive_and_not_covered` / `openapi_document_well_formed` /
> `covers_all_real_admin_routes`）。**本轮本地未编译，以下全部「待 CI 验证」。**

---

## P1. `src/main.rs` — 模块声明

**位置**：`mod chat_session;`（当前 `:60`）与 `mod checkin;`（当前 `:61`）之间。

**改动**（新增 1 行）：

```rust
mod chat_session;
mod dreamland;
mod checkin;
```

上下文锚：上邻 `mod chat_session;`，下邻 `mod checkin;`。

---

## P2. `src/main.rs` — 存储初始化

**位置**：`let chat_sessions = ...;`（当前 `:587`）之后，`// 自定义提供商...` 注释块之前。

**改动**（新增 1 行）：

```rust
    let chat_sessions = crate::chat_session::ChatSessionStore::new(store.clone());
    let dreamland_store = crate::dreamland::DreamlandStore::new(store.clone());
```

上下文锚：上邻 `let chat_sessions = crate::chat_session::ChatSessionStore::new(store.clone());`，
下邻 `// 自定义提供商（`custom-*` 运行期记录）...`。

---

## P3. `src/main.rs` — AppState 注入

**位置**：`AppState { ... }` 字面量里 `chat_sessions,`（当前 `:885`）之后、`rate_limiter,` 之前。

**改动**（新增 1 行）：

```rust
        chat_sessions,
        dreamland_store,
        rate_limiter,
```

上下文锚：上邻 `        chat_sessions,`，下邻 `        rate_limiter,`。

---

## P4. `src/main.rs` — 路由注册

**位置**：chat 路由段之后（`/api/chat/sessions/:id/fork` 块尾，当前 `:2038` 后），
`// 签到中心（管理员替上游账号签到...）` 注释块之前。

**改动**（新增 3 个 `.route(...)`）：

```rust
        .route(
            "/api/chat/sessions/:id/fork",
            post(crate::chat_session::handle_fork_chat_session),
        )
        // 心动梦境角色卡（按用户隔离的创作数据；同 chat_session 私域模式）
        .route(
            "/api/dreamland/characters",
            get(crate::dreamland::handle_list_characters)
                .post(crate::dreamland::handle_upsert_character),
        )
        .route(
            "/api/dreamland/characters/:id",
            delete(crate::dreamland::handle_delete_character),
        )
        .route(
            "/api/dreamland/characters/:id/default",
            put(crate::dreamland::handle_set_default_character),
        )
        // 签到中心（管理员替上游账号签到，与上面的用户签到是两套）
```

> ⚠️ **方法集必须与 P6 处二的 `add(...)` 完全一致**：
> `/api/dreamland/characters` = get+post；`/api/dreamland/characters/{id}` = delete；
> `/api/dreamland/characters/{id}/default` = put。`:id` 在 main.rs 用 axum 0.7 的
> `:id` 语法，openapi 用 `{id}`，闸门提取器会自动归一，两者写法不同但指向同一路径。

---

## P5. `src/api/openai/state.rs` — AppState 字段

**位置**：`pub chat_sessions: crate::chat_session::ChatSessionStore,`（当前 `:84`）之后、
`pub rate_limiter: Arc<RateLimiter>,`（当前 `:86`）之前。

**改动**（新增 2 行：1 行文档注释 + 1 行字段）：

```rust
    /// 聊天会话存储（按用户隔离的对话记录；Agent 会话另在 agent_state 里）
    pub chat_sessions: crate::chat_session::ChatSessionStore,
    /// 心动梦境角色卡存储（按用户隔离的创作数据；同 chat_sessions 私域模式）
    pub dreamland_store: crate::dreamland::DreamlandStore,
    /// 限流器（多维度 RPM/TPM）
    pub rate_limiter: Arc<RateLimiter>,
```

> `DreamlandStore` 已 `#[derive(Clone)]`，与 `AppState` 的 `#[derive(Clone)]` 兼容
> （同 `ChatSessionStore`，内部 `Arc<FileStore>`，非外层 `Arc`）。

---

## P6. `src/api/admin/openapi.rs` — 两处

### 处一（文档内容）：新增 `fn paths_dreamland()` + 注册进数组

**6-1a. 新增域函数**：放在 `fn paths_users() -> Value {`（当前 `:205`）之前。

```rust
fn paths_dreamland() -> Value {
    json!({
        "/api/dreamland/characters": {
            "get": op("用户", "列出我的角色卡（按用户隔离）"),
            "post": op_body("用户", "新建/整份覆盖角色卡", "整份 DreamCharacter JSON（id 可缺省）")
        },
        "/api/dreamland/characters/{id}": {
            "delete": op_params("用户", "删除角色卡", &[path_param("id")])
        },
        "/api/dreamland/characters/{id}/default": {
            "put": op_params("用户", "设为默认开场角色", &[path_param("id")])
        }
    })
}

```

上下文锚：紧贴 `fn paths_users() -> Value {` 之前插入（上方为 `paths_auth()` 函数尾）。

**6-1b. 注册进数组**：`build_openapi_document()` 的 `for part in [ ... ]` 数组里，
`paths_users(),` 之后加一项 `paths_dreamland(),`。

```rust
    for part in [
        paths_auth(),
        paths_users(),
        paths_dreamland(),
        paths_channels(),
        // ...（其余不动）
```

上下文锚：`paths_users(),` 与 `paths_channels(),` 之间。

> **GET 禁 requestBody**：`openapi_document_well_formed` 会查——上面 `/api/dreamland/characters`
> 的 `get` 用 `op(...)`（不带 requestBody），`post` 才用 `op_body(...)`，符合。

### 处二（真实路由表）：`real_admin_routes()` 的 `add(...)` 列表

**位置**：`fn real_admin_routes()`（当前 `:2265`）内，聊天组 `add("/api/chat/sessions/{id}/rename", ...)`
（当前 `:2568`）之后、`add("/api/checkin", ...)` 之前。

**改动**（新增 3 行）：

```rust
        add("/api/chat/sessions/{id}/rename", &["post"]);
        add("/api/dreamland/characters", &["get", "post"]);
        add("/api/dreamland/characters/{id}", &["delete"]);
        add("/api/dreamland/characters/{id}/default", &["put"]);
        add("/api/checkin", &["get", "post"]);
```

上下文锚：上邻 `add("/api/chat/sessions/{id}/rename", &["post"]);`，下邻 `add("/api/checkin", &["get", "post"]);`。

> ⚠️ 方法集与 P4 完全一致；`{id}` 用花括号（与其余 add 一致）。
> **不要**把 `/api/dreamland/*` 加进本文件的 `const EXEMPT`（`:2850` 附近）——那是
> 「不进自描述文档」表，角色卡是正常用户面路由，应文档化。`exempt_routes_stay_undocumented`
> 会查此一致性。

---

## P7. `src/agent/registry/tests.rs` — EXEMPT_PREFIXES

**位置**：`const EXEMPT_PREFIXES` 数组内，`/api/chat/sessions` 条目
（当前 `:293-296`）之后。

**改动**（新增 1 个元组）：

```rust
        (
            "/api/chat/sessions",
            "用户私域聊天记录，不给运维 Agent（旧裸前缀 `/api/chat` 太宽，本批收窄；`/api/chat/settings` 是欠债，已进 KNOWN_GAPS）",
        ),
        (
            "/api/dreamland",
            "心动梦境角色卡：用户私域创作数据（同 /api/chat/sessions），不给运维 Agent 读写",
        ),
        ("/api/epay", "支付回调（上游签名校验），不是运维动作"),
```

上下文锚：上邻 `/api/chat/sessions` 元组，下邻 `("/api/epay", ...)`。

> **判据（lead 拍板决策 1，写在这里备查）**：登记三选一的判据是「该域是否提供 AI
> 运维面」，**不是**「要不要登录」。`/api/chat/sessions` 同样是 `verify_user` 的私有数据
> 却进 EXEMPT；角色卡与聊天记录同类（用户个人资产、无管理员对应工具、AI 运维 Agent 无
> 正当理由读写他人角色卡）→ 进 `EXEMPT_PREFIXES`，**不造 AI 工具 covers**。
>
> 自检：`exempt_prefixes_are_alive_and_not_covered` 要求该前缀下 ≥1 条真实路由——P4 已注册
> `/api/dreamland/characters` 等 3 条，满足；不加工具 → 无 covers 矛盾。

---

## P8. `src/api/admin/mod.rs` — **不改**

角色卡 handler 走顶层模块 `crate::dreamland::*`（与 `chat_session` 完全同构：`mod dreamland;`
在 main.rs 声明，handler 直接 `crate::dreamland::handle_*` 引用，**不经** `api::admin`）。
因此 **`src/api/admin/mod.rs` 无需任何改动**，切勿误加 `pub use dreamland::...`——该文件当前
含他人订阅订单 `pub use orders::{...}` 改动，误改会卷入。

---

## 附：本批已提交的新文件（供 lead 对账）

| 文件 | 状态 | 说明 |
|---|---|---|
| `src/dreamland/mod.rs` | 新增，已入库 | `DreamCharacterCard` + `DreamlandStore` + 4 handler + 6 单测 |
| `docs/dreamland/REGISTRATION-PATCH.md` | 新增，已入库 | 本文 |

**本批未提交的共享文件改动**（全部在上文 P1–P7，待 lead 应用）：
`src/main.rs`、`src/api/openai/state.rs`、`src/api/admin/openapi.rs`、`src/agent/registry/tests.rs`。
`src/api/admin/mod.rs` 不改。

## 待 CI 验证清单（本地未编译，均未声称已绿）

- `cargo fmt --all -- --check`：本地仅跑 fmt（已过/或由 CI 判）。
- `cargo test`：编译 4 种 feature 组合 + 本模块 6 单测
  （`create_then_list_isolated_by_user` / `upsert_overwrites_same_id` /
  `delete_only_affects_owner` / `bad_json_in_store_does_not_panic_list` /
  `reload_from_disk_preserves_cards` / `set_default_and_get_default`）。
- route inventory gate：`every_real_route_is_registered`（P4 三条被 EXEMPT 前缀放行）、
  `exempt_prefixes_are_alive_and_not_covered`（`/api/dreamland` 有真实路由且无 covers）、
  `openapi_document_well_formed`（GET 无 requestBody）、
  `covers_all_real_admin_routes`（P4 与 P6 处二方法集一致）。
