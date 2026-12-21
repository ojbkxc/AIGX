//! Admin-only read-only Magpie community catalog snapshot endpoints.
//!
//! The remote feed URL is a compile-time HTTPS constant (never caller-supplied),
//! redirects are rejected, and the request is bounded in both time and bytes.
//! AIGX currently ships no Magpie script host, so the catalog is metadata only:
//! entries are never installed, enabled or executed here.

use std::{sync::LazyLock, time::Duration};

use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderName, StatusCode},
    Json,
};
use futures::StreamExt;
use serde_json::{json, Value};

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
use crate::plugin_package::magpie_catalog as catalog_feed;

type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), ReplyError>;

const FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// Single-flight guard shared by the background refresh triggered on an empty
/// read and the explicit synchronous refresh endpoint.
static REFRESH_FLIGHT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

fn reply(data: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

fn storage_error() -> ReplyError {
    error_response(
        "Could not access Magpie catalog snapshot",
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

fn claim_refresh(semaphore: &tokio::sync::Semaphore) -> Option<tokio::sync::SemaphorePermit<'_>> {
    semaphore.try_acquire().ok()
}

fn feed_client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(FETCH_TIMEOUT)
            .user_agent("AIGX-MagpieCatalog/1.0")
            .build()
            .expect("magpie catalog HTTPS client")
    });
    LazyLock::force(&CLIENT)
}

fn send_error(error: reqwest::Error) -> ReplyError {
    if error.is_timeout() {
        error_response(
            "Magpie catalog request timed out",
            StatusCode::GATEWAY_TIMEOUT,
        )
    } else {
        error_response("Magpie catalog request failed", StatusCode::BAD_GATEWAY)
    }
}

async fn fetch_feed() -> Result<Vec<u8>, ReplyError> {
    let client = feed_client();
    let max = catalog_feed::MAX_FEED_BYTES;
    tokio::time::timeout(FETCH_TIMEOUT, async {
        let response = client
            .get(catalog_feed::FEED_URL)
            .header(header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(send_error)?;
        let status = response.status();
        if status.is_redirection() {
            return Err(error_response(
                "Magpie catalog redirects are not allowed",
                StatusCode::BAD_GATEWAY,
            ));
        }
        if !status.is_success() {
            return Err(error_response(
                "Magpie catalog responded with an error",
                StatusCode::BAD_GATEWAY,
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > max as u64)
        {
            return Err(error_response(
                "Magpie catalog response exceeds the size limit",
                StatusCode::BAD_GATEWAY,
            ));
        }
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| {
                error_response("Magpie catalog response failed", StatusCode::BAD_GATEWAY)
            })?;
            if chunk.len() > max.saturating_sub(bytes.len()) {
                return Err(error_response(
                    "Magpie catalog response exceeds the size limit",
                    StatusCode::BAD_GATEWAY,
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| {
        error_response(
            "Magpie catalog request timed out",
            StatusCode::GATEWAY_TIMEOUT,
        )
    })?
}

fn parse_error(error: catalog_feed::ParseError) -> ReplyError {
    let message = match error {
        catalog_feed::ParseError::InvalidJson => "Magpie catalog feed is not valid JSON",
        catalog_feed::ParseError::NotObject => "Magpie catalog feed must be a JSON object",
        catalog_feed::ParseError::UnsupportedSchema => {
            "Magpie catalog feed schemaVersion must be 1"
        }
        catalog_feed::ParseError::EntriesNotArray => "Magpie catalog feed entries must be an array",
        catalog_feed::ParseError::TooManyEntries => "Magpie catalog feed has too many entries",
        catalog_feed::ParseError::SnapshotTooLarge => "Magpie catalog feed snapshot is too large",
    };
    error_response(message, StatusCode::BAD_GATEWAY)
}

fn now_utc_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

async fn fetch_snapshot() -> Result<catalog_feed::Snapshot, ReplyError> {
    let bytes = fetch_feed().await?;
    catalog_feed::parse_feed(&bytes, now_utc_ms()).map_err(parse_error)
}

/// 供维护任务复用的同步刷新：抓取最新 feed 并落盘，返回刷新后的快照。
///
/// 复用同一 `REFRESH_FLIGHT` 单飞闸，与手动刷新互斥（并发时返回「正在刷新」）；
/// 网络 / 解析失败会保留既有快照不动，并把可读原因回给调用方。
pub(crate) async fn refresh_snapshot_now(
    store: &crate::storage::FileStore,
) -> Result<catalog_feed::Snapshot, String> {
    let Some(permit) = claim_refresh(&REFRESH_FLIGHT) else {
        return Err("Magpie 清单正在刷新（另有刷新在进行），稍后将自动重试".to_string());
    };
    let snapshot = fetch_snapshot().await.map_err(|(_, Json(body))| {
        body.get("error")
            .and_then(Value::as_str)
            .unwrap_or("Magpie 清单拉取失败")
            .to_string()
    })?;
    catalog_feed::save(store, &snapshot).map_err(|_| "Magpie 清单快照保存失败".to_string())?;
    drop(permit);
    Ok(snapshot)
}

fn snapshot_to_value(snapshot: &catalog_feed::Snapshot) -> Result<Value, ReplyError> {
    serde_json::to_value(snapshot).map_err(|_| {
        error_response(
            "Could not serialize Magpie catalog snapshot",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })
}

async fn load_snapshot(state: &AppState) -> Result<Option<catalog_feed::Snapshot>, ReplyError> {
    let store = state.alert_store.clone();
    tokio::task::spawn_blocking(move || catalog_feed::load(&store))
        .await
        .map_err(|_| storage_error())?
        .map_err(|_| storage_error())
}

async fn save_snapshot(
    state: &AppState,
    snapshot: catalog_feed::Snapshot,
) -> Result<(), ReplyError> {
    let store = state.alert_store.clone();
    tokio::task::spawn_blocking(move || catalog_feed::save(&store, &snapshot))
        .await
        .map_err(|_| storage_error())?
        .map_err(|_| storage_error())
}

/// Kick off one background refresh on an empty read. Repeated reads while the
/// permit is held do not start another fetch.
fn trigger_background_refresh(state: &AppState) -> bool {
    let Some(permit) = claim_refresh(&REFRESH_FLIGHT) else {
        return false;
    };
    let store = state.alert_store.clone();
    tokio::spawn(async move {
        let _permit = permit;
        match fetch_snapshot().await {
            Ok(snapshot) => {
                let entry_count = snapshot.entries.len();
                let result =
                    tokio::task::spawn_blocking(move || catalog_feed::save(&store, &snapshot))
                        .await;
                match result {
                    Ok(Ok(())) => {
                        tracing::info!(entries = entry_count, "magpie catalog refreshed")
                    }
                    Ok(Err(error)) => {
                        tracing::warn!("magpie catalog snapshot save failed: {error}")
                    }
                    Err(_) => tracing::warn!("magpie catalog snapshot save task failed"),
                }
            }
            Err((status, Json(body))) => {
                let message = body
                    .get("error")
                    .and_then(|value| value.as_str())
                    .unwrap_or("unknown");
                tracing::warn!(
                    status = %status,
                    error = %message,
                    "magpie catalog refresh failed"
                );
            }
        }
    });
    true
}

/// `GET /api/plugins/magpie/catalog`
///
/// Returns the stored snapshot, or an empty snapshot with `refreshing: true`
/// and triggers a single background refresh when no snapshot exists yet.
pub(crate) async fn catalog(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    match load_snapshot(&state).await? {
        Some(snapshot) => Ok(reply(snapshot_to_value(&snapshot)?)),
        None => {
            trigger_background_refresh(&state);
            let mut value = snapshot_to_value(&catalog_feed::empty_snapshot())?;
            if let Some(object) = value.as_object_mut() {
                object.insert("refreshing".to_owned(), Value::Bool(true));
            }
            Ok(reply(value))
        }
    }
}

/// `POST /api/plugins/magpie/catalog/refresh`
///
/// Synchronously fetches, parses and saves the feed. Remote/parse failures
/// leave any existing snapshot untouched and return a clear gateway error.
pub(crate) async fn refresh(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let Some(permit) = claim_refresh(&REFRESH_FLIGHT) else {
        return Err(error_response(
            "A Magpie catalog refresh is already in progress",
            StatusCode::TOO_MANY_REQUESTS,
        ));
    };
    let snapshot = fetch_snapshot().await?;
    let value = snapshot_to_value(&snapshot)?;
    save_snapshot(&state, snapshot).await?;
    drop(permit);
    Ok(reply(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refresh_claim_is_single_flight_and_recovers_after_release() {
        let semaphore = tokio::sync::Semaphore::new(1);
        let first = claim_refresh(&semaphore).expect("first refresh claims the permit");
        assert!(claim_refresh(&semaphore).is_none());
        drop(first);
        assert!(claim_refresh(&semaphore).is_some());
    }

    #[test]
    fn empty_snapshot_reports_honest_runtime_boundary() {
        let value = snapshot_to_value(&catalog_feed::empty_snapshot()).unwrap();
        assert_eq!(value["schema"], 1);
        assert_eq!(value["source"], json!(catalog_feed::FEED_URL));
        assert_eq!(value["fetched_at_utc_ms"], 0);
        assert_eq!(
            value["counts"],
            json!({"total":0,"official":0,"recommended":0,"community":0,"installable":0})
        );
        assert_eq!(value["entries"], json!([]));
        assert_eq!(value["omitted"], 0);
        assert_eq!(value["runtime"]["available"], false);
        assert_eq!(value["runtime"]["reason"], "script_host_unavailable");
        assert!(value["runtime"]["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty()));
    }

    #[test]
    fn parse_errors_map_to_clear_bad_gateway_errors() {
        for error in [
            catalog_feed::ParseError::InvalidJson,
            catalog_feed::ParseError::NotObject,
            catalog_feed::ParseError::UnsupportedSchema,
            catalog_feed::ParseError::EntriesNotArray,
            catalog_feed::ParseError::TooManyEntries,
            catalog_feed::ParseError::SnapshotTooLarge,
        ] {
            let (status, Json(body)) = parse_error(error);
            assert_eq!(status, StatusCode::BAD_GATEWAY);
            assert_eq!(body["success"], false);
            assert!(body["error"]
                .as_str()
                .is_some_and(|message| !message.is_empty()));
        }
    }
}
