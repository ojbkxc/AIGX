//! 账号凭证自动维护（对齐 A2A `core/credential_maintenance.rs` 与维护 CREDENTIAL 分支）。
//!
//! 流程：列出插件账号快照 → 先按规则分拣 `Refresh` / `Skip`（纯函数 [`plan_candidate`]）→
//! 对需要刷新的账号经 `ProviderAccounts::renew_flow` **串行**真实续期（带 revision CAS、
//! inflight guard 与运行器超时）→ 产出逐账号明细并落维护记录、更新排期与失败退避。
//!
//! 安全边界：
//! - 只读凭证元数据做临期判断，日志与消息不回 token；失败文案仅映射固定中文或
//!   白名单驱动错误码 `SAFE_DRIVER_CODES`，不经上游自由文本；
//! - 不自动禁用、删除或改启用账号；失效类失败（`invalid_credentials` / `forbidden`）及
//!   一次性刷新结果未确认错误码（`is_refresh_unconfirmed_code`）标 `invalid: true`，
//!   不进入后续自动/批量失败重试，引导到账号页重新登录；
//! - `sqlite-kv` 未启用时如实返回明确错误（由 Recorder Drop 记中断失败），不伪造成功。

use serde_json::json;
#[cfg(feature = "sqlite-kv")]
use serde_json::Value;

use super::storage::Recorder;
use super::types::{self, Detail, Item};
use super::Request;
use crate::api::openai::AppState;
#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::provider_accounts::error_semantics;

/// 临期窗口额外缓冲（5 分钟），与 A2A `MAINTENANCE_BUFFER_MS` 一致。
#[cfg(feature = "sqlite-kv")]
pub(crate) const MAINTENANCE_BUFFER_MS: i64 = 5 * 60 * 1_000;

/// 本轮维护要求的临期提前量（毫秒）：任务间隔（下限 1 分钟）+ 5 分钟缓冲。
#[cfg(feature = "sqlite-kv")]
pub(crate) fn lead_ms_for_interval(interval_ms: i64) -> i64 {
    interval_ms
        .max(60_000)
        .saturating_add(MAINTENANCE_BUFFER_MS)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg(feature = "sqlite-kv")]
pub(crate) enum CredentialAccountState {
    Active,
    PendingLogin,
    Disabled,
    Revoked,
}

#[derive(Clone, Debug)]
#[cfg(feature = "sqlite-kv")]
pub(crate) struct CredentialCandidate {
    pub id: String,
    pub provider: String,
    pub label: Option<String>,
    pub state: CredentialAccountState,
    pub has_credential: bool,
    pub expires_at_ms: Option<i64>,
    pub has_login_session: bool,
    pub needs_relogin: bool,
    pub revision: u64,
    pub generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg(feature = "sqlite-kv")]
pub(crate) enum CredentialPlan {
    Refresh { forced: bool },
    Skip { reason: &'static str },
}

/// 判定一个账号本轮是刷新、跳过（附原因）还是不纳入本轮范围（`None`）。
#[cfg(feature = "sqlite-kv")]
pub(crate) fn plan_candidate(
    candidate: &CredentialCandidate,
    now_ms: i64,
    lead_ms: i64,
    selected: Option<&[String]>,
    forced_ids: &[String],
) -> Option<CredentialPlan> {
    if selected.is_some_and(|ids| !ids.iter().any(|id| id == &candidate.id)) {
        return None;
    }
    match candidate.state {
        CredentialAccountState::Revoked => {
            return Some(CredentialPlan::Skip {
                reason: "账号已注销，跳过凭证维护",
            });
        }
        CredentialAccountState::Disabled | CredentialAccountState::PendingLogin => {
            return Some(CredentialPlan::Skip {
                reason: "账号未处于活动状态，跳过凭证刷新",
            });
        }
        CredentialAccountState::Active => {}
    }
    if !candidate.has_credential {
        return Some(CredentialPlan::Skip {
            reason: "账号无已保存凭证，跳过",
        });
    }
    if candidate.needs_relogin {
        return Some(CredentialPlan::Skip {
            reason: "登录授权已失效，需要重新登录该账号",
        });
    }
    if candidate.has_login_session {
        return Some(CredentialPlan::Skip {
            reason: "账号正在登录或续期会话中，本次跳过",
        });
    }
    let forced = forced_ids.iter().any(|id| id == &candidate.id);
    if !forced {
        let Some(expires) = candidate.expires_at_ms else {
            return Some(CredentialPlan::Skip {
                reason: "未上报凭证有效期，跳过自动刷新",
            });
        };
        if expires > now_ms.saturating_add(lead_ms) {
            return Some(CredentialPlan::Skip {
                reason: "凭证未过期或临期",
            });
        }
    }
    Some(CredentialPlan::Refresh { forced })
}

#[cfg(feature = "sqlite-kv")]
fn candidate_row(candidate: &CredentialCandidate) -> Value {
    let mut row = json!({
        "id": candidate.id.as_str(),
        "accountId": candidate.id.as_str(),
        "provider": candidate.provider.as_str(),
        "providerLabel": candidate.provider.as_str(),
        "expiresBefore": candidate.expires_at_ms,
    });
    if let Some(label) = candidate
        .label
        .as_deref()
        .map(str::trim)
        .filter(|label| !label.is_empty())
    {
        row["accountName"] = json!(label);
    }
    row
}

#[cfg(feature = "sqlite-kv")]
fn skipped_row(candidate: &CredentialCandidate, reason: &str, forced: bool) -> Value {
    let mut row = candidate_row(candidate);
    row["status"] = json!("skipped");
    row["message"] = json!(reason);
    row["expiresAfter"] = json!(candidate.expires_at_ms);
    row["forced"] = json!(forced);
    row
}

/// 一次性刷新令牌续期结果未确认（禁止自动重放、需重新登录）错误码。
/// 统一委托给 `error_semantics`（通用标准码 + A2A 历史私有码表），与 A2A v3.7.6 一致。
#[cfg(feature = "sqlite-kv")]
fn is_refresh_unconfirmed_code(code: &str) -> bool {
    error_semantics::is_refresh_unconfirmed_code(code)
}

/// `FlowError` → `(行状态, 安全文案, invalid 标记)`（不依赖上游自由文本，防泄密）。
#[cfg(feature = "sqlite-kv")]
fn classify_flow_error(
    declared: Option<&[error_semantics::DeclaredErrorSemantics]>,
    error: &crate::plugin_package::provider_accounts::FlowError,
) -> (&'static str, String, bool) {
    use crate::plugin_package::provider_accounts::{FlowError, Refusal};
    match error {
        FlowError::Refusal(Refusal::NotFound) => {
            ("skipped", "账号已不存在，未执行维护".to_string(), false)
        }
        FlowError::Refusal(Refusal::Conflict) | FlowError::Busy => (
            "skipped",
            "账号状态已变更或正在续期中，本次跳过".to_string(),
            false,
        ),
        FlowError::Refusal(_) => (
            "failed",
            "凭证续期前置条件不满足，请检查账号状态".to_string(),
            false,
        ),
        FlowError::RunnerUnavailable => (
            "failed",
            "插件登录运行器未就绪，无法续期凭证".to_string(),
            false,
        ),
        FlowError::Cancelled => ("failed", "凭证续期已取消".to_string(), false),
        FlowError::TimedOut => ("failed", "凭证续期超时，请稍后重试".to_string(), false),
        FlowError::Storage => ("failed", "账号凭证存储不可用".to_string(), false),
        FlowError::DriverFailed { code } if is_refresh_unconfirmed_code(code) => (
            "failed",
            format!(
                "上次续期结果未确认，不会重放一次性刷新令牌；请到账号页重新登录（错误码：{code}）"
            ),
            true,
        ),
        FlowError::DriverFailed { code } => match *code {
            "unsupported" => (
                "skipped",
                "该提供商不支持主动刷新凭证（没有续期手段）".to_string(),
                false,
            ),
            "invalid_credentials" | "forbidden" => (
                "failed",
                format!("登录授权已失效或刷新令牌被拒，请到账号页重新登录（错误码：{code}）"),
                true,
            ),
            other => {
                if error_semantics::is_invalid_refresh_code(declared, other) {
                    (
                        "failed",
                        format!(
                            "登录授权已失效或刷新令牌被拒，请到账号页重新登录（错误码：{other}）"
                        ),
                        true,
                    )
                } else {
                    (
                        "failed",
                        format!("凭证自动续期失败（错误码：{other}）"),
                        false,
                    )
                }
            }
        },
    }
}

fn finish_credential_round(
    items: Vec<Item>,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: Recorder,
    interval_ms: i64,
) -> Result<Detail, String> {
    let (refreshed, _, failed) = types::summary(&items);
    // 与 A2A 一致：部分成功（仍有成功刷新的账号）不触发整任务退避；全失败才退避。
    let success = failed == 0 || refreshed > 0;
    let detail_result = recorder.finish(items, None);
    let note = match &detail_result {
        Ok(detail) => super::summary(detail),
        Err(error) => error.clone(),
    };
    let run_value = detail_result
        .as_ref()
        .ok()
        .map(|detail| json!({ "runId": detail.run.id }));
    let schedule = guard.finish(success, note.clone(), run_value, 0, interval_ms);
    if detail_result.is_err() {
        tracing::error!("[Maintenance] 凭证维护：{note}");
    } else {
        tracing::info!("[Maintenance] 凭证维护：{note}");
    }
    let detail = detail_result?;
    if let Err(error) = schedule {
        return Err(format!("维护结果已保存，但排期更新失败：{error}"));
    }
    Ok(detail)
}

fn failure_summary_item(message: &str) -> Item {
    types::item(
        &json!({
            "provider": "credentialMaintenance",
            "providerLabel": "凭证维护",
            "status": "failed",
            "message": types::safe_message(message),
        }),
        0,
    )
}

#[cfg(feature = "sqlite-kv")]
pub(super) async fn run(
    state: &AppState,
    request: &Request,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: Recorder,
    interval_ms: i64,
) -> Result<Detail, String> {
    use crate::plugin_package::provider_accounts::{
        ActionInput, FlowOptions, ProviderAccounts, Status, FLOW_DRIVER_TIMEOUT,
    };

    let now_ms = chrono::Utc::now().timestamp_millis();
    let now_u64 = u64::try_from(now_ms).unwrap_or(0);
    let lead_ms = lead_ms_for_interval(interval_ms);
    let accounts = match ProviderAccounts::new(
        state.alert_store.as_ref(),
        crate::crypto::secret::data_dir(),
    ) {
        Ok(accounts) => accounts,
        Err(error) => {
            let item = failure_summary_item(&format!("凭证维护账号存储初始化失败：{error}"));
            return finish_credential_round(vec![item], guard, recorder, interval_ms);
        }
    };
    let views = match accounts.list(now_u64) {
        Ok(views) => views,
        Err(error) => {
            let item = failure_summary_item(&format!("读取账号列表失败：{error}"));
            return finish_credential_round(vec![item], guard, recorder, interval_ms);
        }
    };

    let mut candidates: Vec<CredentialCandidate> = Vec::with_capacity(views.len());
    for view in &views {
        let state = match view.status() {
            Status::Active => CredentialAccountState::Active,
            Status::PendingLogin => CredentialAccountState::PendingLogin,
            Status::Disabled => CredentialAccountState::Disabled,
            Status::Revoked => CredentialAccountState::Revoked,
        };
        let label = serde_json::to_value(view).ok().and_then(|value| {
            value
                .get("label")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
        candidates.push(CredentialCandidate {
            id: view.id().to_string(),
            provider: view.provider().to_string(),
            label,
            state,
            has_credential: view.credential_present(),
            expires_at_ms: view
                .credential_expires_at_ms()
                .map(|ms| ms.min(i64::MAX as u64) as i64),
            has_login_session: view.login_session().is_some(),
            needs_relogin: view.needs_relogin(),
            revision: view.usage_revision(),
            generation: view.generation(),
        });
    }

    let driver = crate::plugin_package::provider_accounts::login_driver();
    let mut items: Vec<Item> = Vec::with_capacity(candidates.len());
    let mut pending: Vec<(CredentialCandidate, bool)> = Vec::new();
    for candidate in candidates {
        let forced_member = request
            .forced_account_ids
            .iter()
            .any(|id| id == &candidate.id);
        match plan_candidate(
            &candidate,
            now_ms,
            lead_ms,
            request.account_ids.as_deref(),
            &request.forced_account_ids,
        ) {
            None => {}
            Some(CredentialPlan::Skip { reason }) => {
                let row = skipped_row(&candidate, reason, forced_member);
                items.push(types::item(&row, items.len()));
            }
            Some(CredentialPlan::Refresh { forced }) => {
                pending.push((candidate, forced || forced_member));
            }
        }
    }

    // 串行续期：低频维护动作，避免并发触发上游风控，单账号失败不影响其余账号。
    for (candidate, forced) in pending {
        if candidate.state != CredentialAccountState::Active {
            let row = skipped_row(&candidate, "账号未处于活动状态，跳过凭证刷新", forced);
            items.push(types::item(&row, items.len()));
            continue;
        }
        let started = std::time::Instant::now();
        let Some(driver) = driver.clone() else {
            let mut row = candidate_row(&candidate);
            row["status"] = json!("failed");
            row["message"] = json!("插件登录运行器未就绪，无法续期凭证");
            row["forced"] = json!(forced);
            row["durationMs"] = json!(started.elapsed().as_millis() as i64);
            items.push(types::item(&row, items.len()));
            continue;
        };
        let result = accounts
            .renew_flow(
                &tenant_for(&candidate, &views),
                candidate.id.as_str(),
                ActionInput {
                    expected_revision: candidate.revision,
                    actor: "maintenance:credential".to_string(),
                },
                driver,
                FlowOptions {
                    now_ms: u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(now_u64),
                    timeout: FLOW_DRIVER_TIMEOUT,
                },
            )
            .await;
        let elapsed_ms = started.elapsed().as_millis().min(i64::MAX as u128) as i64;
        let mut row = candidate_row(&candidate);
        match result {
            Ok(updated) => {
                let expires_after = updated
                    .credential_expires_at_ms()
                    .map(|ms| ms.min(i64::MAX as u64) as i64);
                row["status"] = json!("refreshed");
                row["message"] = json!("已续期并确认凭证更新");
                row["expiresAfter"] = json!(expires_after);
                row["credentialChanged"] = json!(true);
                // 续期成功已在存储层清除 needs_relogin（generation 已推进）。
                row["needsRelogin"] = json!(updated.needs_relogin());
            }
            Err(error) => {
                let tenant = tenant_for(&candidate, &views);
                let plugin_id = views
                    .iter()
                    .find(|view| view.id() == candidate.id)
                    .map(|view| view.source_lock().id().to_string())
                    .unwrap_or_default();
                let declared = accounts.declared_error_semantics(&candidate.provider, &plugin_id);
                let (status, message, invalid) = classify_flow_error(Some(&declared), &error);
                row["status"] = json!(status);
                row["message"] = json!(message);
                row["invalid"] = json!(invalid);
                if status == "skipped" {
                    row["expiresAfter"] = json!(candidate.expires_at_ms);
                }
                // 把维护判定真实回写到账号状态（renew_flow 内部已按原始码做过一次回写，
                // 这里幂等补齐 invalid_credentials / 标准与插件申报 relogin 码；仅在同一代际
                // 且账号仍 Active 时写入，绝不覆盖刚重新登录的新凭证）。
                let relogin_judged = match &error {
                    crate::plugin_package::provider_accounts::FlowError::DriverFailed { code } => {
                        *code != "forbidden"
                            && (matches!(
                                *code,
                                "invalid_credentials"
                                    | "relogin_required"
                                    | "refresh_token_expired"
                            ) || is_refresh_unconfirmed_code(code)
                                || error_semantics::is_invalid_refresh_code(Some(&declared), code))
                    }
                    _ => false,
                };
                let relogin_flag = if relogin_judged {
                    accounts
                        .set_needs_relogin(
                            &tenant,
                            &candidate.id,
                            candidate.generation,
                            Some("登录授权已失效，请到账号页重新登录"),
                            now_u64,
                        )
                        .map(|view| view.needs_relogin())
                        .or_else(|_| {
                            accounts
                                .get(&candidate.id, now_u64)
                                .map(|view| view.needs_relogin())
                        })
                        .unwrap_or(false)
                } else {
                    accounts
                        .get(&candidate.id, now_u64)
                        .map(|view| view.needs_relogin())
                        .unwrap_or(candidate.needs_relogin)
                };
                row["needsRelogin"] = json!(relogin_flag);
            }
        }
        row["forced"] = json!(forced);
        row["durationMs"] = json!(elapsed_ms);
        items.push(types::item(&row, items.len()));
    }

    finish_credential_round(items, guard, recorder, interval_ms)
}

#[cfg(feature = "sqlite-kv")]
fn tenant_for(
    candidate: &CredentialCandidate,
    views: &[crate::plugin_package::provider_accounts::AccountView],
) -> String {
    views
        .iter()
        .find(|view| view.id() == candidate.id)
        .map(|view| view.tenant_id().to_string())
        .unwrap_or_default()
}

#[cfg(not(feature = "sqlite-kv"))]
pub(super) async fn run(
    _state: &AppState,
    _request: &Request,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: Recorder,
    interval_ms: i64,
) -> Result<Detail, String> {
    let item = failure_summary_item("凭证维护需要启用 sqlite-kv 存储特性，当前构建未启用");
    finish_credential_round(vec![item], guard, recorder, interval_ms)
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    fn candidate(id: &str, expires_at_ms: Option<i64>) -> CredentialCandidate {
        CredentialCandidate {
            id: id.to_string(),
            provider: "demo-provider".to_string(),
            label: Some("示例账号".to_string()),
            state: CredentialAccountState::Active,
            has_credential: true,
            expires_at_ms,
            has_login_session: false,
            needs_relogin: false,
            revision: 1,
            generation: 2,
        }
    }

    #[test]
    fn lead_includes_interval_and_buffer() {
        assert_eq!(lead_ms_for_interval(10 * 60_000), 15 * 60_000);
        assert_eq!(lead_ms_for_interval(0), 6 * 60_000);
    }

    #[test]
    fn plan_only_refreshes_expiring_or_forced_active_accounts() {
        let now = 1_700_000_000_000_i64;
        let lead = 15 * 60_000;
        // 60 分钟后过期 → 未临期跳过
        assert_eq!(
            plan_candidate(
                &candidate("a", Some(now + 60 * 60_000)),
                now,
                lead,
                None,
                &[]
            ),
            Some(CredentialPlan::Skip {
                reason: "凭证未过期或临期"
            })
        );
        // 10 分钟后过期 → 在提前量内，刷新
        assert_eq!(
            plan_candidate(
                &candidate("a", Some(now + 10 * 60_000)),
                now,
                lead,
                None,
                &[]
            ),
            Some(CredentialPlan::Refresh { forced: false })
        );
        // 强制清单里的账号即使未临期也刷新
        assert_eq!(
            plan_candidate(
                &candidate("a", Some(now + 60 * 60_000)),
                now,
                lead,
                None,
                &["a".to_string()]
            ),
            Some(CredentialPlan::Refresh { forced: true })
        );
        // 未上报有效期：不臆测，如实跳过
        assert_eq!(
            plan_candidate(&candidate("a", None), now, lead, None, &[]),
            Some(CredentialPlan::Skip {
                reason: "未上报凭证有效期，跳过自动刷新"
            })
        );
        // selected 之外的账号不进入本轮明细
        assert_eq!(
            plan_candidate(
                &candidate("a", Some(now)),
                now,
                lead,
                Some(&["b".to_string()]),
                &[]
            ),
            None
        );
    }

    #[test]
    fn refresh_unconfirmed_codes_are_invalid_and_never_auto_retried() {
        use crate::plugin_package::provider_accounts::FlowError;
        for code in [
            "accio_refresh_unconfirmed",
            "refresh_outcome_uncertain",
            "refresh_result_unconfirmed",
            "qoder_refresh_unconfirmed",
            "raccoon_refresh_unconfirmed",
        ] {
            assert!(is_refresh_unconfirmed_code(code));
            let (status, message, invalid) =
                classify_flow_error(None, &FlowError::DriverFailed { code });
            assert_eq!(status, "failed", "{code}");
            assert!(invalid, "{code} 须标 invalid 阻止自动重试并引导重新登录");
            assert!(message.contains("重新登录"), "{message}");
        }
        assert!(!is_refresh_unconfirmed_code("upstream_timeout"));
        let (_, _, invalid) = classify_flow_error(
            None,
            &FlowError::DriverFailed {
                code: "upstream_timeout",
            },
        );
        assert!(!invalid, "普通超时仍是可重试失败");
        // 通用标准 relogin 码与插件申报语义进入报告分类
        for code in [
            "refresh_unconfirmed",
            "relogin_required",
            "refresh_token_expired",
        ] {
            let (status, _, invalid) = classify_flow_error(None, &FlowError::DriverFailed { code });
            assert_eq!(status, "failed", "{code}");
            assert!(invalid, "{code}");
        }
    }

    #[test]
    fn plan_skips_non_active_missing_credential_and_login_session() {
        let now = 1_700_000_000_000_i64;
        let mut c = candidate("a", Some(now - 1000));
        c.state = CredentialAccountState::Disabled;
        assert!(matches!(
            plan_candidate(&c, now, 60_000, None, &[]),
            Some(CredentialPlan::Skip { .. })
        ));
        c.state = CredentialAccountState::Active;
        c.has_credential = false;
        assert_eq!(
            plan_candidate(&c, now, 60_000, None, &[]),
            Some(CredentialPlan::Skip {
                reason: "账号无已保存凭证，跳过"
            })
        );
        c.has_credential = true;
        c.has_login_session = true;
        assert_eq!(
            plan_candidate(&c, now, 60_000, None, &[]),
            Some(CredentialPlan::Skip {
                reason: "账号正在登录或续期会话中，本次跳过"
            })
        );
    }

    #[test]
    fn plan_skips_persisted_needs_relogin_even_when_forced() {
        let now = 1_700_000_000_000_i64;
        let mut c = candidate("a", Some(now - 1_000));
        c.needs_relogin = true;
        assert_eq!(
            plan_candidate(&c, now, 60_000, None, &["a".to_string()]),
            Some(CredentialPlan::Skip {
                reason: "登录授权已失效，需要重新登录该账号"
            })
        );
    }
}
