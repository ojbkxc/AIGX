//! Read-only wallet book. The self route is derived from the authenticated
//! user; the admin route is deliberately targeted to exactly one account.

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin, verify_user};

#[derive(Debug, Deserialize)]
pub struct LedgerQuery {
    limit: Option<usize>,
    cursor: Option<String>,
}

type LedgerResponse = Result<Json<Value>, (StatusCode, Json<Value>)>;

async fn load_page(state: &AppState, user_id: String, query: LedgerQuery) -> LedgerResponse {
    let cursor = query
        .cursor
        .as_deref()
        .map(|raw| {
            crate::user::wallet::parse_cursor(raw)
                .ok_or_else(|| error_response("Invalid ledger cursor", StatusCode::BAD_REQUEST))
        })
        .transpose()?;
    let limit = query.limit.unwrap_or(25).clamp(1, 100);
    let users = state.user_store.clone();
    match tokio::task::spawn_blocking(move || users.wallet_ledger_page(&user_id, limit, cursor))
        .await
    {
        Ok(Ok(Some(page))) => Ok(Json(json!({ "success": true, "data": page }))),
        Ok(Ok(None)) => Err(error_response("User not found", StatusCode::NOT_FOUND)),
        Err(error) => {
            tracing::error!(%error, "Wallet ledger worker failed");
            Err(error_response(
                "Failed to read wallet ledger",
                StatusCode::INTERNAL_SERVER_ERROR,
            ))
        }
        Ok(Err(error)) => {
            tracing::error!(%error, "Wallet ledger read failed");
            Err(error_response(
                "Failed to read wallet ledger",
                StatusCode::INTERNAL_SERVER_ERROR,
            ))
        }
    }
}

pub async fn handle_wallet_ledger(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<LedgerQuery>,
) -> LedgerResponse {
    let user = verify_user(&state, &headers).await?;
    load_page(&state, user.id, query).await
}

pub async fn handle_referral_cashback(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> LedgerResponse {
    let user = verify_user(&state, &headers).await?;
    let users = state.user_store.clone();
    let data = tokio::task::spawn_blocking(move || users.cashback_history(&user.id))
        .await
        .map_err(|error| {
            tracing::error!(%error, "Cashback history worker failed");
            error_response(
                "Failed to read cashback history",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .ok_or_else(|| error_response("User not found", StatusCode::NOT_FOUND))?;
    Ok(Json(json!({ "success": true, "data": data })))
}

pub async fn handle_admin_wallet_ledger(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(user_id): Path<String>,
    Query(query): Query<LedgerQuery>,
) -> LedgerResponse {
    verify_admin(&state, &headers).await?;
    load_page(&state, user_id, query).await
}
