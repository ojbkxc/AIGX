//! Read-only nominal quote and declared sizes for one image. No dispatch or reservation.
use super::resolve::selection_targets;
use super::{
    customer_visible, ensure_model_len, model_declared_by_channel, openai_error_response,
    quote_default_image_quota, resolve_billing_group, verify_api_key_full, AppState,
};
use crate::channel::{image_options::ImageSize, Channel, ChannelType};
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
    #[serde(default, deserialize_with = "present_image_size")]
    aigx_image_size: Option<ImageSize>,
}

fn present_image_size<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ImageSize>, D::Error> {
    ImageSize::deserialize(deserializer).map(Some)
}

pub(super) fn declared_image_sizes<'a>(channel: &'a Channel, model: &str) -> &'a [ImageSize] {
    channel
        .quirks
        .image_generation_sizes
        .as_ref()
        .map_or(&[], |declared| declared.for_model(model))
}

// A superset of possible routes; no health, priority, truncation, or key rotation.
fn unique_size_channel<'a>(channels: &'a [Channel], model: &str) -> Option<&'a Channel> {
    let mut eligible = channels.iter().filter(|channel| {
        channel.channel_type.has_runtime_dispatch()
            && channel.is_enabled()
            && channel.supports_model(model)
    });
    let channel = eligible.next()?;
    if eligible.next().is_some()
        || channel.channel_type != ChannelType::OpenaiCompatible
        || channel.base_url.trim().is_empty()
        || !channel.backup_base_urls.is_empty()
        || !channel.api_keys.is_empty()
        || !channel.model_mapping.is_empty()
        || !channel.quirks.extra_body.is_empty()
        || channel
            .models
            .iter()
            .find(|item| item.eq_ignore_ascii_case(model))
            .map(String::as_str)
            != Some(model)
        || declared_image_sizes(channel, model).is_empty()
    {
        return None;
    }
    Some(channel)
}

pub(super) fn studio_size_channel(
    state: &AppState,
    model: &str,
    provider_restricted: bool,
) -> Option<Channel> {
    let targets = selection_targets(&state.model_mapper, model);
    if provider_restricted
        || state.model_mapper.is_active(model)
        || !state.model_metadata.declared_image_output(model)
        || targets.len() != 1
        || targets[0] != model
    {
        return None;
    }
    let channels = state.channel_store.snapshot();
    let channel = unique_size_channel(&channels, model)?;
    if state
        .model_rules
        .is_disabled(channel.channel_type.as_str(), model)
    {
        return None;
    }
    Some(channel.clone())
}

pub(super) fn studio_size_unavailable() -> (StatusCode, Json<Value>) {
    openai_error_response(
        "image_size_unavailable",
        "Image size is no longer available for this model. Refresh options before trying again.",
        StatusCode::CONFLICT,
    )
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
    if !customer_visible(&state, &group, &body.model)
        || (super::family_access::key_restricted(&state, &key)
            && !super::family_access::catalog_allowed(&state, &body.model))
    {
        return Err(openai_error_response(
            "model_not_found",
            "Model not found",
            StatusCode::NOT_FOUND,
        ));
    }
    let network = crate::api::admin::network::load_network_config(&state);
    // Do not attempt to prove eligibility through a live routing pass; this
    // narrow quote cannot prove even a catalogue channel for restricted keys.
    let channel = network
        .enabled
        .then(|| studio_size_channel(&state, &body.model, key.provider_filter().is_some()))
        .flatten();
    let sizes = channel.as_ref().map_or(&[][..], |channel| {
        declared_image_sizes(channel, &body.model)
    });
    if body
        .aigx_image_size
        .is_some_and(|size| !sizes.contains(&size))
    {
        return Err(studio_size_unavailable());
    }
    let amount = if body.aigx_image_size.is_none()
        && network.enabled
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
        "estimate": estimate(amount),
        "image_options": { "sizes": sizes },
        "selected_size": body.aigx_image_size
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_options_require_the_only_exact_direct_channel() {
        let direct: Channel = serde_json::from_value(json!({
            "id": "one",
            "name": "fixture",
            "channel_type": "openai_compatible",
            "base_url": "https://image.example.test/v1",
            "models": ["exact-v1"],
            "quirks": {"image_generation_sizes": [{
                "upstream_model": "exact-v1",
                "sizes": ["1024x1024", "1536x1024"]
            }]}
        }))
        .unwrap();
        assert_eq!(
            declared_image_sizes(&direct, "exact-v1"),
            &[ImageSize::Square1024, ImageSize::Landscape1536]
        );
        assert!(unique_size_channel(std::slice::from_ref(&direct), "exact-v1").is_some());
        assert!(unique_size_channel(std::slice::from_ref(&direct), "Exact-v1").is_none());

        let mut legacy = direct.clone();
        legacy.id = "legacy".to_owned();
        legacy.priority = 100;
        legacy.channel_type = ChannelType::Plugin;
        legacy.plugin_provider = "openai_compatible".to_owned();
        let channels = [legacy, direct.clone()];
        assert_eq!(
            unique_size_channel(&channels, "exact-v1").unwrap().id,
            "one"
        );
        assert!(unique_size_channel(&channels[..1], "exact-v1").is_none());

        let mut wildcard = direct.clone();
        wildcard.id = "other".to_owned();
        wildcard.models.clear();
        wildcard.quirks.image_generation_sizes = None;
        assert!(unique_size_channel(&[direct.clone(), wildcard.clone()], "exact-v1").is_none());
        wildcard.status = "disabled".to_owned();
        assert!(unique_size_channel(&[direct.clone(), wildcard], "exact-v1").is_some());

        let mut backed = direct.clone();
        backed.backup_base_urls = vec!["https://backup.example.test".to_owned()];
        assert!(unique_size_channel(&[backed], "exact-v1").is_none());

        let mut mapped = direct;
        mapped.models.insert(0, "Exact-v1".to_owned());
        assert!(unique_size_channel(&[mapped], "exact-v1").is_none());
    }

    #[test]
    fn quote_shape_cannot_request_more_images_or_upstream_options() {
        assert!(serde_json::from_value::<ImageQuoteRequest>(json!({"model":"fixture"})).is_ok());
        for payload in [
            json!({"model":"fixture","n":2}),
            json!({"model":"fixture","aigx_image_size":"auto"}),
            json!({"model":"fixture","aigx_image_size":null}),
            json!({"model":"fixture","size":"1024x1024"}),
            json!({"model":"fixture","quality":"high"}),
            json!({"model":"fixture","group":"other"}),
        ] {
            assert!(serde_json::from_value::<ImageQuoteRequest>(payload).is_err());
        }
        assert!(serde_json::from_value::<ImageQuoteRequest>(json!({
            "model": "fixture", "aigx_image_size": "1024x1024"
        }))
        .is_ok());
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
