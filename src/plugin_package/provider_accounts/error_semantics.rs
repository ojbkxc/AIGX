//! 统一的账号 / 凭证 / 用量错误语义层（对照 A2A v3.7.6 `core/account_error_semantics.rs`）。
//!
//! 语义判定优先级与 A2A 一致：
//!   1. 错误对象显式携带的 `account_semantic`（插件错误对象字段）；
//!   2. 无提供商前缀的通用标准错误码；
//!   3. 插件在 `provider.info` / `init` 握手项中申报的 `error_semantics`（持久化在本地 KV，
//!      已知 `provider` 时仅查对应申报，不跨无关插件猜码）；
//!   4. A2A 集中收口的历史旧插件私有码兜底表。
//!
//! 安全边界：回写到账号的 `needs_relogin_reason` 只使用固定中文文案（不含上游自由文本，
//! 防止上游在错误消息中回显 token 片段时落库泄露）。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::storage::FileStore;

/// 单次声明最多语义条目数（与 A2A `error_rules.rs` 一致）。
const MAX_SEMANTICS_PER_PROVIDER: usize = 32;
/// 单条语义最多错误码数（与 A2A 一致）。
const MAX_SEMANTIC_CODES_PER_ENTRY: usize = 64;
/// 单个错误码最大长度（与 A2A 一致）。
const MAX_SEMANTIC_CODE_LEN: usize = 128;
/// 持久化声明表的插件/provider 条数上限（防 KV 无限膨胀）。
const MAX_DECLARED_TABLE_ENTRIES: usize = 256;
/// 固定 `needs_relogin` 原因最大字符数。
pub(crate) const MAX_RELOGIN_REASON_CHARS: usize = 200;
/// WB 12153 非吊销型（超时/抖动）连续出现多少次才标 `needs_relogin`。
/// 参考 A2A `store_admin.rs:134-141`：一次 12153 可能是网络抖动/竞态，不能一次判死。
pub(crate) const WB_12153_RELOGIN_THRESHOLD: u32 = 3;

const ERROR_SEMANTICS_KEY: &str = "plugin_provider_error_semantics:v1";

/// 插件可声明的封闭错误语义枚举（7 个值，严格 snake_case）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AccountErrorSemantic {
    ReloginRequired,
    RefreshUnconfirmed,
    VerificationRequired,
    ServiceRestricted,
    AccountIneligible,
    QuotaExhausted,
    NoUsageRetry,
}

impl AccountErrorSemantic {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "relogin_required" => Some(Self::ReloginRequired),
            "refresh_unconfirmed" => Some(Self::RefreshUnconfirmed),
            "verification_required" => Some(Self::VerificationRequired),
            "service_restricted" => Some(Self::ServiceRestricted),
            "account_ineligible" => Some(Self::AccountIneligible),
            "quota_exhausted" => Some(Self::QuotaExhausted),
            "no_usage_retry" => Some(Self::NoUsageRetry),
            _ => None,
        }
    }

    pub(crate) fn implies_relogin(self) -> bool {
        matches!(self, Self::ReloginRequired | Self::RefreshUnconfirmed)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct DeclaredErrorSemantics {
    pub(crate) semantic: AccountErrorSemantic,
    pub(crate) codes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSemantic {
    semantic: String,
    #[serde(default)]
    codes: Vec<String>,
}

fn clean_code(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SEMANTIC_CODE_LEN
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// 严格解析单个 `provider.info` 对象里的 `error_semantics`（或 camelCase `errorSemantics`）。
/// 返回的数组可能为空（例如字段显式为 `[]`）；字段不存在或不是数组时返回 `None`。
pub(crate) fn parse_declared_error_semantics(
    descriptor: &Value,
) -> Option<Vec<DeclaredErrorSemantics>> {
    let items = descriptor
        .get("error_semantics")
        .or_else(|| descriptor.get("errorSemantics"))?
        .as_array()?;
    let mut out = Vec::new();
    for raw in items.iter().take(MAX_SEMANTICS_PER_PROVIDER) {
        let Ok(entry) = serde_json::from_value::<RawSemantic>(raw.clone()) else {
            continue;
        };
        let Some(semantic) = AccountErrorSemantic::parse(&entry.semantic) else {
            continue;
        };
        let mut codes: Vec<String> = Vec::new();
        for raw_code in entry.codes.iter().take(MAX_SEMANTIC_CODES_PER_ENTRY * 2) {
            if codes.len() >= MAX_SEMANTIC_CODES_PER_ENTRY {
                break;
            }
            if let Some(code) = clean_code(raw_code) {
                if !codes.contains(&code) {
                    codes.push(code);
                }
            }
        }
        if codes.is_empty() {
            continue;
        }
        out.push(DeclaredErrorSemantics { semantic, codes });
    }
    Some(out)
}

fn standard_semantic_for_code(code: &str) -> Option<AccountErrorSemantic> {
    match code {
        "refresh_unconfirmed" => Some(AccountErrorSemantic::RefreshUnconfirmed),
        "relogin_required" | "refresh_token_expired" => Some(AccountErrorSemantic::ReloginRequired),
        "verification_required" | "usage_verification_required" => {
            Some(AccountErrorSemantic::VerificationRequired)
        }
        "service_restricted" => Some(AccountErrorSemantic::ServiceRestricted),
        "account_ineligible" => Some(AccountErrorSemantic::AccountIneligible),
        "quota_exhausted" => Some(AccountErrorSemantic::QuotaExhausted),
        "no_usage_retry"
        | "usage_not_configured"
        | "usage_unavailable"
        | "account_origin_authorization_required"
        | "account_origin_proxy_unsupported"
        | "account_proxy_unavailable"
        | "credential_refresh_unavailable"
        | "plugin_busy" => Some(AccountErrorSemantic::NoUsageRetry),
        _ => None,
    }
}

fn legacy_semantic_for_code(code: &str) -> Option<AccountErrorSemantic> {
    match code {
        "accio_refresh_unconfirmed"
        | "refresh_outcome_uncertain"
        | "refresh_result_unconfirmed"
        | "qoder_refresh_unconfirmed"
        | "raccoon_refresh_unconfirmed" => Some(AccountErrorSemantic::RefreshUnconfirmed),
        "antigravity_verification_required" | "antigravity_account_action" => {
            Some(AccountErrorSemantic::VerificationRequired)
        }
        "antigravity_service_restricted" => Some(AccountErrorSemantic::ServiceRestricted),
        "antigravity_eligibility" => Some(AccountErrorSemantic::AccountIneligible),
        "antigravity_credentials"
        | "antigravity_scope_relogin"
        | "codex_relogin_required"
        | "raccoon_relogin"
        | "raccoon_iam_relogin"
        | "qoder_auth_expired"
        | "qwenwork_auth_expired"
        | "atomcode_refresh_expired"
        | "trae_session_expired"
        | "trae_device_rejected"
        | "cline_desktop_relogin_required"
        | "codearts_refresh_token_missing"
        | "quwork_model_expired"
        | "kiro_auth"
        | "accio_auth" => Some(AccountErrorSemantic::ReloginRequired),
        _ if code.starts_with("cline_refresh_") => Some(AccountErrorSemantic::NoUsageRetry),
        _ => None,
    }
}

/// 按「通用标准码 → 插件申报 → 历史旧插件兜底表」解析错误码语义。
pub(crate) fn semantic_for_code(
    declared: Option<&[DeclaredErrorSemantics]>,
    code: &str,
) -> Option<AccountErrorSemantic> {
    let code = code.trim();
    if code.is_empty() {
        return None;
    }
    if let Some(semantic) = standard_semantic_for_code(code) {
        return Some(semantic);
    }
    if let Some(rules) = declared {
        for entry in rules {
            if entry.codes.iter().any(|candidate| candidate == code) {
                return Some(entry.semantic);
            }
        }
    }
    legacy_semantic_for_code(code)
}

pub(crate) fn is_refresh_unconfirmed_code(code: &str) -> bool {
    semantic_for_code(None, code) == Some(AccountErrorSemantic::RefreshUnconfirmed)
}

/// `credential.rs` 报告行是否应标 `invalid`（需停止自动重试、引导重新登录）。
pub(crate) fn is_invalid_refresh_code(
    declared: Option<&[DeclaredErrorSemantics]>,
    code: &str,
) -> bool {
    semantic_for_code(declared, code).is_some_and(AccountErrorSemantic::implies_relogin)
        || code == "invalid_credentials"
}

fn load_table(store: &FileStore) -> BTreeMap<String, Vec<DeclaredErrorSemantics>> {
    store
        .get::<BTreeMap<String, Vec<DeclaredErrorSemantics>>>(ERROR_SEMANTICS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn candidate_keys(candidates: &[&str]) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    for raw in candidates {
        let id = raw.trim();
        if id.is_empty() {
            continue;
        }
        let mut push_key = |key: &str| {
            if key.len() <= 128
                && !key.chars().any(char::is_control)
                && !keys.iter().any(|k| k == key)
            {
                keys.push(key.to_string());
            }
        };
        push_key(id);
        if let Some(short) = id.strip_prefix("agent2api-wasm-") {
            push_key(short);
        } else {
            push_key(&format!("agent2api-wasm-{id}"));
        }
    }
    keys
}

/// 从本地 KV 读取已知插件/provider 申报的 `error_semantics`（按候选键顺序合并，不跨无关插件）。
pub(crate) fn load_declared_for(
    store: &FileStore,
    candidates: &[&str],
) -> Vec<DeclaredErrorSemantics> {
    let table = load_table(store);
    let mut out: Vec<DeclaredErrorSemantics> = Vec::new();
    for key in candidate_keys(candidates) {
        if let Some(rules) = table.get(&key) {
            for rule in rules {
                if !out.contains(rule) {
                    out.push(rule.clone());
                }
            }
        }
    }
    out
}

/// 真实读取并持久化一份 `provider.info`（或 `init` 列表项）的 `error_semantics` 申报。
/// `id` 必须是描述对象里的合法非空字符串；字段缺失或非数组时拒绝写入，不静默清空旧规则。
pub(crate) fn save_declaration(store: &FileStore, descriptor: &Value) -> anyhow::Result<usize> {
    anyhow::ensure!(
        descriptor.is_object(),
        "provider.info descriptor must be a JSON object"
    );
    let id = descriptor
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty() && id.len() <= 128 && !id.chars().any(char::is_control))
        .map(str::to_string)
        .ok_or_else(|| anyhow::anyhow!("provider.info descriptor has invalid id"))?;
    let rules = parse_declared_error_semantics(descriptor)
        .ok_or_else(|| anyhow::anyhow!("provider.info descriptor lacks error_semantics array"))?;
    let count = rules.len();
    store.mutate_with_writes::<BTreeMap<String, Vec<DeclaredErrorSemantics>>, _>(
        ERROR_SEMANTICS_KEY,
        move |prior| {
            let mut table = prior.unwrap_or_default();
            if rules.is_empty() {
                table.remove(&id);
            } else {
                anyhow::ensure!(
                    table.contains_key(&id) || table.len() < MAX_DECLARED_TABLE_ENTRIES,
                    "error semantics table capacity exceeded"
                );
                table.insert(id, rules);
            }
            Ok((table, Vec::new()))
        },
    )?;
    Ok(count)
}

/// 显式 `account_semantic` 提取（支持 snake_case 与 camelCase 字段名，严格白名单）。
pub(crate) fn explicit_semantic_from(diagnostic: Option<&Value>) -> Option<AccountErrorSemantic> {
    let value = diagnostic?;
    value
        .get("account_semantic")
        .or_else(|| value.get("accountSemantic"))
        .and_then(Value::as_str)
        .and_then(AccountErrorSemantic::parse)
}

pub(crate) struct RefreshFailureAssessment {
    pub(crate) relogin_required: bool,
    pub(crate) wb_12153_transient: bool,
    pub(crate) reason: String,
}

pub(crate) struct RefreshFailureInput<'a> {
    pub(crate) provider_code: &'a str,
    pub(crate) safe_driver_code: Option<&'a str>,
    pub(crate) status: Option<u16>,
    pub(crate) upstream_code: Option<i64>,
    pub(crate) message: Option<&'a str>,
    pub(crate) explicit_semantic: Option<AccountErrorSemantic>,
    pub(crate) declared: Option<&'a [DeclaredErrorSemantics]>,
}

/// 从 driver `diagnostic` JSON（若有）提取 status / upstream_code / message。
pub(crate) fn diagnostic_fields(
    diagnostic: Option<&Value>,
) -> (Option<u16>, Option<i64>, Option<String>) {
    let Some(value) = diagnostic else {
        return (None, None, None);
    };
    let status = value
        .get("status")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .filter(|s| (400..600).contains(s));
    let upstream_code = value
        .get("upstream_code")
        .or_else(|| value.get("upstreamCode"))
        .and_then(Value::as_i64);
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string);
    (status, upstream_code, message)
}

pub(crate) fn assess_refresh_failure(input: &RefreshFailureInput<'_>) -> RefreshFailureAssessment {
    let semantic = input.explicit_semantic.or_else(|| {
        semantic_for_code(input.declared, input.provider_code).or_else(|| {
            input
                .safe_driver_code
                .filter(|safe| *safe != input.provider_code)
                .and_then(|safe| semantic_for_code(input.declared, safe))
        })
    });

    let is_12153 = input.provider_code.trim() == "12153"
        || input.upstream_code == Some(12153)
        || input.message.is_some_and(|m| m.contains("12153"));
    let msg_lower = input.message.unwrap_or("").to_ascii_lowercase();
    let revoked_text = msg_lower.contains("revoked")
        || msg_lower.contains("invalid_grant")
        || msg_lower.contains("refresh token expired");
    let semantic_relogin = semantic.is_some_and(AccountErrorSemantic::implies_relogin);
    let explicit_relogin = input
        .explicit_semantic
        .is_some_and(AccountErrorSemantic::implies_relogin);

    // 12153 偶发超时/闪断（无吊销文案、未显式标 relogin）不当成永久失效，交给连续计数阈值。
    let wb_12153_transient = is_12153 && !revoked_text && !semantic_relogin && !explicit_relogin;

    // 403 官方待验证/资格限制且未显式要求重新登录时，登录态仍存活，不标 needs_relogin。
    let auth_alive_403 = input.status == Some(403) && !explicit_relogin && !semantic_relogin;

    let relogin_required = !wb_12153_transient
        && !auth_alive_403
        && if let Some(s) = semantic {
            s.implies_relogin()
        } else {
            input.provider_code == "invalid_credentials"
                || input.safe_driver_code == Some("invalid_credentials")
        };

    let reason = if semantic == Some(AccountErrorSemantic::RefreshUnconfirmed) {
        "上次续期结果未确认，不会重放一次性刷新令牌；请重新登录账号".to_string()
    } else if wb_12153_transient {
        "上游令牌刷新出现 12153 抖动，观察中（未判定失效）".to_string()
    } else if relogin_required {
        "登录授权已失效或刷新令牌被拒，请到账号页重新登录".to_string()
    } else {
        "凭证续期失败（非登录失效语义）".to_string()
    };

    RefreshFailureAssessment {
        relogin_required,
        wb_12153_transient,
        reason,
    }
}

/// 净化回写原因：去控制字符、去首尾空白、限长，保证落库文案安全。
pub(crate) fn sanitize_reason(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_RELOGIN_REASON_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "登录授权已失效，请重新登录账号".to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_strict_closed_semantic_whitelist() {
        for (raw, expected) in [
            ("relogin_required", AccountErrorSemantic::ReloginRequired),
            (
                "refresh_unconfirmed",
                AccountErrorSemantic::RefreshUnconfirmed,
            ),
            (
                "verification_required",
                AccountErrorSemantic::VerificationRequired,
            ),
            (
                "service_restricted",
                AccountErrorSemantic::ServiceRestricted,
            ),
            (
                "account_ineligible",
                AccountErrorSemantic::AccountIneligible,
            ),
            ("quota_exhausted", AccountErrorSemantic::QuotaExhausted),
            ("no_usage_retry", AccountErrorSemantic::NoUsageRetry),
        ] {
            assert_eq!(AccountErrorSemantic::parse(raw), Some(expected), "{raw}");
        }
        for bad in [
            "",
            "RELOGIN_REQUIRED",
            " relogin_required",
            "refresh_token_expired",
        ] {
            assert_eq!(AccountErrorSemantic::parse(bad), None, "reject {bad:?}");
        }
    }

    #[test]
    fn priority_standard_then_declared_then_legacy() {
        let declared = vec![DeclaredErrorSemantics {
            semantic: AccountErrorSemantic::NoUsageRetry,
            codes: vec!["custom_code".into(), "accio_auth".into()],
        }];
        assert_eq!(
            semantic_for_code(Some(&declared), "relogin_required"),
            Some(AccountErrorSemantic::ReloginRequired)
        );
        assert_eq!(
            semantic_for_code(Some(&declared), "custom_code"),
            Some(AccountErrorSemantic::NoUsageRetry)
        );
        assert_eq!(
            semantic_for_code(Some(&declared), "accio_auth"),
            Some(AccountErrorSemantic::NoUsageRetry)
        );
        assert_eq!(
            semantic_for_code(Some(&declared), "qoder_refresh_unconfirmed"),
            Some(AccountErrorSemantic::RefreshUnconfirmed)
        );
        assert!(is_refresh_unconfirmed_code("refresh_unconfirmed"));
        assert!(is_refresh_unconfirmed_code("accio_refresh_unconfirmed"));
        assert!(!is_refresh_unconfirmed_code("upstream_timeout"));
        assert!(is_invalid_refresh_code(None, "invalid_credentials"));
        assert!(!is_invalid_refresh_code(None, "forbidden"));
        assert!(!is_invalid_refresh_code(None, "upstream_timeout"));
        assert!(AccountErrorSemantic::RefreshUnconfirmed.implies_relogin());
    }

    #[test]
    fn declared_parse_bounds_and_camel_case() {
        let descriptor = json!({
            "id": "demo",
            "errorSemantics": [
                {"semantic": "relogin_required", "codes": ["c1", "c1", "  "]},
                {"semantic": "bogus", "codes": ["ignored"]},
                {"semantic": "refresh_unconfirmed", "codes": ["a".repeat(200), "ok_code"]}
            ]
        });
        let rules = parse_declared_error_semantics(&descriptor).unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].codes, vec!["c1".to_string()]);
        assert_eq!(rules[1].codes, vec!["ok_code".to_string()]);
        assert_eq!(parse_declared_error_semantics(&json!({"id": "x"})), None);
        assert_eq!(
            parse_declared_error_semantics(&json!({"id": "x", "error_semantics": []})),
            Some(vec![])
        );
    }

    #[test]
    fn wb_12153_distinguishes_revocation_from_transient_timeout() {
        let revoked = assess_refresh_failure(&RefreshFailureInput {
            provider_code: "refresh_token_expired",
            safe_driver_code: Some("login_failed"),
            status: Some(401),
            upstream_code: Some(12153),
            message: Some("12153: invalid_grant: refresh token revoked"),
            explicit_semantic: None,
            declared: None,
        });
        assert!(revoked.relogin_required && !revoked.wb_12153_transient);

        let transient = assess_refresh_failure(&RefreshFailureInput {
            provider_code: "workbuddy_upstream",
            safe_driver_code: Some("login_failed"),
            status: Some(401),
            upstream_code: Some(12153),
            message: Some("12153: refresh token failed: timeout"),
            explicit_semantic: None,
            declared: None,
        });
        assert!(transient.wb_12153_transient && !transient.relogin_required);

        let bare_12153 = assess_refresh_failure(&RefreshFailureInput {
            provider_code: "12153",
            safe_driver_code: Some("login_failed"),
            status: None,
            upstream_code: None,
            message: None,
            explicit_semantic: None,
            declared: None,
        });
        assert!(bare_12153.wb_12153_transient && !bare_12153.relogin_required);

        for input in [
            RefreshFailureInput {
                provider_code: "timeout",
                safe_driver_code: Some("timeout"),
                status: None,
                upstream_code: None,
                message: None,
                explicit_semantic: None,
                declared: None,
            },
            RefreshFailureInput {
                provider_code: "forbidden",
                safe_driver_code: Some("forbidden"),
                status: Some(403),
                upstream_code: None,
                message: None,
                explicit_semantic: None,
                declared: None,
            },
        ] {
            assert!(!assess_refresh_failure(&input).relogin_required);
        }

        let explicit = assess_refresh_failure(&RefreshFailureInput {
            provider_code: "invalid_credentials",
            safe_driver_code: Some("invalid_credentials"),
            status: Some(401),
            upstream_code: None,
            message: None,
            explicit_semantic: Some(AccountErrorSemantic::ServiceRestricted),
            declared: None,
        });
        assert!(!explicit.relogin_required);

        let declared_custom = vec![DeclaredErrorSemantics {
            semantic: AccountErrorSemantic::ReloginRequired,
            codes: vec!["vendor_session_dead".into()],
        }];
        let declared_hit = assess_refresh_failure(&RefreshFailureInput {
            provider_code: "vendor_session_dead",
            safe_driver_code: Some("login_failed"),
            status: Some(401),
            upstream_code: None,
            message: None,
            explicit_semantic: None,
            declared: Some(&declared_custom),
        });
        assert!(declared_hit.relogin_required);
    }
}
