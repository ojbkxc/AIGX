//! 兑换码 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供批量生成、查询和删除兑换码，以及用户兑换功能。

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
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

/// 列出兑换码
pub async fn handle_list_redemptions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AuditLogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let size = q.page_size.unwrap_or(q.size).clamp(1, 500);
    let (items, total) = state.redemption_store.list_paged(q.page, size);
    Ok(Json(serde_json::json!({
        "success": true,
        "data": items,
        "total": total,
        "page": q.page,
        "size": size,
    })))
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
