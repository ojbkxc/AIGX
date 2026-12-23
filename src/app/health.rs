use axum::extract::State;

use crate::api::openai::AppState;
use crate::health;
use crate::metrics;

/// GET /metrics — Prometheus 指标文本输出
///
/// 指标含各渠道模型调用量/成本/延迟等业务敏感数据，不设防会向任意
/// 未认证访客泄露运营概况。
///
/// 鉴权（满足其一即可）：
/// 1. `Authorization: Bearer <AIGX_METRICS_TOKEN>` —— 供 Prometheus 采集器
///    使用；仅当环境变量 `AIGX_METRICS_TOKEN` 已配置时该方式生效。
///    采用常量时间比较，避免按字节比较泄露 token 前缀。
/// 2. 管理员会话 —— 保留原有行为，供运维在后台手工查看。
///
/// 未配置 token 且无有效会话时返回 401（绝不匿名开放）。
pub(crate) async fn handle_metrics(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    use axum::http::{header::CONTENT_TYPE, HeaderValue, StatusCode};
    use axum::response::IntoResponse;

    let bearer_ok = metrics_bearer_authorized(&headers);
    if !bearer_ok
        && crate::api::admin::common::verify_admin_for_metrics(&state, &headers)
            .await
            .is_err()
    {
        return (
            StatusCode::UNAUTHORIZED,
            [(
                CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )],
            "unauthorized",
        )
            .into_response();
    }
    let headers = [(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
    )];
    (StatusCode::OK, headers, metrics::global().render()).into_response()
}

/// 校验 `Authorization: Bearer <AIGX_METRICS_TOKEN>`。
///
/// 未设置 `AIGX_METRICS_TOKEN` 时恒为 false（该通道不可用，回落到会话鉴权）。
fn metrics_bearer_authorized(headers: &axum::http::HeaderMap) -> bool {
    let Ok(expected) = std::env::var("AIGX_METRICS_TOKEN") else {
        return false;
    };
    if expected.is_empty() {
        return false;
    }
    let Some(value) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some(token) = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))
    else {
        return false;
    };
    constant_time_eq(token.trim().as_bytes(), expected.as_bytes())
}

/// 常量时间字节比较：长度不同直接 false，长度相同则逐字节累加异或，
/// 不提前 return，避免比较耗时随匹配前缀长度变化。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// GET /livez — 存活检查
pub(crate) async fn handle_livez(State(state): State<AppState>) -> axum::response::Response {
    health::livez_response(&state.livez_state, false)
}

/// GET /readyz — 就绪检查
///
/// 除 draining 状态与配置就绪外，再做一次**轻量**存储读探测：
/// 读一个从不写入的探针键，读不到（`Ok(None)`）视为正常——目标是验证
/// 「存储层可访问」，而不是键存在。仅当读操作本身报错（DB 打不开/查询失败）
/// 才判失败并返回 503。`/readyz` 被容器探针高频调用，因此只做单次 KV 读。
pub(crate) async fn handle_readyz(State(state): State<AppState>) -> axum::response::Response {
    let storage_ok = storage_probe(&state.alert_store).await;
    health::readyz_response(&state.livez_state, true, storage_ok, false)
}

/// 轻量存储可访问性探测。
///
/// `FileStore::get` 是同步阻塞调用（SQLite/PG），放到阻塞线程池执行，
/// 避免在 async handler 里阻塞 tokio worker。用 `spawn_blocking` 的 join
/// 失败（panic、runtime 关闭）同样视为探测失败。
async fn storage_probe(store: &std::sync::Arc<crate::storage::FileStore>) -> bool {
    let store = store.clone();
    tokio::task::spawn_blocking(move || store.get::<serde_json::Value>("__readyz_probe").is_ok())
        .await
        .unwrap_or(false)
}

/// GET /health — 模型健康状态汇总
pub(crate) async fn handle_health(State(state): State<AppState>) -> axum::Json<serde_json::Value> {
    let models = state.health_tracker.all_health();
    let mut result = serde_json::Map::new();
    for (model, level) in models {
        result.insert(model, serde_json::json!(u8::from(level)));
    }
    axum::Json(serde_json::Value::Object(result))
}
