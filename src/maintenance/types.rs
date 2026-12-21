// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 维护执行记录的对外形状（轮次 / 明细 / 查询 / 安全文案）。
//!
//! 与上游 `core/maintenance/types.rs` 逐字段对齐（保留 `forced` / `invalid`
//! 两个重试筛选标记的线表形状，供前端既有渲染复用）。

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub provider: String,
    pub provider_label: String,
    pub account_id: Option<String>,
    pub account_name: Option<String>,
    pub status: String,
    pub message: Option<String>,
    pub count: Option<u64>,
    pub refreshed_at: Option<i64>,
    pub expires_before: Option<i64>,
    pub expires_after: Option<i64>,
    pub credential_changed: Option<bool>,
    pub duration_ms: Option<i64>,
    pub fixed: Option<bool>,
    pub retry_at: Option<i64>,
    #[serde(default)]
    pub forced: bool,
    /// AIGX 扩展：refresh_token 已失效（重试无意义，不进入重试选择）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub invalid: bool,
    /// 当前版本（软件版本检查 / 已装插件检查的明细行）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version: Option<String>,
    /// 上游最新版本（同上；无新版本时为 None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    /// 变化摘要（如「发现新版本 v1.2.3」「已是最新」「可更新 v2.0」）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_label: Option<String>,
    /// 预热分组（账号预热任务；AIGX 用 provider 维度承载，恒缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warmup_group: Option<String>,
    /// 预热模型（同上，恒缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warmup_model: Option<String>,
    /// 预热提示词（同上，恒缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warmup_prompt: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub task_id: String,
    pub source: String,
    pub retry_of: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub status: String,
    pub refreshed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub total: usize,
    pub error: Option<String>,
    pub metadata: Option<Item>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Detail {
    #[serde(flatten)]
    pub run: Run,
    pub results: Vec<Item>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Query {
    pub task_id: String,
    pub source: String,
    pub status: String,
    pub keyword: String,
    pub offset: usize,
    pub limit: usize,
}

/// 维护记录的 provider 展示名（AIGX 没有统一目录，用 provider 原值）。
pub fn provider_label(provider: &str) -> String {
    if provider.trim().is_empty() {
        "unknown".to_string()
    } else {
        provider.to_string()
    }
}

pub fn item(raw: &Value, index: usize) -> Item {
    let provider = text(raw, "provider").unwrap_or_default();
    let account_id = text(raw, "accountId").or_else(|| text(raw, "id"));
    let status = match raw.get("status").and_then(Value::as_str) {
        Some("refreshed") => "refreshed",
        Some("skipped") => "skipped",
        _ => "failed",
    };
    Item {
        id: index.to_string(),
        provider_label: text(raw, "providerLabel").unwrap_or_else(|| provider_label(&provider)),
        provider,
        account_id,
        account_name: text(raw, "accountName"),
        status: status.to_string(),
        message: text(raw, "message").map(|message| safe_message(&message)),
        count: raw.get("count").and_then(Value::as_u64),
        refreshed_at: millis(raw.get("refreshedAt")),
        expires_before: millis(raw.get("expiresBefore")),
        expires_after: millis(raw.get("expiresAfter")),
        credential_changed: raw.get("credentialChanged").and_then(Value::as_bool),
        duration_ms: raw.get("durationMs").and_then(Value::as_i64),
        fixed: raw.get("fixed").and_then(Value::as_bool),
        retry_at: millis(raw.get("retryAt")),
        forced: raw.get("forced").and_then(Value::as_bool).unwrap_or(false),
        invalid: raw.get("invalid").and_then(Value::as_bool).unwrap_or(false),
        current_version: text(raw, "currentVersion"),
        latest_version: text(raw, "latestVersion"),
        change_label: text(raw, "changeLabel"),
        warmup_group: text(raw, "warmupGroup"),
        warmup_model: text(raw, "warmupModel"),
        warmup_prompt: text(raw, "warmupPrompt"),
    }
}

pub fn summary(results: &[Item]) -> (usize, usize, usize) {
    let count = |status: &str| results.iter().filter(|item| item.status == status).count();
    (count("refreshed"), count("skipped"), count("failed"))
}

pub fn status(refreshed: usize, failed: usize, metadata: Option<&Item>) -> &'static str {
    if failed > 0 {
        if refreshed > 0 {
            "partial"
        } else {
            "failed"
        }
    } else if metadata.is_some_and(|item| item.status == "failed") {
        "partial"
    } else if refreshed > 0 || metadata.is_some_and(|item| item.status == "refreshed") {
        "completed"
    } else {
        "skipped"
    }
}

#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub fn report(detail: &Detail) -> Value {
    json!({
        "results": detail.results.iter().map(|item| json!({
            "id": item.account_id,
            "provider": item.provider,
            "providerLabel": item.provider_label,
            "accountId": item.account_id,
            "status": item.status,
            "message": item.message,
            "count": item.count,
            "refreshedAt": item.refreshed_at,
            "fixed": item.fixed,
            "retryAt": item.retry_at,
            "durationMs": item.duration_ms,
            "expiresBefore": item.expires_before,
            "expiresAfter": item.expires_after,
            "credentialChanged": item.credential_changed,
            "invalid": item.invalid,
            // 软件版本检查 / 插件检查的明细：版本与变化摘要（供前端弹窗/概览读）
            "currentVersion": item.current_version,
            "latestVersion": item.latest_version,
            "changeLabel": item.change_label,
        })).collect::<Vec<_>>(),
        "refreshed": detail.run.refreshed,
        "skipped": detail.run.skipped,
        "failed": detail.run.failed,
        "runId": detail.run.id,
    })
}

pub fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_string)
}

fn millis(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    let number = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()));
    if let Some(number) = number.filter(|number| number.is_finite() && *number > 0.0) {
        return Some(if number < 100_000_000_000.0 {
            number * 1000.0
        } else {
            number
        } as i64);
    }
    value
        .as_str()
        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
        .map(|time| time.timestamp_millis())
}

/// 从维护消息中抹掉可能的凭据残留（与上游模式表一致）。
pub fn safe_message(message: &str) -> String {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        [
            r"(?i)\bbearer\s+[^\s,;]+",
            r#"(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie)["'\s]*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n}]*)"#,
            r#"(?i)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|passport[_-]?token|token|api[_-]?key|password|client[_-]?secret|secret)["'\s]*[:=][\s"']*[^\s"',;&}]+"#,
            r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+",
            r"\bsk-[A-Za-z0-9_-]{12,}",
            r"[A-Za-z0-9_+/=-]{48,}",
        ]
        .into_iter()
        .filter_map(|pattern| Regex::new(pattern).ok())
        .collect()
    });
    let mut safe = message.chars().take(4000).collect::<String>();
    for pattern in patterns {
        safe = pattern.replace_all(&safe, "[已隐藏凭证]").into_owned();
    }
    safe
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_message_masks_credentials() {
        let text = safe_message(
            "refresh failed: Authorization: Bearer sk-abcdefghijklmnop and access_token=secret123 token eyJhbGciOi.eyJzdWIi.sig",
        );
        assert!(!text.contains("abcdefghijklmnop"));
        assert!(!text.contains("secret123"));
        assert!(text.contains("[已隐藏凭证]"));
    }

    #[test]
    fn status_and_summary() {
        let mut items = vec![
            Item {
                id: "0".into(),
                provider: "p".into(),
                provider_label: "P".into(),
                account_id: Some("a".into()),
                account_name: None,
                status: "refreshed".into(),
                message: None,
                count: None,
                refreshed_at: None,
                expires_before: None,
                expires_after: None,
                credential_changed: None,
                duration_ms: None,
                fixed: None,
                retry_at: None,
                forced: false,
                invalid: false,
                current_version: None,
                latest_version: None,
                change_label: None,
                warmup_group: None,
                warmup_model: None,
                warmup_prompt: None,
            },
            Item {
                id: "1".into(),
                status: "skipped".into(),
                ..Item {
                    id: "1".into(),
                    provider: "p".into(),
                    provider_label: "P".into(),
                    account_id: None,
                    account_name: None,
                    status: String::new(),
                    message: None,
                    count: None,
                    refreshed_at: None,
                    expires_before: None,
                    expires_after: None,
                    credential_changed: None,
                    duration_ms: None,
                    fixed: None,
                    retry_at: None,
                    forced: false,
                    invalid: false,
                    current_version: None,
                    latest_version: None,
                    change_label: None,
                    warmup_group: None,
                    warmup_model: None,
                    warmup_prompt: None,
                }
            },
        ];
        assert_eq!(summary(&items), (1, 1, 0));
        assert_eq!(status(1, 0, None), "completed");
        assert_eq!(status(1, 1, None), "partial");
        assert_eq!(status(0, 1, None), "failed");
        assert_eq!(status(0, 0, None), "skipped");
        items.push(Item {
            id: "2".into(),
            status: "failed".into(),
            ..items[0].clone()
        });
        assert_eq!(summary(&items), (1, 1, 1));
        assert_eq!(status(0, 1, Some(&items[2])), "failed");
    }

    #[test]
    fn report_includes_version_fields() {
        let raw = json!({
            "provider": "update",
            "status": "refreshed",
            "currentVersion": "1.0.80",
            "latestVersion": "1.0.81",
            "changeLabel": "发现 v1.0.81"
        });
        let parsed = item(&raw, 0);
        let detail = Detail {
            run: Run {
                id: "r1".into(),
                task_id: "updateCheck".into(),
                source: "manual".into(),
                retry_of: None,
                started_at: 0,
                finished_at: Some(1),
                duration_ms: Some(1),
                status: "completed".into(),
                refreshed: 1,
                skipped: 0,
                failed: 0,
                total: 1,
                error: None,
                metadata: None,
            },
            results: vec![parsed],
        };
        let value = report(&detail);
        assert_eq!(value["results"][0]["currentVersion"], "1.0.80");
        assert_eq!(value["results"][0]["latestVersion"], "1.0.81");
        assert_eq!(value["results"][0]["changeLabel"], "发现 v1.0.81");
    }

    #[test]
    fn item_maps_statuses_and_counts_invalid() {
        let raw = json!({
            "provider": "workbuddy",
            "accountId": "acc-1",
            "accountName": "Acc",
            "status": "failed",
            "message": "boom",
            "invalid": true,
            "forced": true,
            "expiresBefore": 1700000000
        });
        let parsed = item(&raw, 3);
        assert_eq!(parsed.id, "3");
        assert_eq!(parsed.status, "failed");
        assert!(parsed.invalid);
        assert!(parsed.forced);
        // 秒级时间戳自动升为毫秒
        assert_eq!(parsed.expires_before, Some(1_700_000_000_000));
    }

    #[test]
    fn item_maps_version_fields() {
        let raw = json!({
            "provider": "update",
            "status": "refreshed",
            "currentVersion": "1.0.80",
            "latestVersion": "1.0.81",
            "changeLabel": "发现新版本",
        });
        let parsed = item(&raw, 0);
        assert_eq!(parsed.current_version.as_deref(), Some("1.0.80"));
        assert_eq!(parsed.latest_version.as_deref(), Some("1.0.81"));
        assert_eq!(parsed.change_label.as_deref(), Some("发现新版本"));
        // 缺省字段不进序列化（skip_serializing_if）
        let empty = item(&json!({ "provider": "p", "status": "skipped" }), 0);
        let encoded = serde_json::to_value(&empty).unwrap();
        assert!(encoded.get("currentVersion").is_none());
        assert!(encoded.get("latestVersion").is_none());
    }

    /// 前端 `getMaintenanceOverview` 发 camelCase `taskId` + 中文/`+`/空格关键词；
    /// 容器级 `#[serde(default, rename_all = "camelCase")]` 缺省时各字段回落默认值。
    #[test]
    fn query_uri_decodes_frontend_camel_case_and_defaults() {
        let uri: axum::http::Uri = "/api/maintenance?taskId=modelRefresh&source=manual&status=success&keyword=%E8%B4%A6%E5%8F%B7+%2B+%E7%A9%BA%E6%A0%BC&offset=0&limit=10"
            .parse()
            .unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<Query>::try_from_uri(&uri).unwrap();
        assert_eq!(query.task_id, "modelRefresh");
        assert_eq!(query.source, "manual");
        assert_eq!(query.status, "success");
        assert_eq!(query.keyword, "账号 + 空格");
        assert_eq!(query.offset, 0);
        assert_eq!(query.limit, 10);

        let bare: axum::http::Uri = "/api/maintenance".parse().unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<Query>::try_from_uri(&bare).unwrap();
        assert_eq!(query.task_id, "");
        assert_eq!(query.source, "");
        assert_eq!(query.status, "");
        assert_eq!(query.keyword, "");
        assert_eq!(query.offset, 0);
        assert_eq!(query.limit, 0);
    }
}
