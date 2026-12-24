//! 出口网络层 —— 按代理配置缓存 `reqwest::Client`。
//!
//! 不同上游 / 探测目标可能走不同出口（不同出口 IP / 地区），需要按代理地址
//! 复用 Client。`reqwest::Client` 的构造与连接池是重资产，按代理地址缓存
//! 复用：同一代理共享一个 Client（连接池/ TLS 会话都复用），未配置代理时
//! 走默认（环境变量 `HTTP_PROXY` / `HTTPS_PROXY` 仍然生效）。
//!
//! 支持 `http://` / `https://` / `socks5://` / `socks5h://`（reqwest 的
//! `socks` feature 已在 Cargo.toml 打开）。代理串非法时返回错误而不是
//! 静默直连——否则流量会从错误的出口 IP 发出。
//!
//! `socks5://` 在内部归一为 `socks5h://`（远端 DNS 解析）：配 socks5
//! 出口的场景往往正是为了绕开本机 DNS 污染，reqwest 的 `socks5://` 是
//! 本地解析、`socks5h://` 才把域名交给代理解析（对齐 A2A 的 egress 行为）。

use dashmap::DashMap;
use std::sync::Arc;
use std::time::Duration;

/// 默认请求超时：与全局共享 Client 一致（覆盖大多数上游推理时长）。
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);
/// 默认建连超时。
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 默认流空闲超时（两次读取之间的最长静默）。
const DEFAULT_READ_IDLE: Duration = Duration::from_secs(30);

/// 出口 Client 缓存条目上限。
///
/// key 来自代理引用的解析结果（`resolve_proxy` 允许原样透传任意代理 URL），
/// 也就是说 key 空间由「代理配置」决定、没有天然上界：脏数据或大量不同 URL
/// 会把这条缓存撑成内存泄漏（每个 Client 都带连接池/ TLS 会话等重资产）。
/// 正常运维规模是几十条出口，64 给足冗余。
const MAX_CLIENTS: usize = 64;

/// 按代理地址缓存的出口 Client 池。
pub struct EgressCache {
    clients: DashMap<String, Arc<reqwest::Client>>,
    timeout: Duration,
    connect_timeout: Duration,
    #[allow(dead_code)]
    read_idle: Duration,
}

impl Default for EgressCache {
    fn default() -> Self {
        Self::new()
    }
}

impl EgressCache {
    pub fn new() -> Self {
        Self::with_timeout(DEFAULT_TIMEOUT)
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self::with_timeouts(timeout, DEFAULT_CONNECT_TIMEOUT, DEFAULT_READ_IDLE)
    }

    /// 三段超时（总超时 / 建连 / 流空闲）——由配置页的「请求超时」驱动。
    pub fn with_timeouts(
        timeout: Duration,
        connect_timeout: Duration,
        read_idle: Duration,
    ) -> Self {
        Self {
            clients: DashMap::new(),
            timeout,
            connect_timeout,
            read_idle,
        }
    }

    /// 取（或构造）指定代理的 Client。
    ///
    /// `proxy` 为 `None` / 空白串 = 直连（沿用环境变量代理）。
    pub fn client(&self, proxy: Option<&str>) -> Result<Arc<reqwest::Client>, String> {
        let key = normalize_proxy(proxy);
        if let Some(cached) = self.clients.get(&key) {
            return Ok(cached.clone());
        }
        let built = Arc::new(build_client(
            &key,
            self.timeout,
            self.connect_timeout,
            self.read_idle,
        )?);
        // 容量上限：超限整表清空（不做精细 LRU/淘汰）。
        //
        // 取舍：DashMap 无序遍历 + 并发插入下没有可靠的「最旧」序，为几十条
        // 出口维护一条 LRU 链（或加访问计数）不值得；清空全部只是让下一批
        // 请求多建几个 Client（连接池冷启动），不影响正确性——已签出的 Arc
        // 仍在用，仍在飞的连接不受影响。注意这是**罕见路径**（正常规模几十
        // 条远达不到 64）；若今后出现「每请求轮换一个随机出口」的用法并高频
        // 触发淘汰，应改成按最近使用时刻的有序淘汰，而不是继续加大这个数。
        if self.clients.len() >= MAX_CLIENTS {
            tracing::warn!(
                "egress client 缓存达 {} 条上限，整表清空（代理 key 空间无天然上界，防止内存无界增长）",
                MAX_CLIENTS
            );
            self.clients.clear();
        }
        self.clients.insert(key, built.clone());
        Ok(built)
    }

    /// 使某个代理的缓存失效（代理地址变更或排查代理故障时调用）。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn invalidate(&self, proxy: Option<&str>) {
        self.clients.remove(&normalize_proxy(proxy));
    }
}

/// 归一化代理串：去首尾空白，空串代表直连（作为缓存键）。
///
/// `socks5://` 归一为 `socks5h://`（对齐 A2A 的 `core/egress.rs`）：reqwest
/// 的 `socks5://` 是本地 DNS 解析、`socks5h://` 才把域名交给代理远端解析；
/// 配 socks5 出口的场景往往正是为了绕开本机 DNS 污染，所以内部统一换成
/// 远端解析的等价 scheme（UI 上存的仍是 socks5）。两种写法归一后共享同一
/// 份 Client 缓存。
fn normalize_proxy(proxy: Option<&str>) -> String {
    let raw = proxy.map(str::trim).unwrap_or_default();
    match raw.strip_prefix("socks5://") {
        Some(rest) => format!("socks5h://{rest}"),
        None => raw.to_string(),
    }
}

/// 构造出口 Client：强制 HTTP/1.1（与全局共享 Client 同策略，防 h2 PING
/// 帧掩蔽读超时），按代理串配置 `Proxy::all`。
///
/// 不设置 reqwest 的 `read_timeout`：它在请求发出即开始计时，会在慢 TTFT
/// （思考模型）到达首字节前误杀连接为 502。总时长仍由 `timeout` 兜底。
fn build_client(
    proxy: &str,
    timeout: Duration,
    connect_timeout: Duration,
    _read_idle: Duration,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .http1_only()
        .timeout(timeout)
        .connect_timeout(connect_timeout)
        .tcp_keepalive(Duration::from_secs(60))
        .pool_max_idle_per_host(16)
        .pool_idle_timeout(Duration::from_secs(30))
        .tcp_nodelay(true);
    if !proxy.is_empty() {
        let parsed = reqwest::Proxy::all(proxy).map_err(|e| {
            let safe = crate::config::redact_url_credentials(proxy);
            format!("invalid proxy '{safe}': {e}")
        })?;
        builder = builder.proxy(parsed);
    }
    builder
        .build()
        .map_err(|e| format!("failed to build egress client: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_proxy_trims_and_maps_empty_to_direct() {
        assert_eq!(normalize_proxy(None), "");
        assert_eq!(normalize_proxy(Some("   ")), "");
        assert_eq!(
            normalize_proxy(Some(" http://127.0.0.1:8080 ")),
            "http://127.0.0.1:8080"
        );
    }

    #[test]
    fn normalize_proxy_maps_socks5_to_socks5h() {
        // socks5 → socks5h（远端解析，对齐 A2A egress 行为）
        assert_eq!(
            normalize_proxy(Some(" socks5://1.2.3.4:1080 ")),
            "socks5h://1.2.3.4:1080"
        );
        assert_eq!(
            normalize_proxy(Some("socks5://u:p@1.2.3.4:1080")),
            "socks5h://u:p@1.2.3.4:1080"
        );
        // 显式 socks5h / 其它 scheme 原样保留
        assert_eq!(
            normalize_proxy(Some("socks5h://1.2.3.4:1080")),
            "socks5h://1.2.3.4:1080"
        );
        assert_eq!(
            normalize_proxy(Some("http://1.2.3.4:8080")),
            "http://1.2.3.4:8080"
        );
    }

    #[test]
    fn socks5_and_socks5h_share_cached_client() {
        crate::install_rustls_provider_for_tests();
        let cache = EgressCache::new();
        let a = cache
            .client(Some("socks5://127.0.0.1:1080"))
            .expect("socks5 client");
        let b = cache
            .client(Some("socks5h://127.0.0.1:1080"))
            .expect("socks5h client");
        assert!(Arc::ptr_eq(&a, &b));
    }

    #[test]
    fn rejects_malformed_proxy_url() {
        let cache = EgressCache::new();
        assert!(cache.client(Some("://broken")).is_err());
    }

    #[test]
    fn accepts_socks5_and_socks5h_proxy() {
        crate::install_rustls_provider_for_tests();
        let cache = EgressCache::new();
        assert!(cache.client(Some("socks5://127.0.0.1:1080")).is_ok());
        assert!(cache.client(Some("socks5h://127.0.0.1:1080")).is_ok());
    }

    #[test]
    fn caches_client_per_proxy() {
        crate::install_rustls_provider_for_tests();
        let cache = EgressCache::new();
        let a = cache.client(None).expect("direct client");
        let b = cache.client(Some("")).expect("direct client again");
        assert!(Arc::ptr_eq(&a, &b));
    }
}
