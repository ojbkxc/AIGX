//! 兑换码 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供批量生成、查询和删除兑换码，以及用户兑换功能。

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
};
use serde::Deserialize;
use serde_json::Value;

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, default_page, default_size, error_response, record_audit, verify_admin,
    verify_user,
};

/// 批量生成兑换码请求
#[derive(Debug, Deserialize)]
pub struct BatchRedemptionRequest {
    pub operation_id: Option<String>,
    pub recipient_id: Option<String>,
    pub plan_id: Option<String>,
    pub count: usize,
    pub quota: i64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub expires_at: i64,
}

/// 兑换码查询参数
#[derive(Debug, Deserialize)]
pub struct AuditLogQuery {
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_size")]
    pub size: usize,
    /// `page_size` 别名（前端两种写法都认；`size` 优先）
    #[serde(default)]
    pub page_size: Option<usize>,
    #[serde(default)]
    pub archived: bool,
    pub status: Option<String>,
    pub batch_id: Option<String>,
}

impl AuditLogQuery {
    fn rows(
        &self,
        store: &crate::redemption::RedemptionStore,
    ) -> Vec<crate::redemption::Redemption> {
        let mut rows = store.list(self.archived);
        rows.retain(|row| row_matches(row, self.batch_id.as_deref(), self.status.as_deref()));
        rows
    }
}

fn row_matches(
    row: &crate::redemption::Redemption,
    batch: Option<&str>,
    status: Option<&str>,
) -> bool {
    let batch = batch.map(str::trim).filter(|v| !v.is_empty());
    let status = status
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_ascii_lowercase);
    batch.is_none_or(|batch| row.batch_id.as_deref() == Some(batch))
        && status.is_none_or(|status| row.status_text() == status)
}

#[derive(Deserialize)]
pub struct ArchiveQuery {
    scope: Option<String>,
    retention_days: Option<u32>,
}

/// 兑换请求
#[derive(Debug, Deserialize)]
pub struct RedeemRequest {
    pub code: String,
}

/// 批量生成兑换码
pub async fn handle_batch_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BatchRedemptionRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let operation = match &body.operation_id {
        Some(id) => uuid::Uuid::parse_str(id)
            .map_err(|_| error_response("Invalid operation ID", StatusCode::BAD_REQUEST))?,
        None => uuid::Uuid::new_v4(),
    };
    if body
        .recipient_id
        .as_ref()
        .is_some_and(|id| state.user_store.get_by_id(id).is_none())
    {
        return Err(error_response("Unknown recipient", StatusCode::BAD_REQUEST));
    }
    let plan = body
        .plan_id
        .as_deref()
        .and_then(|id| state.plan_store.get(id));
    let spec = crate::redemption::IssueSpec {
        plan_id: body.plan_id.clone(),
        count: body.count,
        quota: body.quota,
        name: body.name,
        expires_at: body.expires_at,
        recipient_id: body.recipient_id,
    };
    let store = state.redemption_store.clone();
    let result = tokio::task::spawn_blocking(move || store.issue_batch(operation, spec, plan))
        .await
        .map_err(|_| {
            error_response(
                "Batch result unavailable",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    match result {
        Ok((codes, replayed)) => {
            if !replayed {
                let admin_id = admin_id_from_session(&state, &headers).await;
                record_audit(
                    &state,
                    &admin_id,
                    "create",
                    "redemptions:batch",
                    None,
                    Some(
                        serde_json::json!({ "batch_id": operation.to_string(), "count": body.count, "quota": body.quota, "plan_id": body.plan_id }),
                    ),
                );
            }
            Ok(Json(
                serde_json::json!({ "success": true, "data": codes, "replayed": replayed, "batch_id": operation.to_string() }),
            ))
        }
        Err(e) => Err(error_response(
            &format!("Failed to generate redemptions: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

fn user_email(state: &AppState, row: &crate::redemption::Redemption) -> Option<String> {
    row.used_by
        .as_deref()
        .and_then(|id| state.user_store.get_by_id(id))
        .map(|user| user.email)
}

fn code_tail(code: &str) -> String {
    let mut tail: Vec<char> = code.chars().rev().take(4).collect();
    // Do not expose a complete historical code even if it is unusually short.
    if code.chars().count() <= tail.len() {
        return String::new();
    }
    tail.reverse();
    tail.into_iter().collect()
}

/// 列出兑换码
pub async fn handle_list_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AuditLogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let size = q.page_size.unwrap_or(q.size).clamp(1, 500);
    let rows = q.rows(&state.redemption_store);
    let total = rows.len();
    let mut counts = std::collections::BTreeMap::new();
    for row in &rows {
        *counts.entry(row.status_text()).or_insert(0usize) += 1;
    }
    let start = q.page.saturating_sub(1).saturating_mul(size);
    let items: Vec<Value> = rows
        .iter()
        .skip(start)
        .take(size)
        .map(|row| {
            let mut item = serde_json::to_value(row).expect("redemption is JSON-serializable");
            item["used_by_email"] = serde_json::json!(user_email(&state, row));
            if row.archived_at.is_some() {
                item.as_object_mut()
                    .expect("redemption is an object")
                    .remove("code");
                item["code_suffix"] = serde_json::json!(code_tail(&row.code));
            }
            item
        })
        .collect();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": items,
        "total": total,
        "counts": counts,
        "retention_days": state.redemption_store.retention().ok(),
        "page": q.page,
        "size": size,
    })))
}

/// Defaults to completed codes for clients without a scope. Credential and wallet state are unchanged.
pub async fn handle_archive_used_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ArchiveQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let store = state.redemption_store.clone();
    if let Some(days) = q.retention_days {
        if !matches!(days, 0 | 7 | 30 | 90) || q.scope.is_some() {
            return Err(error_response(
                "Invalid retention setting",
                StatusCode::BAD_REQUEST,
            ));
        }
        store.set_retention(days).map_err(|_| {
            error_response(
                "Archive policy unavailable",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
        let admin_id = admin_id_from_session(&state, &headers).await;
        let data = serde_json::json!({"retention_days": days});
        record_audit(
            &state,
            &admin_id,
            "update",
            "redemptions:retention",
            None,
            Some(data.clone()),
        );
        return Ok(Json(serde_json::json!({"success": true, "data": data})));
    }
    let scope = q.scope.as_deref().unwrap_or("used");
    let (used, expired) = match scope {
        "used" => (true, false),
        "expired" => (false, true),
        "both" => (true, true),
        _ => {
            return Err(error_response(
                "Invalid archive scope",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    let (archived, failed) = tokio::task::spawn_blocking(move || store.archive(used, expired, 0))
        .await
        .map_err(|_| {
            error_response(
                "Unable to verify archive result",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    let data = serde_json::json!({ "archived": archived, "failed": failed });
    if archived > 0 {
        let admin_id = admin_id_from_session(&state, &headers).await;
        record_audit(
            &state,
            &admin_id,
            "archive",
            &format!("redemptions:{scope}"),
            None,
            Some(data.clone()),
        );
    }
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

fn redemption_csv(
    rows: &[crate::redemption::Redemption],
    email: impl Fn(&crate::redemption::Redemption) -> Option<String>,
) -> String {
    use crate::log::csv_escape;

    let mut out = String::from("\u{feff}code_suffix,name,quota,status,used_by_email,created_at,used_at,expires_at,archived_at\r\n");
    let datetime = |seconds: Option<i64>| {
        seconds
            .filter(|value| *value > 0)
            .and_then(|value| chrono::DateTime::from_timestamp(value, 0))
            .map(|value| value.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
            .unwrap_or_default()
    };
    for row in rows {
        let cells = [
            csv_escape(&code_tail(&row.code)),
            csv_escape(&row.name),
            row.quota.to_string(),
            row.status_text().to_owned(),
            csv_escape(&email(row).unwrap_or_default()),
            datetime(Some(row.created_at)),
            datetime(row.used_at),
            datetime(Some(row.expires_at)),
            datetime(row.archived_at),
        ];
        out.push_str(&cells.join(","));
        out.push_str("\r\n");
    }
    out
}

/// Export the entire selected view, never live redemption credentials or user IDs.
pub async fn handle_export_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AuditLogQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let csv = tokio::task::spawn_blocking(move || {
        let rows = q.rows(&state.redemption_store);
        redemption_csv(&rows, |r| user_email(&state, r))
    })
    .await
    .map_err(|_| {
        error_response(
            "Redemption export failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=redemptions.csv",
            ),
            (header::CACHE_CONTROL, "no-store"),
        ],
        csv,
    )
        .into_response())
}

/// 删除兑换码
pub async fn handle_delete_redemption(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    match state.redemption_store.delete(&id) {
        Ok(_) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "delete",
                &format!("redemption:{id}"),
                None,
                None,
            );
            Ok(Json(serde_json::json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete redemption: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 兑换兑换码
pub async fn handle_redeem(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RedeemRequest>,
) -> Response {
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let redemption = state.redemption_store.clone();
    let grant_state = state.clone();
    let user_id = user.id.clone();
    let guard = super::subscriptions::purchase_lock(&user_id).lock().await;
    let result = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let wallet_pending = grant_state
            .user_store
            .has_pending_balance_purchase(&user_id);
        let claim = redemption.claim_for_wallet_with_policy(
            &body.code,
            &user_id,
            wallet_pending,
            |issued_plan| {
                let now = chrono::Utc::now().timestamp();
                let subscriptions = &grant_state.subscription_store;
                subscriptions.ensure_new_plan_admissible(&user_id, issued_plan, now)?;
                // A code retains issued benefits; current policy for the same
                // package may also restrict starting a fresh subscription.
                if !issued_plan.block_same_plan_overlap {
                    if let Some(current_plan) = grant_state.plan_store.get(&issued_plan.id) {
                        subscriptions.ensure_new_plan_admissible(&user_id, &current_plan, now)?;
                    }
                }
                Ok(())
            },
        )?;
        let already_posted = crate::redemption::RedemptionStore::wallet_claim_posted(&claim);
        let replayed = if !already_posted {
            if claim.plan_id.is_some() {
                let plan = redemption.plan_for_claim(&claim)?;
                super::subscriptions::grant_claimed_voucher(
                    &grant_state,
                    &user_id,
                    &plan,
                    &claim.id,
                )?;
            } else {
                let credited = grant_state.user_store.credit_redemption_once(
                    &user_id,
                    &claim.id,
                    claim.quota,
                )?;
                anyhow::ensure!(credited == claim.quota, "redemption receipt amount changed");
            }
            !redemption.complete_wallet_claim(&claim.id, &user_id)?
        } else {
            true
        };
        Ok::<_, anyhow::Error>((claim, replayed))
    })
    .await;
    match result {
        Ok(Ok((claim, replayed))) => {
            if !replayed {
                record_audit(
                    &state,
                    &user.id,
                    "redeem",
                    &format!("redemption:{}", claim.id),
                    None,
                    Some(
                        serde_json::json!({ "user_id": user.id, "quota": claim.quota, "plan_id": claim.plan_id }),
                    ),
                );
            }
            Json(serde_json::json!({
                "success": true,
                "data": { "quota": claim.quota, "plan_id": claim.plan_id, "replayed": replayed },
                "message": if claim.plan_id.is_some() { "订阅兑换成功".to_owned() } else { format!("兑换成功，获得 {} 配额", claim.quota) },
            }))
            .into_response()
        }
        Ok(Err(error)) if error.is::<crate::redemption::InvalidRedemption>() => {
            error_response(&error.to_string(), StatusCode::BAD_REQUEST).into_response()
        }
        Ok(Err(error)) if error.is::<crate::redemption::SubscriptionClaimConflict>() => {
            error_response(&error.to_string(), StatusCode::CONFLICT).into_response()
        }
        Ok(Err(error)) if error.is::<crate::plan::subscription::PlanAdmissionBlocked>() => {
            error_response(&error.to_string(), StatusCode::CONFLICT).into_response()
        }
        _ => {
            tracing::warn!(user_id = %user.id, "Redemption unavailable; claim may still be recoverable");
            error_response(
                "暂时无法确认兑换，请稍后用同一账号重试原兑换码",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
            .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_keeps_vouchers_and_user_ids_out_of_spreadsheets() {
        let mut row =
            crate::redemption::Redemption::new("TEST-CREDENTIAL-ABCD", 5, "+label,one", 0);
        row.used_by = Some("internal-user-id".into());
        row.used_at = Some(1_700_000_000);
        let id = row.id.clone();
        let exported = redemption_csv(&[row], |_| Some("reader@example.test".to_owned()));
        assert!(exported.contains("ABCD,\"'+label,one\",5,"));
        assert!(exported.contains("reader@example.test"));
        assert!(exported.contains("2023-11-14T22:13:20Z"));
        assert!(!exported.contains("TEST-CREDENTIAL"));
        assert!(!exported.contains("internal-user-id"));
        assert!(!exported.contains(&id));
        assert!(code_tail("tiny").is_empty());
    }

    #[test]
    fn status_and_batch_filters_trim_and_normalize_case() {
        let mut row = crate::redemption::Redemption::new("CODE-ABCD", 5, "label", 0);
        row.batch_id = Some("batch-1".into());
        assert!(row_matches(&row, None, None));
        assert!(row_matches(&row, Some("batch-1"), Some("UNUSED")));
        assert!(!row_matches(&row, Some("batch-2"), None));
        row.status = crate::redemption::STATUS_USED;
        assert!(row_matches(&row, None, Some(" used ")));
        row.expires_at = 1;
        row.status = crate::redemption::STATUS_UNUSED;
        assert!(row_matches(&row, None, Some("expired")));
        let query = AuditLogQuery {
            page: 1,
            size: 20,
            page_size: None,
            archived: false,
            status: Some("  ".into()),
            batch_id: Some(" batch-1 ".into()),
        };
        let batch = query
            .batch_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let status = query
            .status
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_ascii_lowercase);
        assert!(row_matches(&row, batch, status.as_deref()));
    }
}
