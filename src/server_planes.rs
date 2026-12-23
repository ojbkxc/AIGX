//! 管理面 / 数据面端口分离（对标 Agent2API 2.7.0）。
//!
//! 默认（`server.admin_bind` 未设置）：单监听、单 Router，行为与既往完全一致。
//! 设置 `admin_bind`（如 `127.0.0.1:9528`）后：
//!
//! - **主端口（数据面）**：只放行 `/v1/*` 与无前缀兼容路由、健康探针
//!   （`/livez` `/readyz` `/health`）、`/metrics`，以及必须由外部第三方
//!   触达的**支付回调**（易支付 notify/return、Stripe webhook）与
//!   AutoClaw 浏览器 OAuth 回调（其回调地址由主端口拼出）。
//! - **管理端口（admin_bind）**：`/api/*`、`/api-docs/*`、`/swagger-ui`、
//!   前端静态资源（SPA / `/assets/*` / logo 等）。
//!
//! 实现方式：路由表**不拆**，继续复用同一个 `build_router`，只在两个监听器
//! 最外层各套一层「平面守卫」中间件——不属于该平面的路径直接 404 JSON。
//! 这样路由定义保持单处（避免 3000 行路由表复制/漂移），并且未配置
//! `admin_bind` 时连这一层都不会挂上，零行为变化。
//!
//! 注意：管理面鉴权（会话 / ALTCHA / 限流）原样保留在 `/api/*` handler 内，
//! 只是「哪些端口能到达它们」被本模块收窄；CORS / 压缩 / 请求体上限 /
//! in-flight 计数等中间件仍由 `build_router` 统一挂在两个平面上。

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;

use crate::config::ServerConfig;
use crate::health::LivezState;

// ── accept 资源不足退避（A2A v3.6.6 `listener.rs`，8e360eed）───────────
//
// axum 0.7.9 的 `axum::serve` 对 accept 错误固定 `error!` + 睡 1 秒后重试，
// 不区分「单条连接抖动 / 进程资源瞬时不足 / 监听已死」三类；资源不足时日志
// 每秒一行且永不退避放大。这里按 AIGX 结构自建 accept 循环：
// - **Retry**（连接级抖动）：让出一次调度立刻重试，不记日志；
// - **Backoff**（fd / 缓冲区 / 内存不足）：指数退避（100ms 起、2 倍增长、
//   5s 封顶）+ 0–25% 抖动，日志 10s 限频；等待期间响应关停请求；
// - **Fatal**（监听本身不可用）：向调用方返回错误（外层按既有语义关停）。
// 逐连接服务与 axum 0.7 的 serve 同构（hyper-util auto builder + ConnectInfo
// 注入 + 优雅关停），行为不变。

/// 资源不足退避的起点（对齐 A2A `ACCEPT_BACKOFF` 的 100ms）。
const ACCEPT_BACKOFF_BASE: Duration = Duration::from_millis(100);
/// 资源不足退避的上限（指数增长封顶；抖动叠加后最坏 6.25s）。
const ACCEPT_BACKOFF_MAX: Duration = Duration::from_secs(5);
/// 资源不足日志的最短间隔（未认证连接即可触发 accept 失败，不限频 = 刷日志口子）。
const SHORTAGE_LOG_INTERVAL: Duration = Duration::from_secs(10);

/// accept 失败后的处置（对齐 A2A `listener.rs::AcceptFailure`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AcceptFailure {
    /// 单条连接的抖动：让出一次调度后立刻重试。
    Retry,
    /// 进程资源暂时不够（fd、缓冲区、内存）：退避后重试，不算监听失败。
    Backoff,
    /// 监听本身已经不可用：把错误上抛（外层关停）。
    Fatal,
}

/// accept 失败是不是「进程资源暂时不够」：fd（单进程或整个系统）、缓冲区、内存。
///
/// std 没有稳定的 ErrorKind 区分这些（`TooManyOpenFiles` 未稳定），按原始错误码判断：
/// - EMFILE(24) / ENFILE(23) 在 Linux 与 BSD 系一致；
/// - ENOBUFS 平台不同（Linux 105 / macOS·iOS·FreeBSD 55）；
/// - 内存不足各平台都映射成 `ErrorKind::OutOfMemory`。
fn is_resource_shortage(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::OutOfMemory {
        return true;
    }
    #[cfg(unix)]
    {
        match error.raw_os_error() {
            Some(23) | Some(24) => true,
            Some(105) => cfg!(any(target_os = "linux", target_os = "android")),
            Some(55) => cfg!(any(
                target_os = "macos",
                target_os = "ios",
                target_os = "freebsd"
            )),
            _ => false,
        }
    }
    #[cfg(windows)]
    {
        // WSAEMFILE / WSAENOBUFS（本 crate 没有链 WinSock 绑定，按数值写）。
        matches!(error.raw_os_error(), Some(10024) | Some(10055))
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// 判定一次 accept 失败属于哪一类。
pub(crate) fn classify_accept_error(error: &std::io::Error) -> AcceptFailure {
    if matches!(
        error.kind(),
        std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::Interrupted
    ) {
        AcceptFailure::Retry
    } else if is_resource_shortage(error) {
        // fd 或缓冲区暂时不够不是监听失败：资源一放开，同一个监听套接字照样能接。
        AcceptFailure::Backoff
    } else {
        AcceptFailure::Fatal
    }
}

/// 第 `failures` 次连续资源不足的退避时长（指数：100ms × 2^n，5s 封顶）。
pub(crate) fn accept_backoff_delay(failures: u32) -> Duration {
    let factor = 1u32.checked_shl(failures).unwrap_or(u32::MAX);
    ACCEPT_BACKOFF_BASE
        .saturating_mul(factor)
        .min(ACCEPT_BACKOFF_MAX)
}

/// 在退避时长上叠加 0–25% 抖动：多实例同时遇到 fd 不足时错开重试，避免
/// 同刻齐抢。熵源 = 调用时刻的纳秒低位（无需引入 rand 依赖）。
pub(crate) fn accept_backoff_jitter(delay: Duration) -> Duration {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let extra_permille = u64::from(nanos % 250); // 0..=249 ‰
    delay + delay.mul_f64(extra_permille as f64 / 1000.0)
}

/// accept 循环里的恢复状态：连续失败计数 + 资源不足日志限频。
#[derive(Default)]
pub(crate) struct AcceptRecovery {
    failures: u32,
    logged_at: Option<Instant>,
}

impl AcceptRecovery {
    /// 成功 accept 一次后清零（下一次资源不足重新从小退避起步）。
    fn reset_after_success(&mut self) {
        self.failures = 0;
        self.logged_at = None;
    }

    /// 下一次退避时长（自增失败计数），已叠加抖动。
    fn next_backoff(&mut self) -> Duration {
        let delay = accept_backoff_jitter(accept_backoff_delay(self.failures));
        self.failures = self.failures.saturating_add(1);
        delay
    }

    /// 是否该记一行资源不足日志（相邻两行至少隔 [`SHORTAGE_LOG_INTERVAL`]）。
    fn should_log_shortage(&mut self, now: Instant) -> bool {
        let due = self
            .logged_at
            .is_none_or(|at| now.duration_since(at) >= SHORTAGE_LOG_INTERVAL);
        if due {
            self.logged_at = Some(now);
        }
        due
    }
}

/// In-process request extension; no headers or user-controlled values.
#[derive(Clone, Copy)]
pub(crate) struct ChatIngressStart(pub(crate) Instant);

fn parse_chat_ingress_sample_every(raw: Option<&str>) -> Option<u64> {
    raw?.parse::<u64>()
        .ok()
        .filter(|every| (32..=1024).contains(every))
}

fn stamp_chat_ingress<B>(
    request: &mut axum::http::Request<B>,
    every: Option<u64>,
    sequence: &std::sync::atomic::AtomicU64,
) {
    let Some(every) = every else { return };
    if request.method() == axum::http::Method::POST
        && matches!(
            request.uri().path(),
            "/v1/chat/completions" | "/chat/completions"
        )
        && sequence
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            .is_multiple_of(every)
    {
        request
            .extensions_mut()
            .insert(ChatIngressStart(Instant::now()));
    }
}

/// 带 accept 恢复的 serve：与 `axum::serve(listener, app)
/// .with_graceful_shutdown(shutdown)` 的可观察行为一致（ConnectInfo 注入、
/// HTTP/1+2、升级、优雅关停），差别只在 accept 失败的分类处置（见模块内注释）。
///
/// 关停语义：`shutdown` future 完成后停止 accept、通知在途连接
/// `graceful_shutdown()` 并等待其排空；排空总时限由调用方（bootstrap /
/// `serve_split` 的 drain select）控制，与本函数无关。
pub(crate) async fn serve_recovering(
    listener: tokio::net::TcpListener,
    app: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    use futures::FutureExt as _;
    use tower::ServiceExt as _;

    // 关停广播：watch 的「接收端 drop」当事件（与 axum::serve 内部同一手法）。
    let (signal_tx, signal_rx) = tokio::sync::watch::channel(());
    let signal_tx = Arc::new(signal_tx);
    tokio::spawn(async move {
        shutdown.await;
        drop(signal_rx);
    });
    // 在途连接跟踪：每个连接任务持一个 close_rx，全部 drop 后 close_tx.closed() 就绪。
    let (close_tx, close_rx) = tokio::sync::watch::channel(());

    let tcp_nodelay = !matches!(
        std::env::var("AIGX_INBOUND_TCP_NODELAY").as_deref(),
        Ok("0")
    );
    let chat_ingress_every = parse_chat_ingress_sample_every(
        std::env::var("AIGX_CHAT_INGRESS_SAMPLE_EVERY")
            .ok()
            .as_deref(),
    );
    static CHAT_INGRESS_SEQUENCE: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);
    let mut recovery = AcceptRecovery::default();
    loop {
        let (stream, remote_addr) = tokio::select! {
            biased;
            _ = signal_tx.closed() => break,
            result = listener.accept() => match result {
                Ok(conn) => {
                    recovery.reset_after_success();
                    conn
                }
                Err(error) => {
                    match classify_accept_error(&error) {
                        AcceptFailure::Retry => {
                            // 单条连接抖动：让出调度后立刻重试（与 axum 同口径）。
                            tokio::task::yield_now().await;
                        }
                        AcceptFailure::Backoff => {
                            let delay = recovery.next_backoff();
                            if recovery.should_log_shortage(Instant::now()) {
                                tracing::warn!(
                                    "accept 暂时无法接收新连接（{error}）：进程可用的 fd、缓冲区或内存不足，\
                                     {} ms 后重试直到恢复（指数退避；已建立的连接不受影响）",
                                    delay.as_millis()
                                );
                            }
                            // 等待不能盖过关停请求。
                            tokio::select! {
                                biased;
                                _ = signal_tx.closed() => break,
                                _ = tokio::time::sleep(delay) => {}
                            }
                        }
                        AcceptFailure::Fatal => return Err(error),
                    }
                    continue;
                }
            }
        };

        // Small SSE frames (especially the terminal frame) can be delayed by
        // Nagle plus delayed ACK on an accepted socket. The reqwest client's
        // TCP_NODELAY setting only affects connections to upstreams.
        if let Err(error) = stream.set_nodelay(tcp_nodelay) {
            tracing::debug!(%error, "could not set TCP_NODELAY on accepted connection");
        }

        // 逐连接服务（与 axum 0.7 serve 的内部实现同构）：
        // ConnectInfo 以 Extension 注入（`ConnectInfo` 提取器先读扩展，再回退）。
        let service = app
            .clone()
            .layer(axum::Extension(axum::extract::ConnectInfo(remote_addr)))
            .map_request(move |mut req: axum::http::Request<hyper::body::Incoming>| {
                stamp_chat_ingress(&mut req, chat_ingress_every, &CHAT_INGRESS_SEQUENCE);
                req.map(axum::body::Body::new)
            });
        let hyper_service = hyper_util::service::TowerToHyperService::new(service);
        let signal_tx = Arc::clone(&signal_tx);
        let close_rx = close_rx.clone();
        tokio::spawn(async move {
            let mut builder =
                hyper_util::server::conn::auto::Builder::new(hyper_util::rt::TokioExecutor::new());
            builder
                .http1()
                .timer(hyper_util::rt::TokioTimer::new())
                .header_read_timeout(Duration::from_secs(30));
            let conn = builder.serve_connection_with_upgrades(
                hyper_util::rt::TokioIo::new(stream),
                hyper_service,
            );
            futures::pin_mut!(conn);
            let signal_closed = signal_tx.closed().fuse();
            futures::pin_mut!(signal_closed);
            loop {
                tokio::select! {
                    result = conn.as_mut() => {
                        // 客户端不完整请求后断连等：只影响本连接。
                        if let Err(error) = result {
                            tracing::trace!("connection {remote_addr} error: {error}");
                        }
                        break;
                    }
                    _ = &mut signal_closed => {
                        // 收到关停：本连接不再接新请求，等当前请求完成。
                        conn.as_mut().graceful_shutdown();
                    }
                }
            }
            drop(close_rx);
        });
    }

    drop(close_rx);
    drop(listener);
    // 等待在途连接排空（外层 drain 超时会放弃等待并强制退出）。
    close_tx.closed().await;
    Ok(())
}

/// 请求所属的监听平面。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plane {
    /// 主端口：数据面 + 探针 + 外部回调。
    Data,
    /// `admin_bind`：管理 API + 管理前端静态资源。
    Admin,
}

/// 无前缀兼容路由（客户端 base_url 填根地址时使用，与 main.rs 双挂一致）。
const COMPAT_PATHS: &[&str] = &[
    "/chat/completions",
    "/responses",
    "/completions",
    "/embeddings",
    "/rerank",
    "/images/generations",
    "/images/edits",
    "/audio/transcriptions",
    "/audio/translations",
    "/audio/speech",
    "/models",
    "/messages",
    "/messages/count_tokens",
];

/// 必须留在数据面可达端口的外部回调（第三方服务器 / 浏览器直连）。
///
/// - 易支付异步通知与同步跳转：`notify_url` / `return_url` 由支付网关回呼；
/// - Stripe webhook：Stripe 服务器回呼；
/// - 浏览器 OAuth 回调（存量 `account_login` 路径，账号登录模块已删除、路由
///   待管理面清理）：`callback_url` 曾由 `config.server.port` 拼出，保留此
///   白名单只为旧客户端仍可能回调到主端口。
const DATA_PLANE_CALLBACKS: &[&str] = &[
    "/api/user/epay/notify",
    "/api/user/epay/return",
    "/api/user/stripe/webhook",
    "/auth/callback-zai",
    "/auth/callback-google",
];

/// 健康探针与指标：两个平面都放行。
///
/// 主端口给负载均衡 / K8s 探针与 Prometheus；管理端口也允许，便于运维在
/// 隔离端口上直接做健康检查（只读端点，不扩大攻击面）。
const PROBES: &[&str] = &["/livez", "/readyz", "/health", "/metrics"];

fn path_matches(path: &str, exact_or_prefix: &str) -> bool {
    path == exact_or_prefix || (exact_or_prefix.ends_with('/') && path.starts_with(exact_or_prefix))
}

/// 该路径是否属于数据面（不含探针 / 外部回调）。
pub fn is_data_path(path: &str) -> bool {
    if path == "/v1" || path.starts_with("/v1/") {
        return true;
    }
    // 带参数的无前缀路由 `/models/:model`：前缀匹配
    COMPAT_PATHS
        .iter()
        .any(|p| path_matches(path, p) || path.strip_prefix(p).is_some_and(|r| r.starts_with('/')))
}

/// 该路径是否必须由数据面承载（含探针与外部回调）。
pub fn is_data_plane(path: &str) -> bool {
    is_data_path(path)
        || PROBES.contains(&path)
        || DATA_PLANE_CALLBACKS.contains(&path)
        // 探针/回调整理出的带尾斜杠形态（个别反代会补 `/`）
        || PROBES.contains(&path.trim_end_matches('/'))
        || DATA_PLANE_CALLBACKS.contains(&path.trim_end_matches('/'))
}

/// 该请求路径是否允许在指定平面处理。
pub fn plane_allows(plane: Plane, path: &str) -> bool {
    match plane {
        Plane::Data => is_data_plane(path),
        // 管理面 = 除「数据面专属」之外的一切：/api/*、/api-docs/*、
        // /swagger-ui、SPA 路由、/assets/*、logo 等。外部回调与探针同样
        // 允许（它们在两个端口都能工作，不构成越权：无会话的公开端点或
        // 只读探针）。
        Plane::Admin => !is_data_path(path) || DATA_PLANE_CALLBACKS.contains(&path),
    }
}

/// 404 JSON（与 `web::serve_static_files` 对未匹配 `/api/*` 的口径一致）。
fn plane_not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [("content-type", "application/json")],
        r#"{"success":false,"error":"Not found"}"#,
    )
        .into_response()
}

async fn data_plane_guard(req: axum::extract::Request, next: Next) -> Response {
    if plane_allows(Plane::Data, req.uri().path()) {
        next.run(req).await
    } else {
        plane_not_found()
    }
}

async fn admin_plane_guard(req: axum::extract::Request, next: Next) -> Response {
    if !plane_allows(Plane::Admin, req.uri().path()) {
        return plane_not_found();
    }
    let mut resp = next.run(req).await;
    // CORS 按监听器分挂：管理面**不发**跨域许可头。
    //
    // 管理前端随 admin_bind 同源提供，不存在合法的跨域管理调用；而
    // `build_router` 里统一挂的 CorsLayer 会把 `cors_origins`（数据面给
    // API 客户端用的清单）同样回给管理面，等于允许任何被列入数据面来源的
    // 站点携带凭据跨域调用管理 API。这里在最外层剥掉全部 `Access-Control-*`
    // 响应头（含预检响应），使管理面对浏览器表现为纯同源。数据面不受影响。
    let headers = resp.headers_mut();
    let cors_keys: Vec<axum::http::HeaderName> = headers
        .keys()
        .filter(|k| k.as_str().starts_with("access-control-"))
        .cloned()
        .collect();
    for key in cors_keys {
        headers.remove(key);
    }
    resp
}

/// 给路由套上平面守卫（最外层：先判平面，未命中直接 404，不进业务中间件）。
pub fn with_plane(app: Router, plane: Plane) -> Router {
    match plane {
        Plane::Data => app.layer(middleware::from_fn(data_plane_guard)),
        Plane::Admin => app.layer(middleware::from_fn(admin_plane_guard)),
    }
}

/// 校验 `admin_bind` 形如 `host:port`（支持 `[::1]:9528`），且不能与主监听相同。
pub fn validate_admin_bind(raw: &str, main_host: &str, main_port: u16) -> Result<String, String> {
    let bind = raw.trim();
    if bind.is_empty() {
        return Err("地址不能为空".to_string());
    }
    if bind.chars().any(char::is_whitespace) {
        return Err("地址不能包含空白字符".to_string());
    }
    let (host, port) = match bind.rsplit_once(':') {
        Some((h, p)) => (h, p),
        None => return Err("格式应为 host:port（如 127.0.0.1:9528）".to_string()),
    };
    if host.is_empty() {
        return Err("缺少主机部分".to_string());
    }
    let port: u16 = port
        .parse()
        .map_err(|_| "端口必须是 1-65535 的整数".to_string())?;
    if port == 0 {
        return Err("端口必须在 1-65535 之间".to_string());
    }
    // 与主监听完全相同：两个监听器会抢同一个端口，启动必然失败，提前给出
    // 可读错误；仅当两边都能解析成 SocketAddr 时才比较（主机名不做 DNS 解析）。
    if let (Ok(admin_addr), Ok(main_addr)) = (
        bind.parse::<SocketAddr>(),
        format!("{main_host}:{main_port}").parse::<SocketAddr>(),
    ) {
        if admin_addr == main_addr {
            return Err("admin_bind 不能与主监听地址相同".to_string());
        }
    }
    let main_text = format!("{main_host}:{main_port}");
    if bind == main_text {
        return Err("admin_bind 不能与主监听地址相同".to_string());
    }
    Ok(bind.to_string())
}

async fn wait_shutdown(mut rx: tokio::sync::broadcast::Receiver<()>) {
    let _ = rx.recv().await;
}

// Only the Linux data listener is eligible for the isolated experiment.
#[cfg(target_os = "linux")]
fn parse_data_listen_backlog(raw: Option<&str>) -> Option<u32> {
    raw?.parse::<u32>()
        .ok()
        .filter(|backlog| (129..=4096).contains(backlog))
}

pub(crate) async fn bind_data_listener(addr: &str) -> std::io::Result<tokio::net::TcpListener> {
    #[cfg(target_os = "linux")]
    if let Some(backlog) =
        parse_data_listen_backlog(std::env::var("AIGX_DATA_LISTEN_BACKLOG").ok().as_deref())
    {
        let listener = bind_with_data_backlog(addr, backlog).await?;
        tracing::info!(
            backlog,
            "data listener requested an explicit TCP accept backlog"
        );
        return Ok(listener);
    }
    tokio::net::TcpListener::bind(addr).await
}

#[cfg(target_os = "linux")]
async fn bind_with_data_backlog(
    addr: &str,
    backlog: u32,
) -> std::io::Result<tokio::net::TcpListener> {
    use tokio::net::TcpSocket;
    let mut last_err = None;
    for addr in tokio::net::lookup_host(addr).await? {
        let result = (|| {
            let socket = if addr.is_ipv4() {
                TcpSocket::new_v4()?
            } else {
                TcpSocket::new_v6()?
            };
            // Match Mio's Linux bind defaults. Windows remains on the original
            // path, where Mio deliberately does not enable SO_REUSEADDR.
            socket.set_reuseaddr(true)?;
            socket.bind(addr)?;
            socket.listen(backlog)
        })();
        match result {
            Ok(listener) => return Ok(listener),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "could not resolve to any address",
        )
    }))
}

/// 双监听 serve（`admin_bind` 已配置时）。
///
/// - 先 bind 两个监听器：任一失败立即返回错误（配置错误 fail-fast）；
/// - 收到一次关停信号后：标记 draining → 广播给两个 serve → 各自 graceful
///   shutdown（等待在途请求），总等待上限 `drain_timeout`；
/// - 任一 serve 运行期出错也立即返回错误。
///
/// `shutdown` 由调用方传入（main.rs 的 `shutdown_signal()`），保证信号处理
/// 与单端口路径同源。
pub async fn serve_split(
    server: &ServerConfig,
    admin_bind: &str,
    app: Router,
    livez: Arc<LivezState>,
    shutdown: impl Future<Output = ()> + Send + 'static,
    drain_timeout: Duration,
) -> anyhow::Result<()> {
    use anyhow::Context as _;

    let main_addr = format!("{}:{}", server.host, server.port);
    let admin_addr = validate_admin_bind(admin_bind, &server.host, server.port)
        .map_err(|e| anyhow::anyhow!("admin_bind 配置非法：{e}"))?;

    let data_listener = bind_data_listener(&main_addr)
        .await
        .with_context(|| format!("无法监听数据面地址 {main_addr}"))?;
    let admin_listener = tokio::net::TcpListener::bind(&admin_addr)
        .await
        .with_context(|| format!("无法监听管理面地址 {admin_addr}（admin_bind）"))?;
    tracing::info!(
        "Data plane listening on {main_addr}; admin plane listening on {admin_addr} \
         (/v1 + probes + payment callbacks on {}; /api + SPA on {})",
        main_addr,
        admin_addr
    );

    let data_app = with_plane(app.clone(), Plane::Data);
    let admin_app = with_plane(app, Plane::Admin);

    // 先建全部接收端再 spawn 信号任务，避免「信号恰好落在订阅之前」被漏掉。
    let (shutdown_tx, _) = tokio::sync::broadcast::channel::<()>(4);
    let data_rx = shutdown_tx.subscribe();
    let admin_rx = shutdown_tx.subscribe();
    let mut deadline_rx = shutdown_tx.subscribe();

    let signal_livez = livez;
    let signal_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        shutdown.await;
        tracing::info!("Shutdown signal received, marking draining...");
        signal_livez.mark_shutting_down();
        let _ = signal_tx.send(());
    });

    // accept 失败按分类处置（D10）：资源不足退避重试而不是带走进程；
    // 监听级 Fatal 才让 serve future 返回 Err（下方任一出错即关停的语义不变）。
    let data_serve = serve_recovering(data_listener, data_app, wait_shutdown(data_rx));
    let admin_serve = serve_recovering(admin_listener, admin_app, wait_shutdown(admin_rx));

    let mut data_fut = Box::pin(data_serve);
    let mut admin_fut = Box::pin(admin_serve);
    let drain = Box::pin(async move {
        // 信号未到前不启用超时；`Err` 表示信号任务在发送前已结束。
        if deadline_rx.recv().await.is_err() {
            std::future::pending::<()>().await;
        }
        tokio::time::sleep(drain_timeout).await;
    });

    // 两个 serve 都可能在「收到信号前」出错（accept 失败等）：任一出错即
    // 放弃另一个并返回错误；两者都因优雅关停结束则正常返回。
    let mut data_done = false;
    let mut admin_done = false;
    let mut first_error: Option<anyhow::Error> = None;
    let mut drain = drain;
    let timed_out = loop {
        if data_done && admin_done {
            break false;
        }
        tokio::select! {
            r = &mut data_fut, if !data_done => {
                data_done = true;
                if let Err(e) = r {
                    first_error = Some(e.into());
                    break false;
                }
            }
            r = &mut admin_fut, if !admin_done => {
                admin_done = true;
                if let Err(e) = r {
                    first_error = Some(e.into());
                    break false;
                }
            }
            _ = &mut drain => {
                tracing::warn!(
                    "Graceful shutdown timed out after {}s of draining; forcing exit with in-flight requests pending",
                    drain_timeout.as_secs()
                );
                break true;
            }
        }
    };
    if let Some(e) = first_error {
        return Err(e);
    }
    let _ = timed_out;

    Ok(())
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    #[test]
    fn data_listen_backlog_is_opt_in_and_bounded() {
        assert_eq!(super::parse_data_listen_backlog(None), None);
        for invalid in ["", "bad", "-1", "0", "128", "4097", " 512"] {
            assert_eq!(super::parse_data_listen_backlog(Some(invalid)), None);
        }
        assert_eq!(super::parse_data_listen_backlog(Some("129")), Some(129));
        assert_eq!(super::parse_data_listen_backlog(Some("4096")), Some(4096));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn data_backlog_binds_accepts_and_reports_addr_in_use() {
        let listener = super::bind_with_data_backlog("127.0.0.1:0", 512)
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let error = super::bind_with_data_backlog(&addr.to_string(), 512)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
        let client = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (_, peer) = listener.accept().await.unwrap();
        assert_eq!(peer, client.local_addr().unwrap());
    }

    #[test]
    fn chat_ingress_stamp_is_opt_in_and_route_limited() {
        use std::sync::atomic::{AtomicU64, Ordering};

        assert_eq!(super::parse_chat_ingress_sample_every(None), None);
        for raw in ["", "0", "1", "31", "1025", "invalid"] {
            assert_eq!(super::parse_chat_ingress_sample_every(Some(raw)), None);
        }
        let seq = AtomicU64::new(0);
        let request = |method: &str, uri: &str| {
            axum::http::Request::builder()
                .method(method)
                .uri(uri)
                .body(())
                .unwrap()
        };
        let mut chat = request("POST", "/v1/chat/completions");
        super::stamp_chat_ingress(&mut chat, None, &seq);
        assert!(chat.extensions().get::<super::ChatIngressStart>().is_none());
        let mut other = request("POST", "/v1/responses");
        super::stamp_chat_ingress(&mut other, Some(32), &seq);
        assert!(other
            .extensions()
            .get::<super::ChatIngressStart>()
            .is_none());
        assert_eq!(seq.load(Ordering::Relaxed), 0);
        let every = super::parse_chat_ingress_sample_every(Some("32"));
        super::stamp_chat_ingress(&mut chat, every, &seq);
        assert!(chat.extensions().get::<super::ChatIngressStart>().is_some());
        let mut second = request("POST", "/chat/completions");
        super::stamp_chat_ingress(&mut second, every, &seq);
        assert!(second
            .extensions()
            .get::<super::ChatIngressStart>()
            .is_none());
    }

    use super::*;

    #[test]
    fn data_plane_carries_v1_and_compat_routes() {
        for path in [
            "/v1/chat/completions",
            "/v1/models",
            "/v1/models/gpt-4o",
            "/v1/messages/count_tokens",
            "/chat/completions",
            "/messages",
            "/messages/count_tokens",
            "/models",
            "/models/gpt-4o",
            "/embeddings",
            "/images/generations",
            "/audio/speech",
        ] {
            assert!(
                plane_allows(Plane::Data, path),
                "数据面应放行 {path}（含无前缀兼容路由）"
            );
        }
    }

    #[test]
    fn data_plane_carries_probes_and_external_callbacks() {
        for path in [
            "/livez",
            "/readyz",
            "/health",
            "/metrics",
            "/api/user/epay/notify",
            "/api/user/epay/return",
            "/api/user/stripe/webhook",
            "/auth/callback-zai",
            "/auth/callback-google",
        ] {
            assert!(plane_allows(Plane::Data, path), "数据面应放行 {path}");
        }
    }

    #[test]
    fn data_plane_rejects_admin_surface() {
        for path in [
            "/api/auth/login",
            "/api/tokens",
            "/api/settings",
            "/api/public/branding",
            "/api/agent/sessions",
            "/api-docs/openapi.json",
            "/swagger-ui",
            "/",
            "/login",
            "/assets/index-abc123.js",
            "/logo.png",
        ] {
            assert!(
                !plane_allows(Plane::Data, path),
                "数据面不得暴露管理面路径 {path}"
            );
        }
    }

    #[test]
    fn admin_plane_rejects_data_surface_but_serves_spa() {
        for path in ["/v1/chat/completions", "/chat/completions", "/v1/models"] {
            assert!(
                !plane_allows(Plane::Admin, path),
                "管理面不得暴露数据面路径 {path}"
            );
        }
        for path in [
            "/api/auth/login",
            "/api/tokens",
            "/api/public/branding",
            "/api-docs/openapi.json",
            "/swagger-ui",
            "/",
            "/login",
            "/assets/app.js",
            "/logo.png",
            "/api/user/epay/notify",
            "/metrics",
        ] {
            assert!(plane_allows(Plane::Admin, path), "管理面应放行 {path}");
        }
    }

    /// 前缀匹配不能误伤：`/models` 兼容路由不得把 `/model-settings` 当成数据面。
    #[test]
    fn compat_prefix_does_not_overmatch_siblings() {
        assert!(!plane_allows(Plane::Data, "/model-settings"));
        assert!(!plane_allows(Plane::Data, "/modelsx"));
        assert!(!plane_allows(Plane::Data, "/v1beta/models"));
        assert!(plane_allows(Plane::Data, "/v1/models"));
    }

    #[test]
    fn admin_bind_validation() {
        for ok in [
            "127.0.0.1:9528",
            "0.0.0.0:9528",
            "[::1]:9528",
            "localhost:9528",
        ] {
            assert!(
                validate_admin_bind(ok, "127.0.0.1", 8080).is_ok(),
                "应接受 {ok}"
            );
        }
        for bad in [
            "",
            "9528",
            ":9528",
            "127.0.0.1:",
            "127.0.0.1:0",
            "127.0.0.1:70000",
            "127.0.0.1:1x",
            "127.0.0.1:9528 extra",
        ] {
            assert!(
                validate_admin_bind(bad, "127.0.0.1", 8080).is_err(),
                "必须拒绝 {bad:?}"
            );
        }
        // 与主监听相同（含通配地址归一后的同一 SocketAddr）
        assert!(validate_admin_bind("127.0.0.1:8080", "127.0.0.1", 8080).is_err());
        assert!(validate_admin_bind("0.0.0.0:8080", "0.0.0.0", 8080).is_err());
        assert!(validate_admin_bind("127.0.0.1:8081", "127.0.0.1", 8080).is_ok());
    }

    // ── D10（A2A v3.6.6 listener.rs）：accept 分类 / 退避 / 恢复循环 ────────

    /// accept 失败三分类：连接抖动 → Retry；资源不足 → Backoff；其余 → Fatal。
    #[test]
    fn accept_failure_classification() {
        use std::io::{Error, ErrorKind};
        for kind in [
            ErrorKind::ConnectionRefused,
            ErrorKind::ConnectionAborted,
            ErrorKind::ConnectionReset,
            ErrorKind::Interrupted,
        ] {
            assert_eq!(
                classify_accept_error(&Error::from(kind)),
                AcceptFailure::Retry,
                "{kind:?} 是连接级抖动"
            );
        }
        assert_eq!(
            classify_accept_error(&Error::from(ErrorKind::OutOfMemory)),
            AcceptFailure::Backoff,
            "内存不足是资源问题，退避重试"
        );
        #[cfg(unix)]
        {
            // EMFILE(24) / ENFILE(23)：fd 耗尽
            for code in [24, 23] {
                assert_eq!(
                    classify_accept_error(&Error::from_raw_os_error(code)),
                    AcceptFailure::Backoff,
                    "errno {code} 是 fd 资源不足"
                );
            }
            // EINVAL(22) 等：监听已不可用 → Fatal
            assert_eq!(
                classify_accept_error(&Error::from_raw_os_error(22)),
                AcceptFailure::Fatal
            );
        }
        #[cfg(windows)]
        {
            // WSAEMFILE(10024) / WSAENOBUFS(10055)
            for code in [10024, 10055] {
                assert_eq!(
                    classify_accept_error(&Error::from_raw_os_error(code)),
                    AcceptFailure::Backoff,
                    "WSA {code} 是套接字资源不足"
                );
            }
            assert_eq!(
                classify_accept_error(&Error::from_raw_os_error(10022)),
                AcceptFailure::Fatal
            );
        }
        assert_eq!(
            classify_accept_error(&Error::from(ErrorKind::PermissionDenied)),
            AcceptFailure::Fatal,
            "权限类错误不是可恢复资源问题"
        );
    }

    /// 退避：100ms 起指数增长、5s 封顶；抖动叠加在本值之上且不超过 +25%。
    #[test]
    fn accept_backoff_grows_exponentially_and_caps() {
        assert_eq!(accept_backoff_delay(0), Duration::from_millis(100));
        assert_eq!(accept_backoff_delay(1), Duration::from_millis(200));
        assert_eq!(accept_backoff_delay(3), Duration::from_millis(800));
        assert_eq!(accept_backoff_delay(6), Duration::from_secs(5), "封顶 5s");
        assert_eq!(
            accept_backoff_delay(40),
            Duration::from_secs(5),
            "极大值不溢出"
        );
        // 抖动：0–25%，绝不低于原始退避
        let base = Duration::from_secs(4);
        for _ in 0..8 {
            let jittered = accept_backoff_jitter(base);
            assert!(jittered >= base, "抖动不得缩短退避");
            assert!(jittered <= Duration::from_secs(5), "抖动最多 +25%");
        }
        // 恢复状态机：连续失败退避递增、成功后清零重新起步
        let mut recovery = AcceptRecovery::default();
        let first = recovery.next_backoff();
        let second = recovery.next_backoff();
        assert!(second > first, "连续失败退避必须放大");
        recovery.reset_after_success();
        let after_reset = recovery.next_backoff();
        assert!(
            after_reset < second,
            "成功 accept 后退避必须回到起点（{after_reset:?}）"
        );
    }

    /// 资源不足日志限频：相邻两行至少隔 SHORTAGE_LOG_INTERVAL。
    #[test]
    fn shortage_log_is_rate_limited() {
        let mut recovery = AcceptRecovery::default();
        let now = Instant::now();
        assert!(recovery.should_log_shortage(now), "第一行必须记");
        assert!(
            !recovery.should_log_shortage(now + Duration::from_secs(1)),
            "间隔内必须静音"
        );
        assert!(
            recovery.should_log_shortage(now + SHORTAGE_LOG_INTERVAL),
            "到间隔必须再记一行"
        );
    }

    /// 行为探针（真 loopback）：serve_recovering 能服务请求、注入 ConnectInfo、
    /// 收到关停后正常返回 Ok（在途连接排空）。这同时钉住逐连接服务的接线
    /// （自建 accept 循环最容易接错的就是 make_service / ConnectInfo）。
    #[tokio::test]
    async fn serve_recovering_serves_with_connect_info_and_shuts_down() {
        async fn ip(
            axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<std::net::SocketAddr>,
        ) -> String {
            addr.ip().to_string()
        }
        let app = Router::new().route("/ip", axum::routing::get(ip));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let handle = tokio::spawn(serve_recovering(listener, app, async move {
            let _ = stop_rx.await;
        }));

        let client = crate::test_http_client();
        let body = client
            .get(format!("http://{addr}/ip"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "127.0.0.1", "ConnectInfo 必须由逐连接注入真实对端 IP");
        // 释放客户端（连接池里的 keep-alive 连接由 graceful shutdown 收尾）
        drop(client);

        stop_tx.send(()).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("优雅关停不得悬挂")
            .expect("serve 任务不得 panic");
        assert!(result.is_ok(), "优雅关停应返回 Ok：{result:?}");
    }
}
