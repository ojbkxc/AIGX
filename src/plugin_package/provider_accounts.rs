//! Admin-managed upstream provider accounts bound to plugin supply channels.
//!
//! Metadata, session state and encrypted credential references live only in the
//! server-side store. Browser responses never include credential material or
//! login context. Login and renewal calls run through the injectable
//! [`ProviderLoginDriver`] boundary implemented by the plugin-runtime adapter;
//! lifecycle transitions are fenced by account revision and credential
//! generation so a late login or renewal result can never overwrite a revoked
//! or disabled account. Without an installed runner adapter the admin API
//! reports an explicit `runner_unavailable` blocker instead of pretending to log in.

pub(crate) mod error_semantics;
pub(crate) mod rpm;
pub(crate) mod runtime_stats;
pub(crate) mod settings;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::source_match::source_locks::{self, Lock};
use crate::storage::FileStore;

#[cfg(test)]
pub(super) mod route_plan_probe;
#[cfg(test)]
mod tests;

const KEY: &str = "plugin_provider_accounts:v1";
const AUDIT: &str = "plugin_provider_account_audit:v1";
const CREDENTIAL_PREFIX: &str = "plugin_provider_account_credential:v1";
const DEFAULT_TENANT: &str = "default";
const MAX_ACCOUNTS: usize = 128;
const MAX_LABEL_CHARS: usize = 64;
const MAX_GROUPS: usize = 64;
const MAX_SESSIONS: usize = 512;
const MAX_FIELDS: usize = 16;
const MAX_INSTRUCTIONS_CHARS: usize = 1024;
const MAX_CONTEXT_BYTES: usize = 32 * 1024;
const MAX_CREDENTIAL_BYTES: usize = 512 * 1024;
const MAX_CAS_EXPECT_BYTES: usize = 256 * 1024;
const MAX_SESSION_TTL_MS: u64 = 30 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_POLL_AFTER_MS: u32 = 60_000;
const MAX_CALLBACK_URL_BYTES: usize = 4096;
const MAX_SMS_COUNTRY_CODES: usize = 32;
const MAX_SMS_LABEL_CHARS: usize = 256;
const MAX_SMS_MESSAGE_CHARS: usize = 2048;
const MAX_SMS_TICKET_BYTES: usize = 8 * 1024;
const MAX_LOGIN_METHODS: usize = 16;
const MAX_LOGIN_PROMPTS: usize = 32;

#[derive(Clone, Copy, Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("local plugin provider account storage unavailable")]
    Storage,
    #[error("invalid plugin provider account input")]
    Input,
    #[error("no exact recorded source-lock evidence")]
    EvidenceMissing,
    #[error("plugin provider account not found")]
    NotFound,
    #[error("account changed, or its state does not permit the operation")]
    Conflict,
    #[error("plugin provider account capacity reached")]
    Capacity,
    #[error("plugin provider account integrity error")]
    Corrupt,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    PendingLogin,
    Active,
    Disabled,
    Revoked,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CredentialRef {
    generation: u64,
    version: u64,
    updated_at_ms: u64,
    expires_at_ms: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredCredential {
    schema: u8,
    envelope: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Account {
    id: String,
    tenant_id: String,
    channel_id: String,
    provider: String,
    #[serde(default)]
    pre_enroll_account_id: Option<String>,
    /// Admin-assigned display name; never part of routing or credential material.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    /// Admin-assigned custom group; never part of routing or credential material.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    /// Persisted forwarding/proxy/UA/query/limiter settings. `#[serde(default)]`
    /// keeps books written before these settings existed readable.
    #[serde(default)]
    settings: settings::AccountSettings,
    source_lock: Lock,
    revision: u64,
    generation: u64,
    status: Status,
    credential: Option<CredentialRef>,
    /// Explicit persisted relogin-required marker (`#[serde(default)]` for legacy KV).
    #[serde(default)]
    needs_relogin: bool,
    /// Safe fixed-text reason for `needs_relogin`; never upstream free text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    needs_relogin_reason: Option<String>,
    /// Consecutive transient WB 12153 refresh failures; reset on credential update.
    #[serde(default)]
    refresh_token_invalid_streak: u32,
    created_at_ms: u64,
    updated_at_ms: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SessionKind {
    Login,
    Renewal,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SessionPhase {
    Pending,
    Completed,
    Cancelled,
    Revoked,
    Expired,
    Failed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ChallengeKind {
    AwaitingAuthorization,
    Form,
    AwaitingCallback,
    Sms,
    Qr,
    Managed,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginFileSpec {
    pub(crate) field: String,
    pub(crate) accept: String,
    pub(crate) max_bytes: u64,
    #[serde(default)]
    pub(crate) binary: bool,
}

impl LoginFileSpec {
    pub(crate) fn valid(&self) -> bool {
        valid_prompt_key(&self.field)
            && !self.accept.trim().is_empty()
            && self.accept.chars().count() <= 256
            && !self.accept.chars().any(char::is_control)
            && (1..=16 * 1024 * 1024).contains(&self.max_bytes)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginQrChallenge {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) image_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) svg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<String>,
}

impl LoginQrChallenge {
    pub(crate) fn valid(&self) -> bool {
        let has_any = self.text.is_some()
            || self.image_data_url.is_some()
            || self.svg.is_some()
            || self.url.is_some();
        let text_ok = self
            .text
            .as_deref()
            .is_none_or(|t| !t.is_empty() && t.len() <= 2048 && !t.contains('\0'));
        let img_ok = self.image_data_url.as_deref().is_none_or(|u| {
            u.len() <= 192 * 1024
                && (u.starts_with("data:image/png;base64,")
                    || u.starts_with("data:image/jpeg;base64,")
                    || u.starts_with("data:image/webp;base64,"))
        });
        let svg_ok = self
            .svg
            .as_deref()
            .is_none_or(|s| s.len() <= 64 * 1024 && s.starts_with("<svg"));
        let url_ok = self.url.as_deref().is_none_or(|u| {
            u.starts_with("https://") && u.len() <= 2048 && !u.chars().any(char::is_control)
        });
        let hint_ok = self
            .hint
            .as_deref()
            .is_none_or(|h| h.chars().count() <= 512 && !h.chars().any(char::is_control));
        has_any && text_ok && img_ok && svg_ok && url_ok && hint_ok
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginCaptchaChallenge {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) config: Value,
}

impl LoginCaptchaChallenge {
    pub(crate) fn valid(&self) -> bool {
        if !matches!(
            self.kind.as_str(),
            "geetest" | "alicom4" | "aliyun" | "external"
        ) {
            return false;
        }
        if self.kind == "external" {
            let url = self.config.get("url").and_then(Value::as_str).unwrap_or("");
            if !url.starts_with("https://") || url.len() > 2048 || url.chars().any(char::is_control)
            {
                return false;
            }
        }
        serde_json::to_string(&self.config).is_ok_and(|s| s.len() <= 8192)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginManagedStep {
    pub(crate) state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) remaining_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<String>,
    #[serde(default)]
    pub(crate) can_save: bool,
}

impl LoginManagedStep {
    pub(crate) fn valid(&self) -> bool {
        matches!(
            self.state.as_str(),
            "preparing" | "ready" | "processing" | "saving" | "saved" | "unconfirmed"
        ) && self
            .message
            .as_deref()
            .is_none_or(|m| m.chars().count() <= 512 && !m.contains('\0'))
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginFieldOption {
    pub(crate) value: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginField {
    pub(crate) name: String,
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) secret: bool,
    #[serde(default)]
    pub(crate) required: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) options: Vec<LoginFieldOption>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginSmsCountryCode {
    pub(crate) value: String,
    pub(crate) label: String,
}

/// Provider-declared SMS login configuration (A2A `auth.methods` sms config).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginSmsConfig {
    pub(crate) phone_label: String,
    #[serde(default)]
    pub(crate) phone_placeholder: String,
    #[serde(default)]
    pub(crate) country_codes: Vec<LoginSmsCountryCode>,
    pub(crate) phone_min_length: u32,
    pub(crate) phone_max_length: u32,
    pub(crate) code_min_length: u32,
    pub(crate) code_max_length: u32,
    pub(crate) resend_after_seconds: u64,
    pub(crate) expires_after_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) challenge: Option<LoginCaptchaChallenge>,
}

fn valid_digits(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_label(value: &str, max_chars: usize) -> bool {
    !value.trim().is_empty()
        && value.chars().count() <= max_chars
        && !value.chars().any(|ch| ch.is_control() || ch == '\0')
}

impl LoginSmsConfig {
    pub(crate) fn valid(&self) -> bool {
        valid_label(&self.phone_label, MAX_SMS_LABEL_CHARS)
            && (self.phone_placeholder.is_empty()
                || (self.phone_placeholder.chars().count() <= MAX_SMS_LABEL_CHARS
                    && !self
                        .phone_placeholder
                        .chars()
                        .any(|ch| ch.is_control() || ch == '\0')))
            && self.country_codes.len() <= MAX_SMS_COUNTRY_CODES
            && {
                let mut seen = HashSet::new();
                self.country_codes.iter().all(|code| {
                    valid_digits(&code.value, 6)
                        && seen.insert(code.value.as_str())
                        && valid_label(&code.label, 128)
                })
            }
            && (1..=32).contains(&self.phone_min_length)
            && (self.phone_min_length..=32).contains(&self.phone_max_length)
            && (1..=16).contains(&self.code_min_length)
            && (self.code_min_length..=16).contains(&self.code_max_length)
            && (1..=3600).contains(&self.resend_after_seconds)
            && (30..=900).contains(&self.expires_after_seconds)
            && self
                .challenge
                .as_ref()
                .is_none_or(LoginCaptchaChallenge::valid)
    }

    pub(crate) fn valid_phone(&self, phone: &str, country_code: &str) -> bool {
        let phone = phone.trim();
        if !(self.phone_min_length as usize..=self.phone_max_length as usize).contains(&phone.len())
            || !phone.bytes().all(|byte| byte.is_ascii_digit())
        {
            return false;
        }
        if self.country_codes.is_empty() {
            country_code.is_empty()
        } else {
            self.country_codes
                .iter()
                .any(|code| code.value == country_code)
        }
    }

    pub(crate) fn valid_code(&self, code: &str) -> bool {
        let code = code.trim();
        (self.code_min_length as usize..=self.code_max_length as usize).contains(&code.len())
            && code.bytes().all(|byte| byte.is_ascii_digit())
    }
}

/// Public SMS login state returned to the admin UI. The opaque send ticket is
/// never exposed here; it lives only in the sealed server-side login context.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginSmsChallenge {
    pub(crate) config: LoginSmsConfig,
    pub(crate) phone: String,
    pub(crate) country_code: String,
    pub(crate) sent: bool,
    pub(crate) expired: bool,
    pub(crate) retry_after_seconds: u64,
    pub(crate) expires_in_seconds: u64,
    pub(crate) message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) challenge: Option<LoginCaptchaChallenge>,
}

impl LoginSmsChallenge {
    fn valid(&self) -> bool {
        self.config.valid()
            && (self.phone.is_empty() || self.phone.bytes().all(|byte| byte.is_ascii_digit()))
            && self.phone.len() <= 32
            && (self.country_code.is_empty() || valid_digits(&self.country_code, 6))
            && self.retry_after_seconds <= 3600
            && self.expires_in_seconds <= 900
            && self.message.chars().count() <= MAX_SMS_MESSAGE_CHARS
            && !self
                .message
                .chars()
                .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
            && !self.message.contains('\0')
            && (!self.sent || self.config.valid_phone(&self.phone, &self.country_code))
            && self
                .challenge
                .as_ref()
                .is_none_or(LoginCaptchaChallenge::valid)
    }
}

/// Structured, text-only login prompt returned by a server-side runner.
/// Frontends render the strings as text and never execute plugin markup.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginChallenge {
    pub(crate) kind: ChallengeKind,
    pub(crate) instructions: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) fields: Vec<LoginField>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) poll_after_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sms: Option<LoginSmsChallenge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) auth_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) user_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) callback_input: Option<LoginCallbackInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) qr: Option<LoginQrChallenge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) captcha: Option<LoginCaptchaChallenge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) managed: Option<LoginManagedStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) retryable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) next_url: Option<String>,
}

fn valid_https_url(url: &str) -> bool {
    (url.starts_with("https://")
        || url.starts_with("http://127.0.0.1")
        || url.starts_with("http://localhost"))
        && url.len() <= 2048
        && !url.chars().any(char::is_control)
}

impl LoginChallenge {
    fn valid(&self) -> bool {
        let instructions_ok = (1..=MAX_INSTRUCTIONS_CHARS)
            .contains(&self.instructions.chars().count())
            && !self
                .instructions
                .chars()
                .any(|c| c.is_control() && c != '\n' && c != '\t');
        let fields_ok = self.fields.len() <= MAX_FIELDS
            && self.fields.iter().all(|field| {
                (1..=32).contains(&field.name.len())
                    && field
                        .name
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                    && (1..=128).contains(&field.label.chars().count())
                    && !field.label.chars().any(char::is_control)
                    && field.options.len() <= 64
                    && {
                        let mut values = HashSet::new();
                        field.options.iter().all(|option| {
                            (1..=1024).contains(&option.value.len())
                                && !option.value.chars().any(char::is_control)
                                && values.insert(option.value.as_str())
                                && (1..=128).contains(&option.label.chars().count())
                                && !option.label.chars().any(char::is_control)
                        })
                    }
            });
        let mut names = HashSet::new();
        let unique_names = self
            .fields
            .iter()
            .all(|field| names.insert(field.name.as_str()));
        let sms_ok = match (&self.kind, &self.sms) {
            (ChallengeKind::Sms, Some(sms)) => sms.valid(),
            (_, None) => true,
            _ => false,
        };
        let extra_ok = self.auth_url.as_deref().is_none_or(valid_https_url)
            && self.next_url.as_deref().is_none_or(valid_https_url)
            && self.user_code.as_deref().is_none_or(|c| {
                !c.is_empty() && c.len() <= 128 && !c.chars().any(char::is_control)
            })
            && self
                .hint
                .as_deref()
                .is_none_or(|h| h.chars().count() <= 1024 && !h.contains('\0'))
            && self.qr.as_ref().is_none_or(LoginQrChallenge::valid)
            && self
                .captcha
                .as_ref()
                .is_none_or(LoginCaptchaChallenge::valid)
            && self.managed.as_ref().is_none_or(LoginManagedStep::valid);
        let kind_ok = match self.kind {
            ChallengeKind::Form => {
                (!self.fields.is_empty() || self.captcha.is_some()) && self.poll_after_ms.is_none()
            }
            ChallengeKind::AwaitingAuthorization
            | ChallengeKind::AwaitingCallback
            | ChallengeKind::Qr
            | ChallengeKind::Managed => {
                self.fields.is_empty()
                    && self.poll_after_ms.is_none_or(|ms| ms <= MAX_POLL_AFTER_MS)
            }
            ChallengeKind::Sms => self.fields.is_empty() && self.poll_after_ms.is_none(),
        };
        instructions_ok && fields_ok && unique_names && sms_ok && extra_ok && kind_ok
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Session {
    id: String,
    tenant_id: String,
    account_id: String,
    kind: SessionKind,
    phase: SessionPhase,
    expected_revision: u64,
    expected_generation: u64,
    created_at_ms: u64,
    expires_at_ms: u64,
    // Sealed server-side login context. Cleared on every terminal transition.
    context_envelope: String,
    challenge: LoginChallenge,
    failure_code: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AccountGroup {
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) order: u64,
    /// 组自身的 CAS 版本：创建/改名/改序各 +1。让「空组改名」也能用组自身的
    /// 版本做栅栏（旧数据缺这一键时按 0 兜底，改名仍可回退到成员版本栅栏）。
    #[serde(default)]
    pub(crate) revision: u64,
}

/// 分组列表的对外投影（附成员数 + 组版本，供前端改名 CAS）。
#[derive(Clone, Debug, Serialize)]
pub(crate) struct AccountGroupView {
    name: String,
    order: u64,
    account_count: u32,
    revision: String,
}

/// Strings bind the entire group snapshot; numbers retain the legacy member-version contract.
#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum GroupRevision {
    Snapshot(String),
    Member(u64),
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    schema: u8,
    accounts: Vec<Account>,
    /// Admin display order (account ids). Accounts missing from the list are
    /// appended in their original order, so book upgrades stay lossless.
    #[serde(default)]
    order: Vec<String>,
    /// Admin-defined account groups (A2A 账号页的「自定义分组」）。
    ///
    /// `#[serde(default)]` 是旧数据兼容所必需的：这一版之前的 book 里根本没有
    /// 这个键，缺省即空列表（旧数据一律视为「没有任何分组」）。分组本身不带
    /// 成员列表——成员关系仍由账号上的自由文本 `group` 表达，分组表只负责
    /// 「这个组存在、叫什么、排第几」，两侧一致性由 `validate` 与写入路径
    /// （创建/改名/删除同步账号 `group`）共同保证。
    #[serde(default)]
    groups: Vec<AccountGroup>,
    #[serde(default)]
    sessions: BTreeMap<String, Session>,
}

fn valid_account_label(value: &str) -> bool {
    (1..=MAX_LABEL_CHARS).contains(&value.chars().count()) && !value.chars().any(char::is_control)
}

/// 分组名判据：与账号 label/group 同一把尺（可打印、非空、≤ `MAX_LABEL_CHARS`）。
///
/// 账号上的 `group` 是自由文本，分组表要能稳定地用**字符串相等**给它建索引，
/// 所以两侧必须是同一判据。
///
/// 宁宽勿误伤：这里**只复用账号 label 判据**，不额外要求「首尾无空白」。
/// 理由是持久层的硬约束——`Book::validate` 会拿同一把尺校验**已经落盘**的
/// 账号 `group`（见 `validate` 里 `account.group.is_none_or(valid_account_label)`）；
/// 若分组名判据比它严，一个历史数据里带首尾空格的组就会让整本 book 判
/// `Corrupt`，把「分组表读不出来」放大成「所有账号都读不出来」。写入路径
/// （create/update/set_label）仍然在入口 trim，新数据不会带空白。
fn valid_group_name(value: &str) -> bool {
    valid_account_label(value)
}

fn valid_slug(value: &str, max: usize, extra: &[u8]) -> bool {
    (1..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || extra.contains(&b))
}

fn valid_tenant(value: &str) -> bool {
    valid_slug(value, 64, &[])
}

fn valid_channel(value: &str) -> bool {
    valid_slug(value, 128, &[])
}

pub(crate) fn valid_provider(value: &str) -> bool {
    valid_slug(value, 128, b".:")
}

fn actor_valid(actor: &str) -> bool {
    !actor.is_empty() && actor.len() <= 128 && !actor.chars().any(char::is_control)
}

fn canonical_uuid(value: &str) -> bool {
    Uuid::parse_str(value)
        .is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == value)
}

/// 对外可见的账号 id 判据（纯校验，别名指向 `canonical_uuid` 的同一份实现）。
///
/// 给 API 层在**读路径**上校验 query 里的 `account_id` 用——避免为了一个校验
/// 在 handler 里复制一遍"规范 v4 UUID"的判断（判据只能有一份）。
pub(crate) fn canonical_id(value: &str) -> bool {
    canonical_uuid(value)
}

fn failure_code_valid(code: &str) -> bool {
    (1..=64).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn credential_key(tenant_id: &str, account_id: &str, generation: u64) -> String {
    format!("{CREDENTIAL_PREFIX}:{tenant_id}:{account_id}:{generation}")
}

fn tombstone() -> Value {
    json!({"schema": 1, "tombstone": true})
}

fn audit_event(account: &Account, actor: &str, action: &str, extra: Value) -> (String, Value) {
    let nonce = Uuid::new_v4().simple().to_string();
    let key = format!(
        "{AUDIT}:{}:{}:{}:{nonce}",
        account.tenant_id, account.id, account.revision
    );
    let mut event = json!({
        "actor_id": actor,
        "action": action,
        "tenant_id": account.tenant_id,
        "account_id": account.id,
        "channel_id": account.channel_id,
        "provider": account.provider,
        "revision": account.revision,
        "generation": account.generation,
        "status": account.status,
        "timestamp_utc_ms": chrono::Utc::now().timestamp_millis(),
    });
    if let (Some(target), Some(values)) = (event.as_object_mut(), extra.as_object()) {
        for (name, value) in values {
            target.insert(name.clone(), value.clone());
        }
    }
    (key, event)
}

/// 分组级审计事件（没有具体账号可挂时用）。
///
/// 复用账号审计的 key 前缀 `plugin_provider_account_audit:v1` 与事件形状
/// （`actor_id`/`action`/`timestamp_utc_ms` 一致，`account_id` 空 + `scope`
/// 标明这是分组事件），不新造审计机制；键里的 `group:<name>:<nonce>`
/// 与账号键 `…:<tenant>:<account>:<revision>:<nonce>` 不会撞。
/// 改名/删除时**成员账号各自还会落一条账号级事件**，这里记的是「分组本身」
/// 被创建/改名/改序/删除这一层。
fn group_audit(
    actor: &str,
    action: &str,
    name: &str,
    from: Option<&str>,
    now_ms: u64,
) -> Vec<(String, Value)> {
    let nonce = Uuid::new_v4().simple().to_string();
    let key = format!("{AUDIT}:group:{name}:{nonce}");
    let mut event = json!({
        "actor_id": actor,
        "action": action,
        "account_id": "",
        "scope": "group",
        "tenant_id": "",
        "timestamp_utc_ms": now_ms,
    });
    if let Some(target) = event.as_object_mut() {
        target.insert("group".to_owned(), json!(name));
        if let Some(from) = from {
            target.insert("from".to_owned(), json!(from));
        }
    }
    vec![(key, event)]
}

fn clear_relogin_state(account: &mut Account) {
    account.needs_relogin = false;
    account.needs_relogin_reason = None;
    account.refresh_token_invalid_streak = 0;
}

fn account_eligibility(account: &Account, now_ms: u64) -> DispatchEligibility {
    let (eligible, reason) = match account.status {
        Status::PendingLogin => (false, "login_pending"),
        Status::Disabled => (false, "account_disabled"),
        Status::Revoked => (false, "account_revoked"),
        Status::Active if account.needs_relogin => (false, "needs_relogin"),
        Status::Active => match &account.credential {
            None => (false, "credential_missing"),
            Some(credential)
                if credential
                    .expires_at_ms
                    .is_some_and(|expires| now_ms >= expires) =>
            {
                (false, "credential_expired")
            }
            Some(_) => (true, "eligible"),
        },
    };
    DispatchEligibility {
        eligible,
        reason,
        tenant_id: account.tenant_id.clone(),
        account_id: account.id.clone(),
        channel_id: account.channel_id.clone(),
        provider: account.provider.clone(),
        generation: account.generation,
    }
}

fn effective_session_phase(session: &Session, now_ms: u64) -> SessionPhase {
    if session.phase == SessionPhase::Pending && now_ms >= session.expires_at_ms {
        SessionPhase::Expired
    } else {
        session.phase
    }
}

fn pending_session<'a>(book: &'a Book, account_id: &str, now_ms: u64) -> Option<&'a Session> {
    book.sessions
        .values()
        .filter(|session| {
            session.account_id == account_id
                && session.phase == SessionPhase::Pending
                && now_ms < session.expires_at_ms
        })
        .max_by_key(|session| session.created_at_ms)
}

/// Expose only the kind of the most recently *started*, failed attempt for the
/// current credential generation. Direct non-session failures are not recorded here.
/// A failed renewal is not evidence that the
/// current credential is invalid. Never return a terminal challenge or context.
fn latest_auth_session_failure(book: &Book, account: &Account) -> Option<SessionKind> {
    let mut latest = None;
    let mut failure = None;
    for s in book.sessions.values().filter(|s| {
        s.account_id == account.id
            && s.tenant_id == account.tenant_id
            && s.expected_generation == account.generation
    }) {
        if latest.is_none_or(|at| s.created_at_ms > at) {
            latest = Some(s.created_at_ms);
            failure = (s.phase == SessionPhase::Failed).then_some(s.kind);
        } else if latest == Some(s.created_at_ms) {
            // UUID order cannot disambiguate two starts in one millisecond.
            failure = None;
        }
    }
    failure
}

impl Book {
    fn new() -> Self {
        Self {
            schema: 1,
            accounts: Vec::new(),
            order: Vec::new(),
            groups: Vec::new(),
            sessions: BTreeMap::new(),
        }
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1
                && self.accounts.len() <= MAX_ACCOUNTS
                && self.sessions.len() <= MAX_SESSIONS,
            Refusal::Corrupt
        );
        // 分组表：名字唯一且合法、成员数够用。旧数据 `groups` 为空 → 直接通过
        // （不给旧账号补组，也不因为「账号有 group 但表里没有」判坏——那是
        // 自由文本分组的过渡态，读路径按需补登，见 `ensure_groups`）。
        let mut group_names = HashSet::new();
        anyhow::ensure!(
            self.groups.len() <= MAX_GROUPS
                && self.groups.iter().all(|group| {
                    valid_group_name(&group.name) && group_names.insert(group.name.as_str())
                }),
            Refusal::Corrupt
        );
        let mut ids = HashSet::new();
        let mut pre_enroll_ids = HashSet::new();
        for account in &self.accounts {
            anyhow::ensure!(
                canonical_uuid(&account.id)
                    && ids.insert(account.id.as_str())
                    && valid_tenant(&account.tenant_id)
                    && (account.channel_id.is_empty() || valid_channel(&account.channel_id))
                    && valid_provider(&account.provider)
                    && account
                        .pre_enroll_account_id
                        .as_deref()
                        .is_none_or(|pre_enroll_id| canonical_uuid(pre_enroll_id)
                            && pre_enroll_ids.insert(pre_enroll_id))
                    && account.revision >= 1
                    && account.generation >= 1
                    && account.label.as_deref().is_none_or(valid_account_label)
                    && account.group.as_deref().is_none_or(valid_account_label)
                    && account
                        .needs_relogin_reason
                        .as_deref()
                        .is_none_or(|reason| {
                            reason.chars().count() <= error_semantics::MAX_RELOGIN_REASON_CHARS
                                && !reason.contains('\0')
                        })
                    && (account.needs_relogin || account.needs_relogin_reason.is_none())
                    && account.settings.is_valid(),
                Refusal::Corrupt
            );
            match (&account.status, &account.credential) {
                (Status::PendingLogin | Status::Revoked, None) => {}
                (Status::Active | Status::Disabled, Some(credential)) => {
                    anyhow::ensure!(
                        credential.generation == account.generation
                            && credential.version == account.generation
                            && credential.expires_at_ms.is_none_or(|expires| expires > 0),
                        Refusal::Corrupt
                    );
                }
                _ => return Err(Refusal::Corrupt.into()),
            }
        }
        let mut order_ids = HashSet::new();
        anyhow::ensure!(
            self.order.len() <= MAX_ACCOUNTS
                && self
                    .order
                    .iter()
                    .all(|id| ids.contains(id.as_str()) && order_ids.insert(id.as_str())),
            Refusal::Corrupt
        );
        for session in self.sessions.values() {
            anyhow::ensure!(
                canonical_uuid(&session.id)
                    && self
                        .sessions
                        .get(&session.id)
                        .is_some_and(|row| row.id == session.id)
                    && valid_tenant(&session.tenant_id)
                    && canonical_uuid(&session.account_id)
                    && session.expected_revision >= 1
                    && session.expected_generation >= 1
                    && session.expires_at_ms > session.created_at_ms
                    && session.challenge.valid()
                    && session
                        .failure_code
                        .as_deref()
                        .is_none_or(failure_code_valid),
                Refusal::Corrupt
            );
            let account = self
                .accounts
                .iter()
                .find(|account| account.id == session.account_id)
                .ok_or(Refusal::Corrupt)?;
            anyhow::ensure!(account.tenant_id == session.tenant_id, Refusal::Corrupt);
            match session.phase {
                SessionPhase::Pending => {
                    anyhow::ensure!(
                        account.status != Status::Revoked
                            && session.expected_revision == account.revision
                            && session.expected_generation == account.generation
                            && session.failure_code.is_none()
                            && session.context_envelope.starts_with("enc1:"),
                        Refusal::Corrupt
                    );
                }
                SessionPhase::Failed => {
                    anyhow::ensure!(session.failure_code.is_some(), Refusal::Corrupt);
                }
                SessionPhase::Completed
                | SessionPhase::Cancelled
                | SessionPhase::Revoked
                | SessionPhase::Expired => {
                    anyhow::ensure!(session.failure_code.is_none(), Refusal::Corrupt);
                    anyhow::ensure!(
                        session.context_envelope.is_empty()
                            || session.context_envelope.starts_with("enc1:"),
                        Refusal::Corrupt
                    );
                }
            }
        }
        Ok(())
    }

    fn find_account(&self, account_id: &str) -> anyhow::Result<&Account> {
        self.accounts
            .iter()
            .find(|account| account.id == account_id)
            .ok_or_else(|| Refusal::NotFound.into())
    }

    /// 把账号上「自由文本分组」里尚未登记的名字补进分组表（按出现顺序挂在
    /// 现有最大 order 之后）。
    ///
    /// 账号的 `group` 是设置弹窗里可以直接输入的新名字，所以「账号有组、
    /// 分组表没有」是**合法过渡态**而不是坏数据：这里在写入路径上顺手补登，
    /// 保证任何一次写操作落盘后两侧都一致，分组表也不会丢名字。补登数量受
    /// `MAX_GROUPS` 约束（超了返回 `Refusal::Capacity`，由调用方决定怎么报）。
    fn ensure_groups(&mut self) -> anyhow::Result<()> {
        let mut known: HashSet<String> = self.groups.iter().map(|g| g.name.clone()).collect();
        let mut next_order = self
            .groups
            .iter()
            .map(|g| g.order)
            .max()
            .map_or(0, |o| o + 1);
        let mut pending: Vec<String> = Vec::new();
        for account in &self.accounts {
            let Some(group) = account.group.as_deref() else {
                continue;
            };
            if known.insert(group.to_owned()) {
                pending.push(group.to_owned());
            }
        }
        anyhow::ensure!(
            self.groups.len() + pending.len() <= MAX_GROUPS,
            Refusal::Capacity
        );
        for name in pending {
            self.groups.push(AccountGroup {
                name,
                order: next_order,
                revision: 0,
            });
            next_order = next_order.saturating_add(1);
        }
        Ok(())
    }

    /// 分组列表（按 `order` 升序，同级按名字升序；附成员数）。
    ///
    /// 成员数按账号上 `group` 的**字符串相等**统计；分组表里没有任何成员的组
    /// 也照样列出（`account_count: 0`），前端才能显示并删除空组。
    fn group_views(&self) -> Vec<AccountGroupView> {
        let mut views: Vec<AccountGroupView> = self
            .groups
            .iter()
            .map(|group| self.group_view(group))
            .collect();
        views.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.name.cmp(&b.name)));
        views
    }

    fn group_view(&self, group: &AccountGroup) -> AccountGroupView {
        use sha2::{Digest, Sha256};

        let mut members: Vec<_> = self
            .accounts
            .iter()
            .filter(|account| account.group.as_deref() == Some(group.name.as_str()))
            .map(|account| (account.id.as_str(), account.revision))
            .collect();
        members.sort_unstable();
        let mut hash = Sha256::new();
        hash.update(b"aigx-account-group-snapshot-v1\0");
        hash.update(group.name.as_bytes());
        hash.update([0]);
        hash.update(group.order.to_be_bytes());
        for (id, revision) in &members {
            // Account IDs have a fixed, validated UUID representation.
            hash.update(id.as_bytes());
            hash.update(revision.to_be_bytes());
        }
        AccountGroupView {
            name: group.name.clone(),
            order: group.order,
            account_count: members.len() as u32,
            revision: hex::encode(hash.finalize()),
        }
    }

    /// Accounts in admin display order: ids listed in `order` first, then any
    /// account not yet listed (e.g. created before the order existed).
    fn ordered_accounts(&self) -> Vec<&Account> {
        let mut ordered: Vec<&Account> = Vec::with_capacity(self.accounts.len());
        for id in &self.order {
            if let Some(account) = self.accounts.iter().find(|account| account.id == *id) {
                ordered.push(account);
            }
        }
        for account in &self.accounts {
            if !self.order.iter().any(|id| id == &account.id) {
                ordered.push(account);
            }
        }
        ordered
    }

    fn find_tenant_account(&self, tenant_id: &str, account_id: &str) -> anyhow::Result<&Account> {
        let account = self.find_account(account_id)?;
        anyhow::ensure!(account.tenant_id == tenant_id, Refusal::NotFound);
        Ok(account)
    }

    fn expire_pending(&mut self, now_ms: u64) {
        for session in self.sessions.values_mut() {
            if session.phase == SessionPhase::Pending && now_ms >= session.expires_at_ms {
                session.phase = SessionPhase::Expired;
                session.context_envelope.clear();
            }
        }
    }

    fn prune_sessions(&mut self) {
        if self.sessions.len() <= MAX_SESSIONS {
            return;
        }
        let mut terminal: Vec<(u64, String)> = self
            .sessions
            .values()
            .filter(|session| session.phase != SessionPhase::Pending)
            .map(|session| (session.created_at_ms, session.id.clone()))
            .collect();
        terminal.sort();
        for (_, id) in terminal {
            if self.sessions.len() <= MAX_SESSIONS {
                break;
            }
            self.sessions.remove(&id);
        }
    }

    fn cancel_pending_sessions(&mut self, account_id: &str, phase: SessionPhase) {
        for session in self.sessions.values_mut() {
            if session.account_id == account_id && session.phase == SessionPhase::Pending {
                session.phase = phase;
                session.context_envelope.clear();
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct CredentialStatus {
    present: bool,
    version: Option<u64>,
    updated_at_ms: Option<u64>,
    expires_at_ms: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub(crate) struct DispatchEligibility {
    pub(crate) eligible: bool,
    pub(crate) reason: &'static str,
    pub(crate) tenant_id: String,
    pub(crate) account_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) channel_id: String,
    pub(crate) provider: String,
    pub(crate) generation: u64,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct SessionView {
    id: String,
    kind: SessionKind,
    phase: SessionPhase,
    expected_revision: u64,
    expected_generation: u64,
    created_at_ms: u64,
    expires_at_ms: u64,
    challenge: LoginChallenge,
    failure_code: Option<String>,
}

impl SessionView {
    fn from_session(session: &Session, now_ms: u64) -> Self {
        Self {
            id: session.id.clone(),
            kind: session.kind,
            phase: effective_session_phase(session, now_ms),
            expected_revision: session.expected_revision,
            expected_generation: session.expected_generation,
            created_at_ms: session.created_at_ms,
            expires_at_ms: session.expires_at_ms,
            challenge: session.challenge.clone(),
            failure_code: session.failure_code.clone(),
        }
    }
}

/// UI-only allowlist from the plugin's saved public profile. Never expose the
/// opaque runtime identity (which may be derived from a token), raw public
/// object, or the credential itself. Scope every receipt to its exact row.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct AccountDisplayProfile {
    account_id: String,
    tenant_id: String,
    provider: String,
    revision: u64,
    generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nickname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
}

impl AccountDisplayProfile {
    pub(crate) fn account_id(&self) -> &str {
        &self.account_id
    }

    pub(crate) fn matches_keyword(&self, account: &AccountView, keyword: &str) -> bool {
        self.account_id == account.id
            && self.tenant_id == account.tenant_id
            && self.provider == account.provider
            && self.revision == account.revision
            && self.generation == account.generation
            && [&self.name, &self.nickname, &self.email]
                .into_iter()
                .flatten()
                .any(|value| value.to_lowercase().contains(keyword))
    }
}

fn matches_credential_text(value: &Value, candidate: &str) -> bool {
    match value {
        Value::String(secret) => {
            let secret = secret.as_str();
            !secret.is_empty()
                && (candidate == secret
                    || (secret.len() >= 8 && candidate.contains(secret))
                    || (candidate.len() >= 8 && secret.contains(candidate)))
        }
        Value::Array(values) => values
            .iter()
            .any(|value| matches_credential_text(value, candidate)),
        Value::Object(values) => values.iter().any(|(key, value)| {
            // Explicit public display fields may also have been included in
            // the login record. Never infer from them, but do not suppress a
            // verified public email just because secret.email repeats it.
            !matches!(
                key.as_str(),
                "name" | "nickname" | "displayName" | "email" | "username" | "userName"
            ) && matches_credential_text(value, candidate)
        }),
        _ => false,
    }
}

fn display_profile_from_record(
    account: &AccountView,
    record: &Value,
) -> Option<AccountDisplayProfile> {
    // No inference from a provider name, admin label, another account, or the
    // login form. Only an actual normalized, identity-bound record can supply it.
    if record.get("id")?.as_str()? != account.id()
        || record.get("provider")?.as_str()? != account.provider()
    {
        return None;
    }
    let public = record.get("public")?.as_object()?;
    let secret = record.get("secret")?;
    if runtime_secret_is_empty(secret) {
        return None;
    }
    let field = |key: &str| {
        let text = public.get(key)?.as_str()?.trim();
        let lower = text.to_ascii_lowercase();
        if text.is_empty()
            || text.len() > 320
            || text.chars().count() > 128
            || text.chars().any(char::is_control)
            || lower.starts_with("bearer ")
            || lower.starts_with("sk-")
            || lower.starts_with("eyj")
            || text.contains("://")
            || matches_credential_text(secret, text)
        {
            return None;
        }
        Some(text.to_owned())
    };
    let email = field("email").filter(|text| {
        text.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && !domain.is_empty()
                && !domain.contains('@')
                && !text.chars().any(char::is_whitespace)
        })
    });
    let name = field("name").or_else(|| field("displayName"));
    let nickname = field("nickname");
    if name.is_none() && nickname.is_none() && email.is_none() {
        return None;
    }
    Some(AccountDisplayProfile {
        account_id: account.id.clone(),
        tenant_id: account.tenant_id.clone(),
        provider: account.provider.clone(),
        revision: account.revision,
        generation: account.generation,
        name,
        nickname,
        email,
    })
}

#[derive(Clone, Debug)]

pub(crate) struct AccountView {
    id: String,
    tenant_id: String,
    /// Legacy channel binding; empty (and omitted from JSON) when the account
    /// binds directly to an installed provider plugin.
    channel_id: String,
    provider: String,
    pre_enroll_account_id: Option<String>,
    label: Option<String>,
    group: Option<String>,
    source_lock: Lock,
    revision: u64,
    generation: u64,
    status: Status,
    credential: CredentialStatus,
    needs_relogin: bool,
    needs_relogin_reason: Option<String>,
    dispatch: DispatchEligibility,
    login_session: Option<SessionView>,
    latest_auth_session_failure: Option<SessionKind>,
    settings: settings::AccountSettings,
    limiter_states: Vec<Value>,
    limiter_blocked: bool,
    created_at_ms: u64,
    updated_at_ms: u64,
}

impl serde::Serialize for AccountView {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let enabled = self.status == Status::Active;
        let s = &self.settings;
        let proxy_view = settings::proxy_display(s);
        let usage_view = s.usage_query_value();
        let balance_view = s.balance_query.public_value();
        let empty_limits = serde_json::Map::<String, Value>::new();
        let expires = self.credential.expires_at_ms;
        let needs_relogin = self.needs_relogin;
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("id", &self.id)?;
        map.serialize_entry("tenant_id", &self.tenant_id)?;
        if !self.channel_id.is_empty() {
            map.serialize_entry("channel_id", &self.channel_id)?;
        }
        map.serialize_entry("provider", &self.provider)?;
        map.serialize_entry("pre_enroll_account_id", &self.pre_enroll_account_id)?;
        map.serialize_entry("label", &self.label)?;
        map.serialize_entry("group", &self.group)?;
        map.serialize_entry("source_lock", &self.source_lock)?;
        map.serialize_entry("revision", &self.revision)?;
        map.serialize_entry("generation", &self.generation)?;
        map.serialize_entry("status", &self.status)?;
        map.serialize_entry("credential", &self.credential)?;
        map.serialize_entry("dispatch", &self.dispatch)?;
        map.serialize_entry("login_session", &self.login_session)?;
        if let Some(kind) = &self.latest_auth_session_failure {
            map.serialize_entry("latest_auth_session_failure", kind)?;
        }
        map.serialize_entry("created_at_ms", &self.created_at_ms)?;
        map.serialize_entry("updated_at_ms", &self.updated_at_ms)?;
        map.serialize_entry("enabled", &enabled)?;
        map.serialize_entry("proxy", &proxy_view)?;
        map.serialize_entry("maxConcurrent", &s.max_concurrent)?;
        map.serialize_entry("max_concurrent", &s.max_concurrent)?;
        map.serialize_entry("maxRpm", &s.max_rpm)?;
        map.serialize_entry("max_rpm", &s.max_rpm)?;
        map.serialize_entry("rpmWaitSeconds", &s.rpm_wait_seconds)?;
        map.serialize_entry("rpm_wait_seconds", &s.rpm_wait_seconds)?;
        map.serialize_entry("userAgent", &s.user_agent)?;
        map.serialize_entry("user_agent", &s.user_agent)?;
        map.serialize_entry("userAgentOverridable", &true)?;
        map.serialize_entry("allowRouteSkip", &s.allow_route_skip)?;
        map.serialize_entry("allow_route_skip", &s.allow_route_skip)?;
        map.serialize_entry("priority", &s.priority)?;
        map.serialize_entry("usageQuery", &usage_view)?;
        map.serialize_entry("usage_query", &usage_view)?;
        map.serialize_entry("balanceQuery", &balance_view)?;
        map.serialize_entry("balance_query", &balance_view)?;
        map.serialize_entry("limiterGroups", &s.limiter_groups)?;
        map.serialize_entry("limiter_groups", &s.limiter_groups)?;
        let legacy_limiters = settings::legacy_limiters_view(&s.limiter_groups);
        map.serialize_entry("limiters", &legacy_limiters)?;
        map.serialize_entry("limiterStates", &self.limiter_states)?;
        map.serialize_entry("limiter_states", &self.limiter_states)?;
        map.serialize_entry("lowBalance", &s.low_balance)?;
        map.serialize_entry("expiresAt", &expires)?;
        map.serialize_entry("accessTokenExpiresAt", &expires)?;
        map.serialize_entry("access_token_expires_at_ms", &expires)?;
        map.serialize_entry("refreshTokenExpiresAt", &Value::Null)?;
        map.serialize_entry("needsRelogin", &needs_relogin)?;
        map.serialize_entry("needs_relogin", &needs_relogin)?;
        map.serialize_entry("needsReloginReason", &self.needs_relogin_reason)?;
        map.serialize_entry("needs_relogin_reason", &self.needs_relogin_reason)?;
        map.serialize_entry("rateLimits", &empty_limits)?;
        map.serialize_entry("rate_limits", &empty_limits)?;
        map.serialize_entry("cooldownUntil", &Value::Null)?;
        map.serialize_entry("cooldown_until", &Value::Null)?;
        map.serialize_entry("upstreamCooldownUntil", &Value::Null)?;
        map.serialize_entry("listLimited", &self.limiter_blocked)?;
        map.serialize_entry("limited", &self.limiter_blocked)?;
        map.serialize_entry("dailyBurn", &Value::Null)?;
        map.serialize_entry("daily_burn", &Value::Null)?;
        map.serialize_entry("dailyBurnSupported", &false)?;
        map.serialize_entry("daily_burn_supported", &false)?;
        map.serialize_entry("dailyBurnReason", "no_balance_samples_today")?;
        map.serialize_entry("daily_burn_reason", "no_balance_samples_today")?;
        map.serialize_entry("activeConnections", &0)?;
        map.serialize_entry("active_connections", &0)?;
        map.serialize_entry("usageSnapshot", &Value::Null)?;
        map.serialize_entry("usage_snapshot", &Value::Null)?;
        map.end()
    }
}

impl AccountView {
    pub(crate) fn channel_id(&self) -> &str {
        &self.channel_id
    }

    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub(crate) fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    pub(crate) fn provider(&self) -> &str {
        &self.provider
    }

    pub(crate) fn pre_enroll_account_id(&self) -> Option<&str> {
        self.pre_enroll_account_id.as_deref()
    }

    pub(crate) fn source_lock(&self) -> &Lock {
        &self.source_lock
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn usage_revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn catalog_credential_fence(&self) -> Option<CatalogCredentialFence> {
        Some(CatalogCredentialFence {
            pre_enrollment_id: self.pre_enroll_account_id.clone()?,
            account_id: self.id.clone(),
            tenant_id: self.tenant_id.clone(),
            provider: self.provider.clone(),
            revision: self.revision,
            generation: self.generation,
            source_lock: self.source_lock.clone(),
        })
    }

    pub(crate) fn status(&self) -> Status {
        self.status
    }

    pub(crate) fn credential_present(&self) -> bool {
        self.credential.present
    }

    /// Credential expiry timestamp (ms), when the runner reported one.
    pub(crate) fn credential_expires_at_ms(&self) -> Option<u64> {
        self.credential.expires_at_ms
    }

    pub(crate) fn dispatch_eligible(&self) -> bool {
        self.dispatch.eligible
    }

    pub(crate) fn needs_relogin(&self) -> bool {
        self.needs_relogin
    }

    pub(crate) fn usage_query_settings(&self) -> &settings::UsageQuerySettings {
        &self.settings.usage_query
    }

    /// Ephemeral grouping by configured destination. Never resolve rotating
    /// pools or retain proxy credentials just to plan a read.
    #[cfg(feature = "sqlite-kv")]
    pub(crate) fn usage_egress(&self) -> String {
        let Some(proxy) = self.settings.proxy.as_ref() else {
            return "system".into();
        };
        match proxy["source"].as_str() {
            Some("pool") => format!("pool:{}", proxy["proxyId"].as_str().unwrap_or_default()),
            Some("custom") => {
                if let Some(url) = proxy["url"]
                    .as_str()
                    .and_then(|raw| reqwest::Url::parse(raw).ok())
                {
                    return format!(
                        "custom:{}:{}",
                        url.host_str().unwrap_or_default(),
                        url.port_or_known_default().unwrap_or_default()
                    );
                }
                format!(
                    "custom:{}:{}",
                    proxy["host"]
                        .as_str()
                        .unwrap_or_default()
                        .to_ascii_lowercase(),
                    proxy["port"].as_u64().unwrap_or_default()
                )
            }
            Some("direct") => "direct".into(),
            Some("rotate") => "rotate".into(),
            _ => "system".into(),
        }
    }

    pub(crate) fn balance_query_settings(&self) -> &settings::BalanceQuerySettings {
        &self.settings.balance_query
    }

    pub(crate) fn created_at_ms(&self) -> u64 {
        self.created_at_ms
    }

    /// Whether a login/renewal session is currently pending for this account.
    pub(crate) fn login_session(&self) -> Option<&SessionView> {
        self.login_session.as_ref()
    }

    fn from_book(book: &Book, account: &Account, now_ms: u64) -> Self {
        let credential = match &account.credential {
            Some(credential) => CredentialStatus {
                present: true,
                version: Some(credential.version),
                updated_at_ms: Some(credential.updated_at_ms),
                expires_at_ms: credential.expires_at_ms,
            },
            None => CredentialStatus {
                present: false,
                version: None,
                updated_at_ms: None,
                expires_at_ms: None,
            },
        };
        Self {
            id: account.id.clone(),
            tenant_id: account.tenant_id.clone(),
            channel_id: account.channel_id.clone(),
            provider: account.provider.clone(),
            pre_enroll_account_id: account.pre_enroll_account_id.clone(),
            label: account.label.clone(),
            group: account.group.clone(),
            needs_relogin: account.needs_relogin
                || account.status == Status::Revoked
                || (account.status == Status::Active && account.credential.is_none()),
            needs_relogin_reason: if account.needs_relogin {
                account.needs_relogin_reason.clone()
            } else {
                None
            },
            settings: account.settings.clone(),
            limiter_states: settings::evaluate_limiter_groups(
                &account.settings.limiter_groups,
                None,
                now_ms,
            )
            .0,
            limiter_blocked: settings::evaluate_limiter_groups(
                &account.settings.limiter_groups,
                None,
                now_ms,
            )
            .1,
            source_lock: account.source_lock.clone(),
            revision: account.revision,
            generation: account.generation,
            status: account.status,
            credential,
            dispatch: account_eligibility(account, now_ms),
            latest_auth_session_failure: latest_auth_session_failure(book, account),
            login_session: pending_session(book, &account.id, now_ms)
                .map(|session| SessionView::from_session(session, now_ms)),
            created_at_ms: account.created_at_ms,
            updated_at_ms: account.updated_at_ms,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateRequest {
    #[serde(default)]
    pub(crate) tenant_id: Option<String>,
    /// Legacy plugin-supply-channel binding. Empty/absent selects the direct
    /// installed-provider-plugin path via `provider`.
    #[serde(default)]
    pub(crate) channel_id: Option<String>,
    /// Installed provider plugin id; required when `channel_id` is absent.
    #[serde(default)]
    pub(crate) provider: Option<String>,
    pub(crate) source_lock: Lock,
    #[serde(default)]
    pub(crate) pre_enroll_account_id: Option<String>,
    #[serde(default)]
    pub(crate) expected_pre_enroll_revision: Option<u64>,
}

/// Optional initial display settings; never used as identity or routing authority.
#[derive(Default)]
pub(crate) struct InitialDisplay {
    pub(crate) label: Option<String>,
    pub(crate) group: Option<String>,
}

fn initial_display_text(value: Option<String>) -> anyhow::Result<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    anyhow::ensure!(valid_account_label(value), Refusal::Input);
    Ok(Some(value.to_owned()))
}

pub(crate) struct CreateInput {
    pub(crate) tenant_id: Option<String>,
    pub(crate) channel_id: String,
    pub(crate) provider: String,
    pub(crate) source_lock: Lock,
    pub(crate) pre_enroll_account_id: Option<String>,
}

pub(crate) struct ActionInput {
    pub(crate) expected_revision: u64,
    pub(crate) actor: String,
}

///
/// 生产写入路径已改走 `apply_account_patch`（标签/分组与设置同事务）；
/// 此方法仅由单元测试直接驱动分组登记逻辑，故标记 dead_code。
#[allow(dead_code)]
pub(crate) struct LabelInput {
    pub(crate) expected_revision: u64,
    pub(crate) actor: String,
    pub(crate) label: Option<String>,
    /// `None` leaves the stored custom group untouched; `Some("")` clears it.
    pub(crate) group: Option<String>,
}

/// Atomic account settings patch. Outer `None` leaves a field unchanged;
/// `Some(None)` clears an optional config field; `Some(Some(value))` sets it.

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BatchAction {
    Enable,
    Disable,
    Revoke,
    /// Permanent deletion. Removes the account even from `PendingLogin`
    /// (never logged in) and `Revoked`; a missing id is `NotFound`.
    Remove,
}

pub(crate) struct BatchItemResult {
    pub(crate) account_id: String,
    pub(crate) result: Result<AccountView, Refusal>,
}

pub(crate) struct BeginInput {
    pub(crate) expected_revision: u64,
    pub(crate) actor: String,
    pub(crate) challenge: LoginChallenge,
    pub(crate) context: String,
    pub(crate) ttl_ms: u64,
}

/// Server-side credential material produced by the plugin runner.
/// Deliberately not `Clone`, `Debug`, `Serialize` or accepted from HTTP JSON.
pub(crate) struct CredentialMaterial(String);

impl CredentialMaterial {
    #[allow(dead_code)] // Constructed by the server-side plugin runner adapter.
    pub(crate) fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    fn valid(&self) -> bool {
        !self.0.is_empty() && self.0.len() <= MAX_CREDENTIAL_BYTES && !self.0.contains('\0')
    }
}

pub(crate) struct CompleteInput {
    pub(crate) credential: CredentialMaterial,
    pub(crate) expires_at_ms: Option<u64>,
}

/// Server-derived receipt binding; contains no credential material and isn't
/// accepted from an HTTP or guest payload.
#[derive(Clone, Debug)]
pub(crate) struct CatalogCredentialFence {
    pre_enrollment_id: String,
    account_id: String,
    tenant_id: String,
    provider: String,
    revision: u64,
    generation: u64,
    source_lock: Lock,
}

impl CatalogCredentialFence {
    pub(crate) fn matches_target(&self, pre_enrollment_id: &str, lock: &Lock) -> bool {
        self.pre_enrollment_id == pre_enrollment_id && self.source_lock == *lock
    }

    /// Reads only sealed-account metadata, under the primary draft's SQLite
    /// write transaction. It never unseals credentials or enters another store.
    pub(crate) fn mutate_guarding_catalog<T, F>(
        self,
        store: &FileStore,
        catalog_key: &str,
        f: F,
    ) -> anyhow::Result<T>
    where
        T: serde::de::DeserializeOwned + Serialize + 'static,
        F: FnOnce(Option<T>, bool) -> anyhow::Result<(T, Vec<(String, Value)>)> + Send + 'static,
    {
        store.mutate_local_with_read_dependency(
            catalog_key,
            KEY,
            move |prior, provider_book: Option<Book>| {
                let unchanged = provider_book
                    .as_ref()
                    .and_then(|book| {
                        book.validate().ok()?;
                        view_for_pre_enrollment(book, &self.pre_enrollment_id, runtime_now_ms())
                            .ok()
                    })
                    .is_some_and(|view| {
                        view.id == self.account_id
                            && view.tenant_id == self.tenant_id
                            && view.provider == self.provider
                            && view.revision == self.revision
                            && view.generation == self.generation
                            && view.source_lock == self.source_lock
                            && view.status() == Status::Active
                            && view.credential_present()
                            && view.dispatch_eligible()
                    });
                f(prior, unchanged)
            },
        )
    }
}

fn view_for_pre_enrollment(
    book: &Book,
    pre_enroll_account_id: &str,
    now_ms: u64,
) -> anyhow::Result<AccountView> {
    let mut matches = book
        .accounts
        .iter()
        .filter(|account| account.pre_enroll_account_id.as_deref() == Some(pre_enroll_account_id));
    let account = matches.next().ok_or(Refusal::NotFound)?;
    anyhow::ensure!(matches.next().is_none(), Refusal::Corrupt);
    Ok(AccountView::from_book(book, account, now_ms))
}

/// Fence job claims and receipt publication against the same sealed account
/// book transaction. Pass only public AccountView projections to the caller.
pub(crate) fn usage_job_transaction<T, R, F>(
    store: &FileStore,
    key: &str,
    f: F,
) -> anyhow::Result<R>
where
    T: serde::de::DeserializeOwned + Serialize + 'static,
    R: Send + 'static,
    F: FnOnce(Option<T>, Vec<AccountView>) -> anyhow::Result<(T, R)> + Send + 'static,
{
    let (send, recv) = std::sync::mpsc::sync_channel(1);
    store.mutate_local_with_read_dependency::<T, Book, _>(key, KEY, move |previous, book| {
        let book = book.unwrap_or_else(Book::new);
        book.validate()?;
        let now = runtime_now_ms();
        let views = book
            .accounts
            .iter()
            .map(|account| AccountView::from_book(&book, account, now))
            .collect();
        let (next, reply) = f(previous, views)?;
        send.send(reply)
            .map_err(|_| anyhow::anyhow!("job transaction interrupted"))?;
        Ok((next, Vec::new()))
    })?;
    Ok(recv.recv()?)
}

pub(crate) struct ProviderAccounts<'a> {
    store: &'a FileStore,
    data_dir: PathBuf,
}

impl<'a> ProviderAccounts<'a> {
    pub(crate) fn new(store: &'a FileStore, data_dir: PathBuf) -> anyhow::Result<Self> {
        anyhow::ensure!(store.supports_plugin_metadata(), Refusal::Storage);
        Ok(Self { store, data_dir })
    }

    /// 新建分组（重名 → `Refusal::Conflict`=409；名字非法 → `Refusal::Input`=400）。
    ///
    /// 分组表是**全局**的一份名字空间（与账号上自由文本 `group` 同域，不按
    /// 租户切分）：重名一律冲突。写入前先跑 `Book::ensure_groups`，把旧数据里
    /// 尚未登记的自由文本分组补进表里，因此"账号上已经有这个名字"也算重名，
    /// 不会造出两个同名组。
    pub(crate) fn create_group(
        &self,
        name: String,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<Vec<AccountGroupView>> {
        let name = name.trim().to_owned();
        anyhow::ensure!(valid_group_name(&name), Refusal::Input);
        anyhow::ensure!(actor_valid(&actor), Refusal::Input);
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.unwrap_or_else(Book::new);
                book.validate()?;
                book.ensure_groups()?;
                anyhow::ensure!(
                    !book.groups.iter().any(|group| group.name == name),
                    Refusal::Conflict
                );
                anyhow::ensure!(book.groups.len() < MAX_GROUPS, Refusal::Capacity);
                let order = book
                    .groups
                    .iter()
                    .map(|group| group.order)
                    .max()
                    .map_or(0, |last| last + 1);
                let event = group_audit(&actor, "group_created", &name, None, now_ms);
                book.groups.push(AccountGroup {
                    name,
                    order,
                    revision: 0,
                });
                book.validate()?;
                Ok((book, event))
            })?;
        Ok(book.group_views())
    }

    /// 分组改名（同时改写所有 `group == 旧名` 的账号）或改显示顺序。
    ///
    /// 改名优先使用列表返回的整组快照；保留旧数字成员版本的兼容语义。
    pub(crate) fn update_group(
        &self,
        name: String,
        rename_to: Option<String>,
        order: Option<u64>,
        expected_revision: Option<GroupRevision>,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<Vec<AccountGroupView>> {
        anyhow::ensure!(rename_to.is_some() || order.is_some(), Refusal::Input);
        let name = name.trim().to_owned();
        anyhow::ensure!(valid_group_name(&name), Refusal::Input);
        anyhow::ensure!(actor_valid(&actor), Refusal::Input);
        let rename_to = match rename_to {
            Some(raw) => {
                let trimmed = raw.trim().to_owned();
                anyhow::ensure!(valid_group_name(&trimmed), Refusal::Input);
                anyhow::ensure!(trimmed != name, Refusal::Input);
                Some(trimmed)
            }
            None => None,
        };
        if rename_to.is_some() {
            match &expected_revision {
                Some(GroupRevision::Snapshot(token)) => anyhow::ensure!(
                    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
                    Refusal::Input
                ),
                Some(GroupRevision::Member(revision)) if *revision != 0 => {}
                _ => return Err(Refusal::Input.into()),
            }
        }
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.ensure_groups()?;
                let index = book
                    .groups
                    .iter()
                    .position(|group| group.name == name)
                    .ok_or(Refusal::NotFound)?;
                let old = book.groups[index].name.clone();
                let mut writes: Vec<(String, Value)> = Vec::new();
                if let Some(target) = rename_to {
                    anyhow::ensure!(
                        !book.groups.iter().any(|group| group.name == target),
                        Refusal::Conflict
                    );
                    let matches = match expected_revision.ok_or(Refusal::Input)? {
                        GroupRevision::Snapshot(token) => {
                            token == book.group_view(&book.groups[index]).revision
                        }
                        GroupRevision::Member(revision) => book.accounts.iter().any(|account| {
                            account.group.as_deref() == Some(old.as_str())
                                && account.revision == revision
                        }),
                    };
                    anyhow::ensure!(matches, Refusal::Conflict);
                    for account in book
                        .accounts
                        .iter_mut()
                        .filter(|account| account.group.as_deref() == Some(old.as_str()))
                    {
                        account.group = Some(target.clone());
                        account.revision =
                            account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                        account.updated_at_ms = now_ms;
                        let (audit_key, event) = audit_event(
                            account,
                            &actor,
                            "group_renamed",
                            json!({"from": old, "to": target}),
                        );
                        writes.push((audit_key, event));
                    }
                    book.groups[index].name = target.clone();
                    book.groups[index].revision = book.groups[index]
                        .revision
                        .checked_add(1)
                        .ok_or(Refusal::Capacity)?;
                    writes.extend(group_audit(
                        &actor,
                        "group_renamed",
                        &target,
                        Some(&old),
                        now_ms,
                    ));
                }
                if let Some(order) = order {
                    book.groups[index].order = order;
                    book.groups[index].revision = book.groups[index]
                        .revision
                        .checked_add(1)
                        .ok_or(Refusal::Capacity)?;
                    let current = book.groups[index].name.clone();
                    writes.extend(group_audit(
                        &actor,
                        "group_reordered",
                        &current,
                        None,
                        now_ms,
                    ));
                }
                book.validate()?;
                Ok((book, writes))
            })?;
        Ok(book.group_views())
    }

    /// 删除分组，并把属于它的账号的 `group` 清空（**账号本身绝不删除**）。
    pub(crate) fn delete_group(
        &self,
        name: String,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<Vec<AccountGroupView>> {
        let name = name.trim().to_owned();
        anyhow::ensure!(valid_group_name(&name), Refusal::Input);
        anyhow::ensure!(actor_valid(&actor), Refusal::Input);
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.ensure_groups()?;
                let index = book
                    .groups
                    .iter()
                    .position(|group| group.name == name)
                    .ok_or(Refusal::NotFound)?;
                book.groups.remove(index);
                let mut writes = group_audit(&actor, "group_deleted", &name, None, now_ms);
                for account in book
                    .accounts
                    .iter_mut()
                    .filter(|account| account.group.as_deref() == Some(name.as_str()))
                {
                    account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                    account.group = None;
                    account.updated_at_ms = now_ms;
                    let (audit_key, event) =
                        audit_event(account, &actor, "group_cleared", json!({"group": name}));
                    writes.push((audit_key, event));
                }
                book.validate()?;
                Ok((book, writes))
            })?;
        Ok(book.group_views())
    }

    fn seal(&self, plaintext: &str) -> anyhow::Result<String> {
        crate::crypto::secret::seal_secret(plaintext, &self.data_dir)
            .map_err(|_| anyhow::Error::from(Refusal::Storage))
    }

    fn read_book(&self) -> anyhow::Result<Book> {
        let book = self.store.get::<Book>(KEY)?.unwrap_or_else(Book::new);
        book.validate()?;
        Ok(book)
    }

    /// Underlying metadata store (used by sibling projections such as sorting).
    pub(crate) fn store(&self) -> &FileStore {
        self.store
    }

    pub(crate) fn list(&self, now_ms: u64) -> anyhow::Result<Vec<AccountView>> {
        let book = self.read_book()?;
        Ok(book
            .ordered_accounts()
            .into_iter()
            .map(|account| AccountView::from_book(&book, account, now_ms))
            .collect())
    }

    /// Admin list/detail projection only, not the runtime/list storage model.
    /// Read the sealed record under its captured tenant/account/generation;
    /// tombstones or malformed legacy records simply have no display profile.
    /// Do not refresh an account, mutate storage, or return plaintext.
    pub(crate) fn display_profile(&self, account: &AccountView) -> Option<AccountDisplayProfile> {
        if !account.credential_present()
            || matches!(account.status(), Status::PendingLogin | Status::Revoked)
        {
            return None;
        }
        let stored = self
            .store
            .get::<StoredCredential>(&credential_key(
                account.tenant_id(),
                account.id(),
                account.generation(),
            ))
            .ok()
            .flatten()?;
        if stored.schema != 1 {
            return None;
        }
        let plaintext =
            crate::crypto::secret::unseal_secret(&stored.envelope, &self.data_dir).ok()?;
        if plaintext.len() > MAX_CREDENTIAL_BYTES {
            return None;
        }
        let record: Value = serde_json::from_str(&plaintext).ok()?;
        display_profile_from_record(account, &record)
    }

    /// 列出分组（按 `order` 升序，附成员数）。只读、无副作用。
    ///
    /// 账号上还没登记进分组表的自由文本分组，在这里**不会**被凭空列出（不给
    /// 读路径造数据）；下一次写操作会把它补登进表。
    pub(crate) fn list_groups(&self) -> anyhow::Result<Vec<AccountGroupView>> {
        let book = self.read_book()?;
        Ok(book.group_views())
    }

    pub(crate) fn get(&self, account_id: &str, now_ms: u64) -> anyhow::Result<AccountView> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.read_book()?;
        let account = book.find_account(account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// 记录插件在 `provider.info`（或 `init` 列表项）中申报的 `error_semantics` 到本地 KV。
    /// 供宿主观测 provider.info 的集成入口与单测调用（AIGX 运行时不自动跑 init 握手）。
    #[allow(dead_code)]
    pub(crate) fn record_provider_info_error_semantics(
        &self,
        descriptor: &Value,
    ) -> anyhow::Result<usize> {
        error_semantics::save_declaration(self.store, descriptor)
    }

    /// 读取已知 provider / 插件在本地 KV 申报的 `error_semantics`。
    pub(crate) fn declared_error_semantics(
        &self,
        provider: &str,
        plugin_id: &str,
    ) -> Vec<error_semantics::DeclaredErrorSemantics> {
        error_semantics::load_declared_for(self.store, &[provider, plugin_id])
    }

    /// 内部回写接口：设置或清除持久化 `needs_relogin` 标记（`reason = None` 表示清除）。
    ///
    /// - 围栏在账号当前 `generation` 与 `Active` 状态：若期间用户已重新登录写入新凭证
    ///   （generation 递增），本次回写返回 `Conflict` 不落库，绝不把旧失败盖到新凭证上。
    /// - 状态未变化时不递增 `revision`、不写审计行（幂等）；变化时递增 `revision` 但不改
    ///   `generation`/`credential.version`，不破坏凭证代际 CAS。
    pub(crate) fn set_needs_relogin(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
        reason: Option<&str>,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && expected_generation >= 1,
            Refusal::Input
        );
        let reason = reason.map(error_semantics::sanitize_reason);
        let tenant_in = tenant_id.to_owned();
        let id_in = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let account = book
                    .accounts
                    .iter_mut()
                    .find(|account| account.id == id_in && account.tenant_id == tenant_in)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    account.generation == expected_generation && account.status == Status::Active,
                    Refusal::Conflict
                );
                let target_flag = reason.is_some();
                let target_reason = reason.clone();
                let changed = account.needs_relogin != target_flag
                    || account.needs_relogin_reason != target_reason
                    || (!target_flag && account.refresh_token_invalid_streak != 0);
                if !changed {
                    return Ok((book, Vec::new()));
                }
                account.needs_relogin = target_flag;
                account.needs_relogin_reason = target_reason;
                if !target_flag {
                    account.refresh_token_invalid_streak = 0;
                }
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.updated_at_ms = now_ms;
                let (audit_key, event) = audit_event(
                    account,
                    "system:credential",
                    if target_flag {
                        "needs_relogin_set"
                    } else {
                        "needs_relogin_cleared"
                    },
                    json!({"needs_relogin": target_flag}),
                );
                book.validate()?;
                Ok((book, vec![(audit_key, event)]))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// WB 12153 非吊销型连续失败累计：达阈值才标 `needs_relogin`，避免一次抖动误杀。
    fn bump_refresh_token_invalid_streak(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
        now_ms: u64,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && expected_generation >= 1,
            Refusal::Input
        );
        let tenant_in = tenant_id.to_owned();
        let id_in = account_id.to_owned();
        self.store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let account = book
                    .accounts
                    .iter_mut()
                    .find(|account| account.id == id_in && account.tenant_id == tenant_in)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    account.generation == expected_generation && account.status == Status::Active,
                    Refusal::Conflict
                );
                if account.needs_relogin {
                    return Ok((book, Vec::new()));
                }
                let streak = account.refresh_token_invalid_streak.saturating_add(1);
                account.refresh_token_invalid_streak = streak;
                account.updated_at_ms = now_ms;
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                let mut writes = Vec::new();
                if streak >= error_semantics::WB_12153_RELOGIN_THRESHOLD {
                    account.needs_relogin = true;
                    account.needs_relogin_reason = Some(error_semantics::sanitize_reason(
                        "上游刷新令牌连续校验失败（12153），请重新登录账号",
                    ));
                    let (audit_key, event) = audit_event(
                        account,
                        "system:credential",
                        "needs_relogin_set",
                        json!({"needs_relogin": true, "wb_12153": true}),
                    );
                    writes.push((audit_key, event));
                }
                book.validate()?;
                Ok((book, writes))
            })?;
        Ok(())
    }

    /// 续期失败后的内部语义判定与 `needs_relogin` 持久回写（best-effort，不回退主错误）。
    #[allow(clippy::too_many_arguments)]
    fn note_renewal_failure(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
        provider: &str,
        plugin_id: &str,
        driver_code: &str,
        safe_code: &str,
        diagnostic: Option<&Value>,
        now_ms: u64,
    ) {
        let mut effective_code = driver_code.to_string();
        let (mut status, mut upstream_code, message) =
            error_semantics::diagnostic_fields(diagnostic);
        if let Some(meta) = crate::plugin_runtime::parse_provider_http_metadata(driver_code) {
            status.get_or_insert(meta.status);
            upstream_code = upstream_code.or(meta.upstream_code);
            if let Some(code) = meta.code {
                effective_code = code;
            }
        } else if let Some(diag_code) = diagnostic
            .and_then(|value| value.get("code"))
            .and_then(Value::as_str)
            .filter(|code| !code.trim().is_empty())
        {
            effective_code = diag_code.to_string();
        }
        let declared = error_semantics::load_declared_for(self.store, &[provider, plugin_id]);
        let assessment =
            error_semantics::assess_refresh_failure(&error_semantics::RefreshFailureInput {
                provider_code: effective_code.as_str(),
                safe_driver_code: Some(safe_code),
                status,
                upstream_code,
                message: message.as_deref(),
                explicit_semantic: error_semantics::explicit_semantic_from(diagnostic),
                declared: if declared.is_empty() {
                    None
                } else {
                    Some(&declared)
                },
            });
        if assessment.wb_12153_transient {
            if let Err(error) = self.bump_refresh_token_invalid_streak(
                tenant_id,
                account_id,
                expected_generation,
                now_ms,
            ) {
                tracing::debug!("[ProviderAccounts] skip transient 12153 streak write: {error}");
            }
        } else if assessment.relogin_required {
            if let Err(error) = self.set_needs_relogin(
                tenant_id,
                account_id,
                expected_generation,
                Some(&assessment.reason),
                now_ms,
            ) {
                tracing::debug!("[ProviderAccounts] skip needs_relogin write: {error}");
            }
        }
    }

    pub(crate) fn tenant_of(&self, account_id: &str) -> anyhow::Result<String> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.read_book()?;
        Ok(book.find_account(account_id)?.tenant_id.clone())
    }

    #[cfg(test)]
    pub(crate) fn create(
        &self,
        input: CreateInput,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        self.create_inner(input, None, actor, now_ms, false, InitialDisplay::default())
    }

    #[cfg(test)]
    pub(crate) fn create_with_mapping_revision(
        &self,
        input: CreateInput,
        expected: Option<u64>,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        self.create_gated(
            input,
            expected,
            actor,
            now_ms,
            false,
            InitialDisplay::default(),
        )
    }

    /// Direct plugin binding: the API layer has already verified
    /// `input.source_lock` against the installed plugin's recorded package
    /// evidence (derived from the install record, or a recorded local KV
    /// source lock). The local KV list is only populated by offline imports,
    /// so it is not required for this path.
    pub(crate) fn create_plugin_bound(
        &self,
        input: CreateInput,
        expected: Option<u64>,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        self.create_gated(
            input,
            expected,
            actor,
            now_ms,
            true,
            InitialDisplay::default(),
        )
    }

    pub(crate) fn create_gated(
        &self,
        input: CreateInput,
        expected: Option<u64>,
        actor: String,
        now_ms: u64,
        installed_evidence: bool,
        display: InitialDisplay,
    ) -> anyhow::Result<AccountView> {
        match (input.pre_enroll_account_id.as_ref(), expected) {
            (None, None) => {
                self.create_inner(input, None, actor, now_ms, installed_evidence, display)
            }
            (Some(_), Some(revision)) if revision > 0 => self.create_inner(
                input,
                Some(revision),
                actor,
                now_ms,
                installed_evidence,
                display,
            ),
            _ => Err(Refusal::Input.into()),
        }
    }

    fn create_inner(
        &self,
        input: CreateInput,
        expected_mapping_revision: Option<u64>,
        actor: String,
        now_ms: u64,
        installed_evidence: bool,
        display: InitialDisplay,
    ) -> anyhow::Result<AccountView> {
        let tenant_id = input.tenant_id.unwrap_or_else(|| DEFAULT_TENANT.to_owned());
        anyhow::ensure!(
            valid_tenant(&tenant_id)
                && (input.channel_id.is_empty() || valid_channel(&input.channel_id))
                && valid_provider(&input.provider)
                && actor_valid(&actor)
                && input
                    .pre_enroll_account_id
                    .as_deref()
                    .is_none_or(canonical_uuid),
            Refusal::Input
        );
        anyhow::ensure!(
            installed_evidence || source_locks::list(self.store)?.contains(&input.source_lock),
            Refusal::EvidenceMissing
        );
        let id = Uuid::new_v4().to_string();
        let account = Account {
            id,
            tenant_id,
            channel_id: input.channel_id,
            provider: input.provider,
            pre_enroll_account_id: input.pre_enroll_account_id,
            label: initial_display_text(display.label)?,
            group: initial_display_text(display.group)?,
            settings: settings::AccountSettings::default(),
            source_lock: input.source_lock,
            revision: 1,
            generation: 1,
            status: Status::PendingLogin,
            credential: None,
            needs_relogin: false,
            needs_relogin_reason: None,
            refresh_token_invalid_streak: 0,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
        };
        let event = audit_event(&account, &actor, "created", json!({}));
        let created_id = account.id.clone();
        let created_order_id = account.id.clone();
        let mapping = account.pre_enroll_account_id.clone();
        let lock = account.source_lock.clone();
        let insert = move |prior: Option<Book>| {
            let mut book = prior.unwrap_or_else(Book::new);
            book.validate()?;
            anyhow::ensure!(
                book.accounts.len() < MAX_ACCOUNTS
                    && book.accounts.iter().all(|row| row.id != account.id),
                Refusal::Capacity
            );
            let duplicate_pre_enroll =
                account
                    .pre_enroll_account_id
                    .as_deref()
                    .is_some_and(|pre_enroll_id| {
                        book.accounts
                            .iter()
                            .any(|row| row.pre_enroll_account_id.as_deref() == Some(pre_enroll_id))
                    });
            anyhow::ensure!(!duplicate_pre_enroll, Refusal::Conflict);
            let has_group = account.group.is_some();
            book.accounts.push(account);
            if has_group {
                book.ensure_groups()?;
            }
            book.order.push(created_order_id);
            Ok((book, vec![event]))
        };
        let book = if let Some(revision) = expected_mapping_revision {
            let id = mapping.ok_or(Refusal::Input)?;
            self.store.mutate_local_with_read_dependency(
                KEY,
                super::account_registry::KEY,
                move |prior, dependency: Option<super::account_registry::Book>| {
                    let registry = dependency.ok_or(Refusal::Conflict)?;
                    anyhow::ensure!(
                        registry.accepts_provider_binding(&id, revision, &lock)?,
                        Refusal::Conflict
                    );
                    insert(prior)
                },
            )?
        } else {
            self.store.mutate_with_replace_writes(KEY, insert)?
        };
        let account = book.find_account(&created_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Repair an unmapped provider account by creating a fresh, unpublished
    /// model catalog for its exact source. Never adopt an existing catalog,
    /// transfer a credential, change generation, or write routing state.
    pub(crate) fn link_private_catalog(
        &self,
        account_id: &str,
        current_channel_provider: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            canonical_uuid(account_id)
                && valid_provider(current_channel_provider)
                && input.expected_revision > 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let provider = current_channel_provider.to_owned();
        let link_account_id = account_id.to_owned();
        let expected_revision = input.expected_revision;
        let link_actor = input.actor;
        let book = self.store.mutate_local_with_linked_snapshot(
            KEY,
            super::account_registry::KEY,
            move |prior: Option<Book>, registry: Option<super::account_registry::Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                anyhow::ensure!(
                    !book.sessions.values().any(|session| {
                        session.account_id == link_account_id
                            && effective_session_phase(session, now_ms) == SessionPhase::Pending
                    }),
                    Refusal::Conflict
                );
                // The live-session check proves any remaining raw pending
                // sessions for this account are expired. Persist the canonical
                // terminal state before updating the account's revision.
                book.cancel_pending_sessions(&link_account_id, SessionPhase::Expired);
                let account = book
                    .accounts
                    .iter_mut()
                    .find(|account| account.id == link_account_id)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    account.revision == expected_revision
                        && account.pre_enroll_account_id.is_none()
                        && account.status != Status::Revoked
                        && account.provider == provider,
                    Refusal::Conflict
                );
                let (registry, catalog_id, catalog_event) =
                    super::account_registry::Book::prepare_private_binding(
                        registry,
                        account.source_lock.clone(),
                        &link_actor,
                    )
                    .map_err(|error| {
                        use super::account_registry::Refusal as CatalogRefusal;
                        if matches!(
                            error.downcast_ref::<CatalogRefusal>(),
                            Some(CatalogRefusal::Capacity)
                        ) {
                            anyhow::Error::from(Refusal::Capacity)
                        } else {
                            error
                        }
                    })?;
                account.pre_enroll_account_id = Some(catalog_id.clone());
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.updated_at_ms = now_ms;
                let event = audit_event(
                    account,
                    &link_actor,
                    "private_catalog_linked",
                    json!({ "pre_enroll_account_id": catalog_id }),
                );
                book.validate()?;
                Ok((book, registry, vec![catalog_event, event]))
            },
        )?;
        super::account_registry::invalidate_cached_book(self.store);
        let account = book.find_account(account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Finds the provider account explicitly mapped to a pre-enrollment account.
    #[allow(dead_code)] // Consumed by the routing/runtime adapter integration; exercised by tests.
    pub(crate) fn find_by_pre_enrollment(
        &self,
        pre_enroll_account_id: &str,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(canonical_uuid(pre_enroll_account_id), Refusal::Input);
        let book = self.read_book()?;
        view_for_pre_enrollment(&book, pre_enroll_account_id, now_ms)
    }

    pub(crate) fn login_preconditions(
        &self,
        account_id: &str,
        expected_revision: u64,
        now_ms: u64,
    ) -> anyhow::Result<()> {
        let book = self.read_book()?;
        let account = book.find_account(account_id)?;
        anyhow::ensure!(
            expected_revision != 0
                && account.revision == expected_revision
                && account.status != Status::Revoked,
            Refusal::Conflict
        );
        anyhow::ensure!(
            pending_session(&book, account_id, now_ms).is_none(),
            Refusal::Conflict
        );
        Ok(())
    }

    pub(crate) fn renewal_preconditions(
        &self,
        account_id: &str,
        expected_revision: u64,
        now_ms: u64,
    ) -> anyhow::Result<()> {
        let book = self.read_book()?;
        let account = book.find_account(account_id)?;
        anyhow::ensure!(
            expected_revision != 0
                && account.revision == expected_revision
                && account.status == Status::Active
                && account.credential.is_some(),
            Refusal::Conflict
        );
        anyhow::ensure!(
            pending_session(&book, account_id, now_ms).is_none(),
            Refusal::Conflict
        );
        Ok(())
    }

    /// Creates a server-side login session. Called by the trusted runner
    /// integration after the plugin produces its first structured challenge.
    pub(crate) fn begin_login(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: BeginInput,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        self.begin_session(SessionKind::Login, tenant_id, account_id, input, now_ms)
    }

    /// Creates a server-side renewal session fenced to the current credential
    /// generation. Only active accounts with a stored credential qualify.
    #[allow(dead_code)] // Exercised by unit tests; direct renewals go through renew_flow.
    pub(crate) fn begin_renewal(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: BeginInput,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        self.begin_session(SessionKind::Renewal, tenant_id, account_id, input, now_ms)
    }

    fn begin_session(
        &self,
        kind: SessionKind,
        tenant_id: &str,
        account_id: &str,
        input: BeginInput,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor)
                && input.challenge.valid()
                && !input.context.is_empty()
                && input.context.len() <= MAX_CONTEXT_BYTES
                && (1..=MAX_SESSION_TTL_MS).contains(&input.ttl_ms),
            Refusal::Input
        );
        let expires_at_ms = now_ms.checked_add(input.ttl_ms).ok_or(Refusal::Input)?;
        let context_envelope = self.seal(&input.context)?;
        let session_id = Uuid::new_v4().to_string();
        let tenant = tenant_id.to_owned();
        let account = account_id.to_owned();
        let actor = input.actor;
        let expected_revision = input.expected_revision;
        let challenge = input.challenge;
        let created_id = session_id.clone();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account = book.find_tenant_account(&tenant, &account)?;
                anyhow::ensure!(
                    account.revision == expected_revision
                        && (match kind {
                            SessionKind::Login => account.status != Status::Revoked,
                            SessionKind::Renewal =>
                                account.status == Status::Active && account.credential.is_some(),
                        }),
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    pending_session(&book, &account.id, now_ms).is_none(),
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    book.sessions.len() < MAX_SESSIONS
                        || book
                            .sessions
                            .values()
                            .any(|s| s.phase != SessionPhase::Pending),
                    Refusal::Capacity
                );
                let session = Session {
                    id: session_id,
                    tenant_id: account.tenant_id.clone(),
                    account_id: account.id.clone(),
                    kind,
                    phase: SessionPhase::Pending,
                    expected_revision: account.revision,
                    expected_generation: account.generation,
                    created_at_ms: now_ms,
                    expires_at_ms,
                    context_envelope,
                    challenge,
                    failure_code: None,
                };
                let action = match kind {
                    SessionKind::Login => "login_started",
                    SessionKind::Renewal => "renewal_started",
                };
                let (key, mut event) = audit_event(account, &actor, action, json!({}));
                event["session_id"] = json!(session.id);
                event["session_kind"] = json!(session.kind);
                book.sessions.insert(session.id.clone(), session);
                book.prune_sessions();
                Ok((book, vec![(key, event)]))
            })?;
        let session = book.sessions.get(&created_id).ok_or(Refusal::Corrupt)?;
        Ok(SessionView::from_session(session, now_ms))
    }

    pub(crate) fn session_context(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        now_ms: u64,
    ) -> anyhow::Result<String> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && canonical_uuid(session_id),
            Refusal::Input
        );
        let book = self.read_book()?;
        let session = book.sessions.get(session_id).ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            session.tenant_id == tenant_id
                && session.account_id == account_id
                && effective_session_phase(session, now_ms) == SessionPhase::Pending,
            Refusal::Conflict
        );
        crate::crypto::secret::unseal_secret(&session.context_envelope, &self.data_dir)
            .map_err(|_| anyhow::Error::from(Refusal::Storage))
    }

    pub(crate) fn cancel_session(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && canonical_uuid(session_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let session_id_owned = session_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    book.accounts[account_index].tenant_id == tenant,
                    Refusal::NotFound
                );
                anyhow::ensure!(
                    book.accounts[account_index].revision == input.expected_revision,
                    Refusal::Conflict
                );
                let (session_id_value, session_kind) = {
                    let session = book
                        .sessions
                        .get_mut(&session_id_owned)
                        .ok_or(Refusal::NotFound)?;
                    anyhow::ensure!(
                        session.account_id == account_id_owned && session.tenant_id == tenant,
                        Refusal::NotFound
                    );
                    anyhow::ensure!(session.phase == SessionPhase::Pending, Refusal::Conflict);
                    session.phase = SessionPhase::Cancelled;
                    session.context_envelope.clear();
                    (session.id.clone(), session.kind)
                };
                let action = match session_kind {
                    SessionKind::Login => "login_cancelled",
                    SessionKind::Renewal => "renewal_cancelled",
                };
                let (key, mut event) = audit_event(
                    &book.accounts[account_index],
                    &input.actor,
                    action,
                    json!({}),
                );
                event["session_id"] = json!(session_id_value);
                event["session_kind"] = json!(session_kind);
                Ok((book, vec![(key, event)]))
            })?;
        Ok(SessionView::from_session(
            book.sessions
                .get(session_id)
                .ok_or_else(|| anyhow::Error::from(Refusal::Corrupt))?,
            now_ms,
        ))
    }

    pub(crate) fn fail_session(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        failure_code: &str,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && canonical_uuid(session_id)
                && failure_code_valid(failure_code),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let session_id_owned = session_id.to_owned();
        let code = failure_code.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    book.accounts[account_index].tenant_id == tenant,
                    Refusal::NotFound
                );
                let (session_id_value, session_kind, failure_code) = {
                    let session = book
                        .sessions
                        .get_mut(&session_id_owned)
                        .ok_or(Refusal::NotFound)?;
                    anyhow::ensure!(
                        session.account_id == account_id_owned && session.tenant_id == tenant,
                        Refusal::NotFound
                    );
                    anyhow::ensure!(session.phase == SessionPhase::Pending, Refusal::Conflict);
                    session.phase = SessionPhase::Failed;
                    session.failure_code = Some(code);
                    session.context_envelope.clear();
                    (
                        session.id.clone(),
                        session.kind,
                        session.failure_code.clone(),
                    )
                };
                let (key, mut event) = audit_event(
                    &book.accounts[account_index],
                    "system:runner",
                    "session_failed",
                    json!({}),
                );
                event["session_id"] = json!(session_id_value);
                event["session_kind"] = json!(session_kind);
                event["failure_code"] = json!(failure_code);
                Ok((book, vec![(key, event)]))
            })?;
        Ok(SessionView::from_session(
            book.sessions
                .get(session_id)
                .ok_or_else(|| anyhow::Error::from(Refusal::Corrupt))?,
            now_ms,
        ))
    }

    /// Applies a server-side login or renewal outcome only if the account is
    /// still on the exact revision and generation captured when the session
    /// started. A revoked/disabled or renewed account rejects late results and
    /// writes nothing.
    pub(crate) fn complete_session(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        input: CompleteInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && canonical_uuid(session_id)
                && input.credential.valid()
                && input.expires_at_ms.is_none_or(|expires| expires > 0),
            Refusal::Input
        );
        let envelope = self.seal(input.credential.as_str())?;
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let session_id_owned = session_id.to_owned();
        let expires_at_ms = input.expires_at_ms;
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(account.tenant_id == tenant, Refusal::NotFound);
                let session = book
                    .sessions
                    .get_mut(&session_id_owned)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    session.account_id == account_id_owned && session.tenant_id == tenant,
                    Refusal::NotFound
                );
                anyhow::ensure!(
                    session.phase == SessionPhase::Pending
                        && now_ms < session.expires_at_ms
                        && session.expected_revision == account.revision
                        && session.expected_generation == account.generation,
                    Refusal::Conflict
                );
                match session.kind {
                    SessionKind::Login => {
                        anyhow::ensure!(account.status != Status::Revoked, Refusal::Conflict);
                    }
                    SessionKind::Renewal => {
                        anyhow::ensure!(
                            account.status == Status::Active && account.credential.is_some(),
                            Refusal::Conflict
                        );
                    }
                }
                let previous_key = account
                    .credential
                    .as_ref()
                    .map(|_| credential_key(&account.tenant_id, &account.id, account.generation));
                let new_generation = account.generation.checked_add(1).ok_or(Refusal::Capacity)?;
                let new_revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                if session.kind == SessionKind::Login && account.status == Status::PendingLogin {
                    account.status = if account.settings.desired_enabled == Some(false) {
                        Status::Disabled
                    } else {
                        Status::Active
                    };
                    account.settings.desired_enabled = None;
                }
                account.generation = new_generation;
                account.revision = new_revision;
                account.credential = Some(CredentialRef {
                    generation: new_generation,
                    version: new_generation,
                    updated_at_ms: now_ms,
                    expires_at_ms,
                });
                clear_relogin_state(account);
                account.updated_at_ms = now_ms;
                let new_key = credential_key(&account.tenant_id, &account.id, new_generation);
                let stored = serde_json::to_value(StoredCredential {
                    schema: 1,
                    envelope,
                })?;
                let action = match session.kind {
                    SessionKind::Login => "login_completed",
                    SessionKind::Renewal => "renewal_completed",
                };
                let (audit_key, mut event) =
                    audit_event(account, "system:runner", action, json!({}));
                event["session_id"] = json!(session.id);
                event["session_kind"] = json!(session.kind);
                event["credential_version"] = json!(new_generation);
                session.phase = SessionPhase::Completed;
                session.context_envelope.clear();
                let mut writes = vec![(new_key, stored), (audit_key, event)];
                if let Some(old_key) = previous_key {
                    writes.push((old_key, tombstone()));
                }
                Ok((book, writes))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    pub(crate) fn revoke(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                // 先补登记账号自定义分组（需要 &mut Book），再取账号的可变借用，避免双重可变借用。
                book.ensure_groups()?;
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(account.tenant_id == tenant, Refusal::NotFound);
                anyhow::ensure!(
                    account.revision == input.expected_revision
                        && account.status != Status::Revoked,
                    Refusal::Conflict
                );
                let previous_key =
                    credential_key(&account.tenant_id, &account.id, account.generation);
                account.status = Status::Revoked;
                account.credential = None;
                account.generation = account.generation.checked_add(1).ok_or(Refusal::Capacity)?;
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.updated_at_ms = now_ms;
                let (audit_key, event) = audit_event(account, &input.actor, "revoked", json!({}));
                book.cancel_pending_sessions(&account_id_owned, SessionPhase::Revoked);
                Ok((book, vec![(previous_key, tombstone()), (audit_key, event)]))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    pub(crate) fn disable(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                // 先补登记账号自定义分组（需要 &mut Book），再取账号的可变借用，避免双重可变借用。
                book.ensure_groups()?;
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(account.tenant_id == tenant, Refusal::NotFound);
                anyhow::ensure!(
                    account.revision == input.expected_revision
                        && account.status == Status::Active
                        && account.credential.is_some(),
                    Refusal::Conflict
                );
                account.status = Status::Disabled;
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.updated_at_ms = now_ms;
                let (audit_key, event) = audit_event(account, &input.actor, "disabled", json!({}));
                book.cancel_pending_sessions(&account_id_owned, SessionPhase::Cancelled);
                Ok((book, vec![(audit_key, event)]))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    pub(crate) fn enable(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                // 先补登记账号自定义分组（需要 &mut Book），再取账号的可变借用，避免双重可变借用。
                book.ensure_groups()?;
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(account.tenant_id == tenant, Refusal::NotFound);
                anyhow::ensure!(
                    account.revision == input.expected_revision
                        && account.status == Status::Disabled
                        && account.credential.is_some(),
                    Refusal::Conflict
                );
                account.status = Status::Active;
                account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.updated_at_ms = now_ms;
                let (audit_key, event) = audit_event(account, &input.actor, "enabled", json!({}));
                Ok((book, vec![(audit_key, event)]))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Delete one account outright (A2A `DELETE /api/accounts/:id`).
    ///
    /// The returned view is the account as it stood before deletion, the same
    /// shape callers already get from `revoke`. Everything keyed by the account
    /// id goes with it: the live server-side credential is tombstoned, every
    /// login/renewal session for the id is dropped, and the id leaves both
    /// `accounts` and the display `order`. `Book::validate` requires each stored
    /// session to resolve to an existing account, so sessions cannot be kept as
    /// terminal rows — they are removed together with the account.
    pub(crate) fn remove(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        // The store only hands back the next `Book`; the pre-deletion view the
        // API returns travels out of the transaction through this channel, so it
        // is produced under the same write lock as the deletion itself.
        let (send, recv) = std::sync::mpsc::sync_channel(1);
        self.store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    book.accounts[account_index].tenant_id == tenant,
                    Refusal::NotFound
                );
                anyhow::ensure!(
                    book.accounts[account_index].revision == input.expected_revision,
                    Refusal::Conflict
                );
                // Take the row out first so the view describes the account as it
                // stood before deletion, then purge everything keyed by its id.
                let account = book.accounts.remove(account_index);
                let credential_key_before =
                    credential_key(&account.tenant_id, &account.id, account.generation);
                // Built before the sessions are detached, from a book that no
                // longer holds the row: the projection keeps the account's own
                // fields and loses only its `login_session` (already absent by
                // then), which is what "the account as it stood" means here.
                let view = AccountView::from_book(&book, &account, now_ms);
                let mut writes: Vec<(String, Value)> = Vec::new();
                if account.credential.is_some() {
                    writes.push((credential_key_before, tombstone()));
                }
                let (audit_key, event) = audit_event(&account, &input.actor, "removed", json!({}));
                writes.push((audit_key, event));
                book.order.retain(|id| id != &account.id);
                // `validate` requires every session to resolve to a live account,
                // so pending and terminal sessions for this id all go.
                book.sessions
                    .retain(|_, session| session.account_id != account.id);
                book.ensure_groups()?;
                book.validate()?;
                send.send(view)
                    .map_err(|_| anyhow::anyhow!("removed account view dropped"))?;
                Ok((book, writes))
            })?;
        Ok(recv.recv()?)
    }

    /// Set or clear the admin display label. Uses the same CAS revision fence
    /// as every other account mutation and never touches credential material.
    ///
    /// 生产写入路径已改走 `apply_account_patch`（标签/分组与设置同事务）；
    /// 此方法仅由单元测试直接驱动分组登记逻辑，故标记 dead_code。
    #[allow(dead_code)]
    pub(crate) fn set_label(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: LabelInput,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            input.label.is_some() || input.group.is_some(),
            Refusal::Input
        );
        let normalized = match input.label {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Some(None)
                } else {
                    anyhow::ensure!(valid_account_label(trimmed), Refusal::Input);
                    Some(Some(trimmed.to_owned()))
                }
            }
            None => None,
        };
        let normalized_group = match input.group {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Some(None)
                } else {
                    anyhow::ensure!(valid_account_label(trimmed), Refusal::Input);
                    Some(Some(trimmed.to_owned()))
                }
            }
            None => None,
        };
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor),
            Refusal::Input
        );
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                // 分组名是自由文本：写 label/group 时顺手把新组登记进分组表，
                // 保证落盘后「账号有组」必然对应「分组表里有这个组」。
                book.ensure_groups()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                // 先补登记账号自定义分组（需要 &mut Book），再取账号的可变借用，避免双重可变借用。
                book.ensure_groups()?;
                // 账号字段写入与校验收进作用域：结束后借用消失，才能再次借 &mut Book
                // 补登记这次新落下的分组名（必须在写 account.group 之后补）。
                {
                    let account = &mut book.accounts[account_index];
                    anyhow::ensure!(account.tenant_id == tenant, Refusal::NotFound);
                    anyhow::ensure!(
                        account.revision == input.expected_revision
                            && account.status != Status::Revoked,
                        Refusal::Conflict
                    );
                    if let Some(label) = normalized {
                        account.label = label;
                    }
                    if let Some(group) = normalized_group {
                        account.group = group;
                    }
                    account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                    account.updated_at_ms = now_ms;
                }
                book.ensure_groups()?;
                let account = &mut book.accounts[account_index];
                let (audit_key, event) = audit_event(account, &input.actor, "labeled", json!({}));
                Ok((book, vec![(audit_key, event)]))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Replace the admin display order. `queue` must be an exact permutation of
    /// the current account ids; the response is the reordered list.
    pub(crate) fn reorder(
        &self,
        queue: Vec<String>,
        now_ms: u64,
    ) -> anyhow::Result<Vec<AccountView>> {
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                anyhow::ensure!(
                    queue.len() <= MAX_ACCOUNTS
                        && queue.iter().all(|id| canonical_uuid(id))
                        && queue
                            .iter()
                            .enumerate()
                            .all(|(index, id)| !queue[..index].contains(id)),
                    Refusal::Input
                );
                anyhow::ensure!(
                    queue.len() == book.accounts.len()
                        && queue
                            .iter()
                            .all(|id| book.accounts.iter().any(|account| account.id == *id)),
                    Refusal::Conflict
                );
                book.order = queue;
                Ok((book, Vec::new()))
            })?;
        Ok(book
            .ordered_accounts()
            .into_iter()
            .map(|account| AccountView::from_book(&book, account, now_ms))
            .collect())
    }

    /// Reorder only this provider's existing slots. Read the saved policy and
    /// current account book in the same SQLite write transaction.
    pub(crate) fn reorder_provider_by_policy<T, F>(
        &self,
        provider: String,
        expected_members: Vec<String>,
        policy_key: &str,
        now_ms: u64,
        plan: F,
    ) -> anyhow::Result<Vec<AccountView>>
    where
        T: serde::de::DeserializeOwned + 'static,
        F: FnOnce(Option<T>, &[AccountView]) -> anyhow::Result<Vec<String>> + Send + 'static,
    {
        let target = provider.clone();
        let book = self.store.mutate_local_with_read_dependency(
            KEY,
            policy_key,
            move |prior: Option<Book>, policy: Option<T>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let ordered = book.ordered_accounts();
                let members: Vec<_> = ordered
                    .iter()
                    .filter(|a| a.provider == provider)
                    .map(|a| AccountView::from_book(&book, a, now_ms))
                    .collect();
                anyhow::ensure!(
                    !members.is_empty()
                        && members
                            .iter()
                            .map(AccountView::id)
                            .eq(expected_members.iter().map(String::as_str)),
                    Refusal::Conflict
                );
                let sorted = plan(policy, &members)?;
                let mut ids = sorted.iter().collect::<std::collections::BTreeSet<_>>();
                anyhow::ensure!(
                    ids.len() == sorted.len()
                        && sorted.len() == expected_members.len()
                        && expected_members.iter().all(|id| ids.remove(id)),
                    Refusal::Input
                );
                let mut replacement = sorted.into_iter();
                let queue = ordered
                    .iter()
                    .map(|account| {
                        if account.provider == provider {
                            replacement.next().ok_or(Refusal::Conflict)
                        } else {
                            Ok(account.id.clone())
                        }
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                book.order = queue;
                Ok((book, vec![]))
            },
        )?;
        Ok(book
            .ordered_accounts()
            .into_iter()
            .filter(|a| a.provider == target)
            .map(|a| AccountView::from_book(&book, a, now_ms))
            .collect())
    }

    /// Apply one synchronous state action to several accounts. Each item is
    /// fenced by its own `expected_revision`; failures are reported per item
    /// instead of aborting the whole batch.
    pub(crate) fn apply_batch(
        &self,
        action: BatchAction,
        items: Vec<(String, u64)>,
        actor: String,
        now_ms: u64,
    ) -> anyhow::Result<Vec<BatchItemResult>> {
        anyhow::ensure!(
            !items.is_empty() && items.len() <= MAX_ACCOUNTS && actor_valid(&actor),
            Refusal::Input
        );
        let mut seen = HashSet::new();
        for (account_id, revision) in &items {
            anyhow::ensure!(
                canonical_uuid(account_id) && *revision != 0 && seen.insert(account_id.as_str()),
                Refusal::Input
            );
        }
        let mut results = Vec::with_capacity(items.len());
        for (account_id, revision) in items {
            let input = ActionInput {
                expected_revision: revision,
                actor: actor.clone(),
            };
            let outcome = (|| -> anyhow::Result<AccountView> {
                let tenant = self.tenant_of(&account_id)?;
                match action {
                    BatchAction::Enable => self.enable(&tenant, &account_id, input, now_ms),
                    BatchAction::Disable => self.disable(&tenant, &account_id, input, now_ms),
                    BatchAction::Revoke => self.revoke(&tenant, &account_id, input, now_ms),
                    BatchAction::Remove => self.remove(&tenant, &account_id, input, now_ms),
                }
            })();
            let result = match outcome {
                Ok(view) => Ok(view),
                Err(error) => Err(error
                    .downcast_ref::<Refusal>()
                    .copied()
                    .unwrap_or(Refusal::Storage)),
            };
            results.push(BatchItemResult { account_id, result });
        }
        Ok(results)
    }

    /// Read-only dispatch eligibility for every account bound to one plugin
    /// channel/provider. Computed from the current book on every call so
    /// revocation/disable takes effect immediately for new dispatches.
    #[allow(dead_code)] // Consumed by the routing integration; exercised by unit tests.
    pub(crate) fn channel_dispatch_accounts(
        &self,
        tenant_id: &str,
        channel_id: &str,
        provider: &str,
        now_ms: u64,
    ) -> anyhow::Result<Vec<DispatchEligibility>> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && valid_channel(channel_id) && valid_provider(provider),
            Refusal::Input
        );
        let book = self.read_book()?;
        Ok(book
            .accounts
            .iter()
            .filter(|account| {
                account.tenant_id == tenant_id
                    && account.channel_id == channel_id
                    && account.provider == provider
            })
            .map(|account| account_eligibility(account, now_ms))
            .collect())
    }

    /// Checks a route binding pinned to an account generation. A stale
    /// generation or a revoked/disabled account is denied immediately.
    #[allow(dead_code)] // Consumed by the routing integration; exercised by unit tests.
    pub(crate) fn bound_dispatch(
        &self,
        tenant_id: &str,
        account_id: &str,
        generation: u64,
        now_ms: u64,
    ) -> anyhow::Result<DispatchEligibility> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id),
            Refusal::Input
        );
        let book = self.read_book()?;
        let Some(account) = book
            .accounts
            .iter()
            .find(|account| account.id == account_id && account.tenant_id == tenant_id)
        else {
            return Ok(DispatchEligibility {
                eligible: false,
                reason: "account_not_found",
                tenant_id: tenant_id.to_owned(),
                account_id: account_id.to_owned(),
                channel_id: String::new(),
                provider: String::new(),
                generation,
            });
        };
        if generation != account.generation {
            return Ok(DispatchEligibility {
                eligible: false,
                reason: "generation_stale",
                tenant_id: account.tenant_id.clone(),
                account_id: account.id.clone(),
                channel_id: account.channel_id.clone(),
                provider: account.provider.clone(),
                generation,
            });
        }
        Ok(account_eligibility(account, now_ms))
    }

    /// Single-read dispatch proof used by the runtime sealed-account adapter.
    /// Returns the dispatch eligibility plus the full source-lock evidence of
    /// the matched account so callers can verify an invocation's source_lock
    /// without a second read. Missing accounts, wrong tenants, invalid ids and
    /// storage errors return `Err`.
    #[allow(dead_code)] // Consumed by ProviderAccountBook and tests.
    pub(crate) fn dispatch_proof(
        &self,
        tenant_id: &str,
        account_id: &str,
        generation: u64,
        now_ms: u64,
    ) -> anyhow::Result<(DispatchEligibility, Lock)> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && generation >= 1,
            Refusal::Input
        );
        let book = self.read_book()?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        let eligibility = if generation != account.generation {
            DispatchEligibility {
                eligible: false,
                reason: "generation_stale",
                tenant_id: account.tenant_id.clone(),
                account_id: account.id.clone(),
                channel_id: account.channel_id.clone(),
                provider: account.provider.clone(),
                generation,
            }
        } else {
            account_eligibility(account, now_ms)
        };
        Ok((eligibility, account.source_lock.clone()))
    }

    /// Decrypts the credential for the trusted server-side runner/resolver only.
    ///
    /// Fails closed unless the account is `Active`, its generation equals
    /// `expected_generation` and its credential reference matches that
    /// generation, so revoked, disabled, pending and stale-generation accounts
    /// can never resolve. The adapter may store a serialized normalized account
    /// record (`{id, provider, identity, secret, public}`) as the credential
    /// material so both `token.refresh` and the runtime resolver can parse it.
    /// Callers must combine this with dispatch eligibility (expiry) and must
    /// never place the returned value in logs, browser views or snapshots.
    pub(crate) fn reveal_credential(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
    ) -> anyhow::Result<CredentialMaterial> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && expected_generation >= 1,
            Refusal::Input
        );
        let book = self.read_book()?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        anyhow::ensure!(
            account.status == Status::Active
                && account.generation == expected_generation
                && account
                    .credential
                    .as_ref()
                    .is_some_and(|credential| credential.generation == expected_generation),
            Refusal::Conflict
        );
        let stored: StoredCredential = self
            .store
            .get(&credential_key(tenant_id, account_id, expected_generation))?
            .ok_or(Refusal::Conflict)?;
        anyhow::ensure!(stored.schema == 1, Refusal::Corrupt);
        let plaintext = crate::crypto::secret::unseal_secret(&stored.envelope, &self.data_dir)
            .map_err(|_| Refusal::Storage)?;
        anyhow::ensure!(
            !plaintext.is_empty() && plaintext.len() <= MAX_CREDENTIAL_BYTES,
            Refusal::Corrupt
        );
        Ok(CredentialMaterial(plaintext))
    }

    /// Server-side CAS primitive for A2A `account.update`.
    ///
    /// Requires an active account on the exact captured revision and
    /// generation with no pending login session. The stored normalized
    /// account JSON's `secret` object must equal `expect_secret`; a mismatch
    /// returns [`CasUpdateOutcome::NotUpdated`] without writing anything.
    /// On success, `secret` and `public` are replaced (keeping `id`,
    /// `provider`, `identity` and other fields stable), a new credential
    /// generation is written under the revision/generation fence and the old
    /// credential key is tombstoned. Revoked, disabled, pending or stale
    /// accounts fail closed.
    #[allow(dead_code)] // Consumed by the runtime host adapter and tests.
    pub(crate) fn update_credential_cas(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: CasUpdateInput,
        now_ms: u64,
    ) -> anyhow::Result<CasUpdateOutcome> {
        anyhow::ensure!(
            valid_tenant(tenant_id) && canonical_uuid(account_id) && input.expected_generation >= 1,
            Refusal::Input
        );
        let expect = cas_json_object(&input.expect_secret, MAX_CAS_EXPECT_BYTES, true, false)?;
        let secret = cas_json_object(&input.secret, MAX_CREDENTIAL_BYTES, false, true)?;
        let public = cas_json_object(&input.public, MAX_CREDENTIAL_BYTES, false, false)?;
        let (pin, provider) = {
            let book = self.read_book()?;
            let account = book.find_tenant_account(tenant_id, account_id)?;
            anyhow::ensure!(
                account.status == Status::Active
                    && account.generation == input.expected_generation
                    && account.credential.as_ref().is_some_and(
                        |credential| credential.generation == input.expected_generation
                    )
                    && pending_session(&book, account_id, now_ms).is_none(),
                Refusal::Conflict
            );
            (
                RevisionPin {
                    revision: account.revision,
                    generation: account.generation,
                },
                account.provider.clone(),
            )
        };
        let material = self.reveal_credential(tenant_id, account_id, pin.generation)?;
        let mut record: Value = serde_json::from_str(material.as_str())
            .map_err(|_| anyhow::Error::from(Refusal::Corrupt))?;
        let object = record.as_object_mut().ok_or(Refusal::Corrupt)?;
        let current_secret = object.get("secret").cloned().ok_or(Refusal::Corrupt)?;
        anyhow::ensure!(
            current_secret
                .as_object()
                .is_some_and(|secret| !secret.is_empty()),
            Refusal::Corrupt
        );
        if let Some(stored_id) = object.get("id").and_then(Value::as_str) {
            anyhow::ensure!(stored_id == account_id, Refusal::Corrupt);
        }
        if let Some(stored_provider) = object.get("provider").and_then(Value::as_str) {
            anyhow::ensure!(stored_provider == provider, Refusal::Corrupt);
        }
        if current_secret != expect {
            return Ok(CasUpdateOutcome::NotUpdated);
        }
        object.insert("secret".to_owned(), secret);
        object.insert("public".to_owned(), public);
        let updated_expires_at_ms = credential_expiry_ms(&record);
        let updated_text = serde_json::to_string(&record)?;
        anyhow::ensure!(
            updated_text.len() <= MAX_CREDENTIAL_BYTES && !updated_text.contains('\0'),
            Refusal::Input
        );
        let envelope = self.seal(&updated_text)?;
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                let pending = pending_session(&book, &account_id_owned, now_ms).is_some();
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(
                    account.tenant_id == tenant
                        && account.revision == pin.revision
                        && account.generation == pin.generation
                        && account.status == Status::Active
                        && account.credential.is_some()
                        && !pending,
                    Refusal::Conflict
                );
                let previous_key =
                    credential_key(&account.tenant_id, &account.id, account.generation);
                let expires_at_ms = updated_expires_at_ms.or_else(|| {
                    account
                        .credential
                        .as_ref()
                        .and_then(|credential| credential.expires_at_ms)
                });
                let new_generation = account.generation.checked_add(1).ok_or(Refusal::Capacity)?;
                let new_revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.generation = new_generation;
                account.revision = new_revision;
                account.credential = Some(CredentialRef {
                    generation: new_generation,
                    version: new_generation,
                    updated_at_ms: now_ms,
                    expires_at_ms,
                });
                clear_relogin_state(account);
                account.updated_at_ms = now_ms;
                let new_key = credential_key(&account.tenant_id, &account.id, new_generation);
                let stored = serde_json::to_value(StoredCredential {
                    schema: 1,
                    envelope,
                })?;
                let (audit_key, mut event) = audit_event(
                    account,
                    "system:account_update",
                    "credential_updated_cas",
                    json!({"flow": "cas"}),
                );
                event["credential_version"] = json!(new_generation);
                Ok((
                    book,
                    vec![
                        (new_key, stored),
                        (audit_key, event),
                        (previous_key, tombstone()),
                    ],
                ))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(CasUpdateOutcome::Updated(AccountView::from_book(
            &book, account, now_ms,
        )))
    }
}

// ── Server-side plugin login/renewal runner boundary ─────────────────────
//
// The browser never talks to a plugin directly. Admin HTTP handlers call the
// async flows below; a server-side runner adapter implements
// [`ProviderLoginDriver`] by invoking the plugin-runtime provider-auth methods
// on a pinned lease (runtime method names: `login.start`, `login.submit`,
// `login.poll`, `login.cancel`, `token.refresh`). Credential material, login
// context and form values stay inside the server process; only structured,
// text-only challenges reach the browser.

/// Cooperative cancellation shared with a runner call and the in-flight map.
#[derive(Clone, Default)]
pub(crate) struct CancelSignal {
    cancelled: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl CancelSignal {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        // Wake registered waiters and leave a permit for a waiter that has not
        // polled its `Notified` future yet, so cancellation cannot be lost.
        self.notify.notify_waiters();
        self.notify.notify_one();
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
            if self.is_cancelled() {
                return;
            }
        }
    }
}

/// Public plugin/account metadata passed to the server-side runner adapter.
#[allow(dead_code)] // Fields are consumed by the runner adapter and tests.
#[derive(Clone, Debug)]
pub(crate) struct FlowAccount {
    pub(crate) tenant_id: String,
    pub(crate) account_id: String,
    pub(crate) channel_id: String,
    pub(crate) provider: String,
    pub(crate) source_lock: Lock,
    pub(crate) expected_revision: u64,
    pub(crate) expected_generation: u64,
}

/// Optional A2A login-method selection forwarded to `login.start` as
/// `payload.{methodIndex,inputs,mode,locale}`. Defaults keep the legacy
/// empty payload for callers that do not select a declared login method.
#[derive(Clone, Debug, Default)]
pub(crate) struct LoginStartOptions {
    pub(crate) method_index: Option<u64>,
    pub(crate) inputs: Value,
    pub(crate) mode: Option<String>,
    pub(crate) locale: Option<String>,
}

fn valid_prompt_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphabetic()
                || (index > 0 && (byte.is_ascii_digit() || matches!(byte, b'_' | b'-')))
        })
        && !matches!(key, "__proto__" | "prototype" | "constructor" | "signal")
}

fn normalize_login_locale(locale: Option<String>) -> Result<Option<String>, Refusal> {
    let Some(raw) = locale else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(Refusal::Input);
    }
    let normalized = match trimmed.to_ascii_lowercase().replace('_', "-").as_str() {
        "zh" | "zh-cn" | "zh-hans" => "zh-CN",
        "zh-hant" | "zh-tw" | "zh-hk" => "zh-Hant",
        "en" | "en-us" | "en-gb" => "en",
        "ja" | "ja-jp" => "ja",
        "ko" | "ko-kr" => "ko",
        "pt" | "pt-br" => "pt-BR",
        _ => return Err(Refusal::Input),
    };
    Ok(Some(normalized.to_owned()))
}

fn validate_login_start_options(options: &LoginStartOptions) -> anyhow::Result<()> {
    anyhow::ensure!(
        options
            .method_index
            .is_none_or(|index| index <= 9_007_199_254_740_991),
        Refusal::Input
    );
    if !options.inputs.is_null() {
        let object = options.inputs.as_object().ok_or(Refusal::Input)?;
        anyhow::ensure!(object.len() <= 64, Refusal::Input);
        let mut total = 0usize;
        for (key, value) in object {
            anyhow::ensure!(valid_prompt_key(key), Refusal::Input);
            let text = value.as_str().ok_or(Refusal::Input)?;
            anyhow::ensure!(
                text.len() <= 8192 && total + text.len() <= 16 * 1024 && !text.contains('\0'),
                Refusal::Input
            );
            total += text.len();
        }
    }
    anyhow::ensure!(
        options
            .mode
            .as_deref()
            .is_none_or(|mode| matches!(mode, "external" | "embedded" | "auto")),
        Refusal::Input
    );
    normalize_login_locale(options.locale.clone())?;
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LoginMethodKind {
    Oauth,
    Api,
    Sms,
    Desktop,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LoginCallbackInput {
    #[default]
    Url,
    Code,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginPromptCondition {
    pub(crate) key: String,
    pub(crate) op: String,
    pub(crate) value: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginMethodPrompt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) when: Option<LoginPromptCondition>,
    pub(crate) key: String,
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) placeholder: String,
    #[serde(default)]
    pub(crate) secret: bool,
    #[serde(default)]
    pub(crate) optional: bool,
    #[serde(rename = "default", default, skip_serializing_if = "Option::is_none")]
    pub(crate) default_value: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) options: Vec<LoginFieldOption>,
}

/// Safe projection of a plugin `auth.methods` entry. Never carries plugin
/// HTML, raw credentials or arbitrary attached fields.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginMethodInfo {
    pub(crate) method_index: u64,
    pub(crate) kind: LoginMethodKind,
    pub(crate) label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) unavailable_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) prompts: Vec<LoginMethodPrompt>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) dynamic_prompts: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) file: Option<LoginFileSpec>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) local_only: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) embedded_only: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) desktop_only: bool,
    #[serde(default)]
    pub(crate) manual_callback: bool,
    #[serde(default)]
    pub(crate) callback_input: LoginCallbackInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) browser_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sms: Option<LoginSmsConfig>,
}

impl LoginMethodInfo {
    pub(crate) fn valid(&self) -> bool {
        self.method_index <= 9_007_199_254_740_991
            && (1..=256).contains(&self.label.chars().count())
            && !self.label.chars().any(char::is_control)
            && self.instructions.as_ref().is_none_or(|text| {
                text.chars().count() <= 1024
                    && !text
                        .chars()
                        .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
            })
            && self.unavailable_reason.as_ref().is_none_or(|text| {
                !text.trim().is_empty()
                    && text.chars().count() <= 1024
                    && !text
                        .chars()
                        .any(|ch| ch.is_control() && ch != '\n' && ch != '\t')
            })
            && self.file.as_ref().is_none_or(LoginFileSpec::valid)
            && self.prompts.len() <= MAX_LOGIN_PROMPTS
            && {
                let mut keys = HashSet::new();
                self.prompts.iter().enumerate().all(|(i, prompt)| {
                    prompt.when.as_ref().is_none_or(|condition| {
                        matches!(condition.op.as_str(), "eq" | "neq")
                            && self.prompts[..i].iter().any(|parent| {
                                parent.key == condition.key
                                    && parent.when.is_none()
                                    && !parent.secret
                                    && parent
                                        .options
                                        .iter()
                                        .any(|opt| opt.value == condition.value)
                            })
                    }) && valid_prompt_key(&prompt.key)
                        && keys.insert(prompt.key.as_str())
                        && (1..=128).contains(&prompt.label.chars().count())
                        && !prompt.label.chars().any(char::is_control)
                        && prompt.placeholder.chars().count() <= 128
                        && !prompt.placeholder.chars().any(char::is_control)
                        && prompt.options.len() <= 64
                        && {
                            let mut values = HashSet::new();
                            prompt.options.iter().all(|option| {
                                (1..=1024).contains(&option.value.len())
                                    && !option.value.chars().any(char::is_control)
                                    && values.insert(option.value.as_str())
                                    && (1..=128).contains(&option.label.chars().count())
                                    && !option.label.chars().any(char::is_control)
                            })
                        }
                        && prompt.default_value.as_ref().is_none_or(|value| {
                            !prompt.secret
                                && value.len() <= 8192
                                && !value.contains('\0')
                                && (prompt.options.is_empty()
                                    || prompt.options.iter().any(|option| &option.value == value))
                        })
                })
            }
            && self
                .browser_mode
                .as_deref()
                .is_none_or(|mode| matches!(mode, "choice" | "external" | "plugin" | "none"))
            && (self.callback_input != LoginCallbackInput::Code || self.manual_callback)
            && match self.kind {
                LoginMethodKind::Sms => {
                    self.sms.as_ref().is_some_and(LoginSmsConfig::valid)
                        && self.prompts.is_empty()
                        && !self.manual_callback
                        && self
                            .browser_mode
                            .as_deref()
                            .is_none_or(|mode| mode == "none")
                }
                LoginMethodKind::Desktop => {
                    self.sms.is_none()
                        && self.browser_mode.as_deref() == Some("none")
                        && !self.manual_callback
                        && self.prompts.is_empty()
                }
                _ => self.sms.is_none(),
            }
    }
}

/// Request passed to the runner adapter to list provider login methods.
pub(crate) struct LoginMethodsRequest {
    pub(crate) account: FlowAccount,
    pub(crate) locale: Option<String>,
    pub(crate) cancel: CancelSignal,
}

/// Request passed to the runner adapter to refresh dynamic login prompts.
pub(crate) struct LoginPromptsRequest {
    pub(crate) account: FlowAccount,
    pub(crate) method_index: u64,
    pub(crate) inputs: Value,
    pub(crate) locale: Option<String>,
    pub(crate) cancel: CancelSignal,
}

/// Server-side import source for `account.normalize`.
pub(crate) enum ImportSource {
    Manual {
        method_index: u64,
        inputs: Value,
    },
    Desktop,
    FileText {
        method_index: Option<u64>,
        content: String,
        file_name: Option<String>,
        bundle_password: Option<String>,
        inputs: Value,
    },
    FileBase64 {
        method_index: Option<u64>,
        content_b64: String,
        file_name: Option<String>,
        bundle_password: Option<String>,
        inputs: Value,
    },
    Guest {
        method_index: Option<u64>,
        inputs: Value,
    },
}

pub(crate) struct ImportDriverRequest {
    pub(crate) account: FlowAccount,
    pub(crate) source: ImportSource,
    pub(crate) cancel: CancelSignal,
}

#[allow(dead_code)] // Fields are consumed by the runner adapter integration.
pub(crate) struct LoginDriverStart {
    pub(crate) account: FlowAccount,
    pub(crate) cancel: CancelSignal,
    pub(crate) start: LoginStartOptions,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LoginAction {
    Submit,
    Poll,
    Callback,
    SmsSend,
    SmsVerify,
    SmsChangePhone,
}

#[allow(dead_code)] // Fields are consumed by the runner adapter integration.
pub(crate) struct LoginDriverStep {
    pub(crate) account: FlowAccount,
    /// Server-side login context; never serialized to the browser or logs.
    pub(crate) context: String,
    pub(crate) action: LoginAction,
    /// Raw manual form input for this step; never persisted or logged.
    pub(crate) form_values: BTreeMap<String, String>,
    /// Callback URL or authorization code input for [`LoginAction::Callback`];
    /// server-only and never persisted or logged.
    pub(crate) callback_url: Option<String>,
    /// Optional captcha verification payload forwarded to the plugin runtime.
    pub(crate) captcha: Option<Value>,
    pub(crate) cancel: CancelSignal,
}

#[allow(dead_code)] // Fields are consumed by the runner adapter integration.
pub(crate) struct RenewalDriverRequest {
    pub(crate) account: FlowAccount,
    /// Decrypted server-side credential material. The runtime adapter may store
    /// a serialized normalized account JSON (secret + public + identity) here
    /// so `token.refresh` receives the full account object; never logged.
    pub(crate) credential: String,
    pub(crate) cancel: CancelSignal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DriverError {
    pub(crate) code: String,
    pub(crate) diagnostic: Option<Value>,
}

impl DriverError {
    #[allow(dead_code)] // Constructed by the runner adapter / tests.
    pub(crate) fn new(code: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            diagnostic: None,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn with_diagnostic(mut self, diagnostic: Value) -> Self {
        self.diagnostic = Some(diagnostic);
        self
    }
}

/// Outcome of one runner step. Contains server-only material and deliberately
/// does not implement `Debug`/`Serialize`.
#[allow(dead_code)] // consumed by the runtime login driver adapter
#[allow(clippy::large_enum_variant)]
pub(crate) enum DriverStep {
    Challenge {
        challenge: LoginChallenge,
        /// Server-side context for the next step; sealed before persistence.
        context: String,
    },
    Authorized {
        credential: CredentialMaterial,
        expires_at_ms: Option<u64>,
    },
    Cancelled,
    Failed {
        code: String,
    },
}

/// Server-side adapter for plugin login/renewal execution.
///
/// The runtime integration pins one plugin package (`source_lock`) and maps
/// these calls onto the plugin-runtime provider-auth contract (`login.start`,
/// `login.submit` for manual form submission, `login.poll`, `login.cancel` and
/// `token.refresh`), wiring [`CancelSignal`] to its `CancelHandle` and keeping
/// the runtime flow id inside `context`. Implementations must never log
/// request secrets, form values, credentials or returned tokens, and must map
/// runtime failure codes to [`DriverError::new`].
#[async_trait::async_trait]
pub(crate) trait ProviderLoginDriver: Send + Sync {
    async fn start_login(&self, request: LoginDriverStart) -> Result<DriverStep, DriverError>;
    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError>;
    async fn renew(&self, request: RenewalDriverRequest) -> Result<DriverStep, DriverError>;
    async fn login_methods(
        &self,
        _request: LoginMethodsRequest,
    ) -> Result<Vec<LoginMethodInfo>, DriverError> {
        Err(DriverError::new("unsupported"))
    }
    async fn refresh_login_prompts(
        &self,
        _request: LoginPromptsRequest,
    ) -> Result<Vec<LoginMethodPrompt>, DriverError> {
        Err(DriverError::new("unsupported"))
    }
    async fn import_account(
        &self,
        _request: ImportDriverRequest,
    ) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

static LOGIN_DRIVER: OnceLock<parking_lot::RwLock<Option<Arc<dyn ProviderLoginDriver>>>> =
    OnceLock::new();

fn driver_slot() -> &'static parking_lot::RwLock<Option<Arc<dyn ProviderLoginDriver>>> {
    LOGIN_DRIVER.get_or_init(|| parking_lot::RwLock::new(None))
}

/// Installs (or clears) the process-wide runner adapter. The plugin runtime
/// integration calls this at bootstrap; only one adapter is expected.
#[allow(dead_code)] // Called by the runtime integration / tests.
pub(crate) fn install_login_driver(driver: Option<Arc<dyn ProviderLoginDriver>>) {
    *driver_slot().write() = driver;
}

pub(crate) fn login_driver() -> Option<Arc<dyn ProviderLoginDriver>> {
    driver_slot().read().clone()
}

#[allow(dead_code)] // consumed by the runtime login driver adapter
pub(crate) fn require_login_driver() -> Result<Arc<dyn ProviderLoginDriver>, FlowError> {
    login_driver().ok_or(FlowError::RunnerUnavailable)
}

struct InflightEntry {
    id: String,
    account_id: String,
    signal: CancelSignal,
}

static INFLIGHT: OnceLock<parking_lot::Mutex<Vec<InflightEntry>>> = OnceLock::new();

fn inflight_entries() -> &'static parking_lot::Mutex<Vec<InflightEntry>> {
    INFLIGHT.get_or_init(|| parking_lot::Mutex::new(Vec::new()))
}

/// Keeps at most one active runner call per account and lets cancel/revoke/
/// disable signal that call to stop promptly.
struct InflightGuard {
    id: String,
    signal: CancelSignal,
}

impl InflightGuard {
    fn acquire(account_id: &str) -> Result<Self, FlowError> {
        let mut entries = inflight_entries().lock();
        if entries.iter().any(|entry| entry.account_id == account_id) {
            return Err(FlowError::Busy);
        }
        let signal = CancelSignal::new();
        let id = Uuid::new_v4().to_string();
        entries.push(InflightEntry {
            id: id.clone(),
            account_id: account_id.to_owned(),
            signal: signal.clone(),
        });
        Ok(Self { id, signal })
    }

    fn signal(&self) -> &CancelSignal {
        &self.signal
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.signal.cancel();
        let mut entries = inflight_entries().lock();
        entries.retain(|entry| entry.id != self.id);
    }
}

/// Cancels any in-flight login/step/renewal runner call for one account.
pub(crate) fn cancel_account_inflight(account_id: &str) {
    let entries = inflight_entries().lock();
    for entry in entries
        .iter()
        .filter(|entry| entry.account_id == account_id)
    {
        entry.signal.cancel();
    }
}

const SAFE_DRIVER_CODES: &[&str] = &[
    "invalid_credentials",
    "challenge_expired",
    "upstream_denied",
    "upstream_unavailable",
    "unsupported",
    "invalid_request",
    "forbidden",
    "not_ready",
    "timeout",
    "cancelled",
    "fuel_exhausted",
    "memory_limit",
    "stack_overflow",
    "guest_trap",
    "protocol",
    "worker_crashed",
    "host_call",
    "host_missing",
    "blocked",
    "login_failed",
];

fn safe_driver_code(code: &str) -> &'static str {
    SAFE_DRIVER_CODES
        .iter()
        .find(|known| **known == code)
        .copied()
        .unwrap_or("login_failed")
}

#[derive(Debug, thiserror::Error)]
#[allow(dead_code)] // RunnerUnavailable is produced by the runtime login driver adapter
pub(crate) enum FlowError {
    #[error("plugin provider account error")]
    Refusal(Refusal),
    #[error("plugin authorization runner unavailable")]
    RunnerUnavailable,
    #[error("plugin authorization cancelled")]
    Cancelled,
    #[error("plugin authorization timed out")]
    TimedOut,
    #[error("plugin authorization failed")]
    DriverFailed { code: &'static str },
    #[error("plugin authorization already in progress")]
    Busy,
    #[error("plugin authorization storage unavailable")]
    Storage,
}

impl FlowError {
    #[allow(dead_code)] // used by HTTP error mapping in tests and adapters
    pub(crate) fn refusal(&self) -> Option<Refusal> {
        match self {
            Self::Refusal(refusal) => Some(*refusal),
            _ => None,
        }
    }

    pub(crate) fn driver_code(&self) -> Option<&'static str> {
        match self {
            Self::DriverFailed { code } => Some(*code),
            _ => None,
        }
    }
}

fn flow_error(error: anyhow::Error) -> FlowError {
    error
        .downcast_ref::<Refusal>()
        .copied()
        .map(FlowError::Refusal)
        .unwrap_or(FlowError::Storage)
}

fn seal_flow(accounts: &ProviderAccounts<'_>, plaintext: &str) -> Result<String, FlowError> {
    accounts.seal(plaintext).map_err(flow_error)
}

/// Default runner timeout for one admin login/step/renew call.
pub(crate) const FLOW_DRIVER_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) struct FlowOptions {
    pub(crate) now_ms: u64,
    pub(crate) timeout: Duration,
}

pub(crate) struct StepInput {
    pub(crate) expected_revision: u64,
    pub(crate) actor: String,
    pub(crate) action: LoginAction,
    pub(crate) form_values: BTreeMap<String, String>,
    pub(crate) callback_url: Option<String>,
    pub(crate) captcha: Option<Value>,
}

/// Result of a CAS-protected credential update.
#[allow(dead_code)] // Consumed by the runtime host adapter and tests.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub(crate) enum CasUpdateOutcome {
    Updated(AccountView),
    NotUpdated,
}

/// Input for a server-side `account.update` CAS primitive. `expect_secret`
/// accepts a JSON object or a legacy JSON string encoding an object; `secret`
/// and `public` must be JSON objects.
#[allow(dead_code)] // Consumed by the runtime host adapter and tests.
pub(crate) struct CasUpdateInput {
    pub(crate) expected_generation: u64,
    pub(crate) expect_secret: Value,
    pub(crate) secret: Value,
    pub(crate) public: Value,
}

pub(crate) struct SessionContent {
    pub(crate) challenge: LoginChallenge,
    pub(crate) context: String,
}

#[allow(clippy::large_enum_variant)]
pub(crate) enum LoginFlowResult {
    Challenge(SessionView),
    Authorized(AccountView),
}

#[derive(Clone, Copy)]
struct RevisionPin {
    revision: u64,
    generation: u64,
}

#[allow(clippy::large_enum_variant)]
enum DriverCall {
    Done(DriverStep),
    Cancelled,
    TimedOut,
    Failed {
        code: &'static str,
        raw_code: String,
        diagnostic: Option<Value>,
    },
}

async fn call_driver<F>(future: F, cancel: &CancelSignal, timeout: Duration) -> DriverCall
where
    F: std::future::Future<Output = Result<DriverStep, DriverError>>,
{
    tokio::select! {
        biased;
        _ = cancel.cancelled() => DriverCall::Cancelled,
        result = tokio::time::timeout(timeout, future) => match result {
            Ok(Ok(step)) => DriverCall::Done(step),
            Ok(Err(error)) => {
                let code = safe_driver_code(&error.code);
                DriverCall::Failed {
                    code,
                    raw_code: error.code,
                    diagnostic: error.diagnostic,
                }
            }
            Err(_) => DriverCall::TimedOut,
        },
    }
}

fn flow_account_of(account: &Account) -> FlowAccount {
    FlowAccount {
        tenant_id: account.tenant_id.clone(),
        account_id: account.id.clone(),
        channel_id: account.channel_id.clone(),
        provider: account.provider.clone(),
        source_lock: account.source_lock.clone(),
        expected_revision: account.revision,
        expected_generation: account.generation,
    }
}

fn cas_json_object(
    value: &Value,
    max_bytes: usize,
    allow_json_string: bool,
    require_non_empty: bool,
) -> anyhow::Result<Value> {
    let parsed = if allow_json_string {
        if let Value::String(text) = value {
            anyhow::ensure!(text.len() <= max_bytes, Refusal::Input);
            serde_json::from_str::<Value>(text).map_err(|_| Refusal::Input)?
        } else {
            value.clone()
        }
    } else {
        value.clone()
    };
    let object = parsed.as_object().ok_or(Refusal::Input)?;
    anyhow::ensure!(!require_non_empty || !object.is_empty(), Refusal::Input);
    let encoded = serde_json::to_vec(&parsed).map_err(|_| Refusal::Input)?;
    anyhow::ensure!(encoded.len() <= max_bytes, Refusal::Input);
    Ok(parsed)
}

/// Credential expiry fields carried by normalized A2A account records and
/// public/secret projections. `*_ms`/`*Ms` keys are already milliseconds;
/// other numeric values below 1e11 are treated as seconds, and RFC 3339
/// strings are accepted.
const CREDENTIAL_EXPIRY_KEYS: &[(&str, bool)] = &[
    ("expires_at_ms", true),
    ("expiresAtMs", true),
    ("accessTokenExpiresAt", false),
    ("expiresAt", false),
    ("tokenExpiresAt", false),
    ("tokenExpireAt", false),
    ("expires_at", false),
    ("expiration", false),
    ("access_token_expires_at", false),
];

fn expiry_value_millis(value: &Value, already_ms: bool) -> Option<u64> {
    let raw = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => {
            let text = text.trim();
            if let Ok(time) = chrono::DateTime::parse_from_rfc3339(text) {
                let millis = time.timestamp_millis();
                return (millis > 0).then_some(millis as u64);
            }
            text.parse::<f64>().ok()?
        }
        _ => return None,
    };
    if !raw.is_finite() || raw <= 0.0 {
        return None;
    }
    let millis = if already_ms || raw >= 1e11 {
        raw
    } else {
        raw * 1000.0
    };
    if !millis.is_finite() || millis < 1.0 || millis > u64::MAX as f64 {
        return None;
    }
    Some(millis.round() as u64)
}

/// Extracts the furthest credential expiry from a normalized account record
/// (top-level, `public`, and `secret` fields). Credential material is never
/// returned or logged here.
pub(crate) fn credential_expiry_ms(record: &Value) -> Option<u64> {
    let mut latest: Option<u64> = None;
    for source in [Some(record), record.get("public"), record.get("secret")]
        .into_iter()
        .flatten()
    {
        let Some(object) = source.as_object() else {
            continue;
        };
        for (key, already_ms) in CREDENTIAL_EXPIRY_KEYS {
            if let Some(ms) = object
                .get(*key)
                .and_then(|value| expiry_value_millis(value, *already_ms))
            {
                latest = Some(latest.map_or(ms, |current| current.max(ms)));
            }
        }
    }
    latest
}

/// Server-side SMS login state persisted only inside the sealed login
/// context (never in browser responses). `ticket` is the serialized opaque
/// JSON object returned by `login.sms.send`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LoginSmsState {
    pub(crate) method_index: u64,
    pub(crate) config: LoginSmsConfig,
    pub(crate) phone: String,
    pub(crate) country_code: String,
    pub(crate) ticket: String,
    pub(crate) sent: bool,
    pub(crate) retry_at_ms: u64,
    pub(crate) expires_at_ms: u64,
    pub(crate) verify_attempts: u8,
    pub(crate) message: String,
    pub(crate) step: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) challenge: Option<LoginCaptchaChallenge>,
}

impl LoginSmsState {
    pub(crate) fn valid(&self) -> bool {
        self.method_index <= 9_007_199_254_740_991
            && self.config.valid()
            && (self.phone.is_empty()
                || (self.phone.len() <= 32 && self.phone.bytes().all(|byte| byte.is_ascii_digit())))
            && (self.country_code.is_empty() || valid_digits(&self.country_code, 6))
            && (self.ticket.is_empty()
                || (self.ticket.len() <= MAX_SMS_TICKET_BYTES
                    && serde_json::from_str::<Value>(&self.ticket)
                        .ok()
                        .is_some_and(|value| value.is_object())))
            && self.verify_attempts <= 5
            && self.message.chars().count() <= MAX_SMS_MESSAGE_CHARS
            && !self.message.contains('\0')
            && valid_context_tag(&self.step)
            && (!self.sent
                || (self.expires_at_ms > 0
                    && self.config.valid_phone(&self.phone, &self.country_code)))
            && self
                .challenge
                .as_ref()
                .is_none_or(LoginCaptchaChallenge::valid)
    }

    pub(crate) fn ticket_value(&self) -> Value {
        if self.ticket.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&self.ticket).unwrap_or(Value::Null)
        }
    }

    pub(crate) fn public_challenge(&self, now_ms: u64) -> LoginSmsChallenge {
        let expired = self.sent && now_ms >= self.expires_at_ms;
        let challenge = self.challenge.clone().or_else(|| {
            if !self.sent {
                self.config.challenge.clone()
            } else {
                None
            }
        });
        LoginSmsChallenge {
            config: self.config.clone(),
            phone: self.phone.clone(),
            country_code: self.country_code.clone(),
            sent: self.sent,
            expired,
            retry_after_seconds: if self.retry_at_ms > now_ms {
                (self.retry_at_ms - now_ms).div_ceil(1000)
            } else {
                0
            },
            expires_in_seconds: if self.sent && self.expires_at_ms > now_ms {
                (self.expires_at_ms - now_ms).div_ceil(1000).min(900)
            } else {
                0
            },
            message: self.message.clone(),
            challenge,
        }
    }
}

/// Decoded server-side login context: plugin flow id plus optional current
/// interaction id and SMS state. Persisted only sealed inside the login
/// session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct LoginContext {
    pub(crate) flow: String,
    pub(crate) interaction: Option<String>,
    pub(crate) sms: Option<LoginSmsState>,
}

fn valid_context_tag(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

/// Encodes flow plus optional interaction id. Without an interaction the
/// original plain flow string is kept for compatibility; JSON is used only
/// when an interaction is present or the flow itself starts with `{`.
pub(crate) fn encode_login_context(flow: &str, interaction: Option<&str>) -> String {
    if interaction.is_none() && !flow.starts_with('{') {
        flow.to_owned()
    } else {
        json!({"flow": flow, "interaction": interaction}).to_string()
    }
}

/// Encodes flow, optional interaction id and SMS state into the server-side
/// context. Returns `Input` when the encoded context would exceed the sealed
/// session limit (for example an oversized opaque ticket).
pub(crate) fn encode_login_context_with_sms(
    flow: &str,
    interaction: Option<&str>,
    sms: &LoginSmsState,
) -> Result<String, Refusal> {
    if !valid_context_tag(flow) || !sms.valid() {
        return Err(Refusal::Input);
    }
    let encoded = json!({"flow": flow, "interaction": interaction, "sms": sms}).to_string();
    if encoded.len() > MAX_CONTEXT_BYTES - 64 {
        return Err(Refusal::Input);
    }
    Ok(encoded)
}

pub(crate) fn decode_login_context(context: &str) -> Result<LoginContext, Refusal> {
    if context.is_empty() || context.len() > MAX_CONTEXT_BYTES {
        return Err(Refusal::Input);
    }
    if !context.starts_with('{') {
        return if valid_context_tag(context) {
            Ok(LoginContext {
                flow: context.to_owned(),
                interaction: None,
                sms: None,
            })
        } else {
            Err(Refusal::Input)
        };
    }
    let parsed: Value = serde_json::from_str(context).map_err(|_| Refusal::Input)?;
    let object = parsed.as_object().ok_or(Refusal::Input)?;
    if object.len() > 3
        || object
            .keys()
            .any(|key| key != "flow" && key != "interaction" && key != "sms")
    {
        return Err(Refusal::Input);
    }
    let flow = object
        .get("flow")
        .and_then(Value::as_str)
        .ok_or(Refusal::Input)?;
    if !valid_context_tag(flow) {
        return Err(Refusal::Input);
    }
    let interaction = match object.get("interaction") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if valid_context_tag(id) => Some(id.clone()),
        Some(_) => return Err(Refusal::Input),
    };
    let sms = match object.get("sms") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let state: LoginSmsState =
                serde_json::from_value(value.clone()).map_err(|_| Refusal::Input)?;
            if !state.valid() {
                return Err(Refusal::Input);
            }
            Some(state)
        }
    };
    Ok(LoginContext {
        flow: flow.to_owned(),
        interaction,
        sms,
    })
}

/// Validated callback input: extracted authorization code plus the original
/// trimmed callback URL/code string passed to the plugin.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CallbackInput {
    pub(crate) code: String,
    pub(crate) url: String,
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
}

fn looks_like_other_scheme(value: &str) -> bool {
    value.split_once(':').is_some_and(|(scheme, _)| {
        let mut chars = scheme.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    })
}

/// Custom-scheme callbacks explicitly supported by the bundled providers
/// (for example Raccoon's `office-raccoon://auth/callback`). All of them
/// still require a unique `state` equal to the server-side flow.
const CUSTOM_CALLBACK_SCHEMES: &[&str] = &["office-raccoon"];

fn parse_callback_url(input: &str, flow: &str) -> Option<CallbackInput> {
    let trimmed = input.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_CALLBACK_URL_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let relative = trimmed.starts_with('/');
    let has_scheme = looks_like_other_scheme(trimmed);
    let scheme_name = trimmed
        .split_once(':')
        .map(|(scheme, _)| scheme.to_ascii_lowercase());
    let custom_scheme = has_scheme
        && scheme_name
            .as_deref()
            .is_some_and(|scheme| CUSTOM_CALLBACK_SCHEMES.contains(&scheme));
    let url_form =
        relative || lower.starts_with("http://") || lower.starts_with("https://") || custom_scheme;
    if !url_form {
        if trimmed.contains("://") || has_scheme || trimmed.chars().any(char::is_whitespace) {
            return None;
        }
        return Some(CallbackInput {
            code: trimmed.to_owned(),
            url: trimmed.to_owned(),
        });
    }
    if trimmed.starts_with("//") {
        return None;
    }
    let parsed = if relative {
        url::Url::parse(&format!("https://localhost{trimmed}")).ok()?
    } else {
        url::Url::parse(trimmed).ok()?
    };
    let loopback_http = match parsed.scheme() {
        "https" => false,
        "http" => {
            if !parsed.host_str().is_some_and(is_loopback_host) {
                return None;
            }
            true
        }
        scheme if custom_scheme && scheme == scheme_name.as_deref().unwrap_or("") => false,
        _ => return None,
    };
    let mut states = Vec::new();
    let mut codes = Vec::new();
    let mut secrets = Vec::new();
    for (key, value) in parsed.query_pairs() {
        let value = value.into_owned();
        match key.as_ref() {
            "state" => states.push(value),
            "code" | "authorization_code" => codes.push(value),
            "secret" => secrets.push(value),
            "error" if !value.trim().is_empty() => return None,
            "error" => {}
            _ => {}
        }
    }
    let expected_path = format!("/api/session/login/wasm-callback/{flow}");
    let path_bound = !custom_scheme && parsed.path() == expected_path;
    if states.len() > 1 || states.iter().any(|state| state != flow) {
        return None;
    }
    let state_ok = states.len() == 1 || path_bound || (states.is_empty() && loopback_http);
    if !state_ok {
        return None;
    }
    let code = if !codes.is_empty() {
        if codes.len() != 1 {
            return None;
        }
        codes.pop()?
    } else if !secrets.is_empty() {
        if secrets.len() != 1 {
            return None;
        }
        secrets.pop()?
    } else {
        return None;
    };
    if code.is_empty() || code.len() > MAX_CALLBACK_URL_BYTES || code.chars().any(char::is_control)
    {
        return None;
    }
    Some(CallbackInput {
        code,
        url: trimmed.to_owned(),
    })
}

/// Accepts a callback URL or a bare non-empty authorization code string.
///
/// Supported URL forms:
/// - HTTPS URLs with a unique `state` equal to the server-side flow and a
///   unique `code`/`authorization_code` query value;
/// - local relative paths (including the path-bound
///   `/api/session/login/wasm-callback/{flow}` form) and loopback HTTP
///   callbacks, which may omit `state` when the plugin binds its own local
///   callback listener (for example CodeArts' `/oauth/callback?code=...`);
/// - the custom scheme `office-raccoon://...` with unique `state == flow` and
///   `code`;
/// - a bare non-empty code string.
///
/// Dangerous schemes and callbacks carrying an OAuth `error` are refused.
pub(crate) fn parse_callback_input(input: &str, flow: &str) -> Result<CallbackInput, Refusal> {
    if !valid_context_tag(flow) {
        return Err(Refusal::Input);
    }
    parse_callback_url(input, flow).ok_or(Refusal::Input)
}

fn validate_step(
    action: LoginAction,
    challenge: &LoginChallenge,
    values: &BTreeMap<String, String>,
    callback_url: Option<&str>,
    captcha: Option<&Value>,
    flow: &str,
) -> anyhow::Result<()> {
    let mut total = 0usize;
    let callback_present = callback_url.is_some();
    match action {
        LoginAction::Poll => {
            anyhow::ensure!(
                values.is_empty() && !callback_present && challenge.kind != ChallengeKind::Sms,
                Refusal::Input
            );
        }
        LoginAction::SmsChangePhone => {
            anyhow::ensure!(
                !callback_present && values.is_empty() && challenge.kind == ChallengeKind::Sms,
                Refusal::Input
            );
        }
        LoginAction::SmsSend => {
            anyhow::ensure!(!callback_present, Refusal::Input);
            anyhow::ensure!(challenge.kind == ChallengeKind::Sms, Refusal::Input);
            let sms = challenge.sms.as_ref().ok_or(Refusal::Input)?;
            anyhow::ensure!(
                values
                    .keys()
                    .all(|key| matches!(key.as_str(), "phone" | "country_code")),
                Refusal::Input
            );
            let phone = values.get("phone").map(String::as_str).unwrap_or("");
            let country = values.get("country_code").map(String::as_str).unwrap_or("");
            anyhow::ensure!(
                phone.len() <= 32
                    && country.len() <= 6
                    && phone.bytes().all(|byte| byte.is_ascii_digit())
                    && (country.is_empty() || country.bytes().all(|byte| byte.is_ascii_digit()))
                    && sms.config.valid_phone(phone, country),
                Refusal::Input
            );
        }
        LoginAction::SmsVerify => {
            anyhow::ensure!(!callback_present, Refusal::Input);
            anyhow::ensure!(challenge.kind == ChallengeKind::Sms, Refusal::Input);
            let sms = challenge.sms.as_ref().ok_or(Refusal::Input)?;
            anyhow::ensure!(
                values
                    .keys()
                    .all(|key| matches!(key.as_str(), "code" | "phone" | "country_code")),
                Refusal::Input
            );
            let code = values.get("code").map(String::as_str).unwrap_or("");
            anyhow::ensure!(sms.config.valid_code(code), Refusal::Input);
            anyhow::ensure!(sms.sent && !sms.expired, Refusal::Input);
            if let Some(phone) = values.get("phone") {
                anyhow::ensure!(phone == &sms.phone, Refusal::Input);
            }
            if let Some(country) = values.get("country_code") {
                anyhow::ensure!(country == &sms.country_code, Refusal::Input);
            }
        }
        LoginAction::Submit => {
            anyhow::ensure!(!callback_present, Refusal::Input);
            anyhow::ensure!(
                matches!(challenge.kind, ChallengeKind::Form | ChallengeKind::Managed),
                Refusal::Input
            );
            if challenge.kind == ChallengeKind::Form && challenge.fields.is_empty() {
                anyhow::ensure!(
                    challenge.captcha.is_some() && captcha.is_some(),
                    Refusal::Input
                );
                return Ok(());
            }
            anyhow::ensure!(values.len() <= MAX_FIELDS, Refusal::Input);
            for (name, value) in values {
                let field = challenge
                    .fields
                    .iter()
                    .find(|field| &field.name == name)
                    .ok_or(Refusal::Input)?;
                anyhow::ensure!(
                    value.len() <= 1024 && total + value.len() <= 4096 && !value.contains('\0'),
                    Refusal::Input
                );
                anyhow::ensure!(!field.required || !value.is_empty(), Refusal::Input);
                total += value.len();
            }
            anyhow::ensure!(
                challenge
                    .fields
                    .iter()
                    .filter(|field| field.required)
                    .all(|field| values
                        .get(&field.name)
                        .is_some_and(|value| !value.is_empty())),
                Refusal::Input
            );
        }
        LoginAction::Callback => {
            anyhow::ensure!(values.is_empty(), Refusal::Input);
            anyhow::ensure!(
                challenge.kind == ChallengeKind::AwaitingCallback
                    || (challenge.kind == ChallengeKind::AwaitingAuthorization
                        && challenge.callback_input.is_some()),
                Refusal::Input
            );
            let raw = callback_url.ok_or(Refusal::Input)?;
            if challenge.callback_input == Some(LoginCallbackInput::Code) {
                let trimmed = raw.trim();
                anyhow::ensure!(
                    !trimmed.is_empty()
                        && trimmed.len() <= MAX_CALLBACK_URL_BYTES
                        && !trimmed.chars().any(char::is_control),
                    Refusal::Input
                );
            } else {
                parse_callback_input(raw, flow)?;
            }
        }
    }
    Ok(())
}

impl ProviderAccounts<'_> {
    fn flow_account_for_login(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_revision: u64,
        now_ms: u64,
    ) -> Result<FlowAccount, FlowError> {
        let book = self.read_book().map_err(flow_error)?;
        let account = book
            .find_tenant_account(tenant_id, account_id)
            .map_err(flow_error)?;
        if expected_revision == 0
            || account.revision != expected_revision
            || account.status == Status::Revoked
        {
            return Err(FlowError::Refusal(Refusal::Conflict));
        }
        if pending_session(&book, account_id, now_ms).is_some() {
            return Err(FlowError::Refusal(Refusal::Conflict));
        }
        Ok(flow_account_of(account))
    }

    /// Runs the server-side login start call and either opens a fenced login
    /// session with the first structured challenge or applies an immediate
    /// authorized credential. A revoke/disable during the runner call makes
    /// the follow-up commit fail with `Conflict`.
    #[cfg(test)]
    pub(crate) async fn start_login_flow(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<LoginFlowResult, FlowError> {
        self.start_login_flow_with_options(
            tenant_id,
            account_id,
            input,
            LoginStartOptions::default(),
            driver,
            options,
        )
        .await
    }

    pub(crate) async fn start_login_flow_with_options(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        start: LoginStartOptions,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<LoginFlowResult, FlowError> {
        if !valid_tenant(tenant_id)
            || !canonical_uuid(account_id)
            || input.expected_revision == 0
            || !actor_valid(&input.actor)
        {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let mut start = start;
        validate_login_start_options(&start).map_err(flow_error)?;
        start.locale = normalize_login_locale(start.locale).map_err(FlowError::Refusal)?;
        let flow_account = self.flow_account_for_login(
            tenant_id,
            account_id,
            input.expected_revision,
            options.now_ms,
        )?;
        let pin = RevisionPin {
            revision: flow_account.expected_revision,
            generation: flow_account.expected_generation,
        };
        let guard = InflightGuard::acquire(account_id)?;
        let call = call_driver(
            driver.start_login(LoginDriverStart {
                account: flow_account,
                cancel: guard.signal().clone(),
                start,
            }),
            guard.signal(),
            options.timeout,
        )
        .await;
        match call {
            DriverCall::Done(DriverStep::Challenge { challenge, context }) => {
                let session = self
                    .begin_login(
                        tenant_id,
                        account_id,
                        BeginInput {
                            expected_revision: input.expected_revision,
                            actor: input.actor,
                            challenge,
                            context,
                            ttl_ms: DEFAULT_SESSION_TTL_MS,
                        },
                        options.now_ms,
                    )
                    .map_err(flow_error)?;
                Ok(LoginFlowResult::Challenge(session))
            }
            DriverCall::Done(DriverStep::Authorized {
                credential,
                expires_at_ms,
            }) => {
                let view = self
                    .complete_login_direct(
                        tenant_id,
                        account_id,
                        pin,
                        credential,
                        expires_at_ms,
                        options.now_ms,
                    )
                    .map_err(flow_error)?;
                Ok(LoginFlowResult::Authorized(view))
            }
            DriverCall::Done(DriverStep::Cancelled) | DriverCall::Cancelled => {
                Err(FlowError::Cancelled)
            }
            DriverCall::Done(DriverStep::Failed { code }) => Err(FlowError::DriverFailed {
                code: safe_driver_code(&code),
            }),
            DriverCall::Failed { code, .. } => Err(FlowError::DriverFailed { code }),
            DriverCall::TimedOut => Err(FlowError::TimedOut),
        }
    }

    /// Lists the provider-declared login methods (A2A `auth.methods`) through
    /// the pinned runner adapter. The result is validated and projected to
    /// inert metadata before it can reach the admin API.
    pub(crate) async fn login_methods_for(
        &self,
        tenant_id: &str,
        account_id: &str,
        locale: Option<String>,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<Vec<LoginMethodInfo>, FlowError> {
        if !valid_tenant(tenant_id) || !canonical_uuid(account_id) {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let locale = normalize_login_locale(locale).map_err(FlowError::Refusal)?;
        let flow_account = {
            let book = self.read_book().map_err(flow_error)?;
            let account = book
                .find_tenant_account(tenant_id, account_id)
                .map_err(flow_error)?;
            if account.status == Status::Revoked {
                return Err(FlowError::Refusal(Refusal::Conflict));
            }
            flow_account_of(account)
        };
        let guard = InflightGuard::acquire(account_id)?;
        let result = tokio::select! {
            biased;
            _ = guard.signal().cancelled() => return Err(FlowError::Cancelled),
            result = tokio::time::timeout(
                options.timeout,
                driver.login_methods(LoginMethodsRequest {
                    account: flow_account,
                    locale,
                    cancel: guard.signal().clone(),
                }),
            ) => match result {
                Ok(Ok(methods)) => methods,
                Ok(Err(error)) => {
                    return Err(FlowError::DriverFailed {
                        code: safe_driver_code(&error.code),
                    })
                }
                Err(_) => return Err(FlowError::TimedOut),
            }
        };
        if result.len() > MAX_LOGIN_METHODS {
            return Err(FlowError::DriverFailed { code: "protocol" });
        }
        let mut indices = HashSet::new();
        for method in &result {
            if !method.valid() || !indices.insert(method.method_index) {
                return Err(FlowError::DriverFailed { code: "protocol" });
            }
        }
        Ok(result)
    }

    /// Discovers declared login methods for an installed provider before an
    /// account record is created. Uses an ephemeral empty `account_id` so no
    /// placeholder row is written to the registry.
    pub(crate) async fn login_methods_for_provider(
        provider: &str,
        source_lock: Lock,
        locale: Option<String>,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<Vec<LoginMethodInfo>, FlowError> {
        if provider.trim().is_empty() || provider.len() > 128 {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let locale = normalize_login_locale(locale).map_err(FlowError::Refusal)?;
        let flow_account = FlowAccount {
            tenant_id: "default".to_owned(),
            account_id: String::new(),
            channel_id: String::new(),
            provider: provider.to_owned(),
            source_lock,
            expected_revision: 0,
            expected_generation: 0,
        };
        let cancel = CancelSignal::new();
        let result = match tokio::time::timeout(
            options.timeout,
            driver.login_methods(LoginMethodsRequest {
                account: flow_account,
                locale,
                cancel,
            }),
        )
        .await
        {
            Ok(Ok(methods)) => methods,
            Ok(Err(error)) => {
                return Err(FlowError::DriverFailed {
                    code: safe_driver_code(&error.code),
                })
            }
            Err(_) => return Err(FlowError::TimedOut),
        };
        if result.len() > MAX_LOGIN_METHODS {
            return Err(FlowError::DriverFailed { code: "protocol" });
        }
        let mut indices = HashSet::new();
        for method in &result {
            if !method.valid() || !indices.insert(method.method_index) {
                return Err(FlowError::DriverFailed { code: "protocol" });
            }
        }
        Ok(result)
    }

    /// Refreshes dynamic login prompts for a provider method based on partial
    /// user inputs without creating an account record.
    pub(crate) async fn refresh_login_prompts_for_provider(
        provider: &str,
        source_lock: Lock,
        method_index: u64,
        inputs: Value,
        locale: Option<String>,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<Vec<LoginMethodPrompt>, FlowError> {
        if provider.trim().is_empty() || provider.len() > 128 {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let start = LoginStartOptions {
            method_index: Some(method_index),
            inputs: inputs.clone(),
            mode: None,
            locale: locale.clone(),
        };
        validate_login_start_options(&start).map_err(flow_error)?;
        let locale = normalize_login_locale(locale).map_err(FlowError::Refusal)?;
        let flow_account = FlowAccount {
            tenant_id: "default".to_owned(),
            account_id: String::new(),
            channel_id: String::new(),
            provider: provider.to_owned(),
            source_lock,
            expected_revision: 0,
            expected_generation: 0,
        };
        let cancel = CancelSignal::new();
        let prompts = match tokio::time::timeout(
            options.timeout,
            driver.refresh_login_prompts(LoginPromptsRequest {
                account: flow_account,
                method_index,
                inputs,
                locale,
                cancel,
            }),
        )
        .await
        {
            Ok(Ok(prompts)) => prompts,
            Ok(Err(error)) => {
                return Err(FlowError::DriverFailed {
                    code: safe_driver_code(&error.code),
                })
            }
            Err(_) => return Err(FlowError::TimedOut),
        };
        if prompts.len() > MAX_LOGIN_PROMPTS {
            return Err(FlowError::DriverFailed { code: "protocol" });
        }
        Ok(prompts)
    }

    /// Normalizes imported credentials (credential JSON or the pinned
    /// desktop-credentials helper) through the runner adapter's
    /// `account.normalize` and applies them with the same revision/generation
    /// fence as a direct login. Disabled/revoked accounts and pending login
    /// sessions fail closed.
    pub(crate) async fn import_credential_flow(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        source: ImportSource,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<LoginFlowResult, FlowError> {
        if !valid_tenant(tenant_id)
            || !canonical_uuid(account_id)
            || input.expected_revision == 0
            || !actor_valid(&input.actor)
        {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        match &source {
            ImportSource::Manual {
                method_index,
                inputs,
            } => {
                let start = LoginStartOptions {
                    method_index: Some(*method_index),
                    inputs: inputs.clone(),
                    mode: None,
                    locale: None,
                };
                validate_login_start_options(&start).map_err(flow_error)?;
            }
            ImportSource::FileText {
                method_index,
                content,
                inputs,
                ..
            } => {
                if content.is_empty() || content.len() > 16 * 1024 * 1024 {
                    return Err(FlowError::Refusal(Refusal::Input));
                }
                let start = LoginStartOptions {
                    method_index: *method_index,
                    inputs: inputs.clone(),
                    mode: None,
                    locale: None,
                };
                validate_login_start_options(&start).map_err(flow_error)?;
            }
            ImportSource::FileBase64 {
                method_index,
                content_b64,
                bundle_password,
                inputs,
                ..
            } => {
                if content_b64.is_empty()
                    || content_b64.len() > 22 * 1024 * 1024
                    || bundle_password
                        .as_deref()
                        .is_some_and(|p| p.len() > 512 || p.contains('\0'))
                {
                    return Err(FlowError::Refusal(Refusal::Input));
                }
                let start = LoginStartOptions {
                    method_index: *method_index,
                    inputs: inputs.clone(),
                    mode: None,
                    locale: None,
                };
                validate_login_start_options(&start).map_err(flow_error)?;
            }
            ImportSource::Guest {
                method_index,
                inputs,
            } => {
                let start = LoginStartOptions {
                    method_index: *method_index,
                    inputs: inputs.clone(),
                    mode: None,
                    locale: None,
                };
                validate_login_start_options(&start).map_err(flow_error)?;
            }
            ImportSource::Desktop => {}
        }
        let flow_account = {
            let book = self.read_book().map_err(flow_error)?;
            let account = book
                .find_tenant_account(tenant_id, account_id)
                .map_err(flow_error)?;
            if account.revision != input.expected_revision
                || matches!(account.status, Status::Revoked | Status::Disabled)
                || pending_session(&book, account_id, options.now_ms).is_some()
            {
                return Err(FlowError::Refusal(Refusal::Conflict));
            }
            flow_account_of(account)
        };
        let pin = RevisionPin {
            revision: flow_account.expected_revision,
            generation: flow_account.expected_generation,
        };
        let guard = InflightGuard::acquire(account_id)?;
        let call = call_driver(
            driver.import_account(ImportDriverRequest {
                account: flow_account,
                source,
                cancel: guard.signal().clone(),
            }),
            guard.signal(),
            options.timeout,
        )
        .await;
        match call {
            DriverCall::Done(DriverStep::Authorized {
                credential,
                expires_at_ms,
            }) => {
                let view = self
                    .complete_login_direct(
                        tenant_id,
                        account_id,
                        pin,
                        credential,
                        expires_at_ms,
                        options.now_ms,
                    )
                    .map_err(flow_error)?;
                Ok(LoginFlowResult::Authorized(view))
            }
            DriverCall::Done(DriverStep::Challenge { .. }) => Err(FlowError::DriverFailed {
                code: "login_failed",
            }),
            DriverCall::Done(DriverStep::Cancelled) | DriverCall::Cancelled => {
                Err(FlowError::Cancelled)
            }
            DriverCall::Done(DriverStep::Failed { code }) => Err(FlowError::DriverFailed {
                code: safe_driver_code(&code),
            }),
            DriverCall::Failed { code, .. } => Err(FlowError::DriverFailed { code }),
            DriverCall::TimedOut => Err(FlowError::TimedOut),
        }
    }

    /// Advances a pending login session by manually submitting form values or
    /// polling. Late results after cancel/revoke fail the session revision and
    /// generation fence and write nothing.
    pub(crate) async fn step_login_flow(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        input: StepInput,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<LoginFlowResult, FlowError> {
        if !valid_tenant(tenant_id)
            || !canonical_uuid(account_id)
            || !canonical_uuid(session_id)
            || input.expected_revision == 0
            || !actor_valid(&input.actor)
        {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let StepInput {
            expected_revision,
            actor,
            action,
            form_values,
            callback_url,
            captcha,
        } = input;
        let callback_url = callback_url.filter(|url| !url.trim().is_empty());
        let (flow_account, challenge) = {
            let book = self.read_book().map_err(flow_error)?;
            let account = book
                .find_tenant_account(tenant_id, account_id)
                .map_err(flow_error)?;
            if account.revision != expected_revision || account.status == Status::Revoked {
                return Err(FlowError::Refusal(Refusal::Conflict));
            }
            let session = book
                .sessions
                .get(session_id)
                .ok_or(Refusal::NotFound)
                .map_err(FlowError::Refusal)?;
            if session.account_id != account_id
                || session.tenant_id != tenant_id
                || session.kind != SessionKind::Login
            {
                return Err(FlowError::Refusal(Refusal::NotFound));
            }
            if session.phase != SessionPhase::Pending
                || options.now_ms >= session.expires_at_ms
                || session.expected_revision != account.revision
                || session.expected_generation != account.generation
            {
                return Err(FlowError::Refusal(Refusal::Conflict));
            }
            (flow_account_of(account), session.challenge.clone())
        };
        let context = self
            .session_context(tenant_id, account_id, session_id, options.now_ms)
            .map_err(flow_error)?;
        let decoded = decode_login_context(&context).map_err(FlowError::Refusal)?;
        // The public challenge is an issuance-time snapshot. A delayed tab
        // can submit after expiry or during a resend cooldown. Reject such
        // input without invoking a driver or failing the still-usable session.
        if let Some(sms) = &decoded.sms {
            let not_ready = match action {
                LoginAction::SmsSend => sms.sent && options.now_ms < sms.retry_at_ms,
                LoginAction::SmsVerify => !sms.sent || options.now_ms >= sms.expires_at_ms,
                _ => false,
            };
            if not_ready {
                return Err(FlowError::Refusal(Refusal::Input));
            }
        }
        validate_step(
            action,
            &challenge,
            &form_values,
            callback_url.as_deref(),
            captcha.as_ref(),
            &decoded.flow,
        )
        .map_err(flow_error)?;
        let guard = InflightGuard::acquire(account_id)?;
        let call = call_driver(
            driver.step_login(LoginDriverStep {
                account: flow_account,
                context,
                action,
                form_values,
                callback_url,
                captcha,
                cancel: guard.signal().clone(),
            }),
            guard.signal(),
            options.timeout,
        )
        .await;
        match call {
            DriverCall::Done(DriverStep::Challenge { challenge, context }) => {
                let session = self
                    .advance_session(
                        tenant_id,
                        account_id,
                        session_id,
                        ActionInput {
                            expected_revision,
                            actor: actor.clone(),
                        },
                        SessionContent { challenge, context },
                        options.now_ms,
                    )
                    .map_err(flow_error)?;
                Ok(LoginFlowResult::Challenge(session))
            }
            DriverCall::Done(DriverStep::Authorized {
                credential,
                expires_at_ms,
            }) => {
                let view = self
                    .complete_session(
                        tenant_id,
                        account_id,
                        session_id,
                        CompleteInput {
                            credential,
                            expires_at_ms,
                        },
                        options.now_ms,
                    )
                    .map_err(flow_error)?;
                Ok(LoginFlowResult::Authorized(view))
            }
            DriverCall::Done(DriverStep::Cancelled) | DriverCall::Cancelled => {
                let _ = self.cancel_session(
                    tenant_id,
                    account_id,
                    session_id,
                    ActionInput {
                        expected_revision,
                        actor,
                    },
                    options.now_ms,
                );
                Err(FlowError::Cancelled)
            }
            DriverCall::Done(DriverStep::Failed { code }) => {
                let code = safe_driver_code(&code);
                let _ = self.fail_session(tenant_id, account_id, session_id, code, options.now_ms);
                Err(FlowError::DriverFailed { code })
            }
            DriverCall::Failed { code, .. } => {
                let _ = self.fail_session(tenant_id, account_id, session_id, code, options.now_ms);
                Err(FlowError::DriverFailed { code })
            }
            DriverCall::TimedOut => Err(FlowError::TimedOut),
        }
    }

    /// Refreshes an active account credential server-side and commits only if
    /// the account is still on the captured revision and generation.
    pub(crate) async fn renew_flow(
        &self,
        tenant_id: &str,
        account_id: &str,
        input: ActionInput,
        driver: Arc<dyn ProviderLoginDriver>,
        options: FlowOptions,
    ) -> Result<AccountView, FlowError> {
        if !valid_tenant(tenant_id)
            || !canonical_uuid(account_id)
            || input.expected_revision == 0
            || !actor_valid(&input.actor)
        {
            return Err(FlowError::Refusal(Refusal::Input));
        }
        let flow_account = {
            let book = self.read_book().map_err(flow_error)?;
            let account = book
                .find_tenant_account(tenant_id, account_id)
                .map_err(flow_error)?;
            if account.revision != input.expected_revision
                || account.status != Status::Active
                || account.credential.is_none()
                || pending_session(&book, account_id, options.now_ms).is_some()
            {
                return Err(FlowError::Refusal(Refusal::Conflict));
            }
            flow_account_of(account)
        };
        let pin = RevisionPin {
            revision: flow_account.expected_revision,
            generation: flow_account.expected_generation,
        };
        let guard = InflightGuard::acquire(account_id)?;
        let credential = self
            .reveal_credential(tenant_id, account_id, pin.generation)
            .map_err(flow_error)?;
        let provider_id = flow_account.provider.clone();
        let plugin_id = flow_account.source_lock.id().to_string();
        let call = call_driver(
            driver.renew(RenewalDriverRequest {
                account: flow_account,
                credential: credential.0,
                cancel: guard.signal().clone(),
            }),
            guard.signal(),
            options.timeout,
        )
        .await;
        match call {
            DriverCall::Done(DriverStep::Authorized {
                credential,
                expires_at_ms,
            }) => {
                // Some A2A plugins (for example WorkBuddy/Raccoon/CodeArts)
                // persist rotated credentials through the host `account.update`
                // CAS during `token.refresh`. Accept that self-update only when
                // the account is still active and advanced past the captured
                // revision/generation; otherwise keep the original commit fence.
                {
                    let book = self.read_book().map_err(flow_error)?;
                    let account = book
                        .find_tenant_account(tenant_id, account_id)
                        .map_err(flow_error)?;
                    if account.generation > pin.generation && account.revision > pin.revision {
                        if account.status == Status::Active
                            && account.credential.as_ref().is_some_and(|credential| {
                                credential.generation == account.generation
                            })
                        {
                            return Ok(AccountView::from_book(&book, account, options.now_ms));
                        }
                        return Err(FlowError::Refusal(Refusal::Conflict));
                    }
                    if account.generation != pin.generation || account.revision != pin.revision {
                        return Err(FlowError::Refusal(Refusal::Conflict));
                    }
                }
                self.complete_renewal_direct(
                    tenant_id,
                    account_id,
                    pin,
                    credential,
                    expires_at_ms,
                    options.now_ms,
                )
                .map_err(flow_error)
            }
            DriverCall::Done(DriverStep::Cancelled) | DriverCall::Cancelled => {
                Err(FlowError::Cancelled)
            }
            DriverCall::Done(DriverStep::Failed { code }) => {
                let safe = safe_driver_code(&code);
                self.note_renewal_failure(
                    tenant_id,
                    account_id,
                    pin.generation,
                    &provider_id,
                    &plugin_id,
                    &code,
                    safe,
                    None,
                    options.now_ms,
                );
                Err(FlowError::DriverFailed { code: safe })
            }
            DriverCall::Done(DriverStep::Challenge { .. }) => Err(FlowError::DriverFailed {
                code: "login_failed",
            }),
            DriverCall::Failed {
                code: safe,
                raw_code,
                diagnostic,
            } => {
                self.note_renewal_failure(
                    tenant_id,
                    account_id,
                    pin.generation,
                    &provider_id,
                    &plugin_id,
                    &raw_code,
                    safe,
                    diagnostic.as_ref(),
                    options.now_ms,
                );
                Err(FlowError::DriverFailed { code: safe })
            }
            DriverCall::TimedOut => Err(FlowError::TimedOut),
        }
    }

    /// Applies an immediate login result without a pending session, fenced by
    /// the captured revision and generation.
    fn complete_login_direct(
        &self,
        tenant_id: &str,
        account_id: &str,
        pin: RevisionPin,
        credential: CredentialMaterial,
        expires_at_ms: Option<u64>,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && pin.revision != 0
                && pin.generation != 0
                && credential.valid()
                && expires_at_ms.is_none_or(|expires| expires > 0),
            Refusal::Input
        );
        let envelope = self.seal(credential.as_str())?;
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                let pending = pending_session(&book, &account_id_owned, now_ms).is_some();
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(
                    account.tenant_id == tenant
                        && account.revision == pin.revision
                        && account.generation == pin.generation
                        && account.status != Status::Revoked
                        && !pending,
                    Refusal::Conflict
                );
                let previous_key = account
                    .credential
                    .as_ref()
                    .map(|_| credential_key(&account.tenant_id, &account.id, account.generation));
                let new_generation = account.generation.checked_add(1).ok_or(Refusal::Capacity)?;
                let new_revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                if account.status == Status::PendingLogin {
                    account.status = if account.settings.desired_enabled == Some(false) {
                        Status::Disabled
                    } else {
                        Status::Active
                    };
                    account.settings.desired_enabled = None;
                }
                account.generation = new_generation;
                account.revision = new_revision;
                account.credential = Some(CredentialRef {
                    generation: new_generation,
                    version: new_generation,
                    updated_at_ms: now_ms,
                    expires_at_ms,
                });
                clear_relogin_state(account);
                account.updated_at_ms = now_ms;
                let new_key = credential_key(&account.tenant_id, &account.id, new_generation);
                let stored = serde_json::to_value(StoredCredential {
                    schema: 1,
                    envelope,
                })?;
                let (audit_key, mut event) = audit_event(
                    account,
                    "system:runner",
                    "login_completed",
                    json!({"flow": "direct"}),
                );
                event["credential_version"] = json!(new_generation);
                let mut writes = vec![(new_key, stored), (audit_key, event)];
                if let Some(old_key) = previous_key {
                    writes.push((old_key, tombstone()));
                }
                Ok((book, writes))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Applies an immediate renewal result without a pending session, fenced
    /// by the captured revision and generation.
    fn complete_renewal_direct(
        &self,
        tenant_id: &str,
        account_id: &str,
        pin: RevisionPin,
        credential: CredentialMaterial,
        expires_at_ms: Option<u64>,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && pin.revision != 0
                && pin.generation != 0
                && credential.valid()
                && expires_at_ms.is_none_or(|expires| expires > 0),
            Refusal::Input
        );
        let envelope = self.seal(credential.as_str())?;
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                let pending = pending_session(&book, &account_id_owned, now_ms).is_some();
                let account = &mut book.accounts[account_index];
                anyhow::ensure!(
                    account.tenant_id == tenant
                        && account.revision == pin.revision
                        && account.generation == pin.generation
                        && account.status == Status::Active
                        && account.credential.is_some()
                        && !pending,
                    Refusal::Conflict
                );
                let previous_key =
                    credential_key(&account.tenant_id, &account.id, account.generation);
                let new_generation = account.generation.checked_add(1).ok_or(Refusal::Capacity)?;
                let new_revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                account.generation = new_generation;
                account.revision = new_revision;
                account.credential = Some(CredentialRef {
                    generation: new_generation,
                    version: new_generation,
                    updated_at_ms: now_ms,
                    expires_at_ms,
                });
                clear_relogin_state(account);
                account.updated_at_ms = now_ms;
                let new_key = credential_key(&account.tenant_id, &account.id, new_generation);
                let stored = serde_json::to_value(StoredCredential {
                    schema: 1,
                    envelope,
                })?;
                let (audit_key, mut event) = audit_event(
                    account,
                    "system:runner",
                    "renewal_completed",
                    json!({"flow": "direct"}),
                );
                event["credential_version"] = json!(new_generation);
                Ok((
                    book,
                    vec![
                        (new_key, stored),
                        (audit_key, event),
                        (previous_key, tombstone()),
                    ],
                ))
            })?;
        let account = book.find_tenant_account(tenant_id, account_id)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }

    /// Replaces the structured challenge and server-side context for a still
    /// pending login session, keeping the original revision/generation fence.
    pub(crate) fn advance_session(
        &self,
        tenant_id: &str,
        account_id: &str,
        session_id: &str,
        input: ActionInput,
        content: SessionContent,
        now_ms: u64,
    ) -> anyhow::Result<SessionView> {
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && canonical_uuid(session_id)
                && input.expected_revision != 0
                && actor_valid(&input.actor)
                && content.challenge.valid()
                && !content.context.is_empty()
                && content.context.len() <= MAX_CONTEXT_BYTES,
            Refusal::Input
        );
        let context_envelope = seal_flow(self, &content.context)?;
        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let session_id_owned = session_id.to_owned();
        let challenge = content.challenge;
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let account_index = book
                    .accounts
                    .iter()
                    .position(|account| account.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                let account = &book.accounts[account_index];
                anyhow::ensure!(
                    account.tenant_id == tenant && account.revision == input.expected_revision,
                    Refusal::Conflict
                );
                let (session_id_value, session_kind) = {
                    let session = book
                        .sessions
                        .get_mut(&session_id_owned)
                        .ok_or(Refusal::NotFound)?;
                    anyhow::ensure!(
                        session.account_id == account_id_owned
                            && session.tenant_id == tenant
                            && session.kind == SessionKind::Login
                            && session.phase == SessionPhase::Pending
                            && now_ms < session.expires_at_ms
                            && session.expected_revision == account.revision
                            && session.expected_generation == account.generation,
                        Refusal::Conflict
                    );
                    session.challenge = challenge;
                    session.context_envelope = context_envelope;
                    (session.id.clone(), session.kind)
                };
                let (key, mut event) =
                    audit_event(account, &input.actor, "login_advanced", json!({}));
                event["session_id"] = json!(session_id_value);
                event["session_kind"] = json!(session_kind);
                Ok((book, vec![(key, event)]))
            })?;
        Ok(SessionView::from_session(
            book.sessions
                .get(session_id)
                .ok_or_else(|| anyhow::Error::from(Refusal::Corrupt))?,
            now_ms,
        ))
    }
}

// ── Runtime sealed-account adapter (SealedProviderAccountBook) ───────────

/// Canonical evidence string for one source lock: a compact JSON array holding
/// `[id, version, target, catalog_sha256, archive_sha256, archive_bytes]`.
/// Adapters pass this as `InvocationContext.source_lock` so the sealed account
/// book can verify the complete evidence, not just id/version. The equality
/// check also accepts the JSON object form of the same lock.
pub(crate) fn source_lock_evidence(lock: &Lock) -> String {
    let value = serde_json::to_value(lock).unwrap_or(Value::Null);
    let tuple = json!([
        value.get("id").cloned().unwrap_or(Value::Null),
        value.get("version").cloned().unwrap_or(Value::Null),
        value.get("target").cloned().unwrap_or(Value::Null),
        value.get("catalog_sha256").cloned().unwrap_or(Value::Null),
        value.get("archive_sha256").cloned().unwrap_or(Value::Null),
        value.get("archive_bytes").cloned().unwrap_or(Value::Null),
    ]);
    serde_json::to_string(&tuple).unwrap_or_default()
}

fn source_lock_matches(lock: &Lock, evidence: &str) -> bool {
    if evidence.is_empty() || evidence.len() > 4096 {
        return false;
    }
    if source_lock_evidence(lock) == evidence {
        return true;
    }
    serde_json::from_str::<Lock>(evidence).is_ok_and(|provided| &provided == lock)
}

fn runtime_now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

fn runtime_secret_is_empty(secret: &Value) -> bool {
    match secret {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// Server-side sealed account book for the plugin runtime resolver.
///
/// Wraps the local `ProviderAccounts` store and implements the runtime's
/// `SealedProviderAccountBook` contract:
/// - `eligible_provider` reuses dispatch eligibility (active, generation,
///   credential expiry) and verifies full source-lock evidence when supplied;
/// - `sealed_credential_material` decrypts only for an active account on the
///   exact generation and returns normalized account JSON.
///
/// Errors are fixed strings and never include credential material.
#[allow(dead_code)] // Constructed by bootstrap/runtime assembly and tests.
pub(crate) struct ProviderAccountBook {
    store: Arc<FileStore>,
    data_dir: PathBuf,
}

#[allow(dead_code)] // Constructed by bootstrap/runtime assembly and tests.
impl ProviderAccountBook {
    pub(crate) fn new(store: Arc<FileStore>, data_dir: PathBuf) -> Self {
        Self { store, data_dir }
    }

    pub(crate) fn eligible_provider_at(
        &self,
        tenant_id: &str,
        account_id: &str,
        account_generation: u64,
        source_lock: Option<&str>,
        now_ms: u64,
    ) -> Result<String, String> {
        let accounts = ProviderAccounts::new(&self.store, self.data_dir.clone())
            .map_err(|_| "provider account store is unavailable".to_owned())?;
        let (eligibility, lock) = accounts
            .dispatch_proof(tenant_id, account_id, account_generation, now_ms)
            .map_err(|_| "provider account dispatch proof failed".to_owned())?;
        if !eligibility.eligible {
            return Err(format!(
                "provider account is not eligible: {}",
                eligibility.reason
            ));
        }
        if source_lock.is_some_and(|evidence| !source_lock_matches(&lock, evidence)) {
            return Err("provider account source_lock evidence does not match".to_owned());
        }
        if eligibility.provider.trim().is_empty() {
            return Err("provider account provider is empty".to_owned());
        }
        Ok(eligibility.provider)
    }

    pub(crate) fn sealed_credential_material_at(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
        now_ms: u64,
    ) -> Result<String, String> {
        const UNAVAILABLE: &str = "provider account credential is unavailable";
        let accounts = ProviderAccounts::new(&self.store, self.data_dir.clone())
            .map_err(|_| UNAVAILABLE.to_owned())?;
        let view = accounts
            .get(account_id, now_ms)
            .map_err(|_| UNAVAILABLE.to_owned())?;
        if view.tenant_id != tenant_id
            || view.status != Status::Active
            || view.generation != expected_generation
        {
            return Err(UNAVAILABLE.to_owned());
        }
        let material = accounts
            .reveal_credential(tenant_id, account_id, expected_generation)
            .map_err(|_| UNAVAILABLE.to_owned())?;
        let parsed: Value =
            serde_json::from_str(material.as_str()).map_err(|_| UNAVAILABLE.to_owned())?;
        let object = parsed.as_object().ok_or_else(|| UNAVAILABLE.to_owned())?;
        let secret = object.get("secret").ok_or_else(|| UNAVAILABLE.to_owned())?;
        if runtime_secret_is_empty(secret) {
            return Err(UNAVAILABLE.to_owned());
        }
        if object
            .get("id")
            .is_some_and(|stored_id| !stored_id.is_null() && stored_id.as_str() != Some(account_id))
        {
            return Err(UNAVAILABLE.to_owned());
        }
        if object.get("provider").is_some_and(|stored_provider| {
            !stored_provider.is_null() && stored_provider.as_str() != Some(view.provider.as_str())
        }) {
            return Err(UNAVAILABLE.to_owned());
        }
        if object.get("identity").is_some_and(|identity| {
            !identity.is_null()
                && !identity
                    .as_str()
                    .is_some_and(|text| !text.is_empty() && text.len() <= 512)
        }) {
            return Err(UNAVAILABLE.to_owned());
        }
        if object
            .get("public")
            .is_some_and(|public| !public.is_null() && !public.is_object())
        {
            return Err(UNAVAILABLE.to_owned());
        }
        Ok(material.as_str().to_owned())
    }

    /// Server-side CAS update for the runtime `account.update` host call.
    /// Returns `Ok(true)` on commit, `Ok(false)` when the expected secret does
    /// not match, and a fixed non-leaking error string for every other failure.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn update_credential_material_at(
        &self,
        tenant_id: &str,
        account_id: &str,
        account_generation: u64,
        expect: Value,
        secret: Value,
        public: Value,
        now_ms: u64,
    ) -> Result<bool, String> {
        const FAILED: &str = "provider account credential update failed";
        let accounts = ProviderAccounts::new(&self.store, self.data_dir.clone())
            .map_err(|_| FAILED.to_owned())?;
        let outcome = accounts
            .update_credential_cas(
                tenant_id,
                account_id,
                CasUpdateInput {
                    expected_generation: account_generation,
                    expect_secret: expect,
                    secret,
                    public,
                },
                now_ms,
            )
            .map_err(|_| FAILED.to_owned())?;
        Ok(matches!(outcome, CasUpdateOutcome::Updated(_)))
    }
}

pub(crate) fn read_account_runtime_settings(
    store: &FileStore,
    account_id: &str,
) -> Option<settings::AccountSettings> {
    let book = store.get::<Book>(KEY).ok().flatten()?;
    book.accounts
        .into_iter()
        .find(|a| a.id == account_id)
        .map(|a| a.settings)
}

impl crate::plugin_runtime::SealedProviderAccountBook for ProviderAccountBook {
    fn eligible_provider(
        &self,
        tenant_id: &str,
        account_id: &str,
        account_generation: u64,
        source_lock: Option<&str>,
    ) -> Result<String, String> {
        self.eligible_provider_at(
            tenant_id,
            account_id,
            account_generation,
            source_lock,
            runtime_now_ms(),
        )
    }

    fn sealed_credential_material(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_generation: u64,
    ) -> Result<String, String> {
        self.sealed_credential_material_at(
            tenant_id,
            account_id,
            expected_generation,
            runtime_now_ms(),
        )
    }

    fn account_network_policy(&self, tenant_id: &str, account_id: &str) -> Option<Value> {
        let acct_settings = read_account_runtime_settings(&self.store, account_id)?;
        let policy = match settings::resolve_egress_target(&acct_settings) {
            Ok(settings::EgressTarget::System) => {
                json!({ "proxy_url": Value::Null, "direct": false })
            }
            Ok(settings::EgressTarget::Direct) => {
                json!({ "proxy_url": Value::Null, "direct": true })
            }
            Ok(settings::EgressTarget::Proxy(url)) => {
                json!({ "proxy_url": url, "direct": false })
            }
            Err(err) => json!({ "proxy_url": Value::Null, "direct": false, "proxy_error": err }),
        };
        let _ = tenant_id;
        Some(json!({
            "proxy_url": policy["proxy_url"],
            "direct": policy["direct"],
            "proxy_error": policy.get("proxy_error").cloned().unwrap_or(Value::Null),
            "user_agent": acct_settings.user_agent,
        }))
    }

    fn note_rate_limit(&self, _tenant_id: &str, account_id: &str, retry_after_secs: u64) {
        let _ = runtime_stats::record_rate_limit(
            &self.store,
            account_id,
            "__account__",
            429,
            retry_after_secs,
            "upstream returned HTTP 429",
        );
    }

    fn update_credential_material(
        &self,
        tenant_id: &str,
        account_id: &str,
        account_generation: u64,
        expect: Value,
        secret: Value,
        public: Value,
    ) -> Result<bool, String> {
        self.update_credential_material_at(
            tenant_id,
            account_id,
            account_generation,
            expect,
            secret,
            public,
            crate::clock::now_ms() as u64,
        )
    }
}
