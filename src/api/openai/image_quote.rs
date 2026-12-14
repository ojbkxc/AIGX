//! Read-only nominal quote for one default image. No dispatch or reservation.
use super::{
    customer_visible, ensure_model_len, model_declared_by_channel, openai_error_response,
    quote_default_image_quota, resolve_billing_group, verify_api_key_full, AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ImageQuoteRequest {
    model: String,
}

fn estimate(amount: Option<i64>) -> Value {
    match amount {
        Some(amount) => json!({ "state": "known", "amount_quota": amount.to_string() }),
        None => json!({ "state": "unavailable", "amount_quota": null }),
    }
}

pub(crate) async fn handle_image_quote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ImageQuoteRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if body.model.is_empty() || body.model.trim() != body.model {
        return Err(openai_error_response(
            "invalid_model",
            "Invalid model",
            StatusCode::BAD_REQUEST,
        ));
    }
    ensure_model_len(&body.model)?;
    // Reuse the concrete-model read-only key check. The call-specific variant
    // would acquire a usage lease, which a quote must never do.
    let key = verify_api_key_full(&state, &headers, &body.model)?;
    let group = resolve_billing_group(&state, &key);
    if !customer_visible(&state, &group, &body.model) {
        return Err(openai_error_response(
            "model_not_found",
            "Model not found",
            StatusCode::NOT_FOUND,
        ));
    }
    let network = crate::api::admin::network::load_network_config(&state);
    // Do not attempt to prove eligibility through a live routing pass; this
    // narrow quote cannot prove even a catalogue channel for restricted keys.
    let amount = if network.enabled
        && key.provider_filter().is_none()
        && !state.model_mapper.is_active(&body.model)
        && state.model_metadata.declared_image_output(&body.model)
        && model_declared_by_channel(&state, &body.model)
    {
        quote_default_image_quota(&state, &key, &body.model, &group)
    } else {
        None
    };
    Ok(Json(json!({
        "model": body.model,
        "image_count": 1,
        "estimate": estimate(amount)
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_shape_cannot_request_more_images_or_upstream_options() {
        assert!(serde_json::from_value::<ImageQuoteRequest>(json!({"model":"fixture"})).is_ok());
        for payload in [
            json!({"model":"fixture","n":2}),
            json!({"model":"fixture","quality":"high"}),
            json!({"model":"fixture","group":"other"}),
        ] {
            assert!(serde_json::from_value::<ImageQuoteRequest>(payload).is_err());
        }
        assert_eq!(
            estimate(Some(0)),
            json!({"state":"known","amount_quota":"0"})
        );
        assert_eq!(
            estimate(None),
            json!({"state":"unavailable","amount_quota":null})
        );
    }
}
