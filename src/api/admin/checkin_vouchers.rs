//! 签到中心福利兑换码卡后端（对照 Agent2API v3.7.5 `server/api/vouchers.rs`）。
//!
//! - `GET  /api/plugins/checkins/vouchers/active`：联网拉取官网当前有效活动（300s 成功缓存 /
//!   60s 失败缓存；离线或失败如实回 `active: false`，绝不伪造活动），叠加本地已领取记录。
//! - `POST /api/plugins/checkins/vouchers/claim`：向官网实时领取 1 个兑换码并扣减远端库存，
//!   领取成功后把 `{code, inviteUrl, claimedAt}` 持久化到本地共享 KV（`FileStore`）供回看。
//!
//! 纪律：
//! - 固定远端源 `https://agent2api.dev`（不接受调用方传入任意 URL，无 SSRF 面）；
//! - 响应上限 64 KiB、单次请求 6s 超时，全部响应带 `Cache-Control: no-store`；
//! - 匿名 client_id 与已领取记录都真实落盘（`state.scheduled_task_store` 通用 KV 句柄，
//!   与 `agents.rs` 的 KV 用法一致，不动 SeaORM migration）；
//! - 两个端点均在 handler 内执行 `verify_admin`（Bearer 管理面鉴权）。

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{extract::State, http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::common::verify_admin;
use crate::api::openai::AppState;
use crate::storage::FileStore;

const WEBSITE_ORIGIN: &str = "https://agent2api.dev";
const ACTIVE_PATH: &str = "/api/vouchers/active";
const CLAIM_PATH: &str = "/api/vouchers/claim";
const KV_CLIENT_ID: &str = "checkin:vouchers:client_id";
const KV_CLAIMED_MAP: &str = "checkin:vouchers:claimed_map";
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_CLAIMED_HISTORY: usize = 50;
const ACTIVE_CACHE_TTL: Duration = Duration::from_secs(300);
const ACTIVE_ERROR_TTL: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);

struct CachedActive {
    data: Value,
    expires_at: Instant,
}

fn active_cache() -> &'static Mutex<Option<CachedActive>> {
    static CACHE: OnceLock<Mutex<Option<CachedActive>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn read_cached_active() -> Option<Value> {
    let guard = active_cache().lock().ok()?;
    let cached = guard.as_ref()?;
    (Instant::now() < cached.expires_at).then(|| cached.data.clone())
}

fn store_cached_active(data: Value, ttl: Duration) {
    if let Ok(mut guard) = active_cache().lock() {
        *guard = Some(CachedActive {
            data,
            expires_at: Instant::now() + ttl,
        });
    }
}

fn invalidate_cached_active() {
    if let Ok(mut guard) = active_cache().lock() {
        *guard = None;
    }
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct ClaimVoucherBody {
    #[serde(default, alias = "campaignId")]
    pub campaign_id: String,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn kv_store(state: &AppState) -> &FileStore {
    state.scheduled_task_store.as_ref()
}

/// `https:` 且不含用户名/密码的合法 URL 才允许作为「去兑换」跳转地址。
fn is_safe_https(value: &str) -> bool {
    let trimmed = value.trim();
    if !trimmed.to_ascii_lowercase().starts_with("https://") {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some()
}

fn valid_campaign_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn generate_client_id() -> String {
    format!("a2a-{}", uuid::Uuid::new_v4().simple())
}

/// 读取或生成持久化匿名 client_id；持久化失败返回 Err（避免领完码后本地记录无处保存）。
fn ensure_client_id(store: &FileStore) -> Result<String, String> {
    if let Ok(Some(existing)) = store.get::<String>(KV_CLIENT_ID) {
        let trimmed = existing.trim();
        if trimmed.len() >= 8 && trimmed.len() <= 64 {
            return Ok(trimmed.to_string());
        }
    }
    let generated = generate_client_id();
    store
        .put(KV_CLIENT_ID, &generated)
        .map_err(|e| format!("本地客户端标识保存失败：{e}"))?;
    Ok(generated)
}

fn read_claimed_map(store: &FileStore) -> Map<String, Value> {
    store
        .get::<Map<String, Value>>(KV_CLAIMED_MAP)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn save_claimed_record(store: &FileStore, campaign_id: &str, record: &Value) -> Result<(), String> {
    let mut map = read_claimed_map(store);
    map.insert(campaign_id.to_string(), record.clone());
    store
        .put(KV_CLAIMED_MAP, &Value::Object(map))
        .map_err(|e| format!("兑换码本地记录保存失败：{e}"))
}

/// 把 `claimed_map` KV 投影为按 `claimedAt` 倒序的历史数组（上限 50 条）。
/// 过滤空码/非正时间戳/非法 campaignId 等脏结构；`inviteUrl` 非安全 https 时置空字符串。
fn claimed_history(map: &Map<String, Value>) -> Value {
    let mut items: Vec<(i64, String, Value)> = Vec::new();
    for (campaign_id, record) in map {
        if !valid_campaign_id(campaign_id) {
            continue;
        }
        let Some(obj) = record.as_object() else {
            continue;
        };
        let code = obj.get("code").and_then(Value::as_str).unwrap_or("").trim();
        if code.is_empty() || code.len() > 256 || code.chars().any(char::is_control) {
            continue;
        }
        let Some(claimed_at) = obj.get("claimedAt").and_then(Value::as_i64) else {
            continue;
        };
        if claimed_at <= 0 {
            continue;
        }
        let invite_url = obj.get("inviteUrl").and_then(Value::as_str).unwrap_or("");
        let safe_invite = if is_safe_https(invite_url) {
            invite_url.trim()
        } else {
            ""
        };
        items.push((
            claimed_at,
            campaign_id.clone(),
            json!({
                "campaignId": campaign_id,
                "code": code,
                "inviteUrl": safe_invite,
                "claimedAt": claimed_at,
            }),
        ));
    }
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    items.truncate(MAX_CLAIMED_HISTORY);
    Value::Array(items.into_iter().map(|(_, _, v)| v).collect())
}

async fn send_website_json(
    client: &reqwest::Client,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let url = format!("{WEBSITE_ORIGIN}{path}");
    let mut req = client
        .request(method, &url)
        .timeout(REQUEST_TIMEOUT)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::USER_AGENT, "Agent2API-Vouchers/1");
    if let Some(payload) = body {
        req = req.json(&payload);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("官网福利服务请求失败：{e}"))?;
    let status = resp.status();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("官网福利接口读取失败：{e}"))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err("官网福利接口响应过大".into());
    }
    let parsed: Value = serde_json::from_slice(&bytes)
        .map_err(|_| format!("官网福利接口返回异常（HTTP {}）", status.as_u16()))?;
    if status.is_success() {
        return Ok(parsed);
    }
    let msg = parsed
        .get("error")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("官网福利接口返回 HTTP {}", status.as_u16()));
    Err(msg)
}

fn no_store_json(status: StatusCode, body: Value) -> Response {
    let mut resp = (status, Json(body)).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn ok_data(data: Value) -> Response {
    no_store_json(StatusCode::OK, json!({ "success": true, "data": data }))
}

fn err_json(status: StatusCode, message: impl Into<String>) -> Response {
    no_store_json(status, json!({ "success": false, "error": message.into() }))
}

/// `GET /api/plugins/checkins/vouchers/active`。
pub(crate) async fn handle_active_checkin_voucher(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let data = if let Some(cached) = read_cached_active() {
        cached
    } else {
        match send_website_json(&state.http_client, reqwest::Method::GET, ACTIVE_PATH, None).await {
            Ok(envelope) => {
                let data = envelope.get("data").cloned().unwrap_or(Value::Null);
                store_cached_active(data.clone(), ACTIVE_CACHE_TTL);
                data
            }
            Err(err) => {
                tracing::info!("checkin voucher active fetch failed (hide card): {err}");
                store_cached_active(json!({ "active": false }), ACTIVE_ERROR_TTL);
                Value::Null
            }
        }
    };
    let claimed_map = read_claimed_map(kv_store(&state));
    let history = claimed_history(&claimed_map);
    if data.get("active").and_then(Value::as_bool) != Some(true) {
        return Ok(ok_data(json!({ "active": false, "history": history })));
    }
    let campaign = data.get("campaign").cloned().unwrap_or(Value::Null);
    let campaign_id = campaign.get("id").and_then(Value::as_str).unwrap_or("");
    let invite_url = campaign
        .get("inviteUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    // 活动本身缺关键字段或兑换链接非安全 https 时不展示，绝不拼假链接兜底
    if !valid_campaign_id(campaign_id) || !is_safe_https(invite_url) {
        return Ok(ok_data(json!({ "active": false, "history": history })));
    }
    let claimed = claimed_map.get(campaign_id).cloned().unwrap_or(Value::Null);
    Ok(ok_data(json!({
        "active": true,
        "campaign": campaign,
        "claimed": claimed,
        "history": history,
    })))
}

/// `POST /api/plugins/checkins/vouchers/claim`。
pub(crate) async fn handle_claim_checkin_voucher(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ClaimVoucherBody>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let campaign_id = body.campaign_id.trim().to_string();
    if !valid_campaign_id(&campaign_id) {
        return Ok(err_json(StatusCode::BAD_REQUEST, "活动 ID 不合法"));
    }
    let store = kv_store(&state);
    let client_id = match ensure_client_id(store) {
        Ok(id) => id,
        Err(msg) => return Ok(err_json(StatusCode::INTERNAL_SERVER_ERROR, msg)),
    };
    let payload = json!({ "clientId": client_id, "campaignId": campaign_id });
    let envelope = match send_website_json(
        &state.http_client,
        reqwest::Method::POST,
        CLAIM_PATH,
        Some(payload),
    )
    .await
    {
        Ok(value) => value,
        Err(err) => return Ok(err_json(StatusCode::BAD_GATEWAY, err)),
    };
    invalidate_cached_active();
    let data = envelope.get("data").cloned().unwrap_or(Value::Null);
    if data.get("claimed").and_then(Value::as_bool) == Some(true) {
        let code = data
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let cid = data
            .get("campaignId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&campaign_id);
        let invite_url = data.get("inviteUrl").and_then(Value::as_str).unwrap_or("");
        if !code.is_empty() && valid_campaign_id(cid) {
            let record = json!({
                "code": code,
                "inviteUrl": if is_safe_https(invite_url) { invite_url } else { "" },
                "claimedAt": now_ms(),
            });
            if let Err(msg) = save_claimed_record(store, cid, &record) {
                tracing::warn!("checkin voucher claimed but local persist failed: {msg}");
            }
        }
    }
    Ok(ok_data(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_https_rejects_non_https_and_credentials() {
        assert!(is_safe_https(
            "https://beichenapi.com/register?aff=QWJJYF7PT8SY"
        ));
        assert!(!is_safe_https("http://example.com/register"));
        assert!(!is_safe_https("javascript:alert(1)"));
        assert!(!is_safe_https("https://user:pw@example.com/"));
        assert!(!is_safe_https(""));
    }

    #[test]
    fn campaign_id_validation_and_client_id_format() {
        assert!(valid_campaign_id("beichen-default"));
        assert!(!valid_campaign_id(""));
        assert!(!valid_campaign_id(" leading"));
        assert!(!valid_campaign_id("bad\nid"));
        let id = generate_client_id();
        assert!(id.starts_with("a2a-"));
        assert_eq!(id.len(), 36);
        assert!(id[4..].chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn claimed_map_roundtrips_through_json() {
        let mut map = Map::new();
        map.insert(
            "c1".into(),
            json!({ "code": "CODE-1", "inviteUrl": "https://example.com/", "claimedAt": 1 }),
        );
        let text = serde_json::to_string(&Value::Object(map)).unwrap();
        let parsed: Map<String, Value> = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed["c1"]["code"], "CODE-1");
    }

    #[test]
    fn claimed_history_empty_map_returns_empty_array() {
        let out = claimed_history(&Map::new());
        assert_eq!(out, json!([]));
    }

    #[test]
    fn claimed_history_sorts_desc_by_claimed_at_and_caps_at_50() {
        let mut map = Map::new();
        map.insert(
            "c-old".into(),
            json!({ "code": "OLD", "inviteUrl": "https://example.com/", "claimedAt": 100 }),
        );
        map.insert(
            "c-new".into(),
            json!({ "code": "NEW", "inviteUrl": "https://example.com/", "claimedAt": 300 }),
        );
        map.insert(
            "c-mid".into(),
            json!({ "code": "MID", "inviteUrl": "https://example.com/", "claimedAt": 200 }),
        );
        let out = claimed_history(&map);
        let arr = out.as_array().expect("array");
        assert_eq!(arr.len(), 3);
        assert_eq!(
            arr[0],
            json!({
                "campaignId": "c-new", "code": "NEW", "inviteUrl": "https://example.com/", "claimedAt": 300
            })
        );
        assert_eq!(arr[1]["campaignId"], "c-mid");
        assert_eq!(arr[2]["campaignId"], "c-old");

        for i in 0..80 {
            map.insert(
                format!("bulk-{i:03}"),
                json!({ "code": format!("CODE-{i}"), "claimedAt": 1000 + i64::from(i) }),
            );
        }
        let capped = claimed_history(&map);
        let capped_arr = capped.as_array().expect("array");
        assert_eq!(capped_arr.len(), 50);
        assert_eq!(capped_arr[0]["claimedAt"], 1000 + 79);
        assert_eq!(capped_arr[49]["claimedAt"], 1000 + 30);
    }

    #[test]
    fn claimed_history_filters_dirty_records_and_unsafe_invite_urls() {
        let mut map = Map::new();
        map.insert("not-object".into(), json!("nope"));
        map.insert(
            "no-code".into(),
            json!({ "inviteUrl": "https://example.com", "claimedAt": 10 }),
        );
        map.insert(
            "empty-code".into(),
            json!({ "code": "   ", "claimedAt": 11 }),
        );
        map.insert(
            "bad-time".into(),
            json!({ "code": "X1", "claimedAt": "yesterday" }),
        );
        map.insert("zero-time".into(), json!({ "code": "X2", "claimedAt": 0 }));
        map.insert("".into(), json!({ "code": "X3", "claimedAt": 12 }));
        map.insert(" bad ".into(), json!({ "code": "X4", "claimedAt": 13 }));
        map.insert(
            "ctrl-code".into(),
            json!({ "code": "AB\nCD", "claimedAt": 14 }),
        );
        map.insert(
            "http-invite".into(),
            json!({ "code": "SAFE1", "inviteUrl": "http://example.com/", "claimedAt": 20 }),
        );
        map.insert(
            "cred-invite".into(),
            json!({ "code": "SAFE2", "inviteUrl": "https://u:p@example.com/", "claimedAt": 21 }),
        );
        map.insert(
            "ok-invite".into(),
            json!({ "code": "SAFE3", "inviteUrl": "https://example.com/r?x=1", "claimedAt": 22 }),
        );

        let out = claimed_history(&map);
        let arr = out.as_array().expect("array");
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[0]["campaignId"], "ok-invite");
        assert_eq!(arr[0]["inviteUrl"], "https://example.com/r?x=1");
        assert_eq!(arr[1]["campaignId"], "cred-invite");
        assert_eq!(arr[1]["inviteUrl"], "");
        assert_eq!(arr[2]["campaignId"], "http-invite");
        assert_eq!(arr[2]["inviteUrl"], "");
    }
}
