# 心动梦境 · 批次 5 后端侦察：角色卡服务端持久化「照抄哪一套」

> 只读侦察，未改产品代码、未编译 Rust。所有行号基于 2026-12-02 工作区快照（HEAD + 未提交改动）。
> 目标读者：批次 5 的后端实现者 + dl-architect。文末「三处登记」与「git 风险」是必读。

---

## 0. 一句话结论（照抄模板）

**照抄 `src/chat_session/mod.rs` 的整套模式**——它是「按用户隔离的私有数据 + FileStore 持久化 + verify_user handler」最贴近的先例，与角色卡需求 1:1 同构：

- 存储：新建 `src/dreamland/mod.rs`，`DreamlandStore { store: Arc<FileStore> }`，键 `dreamland_char:{user_id}:{id}`（user_id 进键 = 归属物理边界，同 chat_session 的设计理由）。
- Handler：`verify_user(&state, &headers).await?` 拿 `user.id`，按 `user.id` 读写，返回 `{ "success": true, "data": ... }`。
- 4 种存储后端**零分叉**：业务代码只碰 `FileStore` 的 `get/put/delete/list`，后端由 `FileStore` 内部（SQLite/PG/JSON）或 sea-orm 构建开关决定，业务层不感知。

> ⚠️ **不要**照抄 `src/api/admin/orders.rs` 的 `verify_admin` 路径——角色卡是用户私有数据，不是管理面。`orders.rs` 只借它的「用户隔离 + 分页 + store 注入」骨架（`list_by_user` 那段）。

---

## 1. chat_session 存取实现（存储抽象层 + 4 后端）

### 1.1 业务层：`src/chat_session/mod.rs`

| 项 | 位置 | 说明 |
|---|---|---|
| 模块头（设计契约） | `src/chat_session/mod.rs:1-31` | 键设计、删除语义、标题来源三态 |
| 数据结构 `ChatSession` | `:65-83` | `id/user_id/title/model/created_at/updated_at/...` |
| 数据结构 `ChatMessage` | `:93-103` | `role/content/extra: Option<Value>/created_at`（**extra 是任意 JSON 扩展位**，批次 2 群聊就靠它存 `{character}`） |
| 存储结构 `ChatSessionStore` | `:105-111` | `store: Arc<FileStore>` + 进程内去重锁 |
| 键构造 | `:121-127` | `session_key = "chat_session:{user_id}:{id}"`；`msg_key = "chat_msg:{user_id}:{id}:{seq:08}"`（seq 8 位零填充 → 字典序=时间序） |
| 增 | `create` `:130-153` | `self.store.put(&key, &s)` |
| 查 | `get` `:156-158` | `self.store.get::<ChatSession>(&key)` → `Option` |
| 列表（按用户） | `list_for_user` `:236-246` | `self.store.list("chat_session:{user_id}:")` 前缀扫 + 反序列化 + 按 updated_at 倒序 |
| 删 | `delete` `:384-389` | 先删消息前缀再删元信息 |
| HTTP handlers | `:403-678` | 见 §2 |

**关键设计（直接搬）：**
```rust
// src/chat_session/mod.rs:105-158 精简
pub struct ChatSessionStore {
    store: Arc<FileStore>,
}
impl ChatSessionStore {
    pub fn new(store: Arc<FileStore>) -> Self { Self { store } }
    fn session_key(user_id: &str, id: &str) -> String {
        format!("chat_session:{user_id}:{id}")          // user_id 进键
    }
    pub fn get(&self, user_id: &str, id: &str) -> anyhow::Result<Option<ChatSession>> {
        self.store.get(&Self::session_key(user_id, id))
    }
    pub fn list_for_user(&self, user_id: &str) -> anyhow::Result<Vec<ChatSession>> {
        let keys = self.store.list(&format!("chat_session:{user_id}:"))?;
        // 逐个 get::<ChatSession>，sort_by_key(|a| Reverse(a.updated_at))
    }
}
```

### 1.2 存储抽象层：`src/storage/mod.rs`

`FileStore` 是**唯一对外入口**，业务层只见 `FileStore`：

- `pub struct FileStore` 定义在 `src/storage/mod.rs:459-462`（`#[cfg(feature = "sqlite-kv")]`）。
- 内部枚举 `FileStoreInner { Sqlite(SqliteStore), Postgres(PgStore) }`，`:464-470`。
- 所有方法（`get/put/delete/list/list_range/put_if_absent/mutate/...`）在 `:517-817` 按 `inner` 分派。
- JSON 后端：`JsonFileStore` `:91-451`；无 `sqlite-kv` feature 时 `pub type FileStore = JsonFileStore`（`:820-821`）。

### 1.3 4 种后端如何落地（业务代码零感知）

| 后端 | feature 组合 | FileStore 实际实现 | 代码位置 |
|---|---|---|---|
| **sqlite-kv**（默认） | `default = ["sqlite-kv"]` | `SqliteStore`（WAL，`aigx.db`） | `src/storage/sqlite.rs`，`Cargo.toml:34,36` |
| **postgres** | `--features "sea-orm,postgres"` | `PgStore`（actor 单线程命令队列） | `src/storage/postgres.rs`，`Cargo.toml:40` |
| **mysql** | `--no-default-features --features "sea-orm,mysql"` | 此组合下 `sqlite-kv` 关闭 → `FileStore` 降级为 `JsonFileStore` | `Cargo.toml:42`，`src/storage/mod.rs:820` |
| **JSON FileStore** | `--no-default-features` | `JsonFileStore`（`{dir}/{encoded_key}.json`） | `src/storage/mod.rs:91-451` |

**存储后端在 main.rs 选定**（`src/main.rs:249-287`）：
```rust
// 若配置了 database.url 且有 postgres → FileStore::open_postgres(...)
// 否则 → FileStore::open(data_dir.join("data"))   // sqlite-kv 或 JSON 取决于 feature
let store = Arc::new(...);   // 之后所有 *Store::new(store.clone())
```

**结论**：角色卡存储**不需要**为 4 后端写任何分支代码——只要 `DreamlandStore::new(Arc<FileStore>)`，就自动获得全部 4 后端。这正是 `chat_session` / `subscription_order` / `checkin` 全部采用的模式。

### 1.4 AppState 注入

- `src/api/openai/state.rs:84`：`pub chat_sessions: crate::chat_session::ChatSessionStore,`（**注意不是 Arc**——ChatSessionStore 内部字段已是 Arc）。
- `src/main.rs:587`：`let chat_sessions = crate::chat_session::ChatSessionStore::new(store.clone());`
- `src/main.rs:885`：塞进 AppState 字面量 `chat_sessions,`

---

## 2. admin API 风格（鉴权 / 用户隔离 / 错误 / 响应包装 / 路由注册）

### 2.1 鉴权三件套：`src/api/admin/common.rs`

| 函数 | 行号 | 语义 |
|---|---|---|
| `verify_admin` | `:115-175` | 管理员鉴权（401 无会话 / 403 非管理员 / 首登改密门禁） |
| `verify_user` | `:178-204` | **任意登录用户**，返回 `User`（含 `.id`）——角色卡用这个 |
| `error_response` | `:36-44` | 统一错误体 `{ "success": false, "error": msg }` |
| `extract_session_token` | `:236-255` | 从 `Authorization: Bearer` 或 `session` cookie 取 token |
| `default_page` / `default_size` | `:300-307` | 分页默认 1 / 20 |

**鉴权 + 用户隔离的标准开头**（直接搬 `chat_session` handler，`src/chat_session/mod.rs:406-416`）：
```rust
pub async fn handle_list_chat_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;          // ← 拿当前用户
    let sessions = state
        .chat_sessions
        .list_for_user(&user.id)                              // ← 用 user.id 隔离
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(json!({ "success": true, "data": sessions })))    // ← 响应包装
}
```

### 2.2 响应包装约定

- 成功：`Json(json!({ "success": true, "data": <payload> }))`
- 列表 + 分页：`{ "success": true, "data": [...], "items": [...], "total", "page", "page_size" }`（见 `orders.rs:220-227`）
- 错误：`error_response(msg, StatusCode)` → `(StatusCode, Json<Value>)`

### 2.3 handler 返回类型两种写法

1. `Result<Json<Value>, (StatusCode, Json<Value>)>` —— 主流（chat_session、orders 的 GET）。
2. `Response` + `.into_response()` —— 需要手动提前 return 时（`orders.rs:72-168` 的 `handle_topup_request`）。角色卡不需要，用 #1。

### 2.4 路由注册：`src/main.rs` 的 `build_router`

聊天会话路由在 `src/main.rs:2016-2039`，角色卡紧挨着加最合适：
```rust
// src/main.rs:2016-2021（现有 chat 段，作为位置锚）
.route(
    "/api/chat/sessions",
    get(crate::chat_session::handle_list_chat_sessions)
        .post(crate::chat_session::handle_create_chat_session),
)
```
批次 5 新路由照此追加（**这就是 main.rs 的改动点，注意 §7 git 风险**）：
```rust
.route("/api/dreamland/characters",
    get(crate::dreamland::handle_list_characters)
        .post(crate::dreamland::handle_upsert_character))
.route("/api/dreamland/characters/:id",
    delete(crate::dreamland::handle_delete_character))
.route("/api/dreamland/characters/:id/default",
    put(crate::dreamland::handle_set_default_character))
```

### 2.5 handler 放在哪个模块？（重要：规避 git 冲突）

**推荐：新建顶层模块 `src/dreamland/mod.rs`，像 `chat_session` 一样用 `crate::dreamland::handle_*` 引用，完全不碰 `src/api/admin/mod.rs`。**

理由：
- `src/api/admin/mod.rs` 当前有**他人未提交改动**（subscription-orders 的 `pub use orders::{...}`，见 §7）。若把 handler 放进 `api/admin/`，必须改 `mod.rs` 的 `pub use` → 卷入他人改动。
- `chat_session` 本身就是**独立顶层模块**（`src/main.rs:60 mod chat_session;`，handler 经 `crate::chat_session::...` 直接引用），根本不走 `api::admin`。照抄它即可零冲突。
- 注意：`verify_user` / `error_response` 定义在 `crate::api::admin::common`，**引用它不修改它**，无冲突（chat_session 也这么 `use crate::api::admin::common::{error_response, verify_user};`，`:41`）。

---

## 3. openapi 登记：`src/api/admin/openapi.rs`

新端点要在**同一文件的两处**登记（否则两个测试红）：

### 3.1 处一：`paths_*()` 域函数（文档内容）

- 域函数注册进 `build_openapi_document()` 的 `for part in [ ... ]` 数组：`:41-69`（`paths_users()` 等逐项）。
- 聊天会话在 `paths_users()` 内：`:232-249`。
- 订阅订单在 `paths_payment()` 内（函数定义 `:762`）：`:838-847`（他人新增）。

**推荐做法**：新增 `fn paths_dreamland() -> Value`，在 `:41-69` 数组里加一项 `paths_dreamland(),`。示例（照抄 chat 的形状 `:232-249`）：
```rust
fn paths_dreamland() -> Value {
    json!({
        "/api/dreamland/characters": {
            "get": op("心动梦境", "列出我的角色卡（按用户隔离）"),
            "post": op_body("心动梦境", "新建/整份覆盖角色卡", "id/name/description/... 整份卡片 JSON")
        },
        "/api/dreamland/characters/{id}": {
            "delete": op_params("心动梦境", "删除角色卡", &[path_param("id")])
        },
        "/api/dreamland/characters/{id}/default": {
            "put": op_params("心动梦境", "设为默认开场角色", &[path_param("id")])
        }
    })
}
```
> 注意：`op_body` 的 `description` 是字符串（`openapi.rs:136-144`）；GET 不许带 requestBody（测试 `openapi_document_well_formed` 会查，`:3081-3086`）。

### 3.2 处二：测试 `real_admin_routes()` 的 `add(...)` 列表

- 函数 `real_admin_routes()` 定义在 `:2265`，是一串 `add("/path", &["get","post"])`。
- 聊天会话：`:2563-2568`；订阅订单：`:2797-2799`（他人新增）。
- 这里**必须与 main.rs 真实路由逐条一致**，否则 `covers_all_real_admin_routes`（`:3096`）红。

在聊天那组旁追加：
```rust
add("/api/dreamland/characters", &["get", "post"]);
add("/api/dreamland/characters/{id}", &["delete"]);
add("/api/dreamland/characters/{id}/default", &["put"]);
```
> 方法集合要与 main.rs 的 `.route(...)` 完全一致；`:id` 一律写 `{id}`。

### 3.3 关于 openapi.rs 的 `const EXEMPT`（`:2850`）

那是「**不进自描述文档**」的例外表。角色卡是正常管理面/用户面路由，**应文档化**，所以**不要**加进 `EXEMPT`。（`exempt_routes_stay_undocumented` `:3123` 会查：进了 EXEMPT 又不许进文档，反之亦然。）

---

## 4. route inventory gate：`src/agent/registry/`

### 4.1 闸门在哪、判据是什么

- 测试文件：`src/agent/registry/tests.rs`。
- 主闸门 `every_real_route_is_registered`（`:739-763`）：从 `src/main.rs` + `src/agent/api.rs` 的 `.route(...)` 抽真实路由（`ROUTE_SOURCES` `:70`，`extract_real_routes` `:166-235`），每条必须落在**三处之一**：
  1. 某工具的 `covers`（`covers_index` `:250-258`，**精确路径**命中）；
  2. `EXEMPT_PREFIXES`（`:291`，裸前缀 + 理由，整域不给 AI 面）；
  3. `KNOWN_GAPS`（`:468`，有意先欠着 + 归属批次）。
- 都不落 → 红。另有三条防腐：`gap_ledger_has_no_stale_entries`（`:767`）、`exempt_prefixes_are_alive_and_not_covered`（`:824`）、`write_side_pending_matches_reality`（`:855`）。

### 4.2 ⚠️ 关键更正：角色卡应登记进 **EXEMPT_PREFIXES**，不是「covers」

任务简报写「新端点需登录，应不需要 EXEMPT」——**这个前提不成立**。判据不是「要不要登录」，而是「这个域的功能是否提供 AI 运维面」：

- **先例**：`/api/chat/sessions`（同样是 verify_user 的私有数据）在 `EXEMPT_PREFIXES`（`tests.rs:293-296`）：
  ```rust
  (
      "/api/chat/sessions",
      "用户私域聊天记录，不给运维 Agent（旧裸前缀 `/api/chat` 太宽，本批收窄；`/api/chat/settings` 是欠债，已进 KNOWN_GAPS）",
  ),
  ```
- 角色卡与聊天记录**完全同类**：用户私有、无管理员对应工具、AI 运维 Agent 无正当理由读写他人角色卡。
- 所以**三处登记的第 3 处 = `EXEMPT_PREFIXES` 加一条 `/api/dreamland`**，而不是造一个 AI 工具。

### 4.3 三选一的正确抉择

| 选项 | 语义 | 适用 |
|---|---|---|
| 工具 `covers` | 有 AI 工具 owns 这条能力 | ❌ 角色卡无 AI 工具、也不该有 |
| **`EXEMPT_PREFIXES`** | **有意整域不给 AI 面** | ✅ **角色卡（私域，同 chat/sessions）** |
| `KNOWN_GAPS` | 有意先欠着，将来补工具 | 仅在「将来确实要给 AI 面」时用 |

**推荐登记（`tests.rs` `EXEMPT_PREFIXES`，`:291` 数组内加一条）**：
```rust
(
    "/api/dreamland",
    "心动梦境角色卡：用户私域创作数据（同 /api/chat/sessions），不给运维 Agent 读写",
),
```
> 判据自检：`exempt_prefixes_are_alive_and_not_covered`（`:824`）要求该前缀下**至少 1 条真实路由**（满足，因为 §2.4 已在 main.rs 注册），且**不与任何工具 covers 矛盾**（我们不加工具 → 满足）。`every_real_route_is_registered` 会因前缀命中而放行全部 `/api/dreamland/*`。

> 如果 lead 坚持「要 AI 能查角色卡」，才改走 `covers` 方案：在 `src/agent/registry/observe.rs` 或新建 `w_*.rs` 加一条 `ReadOnly` 工具，`covers: &["/api/dreamland/characters", ...]`，并在 `mod.rs:471` 的 `build_tools()` 串接。**但这违反「私域不给 AI 面」的既有裁定，需 lead 明确拍板。**

### 4.4 闸门测试清单（改完要全绿）

- `every_real_route_is_registered`（`:739`）——新路由已登记
- `exempt_prefixes_are_alive_and_not_covered`（`:824`）——豁免活着、不与 covers 矛盾
- `gap_ledger_has_no_stale_entries`（`:767`）——若走 KNOWN_GAPS 才相关
- `route_extractor_is_still_anchored`（`:711`）——提取器量级地板（≥200 条），确保没写崩

---

## 5. 用户隔离：怎么从请求取当前用户 + 隔离数据

**两步，全仓统一：**

1. **取当前用户**：`let user = verify_user(&state, &headers).await?;`（`src/api/admin/common.rs:178`）。它内部：取 Bearer/cookie token → `SessionStore::validate_session` → 撤销检查 → `user_store.get_by_email(sess.email)` → 校验 `status == "active"`。返回 `User`，用 `user.id`（UUID）。
2. **隔离数据**：把 `user.id` 拼进键或作为过滤条件。
   - 键隔离（chat_session 式，最强）：`format!("dreamland_char:{}:{}", user_id, id)` —— 物理上换用户就查不到。
   - 列表过滤（subscription_order 式）：`list_by_user(user.id)` 遍历 `.filter(|o| o.user_id == user_id)`（`src/payment/subscription_order.rs:171-181`）。

**角色卡推荐键隔离 + 归属校验双重**（照搬 chat_session 模块头 `:4-6` 的理由）：键里带 user_id，读写都只在本人键空间，天然防越权。`DELETE`/`PUT default` 前可再 `get(user_id, id)?` 确认存在（chat_session 的 `delete` 模式 `:659-678`）。

---

## 6. 测试模式（可复制样例）

**统一用 `tempfile::TempDir` + `FileStore::new(dir.path().to_path_buf())`**，测试里用默认 sqlite-kv 后端（内存式临时目录），不依赖外部 DB。

### 6.1 store 层单测骨架（照抄 `src/chat_session/mod.rs:680-814`）

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> DreamlandStore {
        DreamlandStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn create_then_list_isolated_by_user() {
        let st = store();
        st.upsert("u1", "c1", /* card */).unwrap();
        st.upsert("u2", "c2", /* card */).unwrap();
        assert_eq!(st.list_for_user("u1").unwrap().len(), 1);
        assert_eq!(st.list_for_user("u2").unwrap().len(), 1);
        assert!(st.list_for_user("u3").unwrap().is_empty());
    }

    #[test]
    fn delete_only_affects_owner() {
        let st = store();
        st.upsert("u1", "c1", /* card */).unwrap();
        st.delete("u2", "c1").unwrap();          // 他人删不动
        assert!(st.get("u1", "c1").unwrap().is_some());
        st.delete("u1", "c1").unwrap();
        assert!(st.get("u1", "c1").unwrap().is_none());
    }

    #[test]
    fn bad_json_in_store_does_not_panic_list() {
        // 模拟坏数据：直接往 FileStore 写非卡片 JSON，list_for_user 应跳过/容错
        // 参考 storage/mod.rs 对 serde 失败的处理口径
    }
}
```

### 6.2 可参考的现成测试

| 参考 | 位置 | 可抄什么 |
|---|---|---|
| chat_session fork/隔离/持久化 | `src/chat_session/mod.rs:680-814` | `store()` 工厂、按用户隔离、删除语义 |
| subscription_order 持久化 + 重新加载 | `src/payment/subscription_order.rs:250-418` | `create_get_and_reload_from_disk`（新实例从磁盘重建）、分页过滤 |
| FileStore 本身 | `src/storage/mod.rs:948-1263` | put/get/delete/list 基础行为 |

### 6.3 「坏 JSON」测试要点

简报要求「坏 JSON」用例。注意 `FileStore::get::<T>` 反序列化失败会返回 `Err`（`storage/mod.rs:212-227` 的 `serde_json::from_str`）。所以 `list_for_user` 里对每个 key 的 `get` 应 `if let Ok(Some(x))` 跳过坏数据而非 `?` 冒泡（否则一条坏卡让整列表 500）。测试写法：直接 `store.put("dreamland_char:u1:bad", &serde_json::json!({"oops":1}))` 写一个缺字段的 JSON，再断言 `list_for_user("u1")` 不 panic、不含该条或按你的容错口径处理。

---

## 7. git 工作区风险（**必读**）

### 7.1 `git status --short` 实测（只读）

**批次 5 需要碰的 5 个文件，全部有他人未提交改动（来自「订阅订单」功能）：**

| 文件 | 状态 | 他人改了什么（实测 diff） |
|---|---|---|
| `src/main.rs` | **M（脏）** | 新增 `subscription_order_store` 初始化（`:374`）+ AppState 注入（`:865`）+ 3 条 `/api/*subscription-orders*` 路由（`:3013/3017/3021`） |
| `src/api/openai/state.rs` | **M（脏）** | 新增字段 `pub subscription_order_store`（`:47`） |
| `src/api/admin/openapi.rs` | **M（脏）** | 新增 3 条订阅订单 path（`:838-847`）+ 3 条 `add(...)`（`:2797-2799`） |
| `src/agent/registry/tests.rs` | **M（脏）** | 新增 `KNOWN_GAPS` 一条（订阅订单）+ `/api/subscription-orders/me` 入隐私族 |
| `src/api/admin/mod.rs` | **M（脏）** | 新增 `pub use orders::{...subscription_orders...}` |
| `src/api/admin/purge.rs` | **干净** | 无改动（`git status --short` 无输出） |

另有大量前端 + `src/payment/subscription_order.rs`（新文件）等他人改动。

### 7.2 结论与警告

> **🚨 提交 `src/main.rs` / `src/api/openai/state.rs` / `src/api/admin/openapi.rs` / `src/agent/registry/tests.rs` / `src/api/admin/mod.rs` 会卷入他人「订阅订单」未提交改动。** 这些文件里订阅订单的 hunk 与角色卡要加的 hunk 同处一文件，`git commit <pathspec>` 按整文件提交、**无法用 pathspec 只挑自己的 hunk**。

### 7.3 规避建议（按推荐度）

1. **（最稳）用隔离 worktree 做批次 5**：`git worktree add` 出干净副本（HEAD，不含订阅订单脏改动），在副本里实现 dreamland 全部改动并提交/开 PR，主工作区不碰。团队多人同树，这是最不易踩踏的方式。
2. **（次选）不自己提交共享文件**：在主干实现 dreamland，但**只提交你独占的新文件**（`src/dreamland/mod.rs`、`docs/dreamland/*`、前端 `lib/dreamland.ts` 等）；`main.rs` / `state.rs` / `openapi.rs` / `registry/tests.rs` 的登记改动**留给 lead**，由 lead 在订阅订单落地后统一排序提交（或 lead 用 `git add -p` 交互式挑 hunk）。
3. **（需 lead 确认）若订阅订单工作已就绪**：把「订阅订单 + 角色卡」的登记改动一起提交，并在 commit message 明确写「本提交同时含订阅订单与角色卡两组登记」，取得 lead 认可后再做。

**禁止**（团队纪律，见 memory `feedback_team_git_concurrency`）：
- ❌ `git add -A` / `git add .`（会扫进他人文件）
- ❌ `reset --hard` / `checkout --` / `restore` / `clean`（同树多人，不可恢复事故先例）
- ❌ 任何 `git commit` 带上你**没完整看过 diff** 的文件

### 7.4 `src/api/admin/purge.rs`

**干净**，若批次 5 需要动它（预计不需要）可安全改。但注意它与 `src/purge/`、`src/agent/registry/purge.rs` 是三个不同东西，别混淆。

---

## 8. 三处登记 · 确切位置速查（批次 5 必做）

| # | 文件 | 确切位置 | 加什么 |
|---|---|---|---|
| **1** | `src/api/admin/openapi.rs` | 新增 `fn paths_dreamland()`；在 `build_openapi_document()` 的 `for part in [...]` 数组（`:41-69`）加 `paths_dreamland(),` | 每个新 path 的 `op/op_params/op_body`（GET 禁 requestBody） |
| **2** | `src/api/admin/openapi.rs` | `fn real_admin_routes()` 的 `add(...)` 列表，聊天组旁（`:2563-2568`） | `add("/api/dreamland/characters", &["get","post"]);` 等，方法集须与 main.rs 一致 |
| **3** | `src/agent/registry/tests.rs` | `const EXEMPT_PREFIXES`（`:291`）数组内 | `("/api/dreamland", "用户私域角色卡，同 /api/chat/sessions，不给运维 Agent")` |

**外加（非登记、但必做）：**
- `src/main.rs` 的 `build_router` 加 `.route(...)`（`:2016` 附近，紧邻 chat 段）—— ⚠️ 脏文件，见 §7。
- `src/api/openai/state.rs` 加 `pub dreamland_store: crate::dreamland::DreamlandStore,`（`:84` 附近）—— ⚠️ 脏文件。
- `src/main.rs:587` 附近初始化 `DreamlandStore::new(store.clone())`；`:885` 附近注入 AppState。
- 新文件 `src/dreamland/mod.rs` + `src/main.rs` 顶部 `mod dreamland;`（`:60 mod chat_session;` 旁，`:61` 空行后可加）。

> **若选 worktree 方案（§7.3-1）**：以上所有改动都在干净副本里做，无冲突顾虑。

---

## 9. 批次 5 实现清单（给 implementer 的落地 checklist）

1. 新建 `src/dreamland/mod.rs`：
   - `#[derive(Serialize, Deserialize)] pub struct DreamCharacterCard { id, user_id, ... }`（字段对齐前端 `DreamCharacter`，含 `characterBook` / `alternateGreetings` 等批次 1-3 扩展位；`serde(default)` 兜底旧数据）。
   - `DreamlandStore { store: Arc<FileStore> }`，键 `dreamland_char:{user_id}:{id}`。
   - 方法：`upsert(user_id, card)` / `get(user_id, id)` / `list_for_user(user_id)`（对坏 JSON 容错跳过）/ `delete(user_id, id)` / `set_default(user_id, id)`（可存 `dreamland_default:{user_id}`）。
   - 4 个 handler：`handle_list_characters` / `handle_upsert_character` / `handle_delete_character` / `handle_set_default_character`，全部 `verify_user` + `user.id` 隔离 + `{success, data}` 包装。
   - `#[cfg(test)] mod tests`：隔离 / 覆盖 / 删除 / 坏 JSON / 重载（照 §6）。
2. `src/main.rs`：`mod dreamland;` + 初始化 + AppState 注入 + 4 条 route。
3. `src/api/openai/state.rs`：加 `dreamland_store` 字段。
4. `src/api/admin/openapi.rs`：`paths_dreamland()` + 数组登记 + `real_admin_routes` add。
5. `src/agent/registry/tests.rs`：`EXEMPT_PREFIXES` 加 `/api/dreamland`。
6. 自检：`cargo fmt --all -- --check`（本地可跑）；**不跑 `cargo build/test`**（交 CI）。

**「绿在哪一层」诚实口径**：本地只能做到「fmt + 代码审读」；`cargo test` / 编译 / 闸门测试全部**待 CI 验证**，不得声称已验证。
