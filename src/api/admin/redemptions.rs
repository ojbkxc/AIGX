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
    match state
        .redemption_store
        .batch_generate(body.count, body.quota, &body.name, body.expires_at)
    {
        Ok(codes) => {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "create",
                "redemptions:batch",
                None,
                Some(serde_json::json!({ "count": body.count, "quota": body.quota })),
            );
            Ok(Json(serde_json::json!({ "success": true, "data": codes })))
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
    let (rows, total) = state.redemption_store.list_paged(q.page, size, q.archived);
    let items: Vec<Value> = rows
        .iter()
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
        "page": q.page,
        "size": size,
    })))
}

/// Archive completed codes only. Credential and wallet state are unchanged.
pub async fn handle_archive_used_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let store = state.redemption_store.clone();
    let (archived, failed) = tokio::task::spawn_blocking(move || store.archive_used())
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
            "redemptions:used",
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
        let rows = state.redemption_store.list(q.archived);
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
    let users = state.user_store.clone();
    let user_id = user.id.clone();
    let result = tokio::task::spawn_blocking(move || {
        let claim = redemption.claim_for_wallet(&body.code, &user_id)?;
        let already_posted = crate::redemption::RedemptionStore::wallet_claim_posted(&claim);
        let replayed = if !already_posted {
            let credited = users.credit_redemption_once(&user_id, &claim.id, claim.quota)?;
            anyhow::ensure!(credited == claim.quota, "redemption receipt amount changed");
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
                    Some(serde_json::json!({ "user_id": user.id, "quota": claim.quota })),
                );
            }
            Json(serde_json::json!({
                "success": true,
                "data": { "quota": claim.quota, "replayed": replayed },
                "message": format!("兑换成功，获得 {} 配额", claim.quota),
            }))
            .into_response()
        }
        Ok(Err(error)) if error.is::<crate::redemption::InvalidRedemption>() => {
            error_response(&error.to_string(), StatusCode::BAD_REQUEST).into_response()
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
            crate::redemption::Redemption::new("TEST-CREDENTIAL-ABCD", "+label,one", 5, 0);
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
}
