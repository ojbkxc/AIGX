use chrono::Datelike;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::config;

// Preserve the existing serializer's exact bytes; avoid rebuilding JSON
// objects per admission rejection during overload.
fn gateway_busy_body() -> bytes::Bytes {
    static BODY: std::sync::OnceLock<bytes::Bytes> = std::sync::OnceLock::new();
    BODY.get_or_init(|| {
        bytes::Bytes::from(
            serde_json::json!({
                "error": {
                    "message": "运行容量暂时不足，请稍后重试",
                    "type": "gateway_busy",
                    "code": "gateway_busy"
                }
            })
            .to_string(),
        )
    })
    .clone()
}

/// 包装响应体，把守卫的生命周期绑到 body 上。
struct InflightBody {
    inner: axum::body::Body,
    _guard: crate::metrics::InflightMetricGuard<'static>,
    /// 运行容量票据：随 body 结束/丢弃释放并发计数（数据面路径才有）。
    _capacity: Option<crate::runtime_capacity::Ticket>,
}

impl hyper::body::Body for InflightBody {
    type Data = bytes::Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        <axum::body::Body as hyper::body::Body>::poll_frame(std::pin::Pin::new(&mut this.inner), cx)
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        <axum::body::Body as hyper::body::Body>::size_hint(&self.inner)
    }

    fn is_end_stream(&self) -> bool {
        <axum::body::Body as hyper::body::Body>::is_end_stream(&self.inner)
    }
}

pub(crate) async fn security_headers(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::http::{header, HeaderName, HeaderValue};

    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers
        .entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert(HeaderValue::from_static("nosniff"));
    headers
        .entry(header::X_FRAME_OPTIONS)
        .or_insert(HeaderValue::from_static("SAMEORIGIN"));
    headers
        .entry(HeaderName::from_static("referrer-policy"))
        .or_insert(HeaderValue::from_static("strict-origin-when-cross-origin"));
    res
}

/// 每请求 in-flight 计数中间件：进入 +1，响应体结束/丢弃时 -1。
///
/// 顺带做**运行容量准入**（对齐 Agent2API runtimeCapacity）：数据面路径
/// （`/v1/*` 与无前缀兼容路由）按 `Class::Request` 尝试取票，取不到即 503
/// 快速失败；票据随响应体 Drop 释放。管理面/静态资源不占容量。
pub(crate) async fn track_inflight(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    // Own the counter before admission can return 503. Admitted requests
    // move the guard into their body instead of decrementing at header time.
    let guard = crate::metrics::global().track_inflight();
    let capacity = if is_data_plane_path(req.uri().path()) {
        let _phase = crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::Admission);
        match crate::runtime_capacity::try_acquire(crate::runtime_capacity::Class::Request, "") {
            Ok(ticket) => Some(ticket),
            Err(()) => {
                return axum::response::Response::builder()
                    .status(axum::http::StatusCode::SERVICE_UNAVAILABLE)
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::RETRY_AFTER, "1")
                    .body(axum::body::Body::from(gateway_busy_body()))
                    .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()));
            }
        }
    } else {
        None
    };
    let res = next.run(req).await;
    let (parts, body) = res.into_parts();
    axum::response::Response::from_parts(
        parts,
        axum::body::Body::new(InflightBody {
            inner: body,
            _guard: guard,
            _capacity: capacity,
        }),
    )
}

/// 数据面路径判据：`/v1/*`、与路由表一致的无前缀兼容路径，以及工具数据面
/// `/mcp/*`、`/skill/*`（D8：工具端点同样消耗运行容量，不能绕过准入）。
fn is_data_plane_path(path: &str) -> bool {
    if path.starts_with("/v1/") {
        return true;
    }
    // 工具数据面（tool_runtime 挂在根路径；`/api/mcp` 是管理面，不命中）。
    if path == "/mcp"
        || path == "/skill"
        || path.starts_with("/mcp/")
        || path.starts_with("/skill/")
    {
        return true;
    }
    matches!(
        path,
        "/chat/completions"
            | "/responses"
            | "/completions"
            | "/embeddings"
            | "/rerank"
            | "/images/generations"
            | "/images/edits"
            | "/audio/transcriptions"
            | "/audio/translations"
            | "/audio/speech"
            | "/models"
            | "/messages"
            | "/messages/count_tokens"
    ) || path.starts_with("/models/")
}

/// IP 黑名单拦截中间件（对齐 A2A `enforce_panel_ip_blacklist` / `enforce_gateway_ip_blacklist`）。
///
/// - 管理面路径（`/api/*`）：`scope = panel` 与 `scope = all` 都拦截；
/// - 数据面路径（`/v1/*`、`/messages`、`/mcp` 等 `is_data_plane_path`）：仅 `scope = all` 拦截；
/// - 探针 `/health`、`/livez`、`/readyz`、`/metrics` 与静态资源永不拦截；
/// - 拿不到可解析来源 IP 时不拦（不引入假 `unknown` 桶）。
pub(crate) async fn ip_ban_gate(
    axum::extract::State(state): axum::extract::State<crate::api::openai::AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let path = req.uri().path();
    let is_gateway_route = if is_data_plane_path(path) || path.starts_with("/v1beta") {
        true
    } else if path.starts_with("/api/") {
        false
    } else {
        return next.run(req).await;
    };

    let ip_text = crate::api::common::extract_client_ip(req.headers()).or_else(|| {
        req.extensions()
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .map(|c| c.0.ip().to_string())
    });
    if let Some(ip) = ip_text {
        if let Some(message) = state.ip_ban_store.check_blocked(&ip, is_gateway_route) {
            return axum::response::Response::builder()
                .status(axum::http::StatusCode::FORBIDDEN)
                .header(axum::http::header::CONTENT_TYPE, "application/json")
                .body(axum::body::Body::from(
                    serde_json::json!({
                        "success": false,
                        "code": "ip_blacklisted",
                        "error": "ip_blacklisted",
                        "message": message,
                    })
                    .to_string(),
                ))
                .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()));
        }
    }
    next.run(req).await
}

/// 遗留 KV 键清扫（log-retention-sweep 第四档，08-prod P2-8）。
///
/// 生产实证的垃圾键：`token_daily_*` / `token_monthly_*`（日聚合上线前的
/// 旧格式记账键，2026-09~11 遗留 17 条）、`price:e2e-*`（E2E 测试残留）。
///
/// **P1-1：只清「过期窗口」的 token 键**。`UsageTracker` 至今仍逐请求写
/// `token_daily_*` / `token_monthly_*`，且 `/api/tokens/today`、`/api/usage/trend`、
/// `/api/usage/summary`、`/api/limits` 仍读它们——旧实现把当天/当月键也删掉，
/// 导致每次启动 10 分钟后「今日/本月 Token」清零、7 日趋势历史永久丢失。
/// 现在保留当天（daily >= today）与当月（monthly >= 本月）的键，只删更早的
/// 遗留行；`price:e2e-*` 仍无条件清。幂等：清完即 0。
pub(crate) fn legacy_kv_sweep(store: &std::sync::Arc<crate::storage::FileStore>) -> u64 {
    const LEGACY_PREFIXES: &[&str] = &["token_daily_", "token_monthly_", "price:e2e-"];
    let now = chrono::Utc::now();
    let today = format!("{:04}{:02}{:02}", now.year(), now.month(), now.day());
    let month = format!("{:04}{:02}", now.year(), now.month());
    let mut removed = 0u64;
    for prefix in LEGACY_PREFIXES {
        let keys = match store.list(prefix) {
            Ok(keys) => keys,
            Err(e) => {
                tracing::debug!("遗留键清扫跳过前缀 {prefix}（读失败：{e}）");
                continue;
            }
        };
        for key in keys {
            if !legacy_key_is_sweepable(&key, &today, &month) {
                continue;
            }
            match store.delete(&key) {
                Ok(()) => removed += 1,
                Err(e) => tracing::debug!("遗留键 {key} 删除失败：{e}"),
            }
        }
    }
    if removed > 0 {
        tracing::info!(
            "[Retention] 清理遗留 KV 键 {removed} 条（早于今天/本月的 token_* 与 price:e2e-*）"
        );
    }
    removed
}

/// 单个遗留键是否可删（纯函数，便于单测钉住「当天/当月不删」）。
///
/// - `price:e2e-*`：测试残留，恒可删；
/// - `token_daily_YYYYMMDD`：仅当日期段 < today（字典序 = 时间序）可删；
///   日期段缺失/畸形视为垃圾键（可删）；
/// - `token_monthly_YYYYMM`：仅当月份段 < 本月可删。
fn legacy_key_is_sweepable(key: &str, today: &str, month: &str) -> bool {
    if key.starts_with("price:e2e-") {
        return true;
    }
    let (suffix, expected_len) = if let Some(s) = key.strip_prefix("token_daily_") {
        (s, 8usize)
    } else if let Some(s) = key.strip_prefix("token_monthly_") {
        (s, 6usize)
    } else {
        // 前缀循环只会进来这三类；未知前缀不删（保守）。
        return false;
    };
    if suffix.len() != expected_len || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        // 畸形日期段：旧遗留垃圾键，删除。
        return true;
    }
    if expected_len == 8 {
        suffix < today
    } else {
        suffix < month
    }
}

/// 根据配置构建受限 CORS 层。
///
/// - 若 `config.cors_origins` 非空：仅允许列表中的来源（生产环境推荐）。
/// - 若 `config.cors_origins` 为空但 `config.server_address` 非空：允许 server_address 来源。
/// - 否则：默认允许 localhost 开发来源（127.0.0.1 与 localhost，常见端口）。
///
/// 不再使用 `CorsLayer::permissive()` 以避免任意来源带来的安全风险。
pub(crate) fn build_cors_layer(config: &config::AppConfig) -> CorsLayer {
    use axum::http::HeaderValue;

    let origins: Vec<HeaderValue> = if !config.cors_origins.is_empty() {
        config
            .cors_origins
            .iter()
            .filter_map(|s| s.trim().parse::<HeaderValue>().ok())
            .collect()
    } else if !config.server_address.trim().is_empty() {
        // 兜底：使用 server_address 作为唯一允许来源
        config
            .server_address
            .trim()
            .parse::<HeaderValue>()
            .into_iter()
            .collect()
    } else {
        // 无配置：不发 CORS 头（AllowOrigin::list 为空数组 → 不匹配任何外部来源），
        // 浏览器同源请求不受影响；跨源请求将被浏览器拦截。
        // 对外暴露时务必在 config 中显式配置 `cors_origins`。
        Vec::new()
    };

    if origins.is_empty() {
        tracing::warn!(
            "No valid CORS origins configured; falling back to localhost-only. \
             Set `cors_origins` in config for production."
        );
    }

    CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::PATCH,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers([
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            axum::http::header::ACCEPT,
            // Anthropic 客户端用 x-api-key 头（与 Authorization 二选一）
            axum::http::header::HeaderName::from_static("x-api-key"),
        ])
        .allow_credentials(true)
}

/// gzip 压缩中间件：对可压缩响应（JSON/HTML/CSS/JS/文本）做 gzip。
///
/// 公开提示词源单次可达 1.1MB JSON，压缩后约 300KB，显著降低带宽；
/// SSE 流式响应（text/event-stream）不含 `Content-Length` 时不做压缩，
/// 保持流式透传。静态文件已由 `ServeDir` 按预压缩/按需处理，此处只
/// 兜底 API 响应与 SPA index.html。
pub(crate) fn compression_layer() -> CompressionLayer<
    tower_http::compression::predicate::And<
        tower_http::compression::DefaultPredicate,
        tower_http::compression::predicate::SizeAbove,
    >,
> {
    use tower_http::compression::predicate::{DefaultPredicate, SizeAbove};
    use tower_http::compression::Predicate;

    // 必须用 `.and()` 组合 DefaultPredicate 与 SizeAbove：DefaultPredicate
    // 按 Content-Type 排除 text/event-stream（SSE 流式透传不能被 gzip 破坏），
    // SizeAbove 跳过小于 256 字节的响应（错误 JSON、探针等，压缩收益为负）。
    // 若只用 SizeAbove 替换默认谓词，会丢失 event-stream 排除，把 SSE 流也压坏。
    CompressionLayer::new().compress_when(DefaultPredicate::new().and(SizeAbove::new(256)))
}

#[cfg(test)]
mod tests {
    use super::legacy_key_is_sweepable;
    use chrono::Datelike;

    #[test]
    fn admission_busy_body_reuses_the_wire_bytes() {
        let first = super::gateway_busy_body();
        let second = super::gateway_busy_body();
        assert_eq!(first.as_ptr(), second.as_ptr());
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&first).unwrap(),
            serde_json::json!({
                "error": {
                    "message": "运行容量暂时不足，请稍后重试",
                    "type": "gateway_busy",
                    "code": "gateway_busy"
                }
            })
        );
    }

    /// D8（A2A v3.6.6 624c6d35 邻域）：工具数据面 `/mcp/*`、`/skill/*` 必须
    /// 计入运行容量准入；管理面 `/api/mcp`、`/api/purge/skills` 不得误伤。
    #[test]
    fn data_plane_path_includes_mcp_and_skill_only() {
        assert!(super::is_data_plane_path("/v1/chat/completions"));
        assert!(super::is_data_plane_path("/mcp/web-search"));
        assert!(super::is_data_plane_path("/mcp/image-generation/files/x"));
        assert!(super::is_data_plane_path("/skill/web-search/search"));
        assert!(!super::is_data_plane_path("/api/mcp"));
        assert!(!super::is_data_plane_path("/api/purge/skills"));
        assert!(!super::is_data_plane_path("/api/skills"));
    }

    /// P1-1 回归：当天/当月的 token 键必须保留，只清历史与畸形遗留键。
    #[test]
    fn sweep_keeps_current_day_and_month_token_keys() {
        let today = "20261210";
        let month = "202612";
        // 当天 / 当月 / 未来（时钟回拨）都保留
        assert!(!legacy_key_is_sweepable(
            "token_daily_20261210",
            today,
            month
        ));
        assert!(!legacy_key_is_sweepable(
            "token_daily_20261211",
            today,
            month
        ));
        assert!(!legacy_key_is_sweepable(
            "token_monthly_202612",
            today,
            month
        ));
        // 历史遗留键删除
        assert!(legacy_key_is_sweepable(
            "token_daily_20261209",
            today,
            month
        ));
        assert!(legacy_key_is_sweepable(
            "token_monthly_202611",
            today,
            month
        ));
        // 畸形日期段（旧垃圾）删除；price:e2e-* 恒删除
        assert!(legacy_key_is_sweepable("token_daily_junk", today, month));
        assert!(legacy_key_is_sweepable("price:e2e-abc", today, month));
        // 未知前缀保守不删
        assert!(!legacy_key_is_sweepable("some_other_key", today, month));
    }

    /// P1-1 行为级：真实 FileStore 里写入今天/昨天/本月/上月键后跑一次
    /// sweep——当天/当月必须仍在（旧实现会全部删除，仪表盘清零）。
    #[test]
    fn legacy_sweep_deletes_old_but_keeps_current_in_store() {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("aigx-legacy-sweep-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = std::sync::Arc::new(crate::storage::FileStore::new(dir.clone()));
        let now = chrono::Utc::now();
        let today = format!("{:04}{:02}{:02}", now.year(), now.month(), now.day());
        let month = format!("{:04}{:02}", now.year(), now.month());
        let yesterday = (now - chrono::Duration::days(1))
            .format("%Y%m%d")
            .to_string();
        let last_month = (now - chrono::Duration::days(31))
            .format("%Y%m")
            .to_string();
        for key in [
            format!("token_daily_{today}"),
            format!("token_daily_{yesterday}"),
            format!("token_monthly_{month}"),
            format!("token_monthly_{last_month}"),
            "price:e2e-legacy".to_string(),
        ] {
            store.put(&key, &serde_json::json!({ "input": 1 })).unwrap();
        }
        let removed = super::legacy_kv_sweep(&store);
        assert_eq!(removed, 3, "只应删除昨天/上月/测试残留三条");
        assert!(store
            .get::<serde_json::Value>(&format!("token_daily_{today}"))
            .unwrap()
            .is_some());
        assert!(store
            .get::<serde_json::Value>(&format!("token_monthly_{month}"))
            .unwrap()
            .is_some());
        assert!(store
            .get::<serde_json::Value>(&format!("token_daily_{yesterday}"))
            .unwrap()
            .is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
