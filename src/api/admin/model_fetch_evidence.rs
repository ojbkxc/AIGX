//! 拉取模型失败时的上游原始响应证据（对齐 Agent2API v3.7.6 `custom_providers.rs`）。
//!
//! 人读摘要与机器可解析的原始响应分离：在错误文案末尾拼接
//! `\n\n[AGENT2API_MODEL_UPSTREAM_RESPONSE_V1]:` + JSON
//! `{status, contentType, body, bodyBytes, truncated, complete}`。
//! 拼接前对 `api_key` 与敏感请求头值在摘要和正文中统一脱敏，并把正文上限压到 16 KiB
//! 且按 UTF-8 字符边界回退（绝不劈开多字节字符）。

use serde_json::{json, Value};

pub const MODEL_UPSTREAM_RESPONSE_MARKER: &str = "\n\n[AGENT2API_MODEL_UPSTREAM_RESPONSE_V1]:";
pub const MAX_MODEL_UPSTREAM_RESPONSE_BYTES: usize = 16 * 1024;

const REDACTED: &str = "[已脱敏]";

fn is_sensitive_header_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "auth",
        "token",
        "key",
        "secret",
        "pass",
        "cookie",
        "credential",
    ]
    .iter()
    .any(|part| lower.contains(part))
}

/// 收集需要脱敏的非空凭证值：`api_key` + 名称敏感的自定义请求头值。
pub fn collect_model_fetch_secrets(
    api_key: &str,
    headers: &std::collections::BTreeMap<String, String>,
) -> Vec<String> {
    let mut secrets: Vec<String> = Vec::new();
    let key = api_key.trim();
    if !key.is_empty() {
        secrets.push(key.to_string());
    }
    for (name, value) in headers {
        let value = value.trim();
        if is_sensitive_header_name(name)
            && !value.is_empty()
            && !secrets.iter().any(|s| s == value)
        {
            secrets.push(value.to_string());
        }
    }
    // 先替换长凭证，避免短串子串先替换破坏长串脱敏。
    secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    secrets
}

fn truncate_utf8_boundary(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

pub fn with_model_upstream_response(
    message: &str,
    body: &str,
    status: u16,
    content_type: &str,
    secrets: &[String],
    response_truncated: bool,
    response_complete: bool,
) -> String {
    let mut safe_message = message.to_string();
    let mut safe_body = body.to_string();
    for secret in secrets {
        let secret = secret.trim();
        if secret.len() >= 3 {
            safe_message = safe_message.replace(secret, REDACTED);
            safe_body = safe_body.replace(secret, REDACTED);
        }
    }
    let body_bytes = safe_body.len();
    let truncated = response_truncated || body_bytes > MAX_MODEL_UPSTREAM_RESPONSE_BYTES;
    if truncated {
        safe_body =
            truncate_utf8_boundary(&safe_body, MAX_MODEL_UPSTREAM_RESPONSE_BYTES).to_string();
    }
    let evidence = json!({
        "status": status,
        "contentType": content_type,
        "body": safe_body,
        "bodyBytes": body_bytes,
        "truncated": truncated,
        "complete": response_complete,
    });
    format!("{safe_message}{MODEL_UPSTREAM_RESPONSE_MARKER}{evidence}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn split_evidence(message: &str) -> (&str, Value) {
        let (summary, encoded) = message.split_once(MODEL_UPSTREAM_RESPONSE_MARKER).unwrap();
        (summary, serde_json::from_str(encoded).unwrap())
    }

    #[test]
    fn keeps_response_separate_and_redacts_credentials() {
        let mut headers = BTreeMap::new();
        headers.insert("x-api-key".to_string(), "header_secret_123".to_string());
        headers.insert("x-request-id".to_string(), "not-secret-id".to_string());
        let secrets = collect_model_fetch_secrets("key_test_123", &headers);
        assert_eq!(secrets.len(), 2, "non-sensitive headers are not redacted");
        let body = "{\"message\":\"key_test_123 header_secret_123\"}";
        let message = with_model_upstream_response(
            "upstream request failed; key_test_123",
            body,
            401,
            "application/json",
            &secrets,
            false,
            true,
        );
        let (summary, value) = split_evidence(&message);
        assert!(summary.starts_with("upstream request failed; "));
        assert!(!summary.contains("key_test_123"));
        assert!(summary.contains(REDACTED));
        assert_eq!(value["status"], 401);
        assert_eq!(value["contentType"], "application/json");
        assert_eq!(value["bodyBytes"], body.len());
        assert_eq!(value["truncated"], false);
        assert_eq!(value["complete"], true);
        let shown = value["body"].as_str().unwrap();
        assert!(shown.contains(REDACTED));
        assert!(!shown.contains("key_test_123"));
        assert!(!shown.contains("header_secret_123"));
    }

    #[test]
    fn caps_large_response_without_splitting_utf8_and_keeps_complete_flag() {
        let body = "模型接口错误。".repeat(MAX_MODEL_UPSTREAM_RESPONSE_BYTES);
        let message = with_model_upstream_response(
            "upstream failed",
            &body,
            502,
            "text/html",
            &[],
            false,
            false,
        );
        let (_, value) = split_evidence(&message);
        let shown = value["body"].as_str().unwrap();
        assert!(shown.len() <= MAX_MODEL_UPSTREAM_RESPONSE_BYTES);
        assert!(body.starts_with(shown));
        assert_eq!(value["truncated"], true);
        assert_eq!(value["complete"], false);
        assert_eq!(value["bodyBytes"], body.len());
    }

    #[test]
    fn short_secrets_are_not_over_redacted() {
        let message = with_model_upstream_response(
            "HTTP 500",
            "ok body",
            500,
            "text/plain",
            &["ab".to_string(), "".to_string()],
            false,
            true,
        );
        let (_, value) = split_evidence(&message);
        assert_eq!(value["body"], "ok body");
    }
}
