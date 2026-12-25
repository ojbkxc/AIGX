//! Handler module for provider-account sorting, per-group move and applying
//! the persisted auto-sort rules.
//!
//! Thin HTTP shell over [`super::sorting`]: `GET/PUT
//! /api/plugins/provider-accounts/sorting` projects the admin order + stores
//! validated rules; `POST .../sorting/apply` materialises the rules into the
//! persisted order; `POST .../:id/move` swaps an account with its nearest
//! sibling in the same provider group.

#[cfg(feature = "sqlite-kv")]
use super::sorting::{MoveRequest, UpdateRulesRequest};

#[allow(unused_imports)]
use super::*;

#[cfg(feature = "sqlite-kv")]
fn sorting_view(accounts: &ProviderAccounts<'_>, now: u64) -> anyhow::Result<serde_json::Value> {
    let list = accounts.list(now)?;
    let refs: Vec<&crate::plugin_package::provider_accounts::AccountView> = list.iter().collect();
    super::sorting::get(accounts.store(), &refs)
}

pub(crate) async fn get_sorting(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |accounts| sorting_view(&accounts, now_ms())).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn save_sorting(State(state): State<AppState>, request: Request) -> Reply {
    let _ = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: UpdateRulesRequest = read_json(request, 8 * 1024).await?;
        run(state, move |accounts| {
            let list = accounts.list(now_ms())?;
            let refs: Vec<&crate::plugin_package::provider_accounts::AccountView> =
                list.iter().collect();
            super::sorting::save(accounts.store(), &refs, input, now_ms())
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

/// Materialise the stored auto-sort rules into the persisted admin order.
/// Returns the reordered list plus `applied`/`skipped` per provider.
pub(crate) async fn apply_sorting(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _ = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |accounts| {
            let list = accounts.list(now_ms())?;
            let refs: Vec<&crate::plugin_package::provider_accounts::AccountView> =
                list.iter().collect();
            let (queue, mut report) = super::sorting::planned_queue(accounts.store(), &refs)?;
            let accounts = accounts.reorder(queue, now_ms())?;
            report["mode"] = serde_json::json!("rules_enforced");
            Ok(serde_json::json!({ "accounts": accounts, "report": report }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = headers;
        Err(unavailable())
    }
}

pub(crate) async fn apply_provider_sorting(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let _ = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 128 * 1024).await?;
        run(state, move |accounts| {
            super::sorting::apply_provider(&accounts, input, now_ms())
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn move_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _ = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: MoveRequest = read_json(request, 1024).await?;
        run(state, move |accounts| {
            let list = super::sorting::move_account(&accounts, &id, input.direction, now_ms())?;
            Ok(serde_json::json!({ "accounts": list }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
        Err(unavailable())
    }
}
