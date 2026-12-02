//! 心动梦境 · 角色卡服务端持久化——普通用户的「角色卡创作数据」，与聊天记录
//! 同套机制但**按用户隔离**（`user_id` 进键 = 归属校验的物理边界）。
//!
//! 键设计：
//! - `dreamland_char:{user_id}:{id}` → 单张角色卡（整份 DreamCharacter JSON）
//! - `dreamland_default:{user_id}`   → 默认开场角色 id（一个字符串）
//!
//! 设计照抄 `src/chat_session/mod.rs`：`verify_user` 私域鉴权 + `Arc<FileStore>`
//! 存储 + `user_id` 进键，**不**走 `orders.rs` 的 `verify_admin`——角色卡是用户
//! 个人资产，不是管理面。
//!
//! 4 种存储后端零分叉：业务层只碰 `FileStore`（sqlite-kv 默认 / postgres /
//! mysql 与 no-default 降级 JSON FileStore），后端由 feature 决定，本模块不感知。
//!
//! 字段命名 `camelCase`（对齐前端 `DreamCharacter`），前端零映射直接收发。
//! 所有字段 `#[serde(default)]` 兜底旧数据/缺字段；`id` 缺省时由 handler 生成。

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::admin::common::{error_response, verify_user};
use crate::api::openai::AppState;
use crate::storage::FileStore;

const CHAR_PREFIX: &str = "dreamland_char:";
const DEFAULT_PREFIX: &str = "dreamland_default:";

/// 角色级深度注入（对齐 ST `data.extensions.depth_prompt`）。
///
/// `depth` = 距对话末尾第 N 条（0=末尾之后）；`role` 三态
/// `system`/`user`/`assistant`，缺省 `system`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepthPrompt {
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub depth: f64,
    #[serde(default = "default_depth_role")]
    pub role: String,
}

impl Default for DepthPrompt {
    fn default() -> Self {
        Self {
            prompt: String::new(),
            depth: 0.0,
            role: default_depth_role(),
        }
    }
}

fn default_depth_role() -> String {
    "system".into()
}

/// `talkativeness` 缺省 0.5（**不能靠 f64 原生默认 0**）。
fn default_talkativeness() -> f64 {
    0.5
}

/// 心动梦境角色卡（对齐前端 `DreamCharacter`，camelCase 直接收发）。
///
/// `user_id` 由 handler 用 `verify_user` 覆盖写入，请求体无需携带；响应可原样返回
/// （前端忽略该额外字段）。`created_at` / `updated_at` 为毫秒时间戳。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DreamCharacterCard {
    /// 缺省时由 handler 生成 `card-{ts}`（新建卡片前端不传 id）。
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub avatar: String,
    #[serde(default)]
    pub tagline: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub personality: String,
    #[serde(default)]
    pub scenario: String,
    #[serde(default)]
    pub first_message: String,
    #[serde(default)]
    pub example_dialogue: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub alternate_greetings: Vec<String>,
    /// 世界书（前端 `CharacterBook` 原样存；不解析、不消费，只保真）。
    #[serde(default)]
    pub character_book: Option<Value>,

    // ── ST 对齐扩字段（全部 serde(default)，旧数据缺字段照常反序列化）──
    /// v2 `data.post_history_instructions`（历史末尾附加注入）。
    #[serde(default)]
    pub post_history_instructions: String,
    /// v2 `data.creator_notes`。
    #[serde(default)]
    pub creator_notes: String,
    /// v2 `data.creator`。
    #[serde(default)]
    pub creator: String,
    /// v2 `data.character_version`。
    #[serde(default)]
    pub character_version: String,
    /// v3 `data.group_only_greetings`（群聊专用开场白；v2 卡无此字段→[]）。
    #[serde(default)]
    pub group_only_greetings: Vec<String>,
    /// v3 `data.nickname`（空串等价「无」）。
    #[serde(default)]
    pub nickname: String,
    /// ST `data.extensions.depth_prompt`。
    #[serde(default)]
    pub depth_prompt: Option<DepthPrompt>,
    /// ST `data.extensions.talkativeness`（0..1，缺省 0.5）。
    #[serde(default = "default_talkativeness")]
    pub talkativeness: f64,
    /// ST `data.extensions.fav`（收藏；仅排序/筛选，不进 prompt）。
    #[serde(default)]
    pub favorite: bool,
    /// ST `data.extensions` 全量原样（保真未知私有键）。
    #[serde(default)]
    pub extensions: Option<Value>,
    /// v3 `data` 段未知顶层字段原样（保真 source/assets/…）。
    #[serde(default)]
    pub card_extras: Option<Value>,

    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// 角色卡存储（按用户隔离，`Arc<FileStore>` 与 `ChatSessionStore` 同构）。
#[derive(Clone)]
pub struct DreamlandStore {
    store: Arc<FileStore>,
}

impl DreamlandStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        Self { store }
    }

    fn char_key(user_id: &str, id: &str) -> String {
        format!("{CHAR_PREFIX}{user_id}:{id}")
    }

    fn char_prefix(user_id: &str) -> String {
        format!("{CHAR_PREFIX}{user_id}:")
    }

    fn default_key(user_id: &str) -> String {
        format!("{DEFAULT_PREFIX}{user_id}")
    }

    /// 新建或整份覆盖一张角色卡（`user_id` / `id` 已由 handler 填好）。
    pub fn upsert(&self, card: &DreamCharacterCard) -> anyhow::Result<()> {
        self.store
            .put(&Self::char_key(&card.user_id, &card.id), card)
    }

    /// 读一张角色卡（带归属语义：只在该用户的键空间里找）。
    pub fn get(&self, user_id: &str, id: &str) -> anyhow::Result<Option<DreamCharacterCard>> {
        self.store.get(&Self::char_key(user_id, id))
    }

    /// 列出该用户全部角色卡（按 `updated_at` 倒序）。
    ///
    /// 单条坏 JSON（缺必填字段等反序列化失败）**跳过**而非冒泡——否则一条坏卡
    /// 会让整张列表 500。容错口径与用户无关，只影响展示。
    pub fn list_for_user(&self, user_id: &str) -> anyhow::Result<Vec<DreamCharacterCard>> {
        let keys = self.store.list(&Self::char_prefix(user_id))?;
        let mut out = Vec::new();
        for k in keys {
            match self.store.get::<DreamCharacterCard>(&k) {
                Ok(Some(card)) => out.push(card),
                Ok(None) => {}
                Err(_) => continue, // 坏 JSON 跳过
            }
        }
        out.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        Ok(out)
    }

    /// 删除一张角色卡；若默认指针指向它，一并清掉（避免悬空默认）。
    pub fn delete(&self, user_id: &str, id: &str) -> anyhow::Result<()> {
        self.store.delete(&Self::char_key(user_id, id))?;
        if self.get_default(user_id)?.as_deref() == Some(id) {
            self.store.delete(&Self::default_key(user_id))?;
        }
        Ok(())
    }

    /// 设默认开场角色（只存 id；存在性由 handler 先校验）。
    pub fn set_default(&self, user_id: &str, id: &str) -> anyhow::Result<()> {
        self.store.put(&Self::default_key(user_id), &id.to_string())
    }

    /// 读默认开场角色 id。
    pub fn get_default(&self, user_id: &str) -> anyhow::Result<Option<String>> {
        self.store.get(&Self::default_key(user_id))
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── HTTP API（全部 verify_user + 归属校验；管理员也不例外——这是私人资产）──

/// GET /api/dreamland/characters —— 列出我的角色卡 + 默认 id。
pub async fn handle_list_characters(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let cards = state
        .dreamland_store
        .list_for_user(&user.id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    let default_id = state
        .dreamland_store
        .get_default(&user.id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(
        json!({ "success": true, "data": cards, "default_id": default_id }),
    ))
}

/// POST /api/dreamland/characters —— 新建或整份覆盖角色卡。
///
/// 请求体 = 整份 `DreamCharacter` JSON；`id` 空则生成，`user_id` 恒覆盖为当前
/// 用户，`created_at` 为 0 则取当前时间，`updated_at` 恒刷新为当前时间。
pub async fn handle_upsert_character(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<DreamCharacterCard>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let now = now_ms();
    if body.id.trim().is_empty() {
        body.id = format!("card-{now}");
    }
    body.user_id = user.id;
    if body.created_at <= 0 {
        body.created_at = now;
    }
    body.updated_at = now;
    state
        .dreamland_store
        .upsert(&body)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(json!({ "success": true, "data": body })))
}

/// DELETE /api/dreamland/characters/:id —— 删角色卡（他人卡查不到 → 404）。
pub async fn handle_delete_character(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    if state
        .dreamland_store
        .get(&user.id, &id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?
        .is_none()
    {
        return Err(error_response("角色卡不存在", StatusCode::NOT_FOUND));
    }
    state
        .dreamland_store
        .delete(&user.id, &id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(json!({ "success": true, "data": null })))
}

/// PUT /api/dreamland/characters/:id/default —— 设为默认开场角色。
pub async fn handle_set_default_character(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    if state
        .dreamland_store
        .get(&user.id, &id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?
        .is_none()
    {
        return Err(error_response("角色卡不存在", StatusCode::NOT_FOUND));
    }
    state
        .dreamland_store
        .set_default(&user.id, &id)
        .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(
        json!({ "success": true, "data": { "default_id": id } }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store(dir: &TempDir) -> DreamlandStore {
        DreamlandStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())))
    }

    fn card(user: &str, id: &str, name: &str, updated: i64) -> DreamCharacterCard {
        DreamCharacterCard {
            id: id.into(),
            user_id: user.into(),
            name: name.into(),
            updated_at: updated,
            ..Default::default()
        }
    }

    #[test]
    fn create_then_list_isolated_by_user() {
        let dir = TempDir::new().unwrap();
        let st = store(&dir);
        st.upsert(&card("u1", "c1", "温言", 10)).unwrap();
        st.upsert(&card("u2", "c2", "凛", 20)).unwrap();
        assert_eq!(st.list_for_user("u1").unwrap().len(), 1);
        assert_eq!(st.list_for_user("u2").unwrap().len(), 1);
        assert!(st.list_for_user("u3").unwrap().is_empty());
        // 键隔离：他人键空间查不到对方的卡
        assert!(st.get("u2", "c1").unwrap().is_none());
        assert_eq!(st.get("u1", "c1").unwrap().unwrap().name, "温言");
    }

    #[test]
    fn upsert_overwrites_same_id() {
        let dir = TempDir::new().unwrap();
        let st = store(&dir);
        st.upsert(&card("u1", "c1", "旧名", 10)).unwrap();
        st.upsert(&card("u1", "c1", "新名", 30)).unwrap();
        let list = st.list_for_user("u1").unwrap();
        assert_eq!(list.len(), 1, "同 id 覆盖不应新增");
        assert_eq!(list[0].name, "新名");
    }

    #[test]
    fn delete_only_affects_owner() {
        let dir = TempDir::new().unwrap();
        let st = store(&dir);
        st.upsert(&card("u1", "c1", "温言", 10)).unwrap();
        // 他人删不动（键隔离：u2 的键空间里没有 u1 的卡）
        st.delete("u2", "c1").unwrap();
        assert!(st.get("u1", "c1").unwrap().is_some());
        // 本人删得掉
        st.delete("u1", "c1").unwrap();
        assert!(st.get("u1", "c1").unwrap().is_none());
    }

    #[test]
    fn bad_json_in_store_does_not_panic_list() {
        let dir = TempDir::new().unwrap();
        let fs = Arc::new(FileStore::new(dir.path().to_path_buf()));
        // 字段类型不匹配（tags 应为数组却给了字符串）→ 反序列化失败；
        // list 应跳过而非 500（缺失字段本身有 serde(default) 兜底，不算坏数据）
        fs.put(
            "dreamland_char:u1:bad",
            &json!({ "id": "bad", "name": "坏卡", "tags": "not-an-array" }),
        )
        .unwrap();
        let st = DreamlandStore::new(fs.clone());
        st.upsert(&card("u1", "c1", "好卡", 10)).unwrap();
        let list = st.list_for_user("u1").unwrap();
        assert_eq!(list.len(), 1, "坏 JSON 应被跳过，好卡保留");
        assert_eq!(list[0].id, "c1");
    }

    #[test]
    fn reload_from_disk_preserves_cards() {
        let dir = TempDir::new().unwrap();
        {
            let st = store(&dir);
            st.upsert(&card("u1", "c1", "温言", 10)).unwrap();
            st.set_default("u1", "c1").unwrap();
        }
        // 新实例从磁盘重建
        let st2 = store(&dir);
        let got = st2.get("u1", "c1").unwrap().expect("应能从磁盘重建");
        assert_eq!(got.name, "温言");
        assert_eq!(st2.get_default("u1").unwrap().as_deref(), Some("c1"));
    }

    #[test]
    fn set_default_and_get_default() {
        let dir = TempDir::new().unwrap();
        let st = store(&dir);
        st.upsert(&card("u1", "c1", "A", 10)).unwrap();
        st.upsert(&card("u1", "c2", "B", 20)).unwrap();
        assert!(st.get_default("u1").unwrap().is_none());
        st.set_default("u1", "c2").unwrap();
        assert_eq!(st.get_default("u1").unwrap().as_deref(), Some("c2"));
        // 删掉默认卡 → 默认指针一并清掉
        st.delete("u1", "c2").unwrap();
        assert!(st.get_default("u1").unwrap().is_none());
    }

    // ── ST 对齐扩字段单测（待 CI 验证）──

    #[test]
    fn deserialize_old_card_defaults_new_fields() {
        // 只有旧 16 字段里的几项，完全缺新字段
        let old = json!({
            "id": "c1",
            "name": "温言",
            "tags": ["温柔"],
            "updatedAt": 10
        });
        let card: DreamCharacterCard = serde_json::from_value(old).expect("旧卡应能反序列化");
        assert_eq!(card.post_history_instructions, "");
        assert_eq!(card.creator_notes, "");
        assert_eq!(card.creator, "");
        assert_eq!(card.character_version, "");
        assert!(card.group_only_greetings.is_empty());
        assert_eq!(card.nickname, "");
        assert!(card.depth_prompt.is_none());
        assert_eq!(card.talkativeness, 0.5, "缺省必须 0.5 而非 f64 默认 0");
        assert!(!card.favorite);
        assert!(card.extensions.is_none());
        assert!(card.card_extras.is_none());
        // camelCase 键名生效：updatedAt 被读取（snake_case 会被忽略）
        assert_eq!(card.updated_at, 10);
    }

    #[test]
    fn roundtrip_new_fields_preserved() {
        let card = DreamCharacterCard {
            id: "c1".into(),
            user_id: "u1".into(),
            name: "温言".into(),
            post_history_instructions: "别跳出角色".into(),
            creator_notes: "作者注".into(),
            creator: "某某".into(),
            character_version: "2.3".into(),
            group_only_greetings: vec!["群聊开场A".into(), "群聊开场B".into()],
            nickname: "小温".into(),
            depth_prompt: Some(DepthPrompt {
                prompt: "记住你怕冷".into(),
                depth: 4.0,
                role: "user".into(),
            }),
            talkativeness: 0.75,
            favorite: true,
            extensions: Some(json!({ "world": "奇幻大陆", "regex_scripts": [] })),
            card_extras: Some(json!({ "source": ["https://example.com/card"] })),
            ..Default::default()
        };
        let s = serde_json::to_string(&card).unwrap();
        let back: DreamCharacterCard = serde_json::from_str(&s).unwrap();
        assert_eq!(back.post_history_instructions, "别跳出角色");
        assert_eq!(back.creator_notes, "作者注");
        assert_eq!(back.creator, "某某");
        assert_eq!(back.character_version, "2.3");
        assert_eq!(back.group_only_greetings, vec!["群聊开场A", "群聊开场B"]);
        assert_eq!(back.nickname, "小温");
        let dp = back.depth_prompt.expect("depth_prompt 应保留");
        assert_eq!(dp.prompt, "记住你怕冷");
        assert_eq!(dp.depth, 4.0);
        assert_eq!(dp.role, "user");
        assert_eq!(back.talkativeness, 0.75);
        assert!(back.favorite);
        assert_eq!(back.extensions, card.extensions);
        assert_eq!(back.card_extras, card.card_extras);
    }

    #[test]
    fn depth_prompt_defaults_role_system() {
        // depth_prompt 缺 role → "system"；缺 prompt/depth 也兜底
        let card: DreamCharacterCard = serde_json::from_value(json!({
            "id": "c1",
            "depth_prompt": {}
        }))
        .unwrap();
        let dp = card.depth_prompt.expect("应解析出 depth_prompt");
        assert_eq!(dp.role, "system");
        assert_eq!(dp.prompt, "");
        assert_eq!(dp.depth, 0.0);
        // camelCase 键名可直接读
        let card2: DreamCharacterCard = serde_json::from_value(json!({
            "depthPrompt": { "prompt": "p", "depth": 2.0, "role": "assistant" }
        }))
        .unwrap();
        let dp2 = card2.depth_prompt.unwrap();
        assert_eq!(dp2.role, "assistant");
        assert_eq!(dp2.depth, 2.0);
    }

    #[test]
    fn extensions_and_card_extras_passthrough() {
        let raw = json!({
            "id": "c1",
            "extensions": { "world": "w", "pygmalion_id": "123", "chub": { "nested": true } },
            "cardExtras": { "assets": [], "creation_date": 1700000000 }
        });
        let card: DreamCharacterCard = serde_json::from_value(raw.clone()).unwrap();
        let out = serde_json::to_value(&card).unwrap();
        assert_eq!(out["extensions"], raw["extensions"]);
        assert_eq!(out["cardExtras"], raw["cardExtras"]);
    }

    #[test]
    fn bad_json_deserialize_returns_err_not_panic() {
        // 类型不匹配 → Err，不 panic
        let bad = json!({ "id": "c1", "talkativeness": "not-a-number" });
        assert!(serde_json::from_value::<DreamCharacterCard>(bad).is_err());
        // 未知字段（无 deny_unknown_fields）→ 正常忽略，不报错
        let extra = json!({ "id": "c1", "some_future_st_field": { "x": 1 } });
        assert!(serde_json::from_value::<DreamCharacterCard>(extra).is_ok());
    }
}
