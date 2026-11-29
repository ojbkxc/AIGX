//! 定时任务沙箱的受控宿主能力：白名单 HTTP、加密小仓库、系统通知与常用加解密辅助。
//!
//! 对齐 Agent2API `core/task_plugins/sandbox_bridge.rs`：所有出站请求必须命中
//! 插件声明的域名白名单（且禁内网/环回/链路本地，逐跳重定向重校验），通知需
//! `declares_notify && notify_allowed`，任务专属存储受 256 KB / 256 键约束。

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_STORAGE_BYTES: usize = 256 * 1024;
pub const MAX_STORAGE_KEYS: usize = 256;
pub const MAX_OUTPUT_CHARS: usize = 100_000;
const MAX_REDIRECTS: usize = 5;

#[derive(Clone)]
pub struct SandboxHost {
    pub plugin_id: String,
    pub plugin_name: String,
    pub domains: Vec<String>,
    pub declares_notify: bool,
    pub notify_allowed: bool,
    pub proxy_id: String,
    pub timeout_ms: u64,
    pub preview_mode: bool,
    pub abort: Arc<AtomicBool>,
    pub abort_notify: Arc<Notify>,
    pub logs: Arc<Mutex<Vec<String>>>,
    pub logs_len: Arc<Mutex<usize>>,
    pub storage: Arc<Mutex<StorageState>>,
    /// 系统通知分发句柄（AIGX 的 NotifyService；未注入时通知降级为 no_channel）。
    pub notify: Option<Arc<crate::notify::NotifyService>>,
}

#[derive(Default)]
pub struct StorageState {
    pub map: BTreeMap<String, String>,
    pub dirty: bool,
}

impl SandboxHost {
    pub fn append_log(&self, level: &str, message: &str) {
        let Ok(mut total) = self.logs_len.lock() else {
            return;
        };
        if *total >= MAX_OUTPUT_CHARS {
            return;
        }
        let line = format!("[{level}] {message}");
        let remaining = MAX_OUTPUT_CHARS - *total;
        let clipped: String = line.chars().take(remaining).collect();
        *total += clipped.chars().count() + 1;
        if let Ok(mut list) = self.logs.lock() {
            list.push(clipped);
        }
    }

    pub fn take_logs(&self) -> String {
        self.logs
            .lock()
            .map(|list| list.join("\n"))
            .unwrap_or_default()
    }

    pub fn is_aborted(&self) -> bool {
        self.abort.load(Ordering::SeqCst)
    }

    pub fn storage_get(&self, key: &str) -> Result<Option<String>, String> {
        let guard = self
            .storage
            .lock()
            .map_err(|_| "任务存储锁不可用".to_string())?;
        Ok(guard.map.get(key).cloned())
    }

    pub fn storage_set(&self, key: &str, value: &str) -> Result<(), String> {
        if key.is_empty() || key.len() > 128 {
            return Err("存储键名长度须在 1–128 字符之间".to_string());
        }
        let mut guard = self
            .storage
            .lock()
            .map_err(|_| "任务存储锁不可用".to_string())?;
        if !guard.map.contains_key(key) && guard.map.len() >= MAX_STORAGE_KEYS {
            return Err(format!("单个任务最多存储 {MAX_STORAGE_KEYS} 个键"));
        }
        let prev_size: usize = guard
            .map
            .iter()
            .filter(|(k, _)| k.as_str() != key)
            .map(|(k, v)| k.len() + v.len())
            .sum();
        if prev_size + key.len() + value.len() > MAX_STORAGE_BYTES {
            return Err("任务专属存储已达 256 KB 上限".to_string());
        }
        guard.map.insert(key.to_string(), value.to_string());
        guard.dirty = true;
        Ok(())
    }

    pub fn storage_delete(&self, key: &str) -> Result<(), String> {
        let mut guard = self
            .storage
            .lock()
            .map_err(|_| "任务存储锁不可用".to_string())?;
        if guard.map.remove(key).is_some() {
            guard.dirty = true;
        }
        Ok(())
    }

    pub fn storage_keys(&self) -> Result<Vec<String>, String> {
        let guard = self
            .storage
            .lock()
            .map_err(|_| "任务存储锁不可用".to_string())?;
        Ok(guard.map.keys().cloned().collect())
    }

    pub async fn sleep_ms(&self, ms: u64) -> Result<(), String> {
        let clamped = ms.min(30_000);
        if self.is_aborted() {
            return Err("任务已停止".to_string());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(clamped)) => Ok(()),
            _ = self.abort_notify.notified() => Err("任务已停止".to_string()),
        }
    }

    pub async fn notify_send(&self, title: &str, body: &str, data: Value) -> Result<Value, String> {
        if !self.declares_notify {
            return Err("当前插件未声明系统通知权限，无法发送通知".to_string());
        }
        if !self.notify_allowed {
            self.append_log("warn", "系统通知权限已被用户关闭，跳过发送");
            return Ok(json!({ "sent": false, "reason": "disabled_by_user" }));
        }
        let title: String = title.trim().chars().take(120).collect();
        let body: String = body.trim().chars().take(2000).collect();
        if title.is_empty() && body.is_empty() {
            return Err("通知标题和正文不能同时为空".to_string());
        }
        if self.preview_mode {
            self.append_log("info", &format!("试跑模拟系统通知：【{title}】{body}"));
            return Ok(json!({ "sent": true, "preview": true }));
        }
        let Some(service) = self.notify.clone() else {
            self.append_log("warn", "系统通知服务未就绪，跳过发送");
            return Ok(json!({ "sent": false, "reason": "no_channel_enabled" }));
        };
        let cfg = service.get_config().await;
        let has_channel = cfg.telegram_ready() || cfg.bark_ready() || cfg.webhook_ready();
        if !cfg.enabled || !has_channel {
            self.append_log("warn", "全局系统通知未开启或未启用任何通知渠道，跳过发送");
            return Ok(json!({ "sent": false, "reason": "no_channel_enabled" }));
        }
        let header = if title.is_empty() {
            self.plugin_name.clone()
        } else {
            title.clone()
        };
        let text = if body.is_empty() {
            header.clone()
        } else {
            format!("{header}\n{body}")
        };
        let payload = json!({
            "pluginId": self.plugin_id,
            "pluginName": self.plugin_name,
            "title": header,
            "body": body,
            "extra": data,
        });

        let mut ok_channels: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        if cfg.telegram_ready() {
            match service.send_telegram(&text).await {
                Ok(()) => {
                    self.append_log("info", "已通过 telegram 发送系统通知");
                    ok_channels.push("telegram".to_string());
                }
                Err(err) => {
                    self.append_log("warn", &format!("telegram 通知发送失败：{err}"));
                    errors.push(format!("telegram: {err}"));
                }
            }
        }
        if cfg.bark_ready() {
            match service.send_bark(&header, &body).await {
                Ok(()) => {
                    self.append_log("info", "已通过 bark 发送系统通知");
                    ok_channels.push("bark".to_string());
                }
                Err(err) => {
                    self.append_log("warn", &format!("bark 通知发送失败：{err}"));
                    errors.push(format!("bark: {err}"));
                }
            }
        }
        if cfg.webhook_ready() {
            match service.send_webhook(&payload).await {
                Ok(()) => {
                    self.append_log("info", "已通过 webhook 发送系统通知");
                    ok_channels.push("webhook".to_string());
                }
                Err(err) => {
                    self.append_log("warn", &format!("webhook 通知发送失败：{err}"));
                    errors.push(format!("webhook: {err}"));
                }
            }
        }
        Ok(json!({
            "sent": !ok_channels.is_empty(),
            "channels": ok_channels,
            "errors": errors,
        }))
    }

    pub async fn http_request(&self, payload: Value) -> Result<Value, String> {
        let raw_url = payload["url"]
            .as_str()
            .ok_or_else(|| "请求缺少 url".to_string())?;
        let mut url = validate_allowed_url(raw_url, &self.domains)?;
        let mut method_str = payload["method"]
            .as_str()
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();
        if !matches!(
            method_str.as_str(),
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"
        ) {
            return Err(format!("不支持的 HTTP 方法：{method_str}"));
        }

        let mut req_headers = Vec::new();
        if let Some(obj) = payload.get("headers").and_then(Value::as_object) {
            for (k, v) in obj {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "host" | "connection" | "content-length" | "proxy-authorization"
                ) {
                    continue;
                }
                if let Some(val) = v.as_str() {
                    req_headers.push((k.clone(), val.to_string()));
                } else if !v.is_null() {
                    req_headers.push((k.clone(), v.to_string()));
                }
            }
        }

        let mut body_bytes: Option<Vec<u8>> = match payload.get("body") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_bytes().to_vec()),
            Some(other) => Some(other.to_string().into_bytes()),
        };

        let client = self.build_http_client()?;
        let per_req_timeout = Duration::from_millis(self.timeout_ms.clamp(1_000, 60_000));

        for hop in 0..=MAX_REDIRECTS {
            if self.is_aborted() {
                return Err("任务已停止".to_string());
            }
            // 代理场景下 DNS 由代理解析，无法在本地校验解析结果、也就无法防
            // rebinding，这是已知取舍；但目标 URL 的字面 IP / localhost 拒绝仍由
            // validate_allowed_url 的 is_blocked_host 生效，这里再校验一次保证
            // 每一跳重定向都被覆盖。
            if self.proxy_id.is_empty() {
                verify_public_dns(&url).await?;
            } else if let Some(host) = url.host_str() {
                if is_blocked_host(host) {
                    return Err(format!("禁止访问本机或内网地址：{host}"));
                }
            }
            let method = reqwest::Method::from_bytes(method_str.as_bytes())
                .map_err(|_| format!("无效 HTTP 方法：{method_str}"))?;
            let mut builder = client.request(method, url.clone()).timeout(per_req_timeout);
            for (k, v) in &req_headers {
                builder = builder.header(k.as_str(), v.as_str());
            }
            if !matches!(method_str.as_str(), "GET" | "HEAD") {
                if let Some(ref body) = body_bytes {
                    builder = builder.body(body.clone());
                }
            }

            let mut response = tokio::select! {
                res = builder.send() => res.map_err(|err| format!("网络请求失败：{err}"))?,
                _ = self.abort_notify.notified() => return Err("任务已停止".to_string()),
            };

            let status = response.status();
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                if let Some(loc) = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                {
                    if hop == MAX_REDIRECTS {
                        return Err("HTTP 重定向次数超过上限".to_string());
                    }
                    let next_url = url
                        .join(loc)
                        .map_err(|_| format!("重定向地址无效：{loc}"))?;
                    url = validate_allowed_url(next_url.as_str(), &self.domains)?;
                    if status.as_u16() == 303
                        || (matches!(status.as_u16(), 301 | 302) && method_str == "POST")
                    {
                        // RFC 7231：303 一律改 GET；301/302 对 POST 的实际行为
                        // 也是改写为 GET 并丢弃请求体（浏览器与主流客户端如此）。
                        method_str = "GET".to_string();
                        body_bytes = None;
                    }
                    continue;
                }
            }

            let mut headers_map = serde_json::Map::new();
            let mut set_cookies = Vec::new();
            for (name, value) in response.headers() {
                if let Ok(text) = value.to_str() {
                    let key = name.as_str().to_ascii_lowercase();
                    if key == "set-cookie" {
                        set_cookies.push(Value::String(text.to_string()));
                    }
                    if let Some(existing) = headers_map
                        .get(&key)
                        .and_then(Value::as_str)
                        .map(str::to_string)
                    {
                        let combined = format!("{existing}, {text}");
                        headers_map.insert(key, Value::String(combined));
                    } else {
                        headers_map.insert(key, Value::String(text.to_string()));
                    }
                }
            }

            let mut buf = Vec::new();
            while let Some(chunk) = tokio::select! {
                next = response.chunk() => next.map_err(|err| format!("读取响应体失败：{err}"))?,
                _ = self.abort_notify.notified() => return Err("任务已停止".to_string()),
            } {
                if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
                    return Err("HTTP 响应体超过 2 MB 上限".to_string());
                }
                buf.extend_from_slice(&chunk);
            }
            let body_text = String::from_utf8_lossy(&buf).into_owned();
            return Ok(json!({
                "ok": status.is_success(),
                "status": status.as_u16(),
                "statusText": status.canonical_reason().unwrap_or(""),
                "url": response.url().as_str(),
                "headers": headers_map,
                "setCookies": set_cookies,
                "body": body_text,
            }));
        }

        Err("未能完成 HTTP 请求".to_string())
    }

    fn build_http_client(&self) -> Result<reqwest::Client, String> {
        let mut builder = reqwest::Client::builder()
            .user_agent("AIGX-TaskPlugin/1.0")
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .no_proxy();
        if !self.proxy_id.is_empty() {
            let proxy_url = crate::proxy_pool::resolve_proxy(Some(self.proxy_id.as_str()), "")?
                .ok_or_else(|| "所选代理无法解析".to_string())?;
            let proxy = reqwest::Proxy::all(&proxy_url)
                .map_err(|error| format!("构造代理配置失败：{error}"))?;
            builder = builder.proxy(proxy);
        }
        builder
            .build()
            .map_err(|error| format!("初始化网络客户端失败：{error}"))
    }
}

/// 校验请求地址：仅 http/https、无内嵌凭据、命中域名白名单、禁内网/环回。
pub fn validate_allowed_url(raw: &str, domains: &[String]) -> Result<url::Url, String> {
    let url = url::Url::parse(raw.trim()).map_err(|_| format!("无效请求地址：{raw}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅允许 http / https 请求地址".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("请求地址不允许内嵌用户名或密码".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "请求地址缺少主机名".to_string())?
        .to_ascii_lowercase();
    if is_blocked_host(&host) {
        return Err(format!("禁止访问本机或内网地址：{host}"));
    }
    if domains.is_empty() {
        return Err("该插件未声明任何允许访问的域名白名单".to_string());
    }
    let matched = domains.iter().any(|pattern| {
        if pattern == "*" {
            true
        } else if let Some(suffix) = pattern.strip_prefix("*.") {
            host == suffix || host.ends_with(&format!(".{suffix}"))
        } else {
            host == *pattern
        }
    });
    if !matched {
        return Err(format!("域名「{host}」不在插件声明的白名单内"));
    }
    Ok(url)
}

fn is_blocked_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return is_private_ip(ip);
    }
    false
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_multicast()
        // 0.0.0.0/8：非零地址同样是「本网络」，常见于云厂商元数据/特殊路由
        || o[0] == 0
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        // 192.0.0.0/24（IETF 协议分配，含部分 NAT 穿透用途）
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        // 198.18.0.0/15（基准测试保留段，常被拿来做内网穿透）
        || (o[0] == 198 && matches!(o[1], 18 | 19))
        // 240.0.0.0/4（保留，含 255.255.255.255 广播）
        || o[0] >= 240
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_private_v4(v4);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg0 & 0xfe00) == 0xfc00
        || (seg0 & 0xffc0) == 0xfe80
}

/// 解析域名并拒绝解析到内网/环回的地址。
///
/// 注意：该校验存在 DNS rebinding TOCTOU——校验与连接是两次独立解析，攻击者
/// 可在两次解析之间把域名切到内网 IP。根治需把解析结果通过 reqwest 的
/// `resolve()` 钉死到连接阶段；本次不做，此处属已知限制而非疏忽。
///
/// 主机若是 IP 字面量则直接判定，不走 DNS（IPv6 字面量在 `host_str()` 里带
/// 方括号，如 `[::1]`，必须先剥掉，否则 `lookup_host` 解析必失败，会把合法
/// 公网 IPv6 全部误拦）。
async fn verify_public_dns(url: &url::Url) -> Result<(), String> {
    let Some(raw_host) = url.host_str() else {
        return Err("请求地址缺少主机名".to_string());
    };
    let host = raw_host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_private_ip(ip) {
            return Err(format!("禁止访问本机或内网地址：{raw_host}"));
        }
        return Ok(());
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|error| format!("域名解析失败（{host}）：{error}"))?;
    for addr in addrs {
        if is_private_ip(addr.ip()) {
            return Err(format!("域名「{host}」解析到内网或本机地址，已拦截"));
        }
    }
    Ok(())
}

/// 常用摘要/编解码辅助（md5 / sha1 / sha256 / hmacSha256 / base64 / randomHex）。
pub fn crypto_helper(op: &str, arg1: &str, arg2: &str) -> Result<String, String> {
    match op {
        "md5" => Ok(format!("{:x}", md5::compute(arg1.as_bytes()))),
        "sha1" => {
            let mut h = sha1::Sha1::new();
            h.update(arg1.as_bytes());
            Ok(hex_encode(&h.finalize()))
        }
        "sha256" => {
            let mut h = Sha256::new();
            h.update(arg1.as_bytes());
            Ok(hex_encode(&h.finalize()))
        }
        "hmacSha256" => {
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(arg1.as_bytes())
                .map_err(|_| "HMAC 密钥无效".to_string())?;
            mac.update(arg2.as_bytes());
            Ok(hex_encode(&mac.finalize().into_bytes()))
        }
        "base64Encode" => Ok(base64::engine::general_purpose::STANDARD.encode(arg1.as_bytes())),
        "base64Decode" => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(arg1.trim())
                .map_err(|_| "Base64 内容无效".to_string())?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
        "randomHex" => {
            let n = arg1.trim().parse::<usize>().unwrap_or(16).clamp(1, 64);
            let mut buf = vec![0u8; n];
            getrandom::getrandom(&mut buf).map_err(|_| "随机数生成失败".to_string())?;
            Ok(hex_encode(&buf))
        }
        _ => Err(format!("不支持的加密辅助操作：{op}")),
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_domain_whitelist() {
        let domains = vec!["api.example.com".to_string(), "*.trusted.test".to_string()];
        assert!(validate_allowed_url("https://api.example.com/x", &domains).is_ok());
        assert!(validate_allowed_url("https://sub.trusted.test/x", &domains).is_ok());
        assert!(validate_allowed_url("https://evil.test/x", &domains).is_err());
        assert!(validate_allowed_url("http://127.0.0.1/x", &domains).is_err());
        assert!(validate_allowed_url("http://localhost/x", &domains).is_err());
    }

    #[test]
    fn empty_whitelist_rejects_all() {
        assert!(validate_allowed_url("https://api.example.com/x", &[]).is_err());
    }

    #[test]
    fn crypto_helpers_roundtrip() {
        assert_eq!(
            crypto_helper("md5", "abc", "").unwrap(),
            "900150983cd24fb0d6963f7d28e17f72"
        );
        assert_eq!(
            crypto_helper("sha256", "abc", "").unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let enc = crypto_helper("base64Encode", "hello", "").unwrap();
        assert_eq!(crypto_helper("base64Decode", &enc, "").unwrap(), "hello");
        assert_eq!(crypto_helper("randomHex", "8", "").unwrap().len(), 16);
    }

    #[test]
    fn storage_limits_enforced() {
        let host = SandboxHost {
            plugin_id: "p".into(),
            plugin_name: "p".into(),
            domains: Vec::new(),
            declares_notify: false,
            notify_allowed: true,
            proxy_id: String::new(),
            timeout_ms: 1000,
            preview_mode: false,
            abort: Arc::new(AtomicBool::new(false)),
            abort_notify: Arc::new(Notify::new()),
            logs: Arc::new(Mutex::new(Vec::new())),
            logs_len: Arc::new(Mutex::new(0)),
            storage: Arc::new(Mutex::new(StorageState::default())),
            notify: None,
        };
        host.storage_set("k", "v").unwrap();
        assert_eq!(host.storage_get("k").unwrap().as_deref(), Some("v"));
        assert!(host.storage_set("", "v").is_err());
    }
}
