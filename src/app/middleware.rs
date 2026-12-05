use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::config;

/// in-flight 计数守卫：Drop 时把 `aigx_requests_inflight` 减一。
///
/// 用 Drop 而非「handler 返回后减一」是必须的：axum 的响应体是流式的，
/// handler 返回时 body 往往尚未发送完毕；只有 body 被读完或客户端断开
/// （body 被丢弃）时才真正算一次请求结束。
struct InflightGuard(bool);

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if self.0 {
            crate::metrics::global().request_finished();
        }
    }
}

/// 包装响应体，把守卫的生命周期绑到 body 上。
struct InflightBody {
    inner: axum::body::Body,
    _guard: InflightGuard,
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

/// 每请求 in-flight 计数中间件：进入 +1，响应体结束/丢弃时 -1。
///
/// 顺带做**运行容量准入**（对齐 Agent2API runtimeCapacity）：数据面路径
/// （`/v1/*` 与无前缀兼容路由）按 `Class::Request` 尝试取票，取不到即 503
/// 快速失败；票据随响应体 Drop 释放。管理面/静态资源不占容量。
pub(crate) async fn track_inflight(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    crate::metrics::global().request_started();
    let capacity = if is_data_plane_path(req.uri().path()) {
        match crate::runtime_capacity::try_acquire(crate::runtime_capacity::Class::Request, "") {
            Ok(ticket) => Some(ticket),
            Err(()) => {
                let body = serde_json::json!({
                    "error": {
                        "message": "运行容量暂时不足，请稍后重试",
                        "type": "gateway_busy",
                        "code": "gateway_busy",
                    }
                });
                return axum::response::Response::builder()
                    .status(axum::http::StatusCode::SERVICE_UNAVAILABLE)
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .header(axum::http::header::RETRY_AFTER, "1")
                    .body(axum::body::Body::from(body.to_string()))
                    .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()));
            }
        }
    } else {
        None
    };
    // 若本中间件在构造响应前被取消（客户端断开/任务 abort），守卫随之 Drop，
    // 计数仍然会被正确回收，不会泄漏。
    let guard = InflightGuard(true);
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

/// 数据面路径判据：`/v1/*` 或与路由表一致的无前缀兼容路径。
fn is_data_plane_path(path: &str) -> bool {
    if path.starts_with("/v1/") {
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

/// 遗留 KV 键清扫（log-retention-sweep 第四档，08-prod P2-8）。
///
/// 生产实证的垃圾键：`token_daily_*` / `token_monthly_*`（日聚合上线前的
/// 旧格式记账键，2026-09~11 遗留 17 条，数据已折进 dailyagg 主档）、
/// `price:e2e-*`（E2E 测试残留）。幂等：清完即 0，无副作用的纯删除。
pub(crate) fn legacy_kv_sweep(store: &std::sync::Arc<crate::storage::FileStore>) -> u64 {
    const LEGACY_PREFIXES: &[&str] = &["token_daily_", "token_monthly_", "price:e2e-"];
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
            match store.delete(&key) {
                Ok(()) => removed += 1,
                Err(e) => tracing::debug!("遗留键 {key} 删除失败：{e}"),
            }
        }
    }
    if removed > 0 {
        tracing::info!(
            "[Retention] 清理遗留 KV 键 {removed} 条（token_daily_*/token_monthly_*/price:e2e-*）"
        );
    }
    removed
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
