//! 登录态供应商的**私有协议** Bridge 目录。
//!
//! `registry::SessionMeta` 里 `openai_compatible = false` 的那些上游，
//! 请求体与响应帧都不是 OpenAI 方言，不能用 `OpenAiCompatibleBridge`
//! 转发；每种协议族在这里各占一个模块，实现统一的 [`Bridge`] trait。
//!
//! 已接入：OrcaTerm。其余家按同一形态逐步补齐（每家的协议细节抄自
//! Agent2API 对应 provider 的 adapter）。

use std::sync::Arc;

use crate::bridge::Bridge;

pub mod accio;
pub mod antigravity;
pub mod antigravity_signature_cache;
pub mod catpaw;
/// 智谱清言网页版私有 SSE → 增量语义的状态机（移植自上游 `chatglm_stream.rs`）。
/// 当前**未接入转发链路**（请求侧端点在闭源插件仓），见模块头「接线状态」。
pub mod chatglm_stream;
pub mod codearts;
pub mod commandcode;
pub mod deepseek_pow;
pub mod deepseek_web;
pub mod kuku;
pub mod monkeycode;
pub mod orcaterm;
pub mod qoder;
pub mod qoder_cosy;
pub mod trae;

/// 按 provider kind 构造私有协议 Bridge；不支持的 kind 返回 None。
///
/// `headers` 是 provider 默认头 + 账号级额外头的合并结果（`{credential}`
/// 已替换）；需要私有身份的供应商（如 Trae 的 `X-Uid`）靠它拿值。
pub fn build(
    kind: &str,
    base: &str,
    credential: &str,
    headers: Vec<(String, String)>,
    client: reqwest::Client,
) -> Option<Arc<dyn Bridge>> {
    match kind {
        "orcaterm" => Some(Arc::new(orcaterm::OrcaTermBridge::new(
            base, credential, client,
        ))),
        "antigravity" => Some(Arc::new(antigravity::AntigravityBridge::with_headers(
            base, credential, headers, client,
        ))),
        // 拆家的地区变体复用同一套私有协议 Bridge（协议相同，只是站点不同）
        "accio" | "accio-cn" => Some(Arc::new(accio::AccioBridge::new(base, credential, client))),
        "commandcode" => Some(Arc::new(commandcode::CommandCodeBridge::new(
            base, credential, client,
        ))),
        "kuku" => Some(Arc::new(kuku::KukuBridge::new(base, credential, client))),
        "qoder" | "qoder-intl" => Some(Arc::new(qoder::QoderBridge::new(base, credential, client))),
        "codearts" => Some(Arc::new(codearts::CodeArtsBridge::new(
            base, credential, client,
        ))),
        "catpaw" => Some(Arc::new(catpaw::CatPawBridge::new(
            base, credential, client,
        ))),
        "monkeycode" | "monkeycode-intl" => Some(Arc::new(monkeycode::MonkeyCodeBridge::new(
            base, credential, client,
        ))),
        "trae" => Some(Arc::new(trae::TraeBridge::new(
            base, credential, headers, client,
        ))),
        "deepseek-web" => Some(Arc::new(deepseek_web::DeepSeekWebBridge::new(
            base, credential, headers, client,
        ))),
        _ => None,
    }
}

/// 去掉用户从抓包整段复制时带的前缀（大小写不敏感），并去掉首尾空白。
///
/// 例如 `Authorization: Bearer eyJ…` / `x-passport-token=…` / `Cookie: a=b`。
pub fn normalize_credential<'a>(raw: &'a str, prefixes: &[&str]) -> &'a str {
    let mut value = raw.trim();
    loop {
        let mut matched = false;
        for prefix in prefixes {
            // `value[..prefix.len()]` 在 value 切点多字节时会 panic：用 `get`，
            // 取不到（长度不足或切在多字节中间）即视为不匹配。
            let Some(head) = value.get(..prefix.len()) else {
                continue;
            };
            if head.eq_ignore_ascii_case(prefix) {
                let Some(rest) = value.get(prefix.len()..) else {
                    continue;
                };
                value = rest.trim_start();
                matched = true;
                break;
            }
        }
        if !matched {
            return value;
        }
    }
}

/// 是否为已实现的私有协议供应商。
pub fn supports(kind: &str) -> bool {
    matches!(
        kind,
        "orcaterm"
            | "antigravity"
            | "accio"
            | "accio-cn"
            | "commandcode"
            | "kuku"
            | "trae"
            | "qoder"
            | "qoder-intl"
            | "codearts"
            | "catpaw"
            | "monkeycode"
            | "monkeycode-intl"
            | "deepseek-web"
    )
}

#[cfg(test)]
mod tests {
    use super::normalize_credential;

    /// 含多字节字符的凭证不得 panic（按字节切片会切在多字节中间）。
    #[test]
    fn normalize_credential_handles_multibyte_without_panic() {
        // 前缀长度落在「中文」中间字节 → 旧实现 `value[..prefix.len()]` panic
        let prefixes = ["Authorization: Bearer ", "Bearer "];
        for raw in [
            "中文字符",
            "Bearer 令牌值",
            "Authorization: Bearer 中文令牌",
            "😀😀😀",
        ] {
            let _ = normalize_credential(raw, &prefixes); // 不 panic 即通过
        }
    }

    /// 合法 ASCII 前缀仍被剥离，语义不变。
    #[test]
    fn normalize_credential_strips_known_prefixes() {
        let prefixes = ["Authorization: Bearer ", "Bearer ", "x-passport-token="];
        assert_eq!(
            normalize_credential("Authorization: Bearer abc123", &prefixes),
            "abc123"
        );
        assert_eq!(normalize_credential("Bearer abc123", &prefixes), "abc123");
        assert_eq!(
            normalize_credential("x-passport-token= tok", &prefixes),
            "tok"
        );
        // 无前缀原样返回（trim 后）
        assert_eq!(
            normalize_credential("  plain-value  ", &prefixes),
            "plain-value"
        );
        // 多字节值在前缀之后正常剥离
        assert_eq!(normalize_credential("Bearer 令牌值", &prefixes), "令牌值");
    }
}
