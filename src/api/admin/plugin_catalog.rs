//! Admin-only preview. A submitted catalog remains local bytes; its URLs are
//! never resolved and its entries are never registered or executed.
use axum::{
    body::Body,
    extract::{Request, State},
    http::StatusCode,
    Json,
};
use futures::StreamExt;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::{
    api::openai::AppState,
    plugin_catalog::{self, Error},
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
    let bytes = read_catalog_body(request.into_body(), limit).await?;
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

async fn read_catalog_body(body: Body, limit: usize) -> Result<Vec<u8>, (StatusCode, Json<Value>)> {
    // A route-wide body extractor would accumulate before the admin check.
    // This collects only authenticated data, and counts before each append,
    // including for request bodies with no Content-Length (e.g. chunked).
    let mut stream = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(frame) = stream.next().await {
        let frame = frame.map_err(|_| {
            error_response("Could not read plugin catalog", StatusCode::BAD_REQUEST)
        })?;
        if frame.len() > limit.saturating_sub(bytes.len()) {
            return Err(error_response(
                "Plugin catalog is too large",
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
            read_catalog_body(Body::from("abcd"), 4).await.unwrap(),
            b"abcd"
        );
        let body = Body::from_stream(futures::stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(b"abc")),
            Ok(Bytes::from_static(b"de")),
        ]));
        let (status, _) = read_catalog_body(body, 4).await.unwrap_err();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }
}
