//! 第三方登录（Google / GitHub / LinuxDO）模块。
//!
//! 各 provider 的差异（token 端点形态、userinfo 字段）在各自子模块里；
//! 这里放三家共用的两件事：
//! - **授权 URL 的查询参数编码**（逐参数严格百分号编码，见 [`build_query`]）；
//! - **登录 state 的值类型**（provider + 签发时间戳，见 [`OAuthLoginState`]）。

pub mod github;
pub mod google;
pub mod linuxdo;

/// 登录 state 的有效期（秒），与 `oauth_state_cache` 的 AsyncCache TTL 一致。
///
/// AsyncCache 的 TTL 是懒惰过期（`get`/`take` 命中过期项即删除），这里的
/// 时间戳校验是第二道闸：即使将来 TTL 配置被调大，回调侧仍按 10 分钟拒绝。
pub const OAUTH_STATE_TTL_SECS: i64 = 600;

/// 严格百分号编码一个查询参数值（RFC 3986 unreserved 原样，其余 UTF-8 字节 %XX）。
///
/// 与 `url::form_urlencoded` 的差别：空格编码为 `%20` 而不是 `+`。授权平台
/// 对 query 的两种写法都接受，但 `redirect_uri` 这类值在平台侧是逐字符比对，
/// 输出稳定可读的 `%20` 更便于排查（审计里期望的也正是这种形态）。
///
/// 编码前 `trim()`：手写 config.toml 常带首尾空白，空白与 `&`/`#` 不编码会
/// 拆坏 query；含 `\r\n` 时还会让 `Redirect::to` 因非法 HeaderValue panic。
pub(crate) fn encode_query_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.trim().bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 用 [`encode_query_value`] 把 `(key, value)` 列表拼成 query string（顺序稳定）。
pub(crate) fn build_query(params: &[(&str, &str)]) -> String {
    params
        .iter()
        .map(|(key, value)| format!("{key}={}", encode_query_value(value)))
        .collect::<Vec<_>>()
        .join("&")
}

/// 登录流 state 的值：签发它的 provider + 签发时间戳（epoch 秒）。
///
/// 三家共用一个 state 缓存，回调侧必须校验 `provider` 一致，否则一个
/// Google 登录 state 可以被 GitHub 回调复用（审计 P2-1）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthLoginState {
    pub provider: String,
    pub issued_at: i64,
}

impl OAuthLoginState {
    /// 为当前时刻签发一个 state 值。
    pub fn new(provider: &str) -> Self {
        Self {
            provider: provider.to_string(),
            issued_at: chrono::Utc::now().timestamp(),
        }
    }

    /// 回调校验：provider 必须一致，且签发时间不超过 [`OAUTH_STATE_TTL_SECS`]。
    ///
    /// `age` 为负只可能来自系统时钟回拨；这种 state 仍视为「刚签发」，
    /// 不放宽也不收紧（真正的防重放由 AsyncCache 的一次性 `take` 承担）。
    pub fn validate(&self, provider: &str, now: i64) -> bool {
        self.provider == provider && now.saturating_sub(self.issued_at) <= OAUTH_STATE_TTL_SECS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 空格 / `&` / `?` / `#` 必须被编码，否则 query 会被拆坏。
    #[test]
    fn query_values_are_percent_encoded() {
        assert_eq!(
            encode_query_value("openid email profile"),
            "openid%20email%20profile"
        );
        assert_eq!(
            encode_query_value("https://api.example.com/cb?a=1&b=2"),
            "https%3A%2F%2Fapi.example.com%2Fcb%3Fa%3D1%26b%3D2"
        );
        assert_eq!(encode_query_value("a#b"), "a%23b");
        // 首尾空白（含 CRLF）在编码前 trim 掉；值内部的控制字符必须编码
        // （否则 Redirect::to 会因非法 HeaderValue panic）
        assert_eq!(encode_query_value("  x\r\n "), "x");
        assert_eq!(encode_query_value("a\r\nb"), "a%0D%0Ab");
        // unreserved 字符原样保留
        assert_eq!(encode_query_value("A-z_0.9~"), "A-z_0.9~");
    }

    #[test]
    fn build_query_keeps_order_and_encodes_values() {
        assert_eq!(
            build_query(&[("scope", "a b"), ("state", "s/t")]),
            "scope=a%20b&state=s%2Ft"
        );
    }

    #[test]
    fn login_state_accepts_fresh_same_provider() {
        let st = OAuthLoginState {
            provider: "google".to_string(),
            issued_at: 1_000,
        };
        assert!(st.validate("google", 1_000));
        assert!(st.validate("google", 1_000 + OAUTH_STATE_TTL_SECS));
    }

    #[test]
    fn login_state_rejects_other_provider() {
        let st = OAuthLoginState {
            provider: "google".to_string(),
            issued_at: 1_000,
        };
        assert!(
            !st.validate("github", 1_001),
            "Google state 不能被 GitHub 回调复用"
        );
    }

    #[test]
    fn login_state_rejects_expired_timestamp() {
        let st = OAuthLoginState {
            provider: "linuxdo".to_string(),
            issued_at: 1_000,
        };
        assert!(!st.validate("linuxdo", 1_000 + OAUTH_STATE_TTL_SECS + 1));
    }

    /// 时钟回拨（now < issued_at）不把刚签发的 state 误杀。
    #[test]
    fn login_state_tolerates_clock_skew() {
        let st = OAuthLoginState {
            provider: "github".to_string(),
            issued_at: 1_000,
        };
        assert!(st.validate("github", 995));
    }
}
