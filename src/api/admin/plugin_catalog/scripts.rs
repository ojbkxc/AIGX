//! Installed script (QuickJS `scheduled_task`) inventory and update check.
//!
//! Thin HTTP face over `plugin_package::script_inventory`; automatic maintenance
//! (#30) calls the same shared functions directly. Only real install-book data
//! is returned: an empty book yields empty lists, never synthetic rows.
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
#[cfg(feature = "sqlite-kv")]
use serde_json::json;
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

fn unavailable() -> (StatusCode, Json<Value>) {
    error_response(
        "Installed script inventory requires local SQLite storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<Value>)> {
    let _ = verify_admin_principal(state, headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if !state.alert_store.supports_plugin_metadata() {
            return Err(unavailable());
        }
        Ok(())
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn reply(data: Value) -> ([(axum::http::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(json!({"success": true, "data": data})),
    )
}

/// `GET /api/plugins/scripts/installed` — installed QuickJS task scripts.
pub(crate) async fn installed(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let scripts = tokio::task::spawn_blocking(move || {
            crate::plugin_package::script_inventory::installed_scripts(&store)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not read installed scripts",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not read installed scripts",
                StatusCode::SERVICE_UNAVAILABLE,
            )
        })?;
        Ok(reply(json!({ "scripts": scripts })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// `POST /api/plugins/scripts/update-check` — operator-triggered update check
/// of every installed script against the current catalog snapshots.
pub(crate) async fn update_check(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let outcomes = tokio::task::spawn_blocking(move || {
            crate::plugin_package::script_inventory::installed_script_update_check(&store, true)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not check installed script updates",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not check installed script updates",
                StatusCode::SERVICE_UNAVAILABLE,
            )
        })?;
        Ok(reply(json!({ "outcomes": outcomes })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// `GET /api/plugins/scripts/runtime` — script host runtime status.
///
/// AIGX has no Bun script host, so script providers (Magpie / OpenCode / Pi)
/// cannot be installed, enabled or run. The endpoint reports that explicitly
/// instead of fabricating a runtime; the admin UI disables those actions and
/// shows the reason.
pub(crate) async fn runtime(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        Ok(reply(runtime_status()))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn runtime_status() -> Value {
    json!({
        "mode": "script_runtime_status",
        "supported": false,
        "host": "none",
        "reason": "no_bun_host",
        "message": "AIGX does not embed a Bun script host; script providers cannot be installed or run.",
        "capabilities": {
            "bun_runtime_configure": false,
            "runtime_probe": false,
            "script_install": false,
            "script_enable": false,
            "script_settings": false,
        },
    })
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    #[test]
    fn runtime_status_reports_no_bun_host_without_faking_capabilities() {
        let status = runtime_status();
        assert_eq!(status["mode"], "script_runtime_status");
        assert_eq!(status["supported"], false);
        assert_eq!(status["host"], "none");
        assert_eq!(status["reason"], "no_bun_host");
        for capability in [
            "bun_runtime_configure",
            "runtime_probe",
            "script_install",
            "script_enable",
            "script_settings",
        ] {
            assert_eq!(status["capabilities"][capability], false, "{capability}");
        }
    }
}
