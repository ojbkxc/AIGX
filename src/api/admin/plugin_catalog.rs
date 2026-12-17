//! Admin-only preview. A submitted catalog remains local bytes; its URLs are
//! never resolved and its entries are never registered or executed.
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, StatusCode},
    Json,
};
use futures::StreamExt;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::{
    api::openai::AppState,
    plugin_catalog::{self, Error},
    plugin_package,
};

pub(crate) async fn handle_preview(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Run the standard active-admin/expiry/revocation gate before reading.
    verify_admin(&state, request.headers()).await?;
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(plugin_catalog::MAX_CATALOG_BYTES);
    let bytes = read_plugin_body(request.into_body(), limit).await?;
    let catalog = plugin_catalog::preview(&bytes).map_err(|error| {
        let (code, message) = match error {
            Error::Oversized => (StatusCode::PAYLOAD_TOO_LARGE, "Plugin catalog is too large"),
            Error::InvalidJson => (StatusCode::BAD_REQUEST, "Invalid plugin catalog JSON"),
            Error::UnsupportedSchema => (
                StatusCode::BAD_REQUEST,
                "Plugin catalog format must be schema 1 or 2",
            ),
            Error::MissingPluginArray => (StatusCode::BAD_REQUEST, "Missing plugins array"),
        };
        error_response(message, code)
    })?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "mode": "metadata_only",
            "runtime_supported": false,
            "catalog": catalog,
        },
    })))
}

// Only one administrator upload or inspection per process. Hold the permit
// in the blocking task too, including if the client disconnects after upload.
static PACKAGE_INSPECTION: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub(crate) async fn handle_inspect_package(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, request.headers()).await?;
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or_default().trim());
    if !content_type.is_some_and(|kind| {
        kind.eq_ignore_ascii_case("application/zip")
            || kind.eq_ignore_ascii_case("application/octet-stream")
    }) {
        return Err(error_response(
            "Expected a ZIP upload",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    // Normal HTTP header casing is irrelevant. An invalid or repeated value
    // never silently disables the requested integrity check.
    let expected_headers = request.headers().get_all("x-plugin-sha256");
    let mut values = expected_headers.iter();
    let expected = match (values.next(), values.next()) {
        (None, _) => None,
        (Some(value), None) => Some(
            value
                .to_str()
                .ok()
                .and_then(plugin_package::parse_expected_digest)
                .ok_or_else(|| {
                    error_response("Invalid X-Plugin-Sha256", StatusCode::BAD_REQUEST)
                })?,
        ),
        _ => {
            return Err(error_response(
                "Repeated X-Plugin-Sha256",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    let permit = PACKAGE_INSPECTION.try_acquire().map_err(|_| {
        error_response(
            "Another plugin inspection is in progress",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })?;
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(plugin_package::MAX_PACKAGE_BYTES);
    let bytes = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        read_plugin_body(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Plugin upload timed out", StatusCode::REQUEST_TIMEOUT))??;
    let inspection = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        plugin_package::inspect(&bytes, expected)
    })
    .await
    .map_err(|_| {
        error_response(
            "Plugin inspection failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
    .ok_or_else(|| error_response("Plugin input is too large", StatusCode::PAYLOAD_TOO_LARGE))?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "mode": "offline_archive_inspection",
            "runtime_compatibility": "not_checked",
            "publisher_signature": "not_checked",
            "authorization": "not_granted",
            "inspection": inspection,
        },
    })))
}

async fn read_plugin_body(body: Body, limit: usize) -> Result<Vec<u8>, (StatusCode, Json<Value>)> {
    // A route-wide body extractor would accumulate before the admin check.
    // This collects only authenticated data, and counts before each append,
    // including for request bodies with no Content-Length (e.g. chunked).
    let mut stream = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(frame) = stream.next().await {
        let frame = frame
            .map_err(|_| error_response("Could not read plugin input", StatusCode::BAD_REQUEST))?;
        if frame.len() > limit.saturating_sub(bytes.len()) {
            return Err(error_response(
                "Plugin input is too large",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        bytes.extend_from_slice(&frame);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;

    #[tokio::test]
    async fn preview_body_limit_is_inclusive_and_counts_chunks() {
        assert_eq!(
            read_plugin_body(Body::from("abcd"), 4).await.unwrap(),
            b"abcd"
        );
        let body = Body::from_stream(futures::stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(b"abc")),
            Ok(Bytes::from_static(b"de")),
        ]));
        let (status, _) = read_plugin_body(body, 4).await.unwrap_err();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}
