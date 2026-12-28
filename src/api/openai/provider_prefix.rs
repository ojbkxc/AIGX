//! Provider-qualified names for OpenAI Chat Completions.
//! A provider is the existing routing / Key policy provider ID (protocol family),
//! not an arbitrary hostname, friendly channel name, or upstream credential.
use super::{customer_visible, ensure_model_len, AppState};
use crate::api::auth::ApiKey;
use crate::channel::routing_policy::{resolve_profile, route_profile_exclusion, RoutingPolicy};
use crate::channel::{Channel, ChannelType};
use std::collections::{BTreeSet, HashSet};

/// Cloudflare's channel and channel-less Hub share an identity, and legacy
/// account/plugin types are not callable. Do not advertise any of those here.
fn supports_prefix(provider: ChannelType) -> bool {
    matches!(
        provider,
        ChannelType::OpenaiCompatible
            | ChannelType::Anthropic
            | ChannelType::Gemini
            | ChannelType::Zai
            | ChannelType::Vertex
    )
}

/// 优先按最后一道 `/` 拆解 `<模型名>/<供应商标识>` 后缀格式，未命中时回退旧版
/// `<供应商标识>/<模型名>` 前缀格式（A2A v3.7.5 `split_provider_prefixed_model` 同口径）。
/// 两段都必须是精确规范标识（`ChannelType::as_str()`，不收别名/模糊匹配）。
fn split_prefix(model: &str) -> Option<(ChannelType, &str)> {
    if model.trim() != model {
        return None;
    }
    let trimmed = model;
    if let Some((base, suffix)) = trimmed.rsplit_once('/') {
        let channel_type = ChannelType::from_str_lossy(suffix);
        if supports_prefix(channel_type)
            && channel_type.as_str() == suffix
            && !base.is_empty()
            && !base.starts_with('/')
            && !base.ends_with('/')
            && base.trim() == base
        {
            return Some((channel_type, base));
        }
    }
    let (provider, base) = trimmed.split_once('/')?;
    let channel_type = ChannelType::from_str_lossy(provider);
    // from_str_lossy has aliases and a Cloudflare fallback. Neither is accepted here.
    (supports_prefix(channel_type)
        && channel_type.as_str() == provider
        && !base.is_empty()
        && !base.starts_with('/')
        && base.trim() == base)
        .then_some((channel_type, base))
}

pub(super) fn declares(channel: &Channel, provider: ChannelType, model: &str) -> bool {
    channel.channel_type == provider
        && channel
            .effective_models()
            .iter()
            .any(|name| name.eq_ignore_ascii_case(model))
}

fn declared_ids(channels: &[Channel]) -> impl Iterator<Item = &str> {
    channels.iter().flat_map(|channel| {
        channel
            .models
            .iter()
            .chain(&channel.discovered_models)
            .map(String::as_str)
    })
}

fn registered_ids(state: &AppState) -> impl Iterator<Item = String> {
    let mapped = state
        .model_mapper
        .all_mapping_entries()
        .into_iter()
        .map(|entry| entry.alias);
    mapped.chain(
        state
            .model_mapper
            .custom_models()
            .into_iter()
            .map(|entry| entry.id),
    )
}

fn canonical_ids(state: &AppState, channels: &[Channel]) -> HashSet<String> {
    // Include unavailable prices, disabled mappings/channels, and both kinds of
    // declared IDs. Losing reachability must never reinterpret an existing ID.
    declared_ids(channels)
        .map(str::to_ascii_lowercase)
        .chain(registered_ids(state).map(|name| name.to_ascii_lowercase()))
        .chain(
            state
                .pricing_store
                .list_prices()
                .into_iter()
                .map(|price| price.model_name.to_ascii_lowercase()),
        )
        .collect()
}

pub(super) fn might_be_qualified(state: &AppState, requested: &str) -> bool {
    state.routing_policy.snapshot().provider_prefixed_models && split_prefix(requested).is_some()
}

pub(super) fn classify<'a>(state: &AppState, requested: &'a str) -> Option<(ChannelType, &'a str)> {
    if !state.routing_policy.snapshot().provider_prefixed_models {
        return None;
    }
    let (provider, base) = split_prefix(requested)?;
    let channels = state.channel_store.snapshot();
    let collides = state.pricing_store.get_price(requested).is_some()
        || declared_ids(&channels).any(|id| id.eq_ignore_ascii_case(requested))
        || registered_ids(state).any(|id| id.eq_ignore_ascii_case(requested));
    (!collides).then_some((provider, base))
}

fn has_chat_capability(state: &AppState, provider: ChannelType, model: &str) -> bool {
    let provider = provider.as_str();
    let owned_by = crate::model::metadata::owned_by_for_channel_type(provider);
    let (metadata, _) =
        state
            .model_metadata
            .resolve_with_sources_for(model, owned_by, Some(provider));
    metadata.visibility.as_deref() != Some(crate::model::metadata::VISIBILITY_HIDDEN)
        && metadata.capabilities.iter().any(|tag| tag == "chat")
}

/// Catalog and request authorization share this check. Availability here is
/// configuration evidence, not a guarantee that the upstream is healthy.
fn eligible(
    state: &AppState,
    policy: &RoutingPolicy,
    key: &ApiKey,
    group: &str,
    channel: &Channel,
    model: &str,
) -> bool {
    let provider = channel.channel_type;
    policy.provider_prefixed_models
        && supports_prefix(provider)
        && channel.is_enabled()
        && key.allows_provider(provider.as_str())
        && key.allows_model(model)
        && customer_visible(state, group, model)
        && state.model_mapper.resolve_targets(model).is_empty()
        && state.model_mapper.resolve_chain(model) == model
        && !state.model_rules.is_disabled(provider.as_str(), model)
        && route_profile_exclusion(
            policy,
            &resolve_profile(policy, model, &state.model_mapper, None),
            channel,
        )
        .is_none()
        && has_chat_capability(state, provider, model)
}

pub(super) fn authorized(
    state: &AppState,
    key: &ApiKey,
    group: &str,
    provider: ChannelType,
    model: &str,
) -> bool {
    let policy = state.routing_policy.snapshot();
    state.channel_store.snapshot().iter().any(|channel| {
        declares(channel, provider, model) && eligible(state, &policy, key, group, channel, model)
    })
}

/// A qualified route must not turn a policy refusal (including HTTP-200
/// streaming errors wrapped as 502) into a different credential or channel.
pub(super) fn stops_recovery(error: &crate::bridge::BridgeError) -> bool {
    let crate::bridge::BridgeError::UpstreamStatus { status, parsed, .. } = error else {
        return false;
    };
    matches!(*status, 400 | 451)
        || crate::error_policy::hard_stop(*status, "")
        || parsed.as_ref().is_some_and(|view| {
            [view.code.as_deref(), view.kind.as_deref()]
                .into_iter()
                .flatten()
                .any(|code| {
                    let code = code.to_ascii_lowercase();
                    code == "responsibleaipolicyviolation"
                        || crate::error_policy::hard_stop(*status, &code)
                        || crate::error_policy::kind_from_status(0, &code).id() == "content"
                })
        })
}

/// Alias IDs are an addition to the already permission-filtered canonical list.
pub(super) fn advertised(
    state: &AppState,
    key: &ApiKey,
    group: &str,
    visible_models: &HashSet<&str>,
) -> Vec<(String, &'static str, String)> {
    let policy = state.routing_policy.snapshot();
    if !policy.provider_prefixed_models {
        return Vec::new();
    }
    let channels = state.channel_store.snapshot();
    let reserved = canonical_ids(state, &channels);
    let mut aliases = BTreeSet::new();
    let mut seen = HashSet::new();
    for channel in channels.iter() {
        let provider = channel.channel_type;
        if !supports_prefix(provider)
            || !channel.is_enabled()
            || !key.allows_provider(provider.as_str())
            || state.channel_store.is_in_cooldown(&channel.id)
            || !state
                .channel_store
                .circuit_breaker()
                .allows_read_only(&channel.id)
        {
            continue;
        }
        for declared in channel.effective_models() {
            let model = declared.to_ascii_lowercase();
            if !visible_models.contains(model.as_str()) {
                continue;
            }
            // v3.7.5：对外输出「模型名/供应商标识」后缀格式；BTreeSet 按 alias 排序即按模型名优先排序。
            let alias = format!("{}/{}", model, provider.as_str());
            if seen.insert(alias.clone())
                && split_prefix(&alias).is_some()
                && ensure_model_len(&alias).is_ok()
                && !reserved.contains(&alias)
                && eligible(state, &policy, key, group, channel, &model)
            {
                aliases.insert((alias, provider.as_str(), model));
            }
        }
    }
    aliases.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_configured_provider_ids_can_be_prefixes() {
        assert_eq!(
            split_prefix("openai_compatible/vendor/chat-model"),
            Some((ChannelType::OpenaiCompatible, "vendor/chat-model"))
        );
        for invalid in [
            "gemini",
            "gemini/",
            "gemini//model",
            "gemini/ model",
            "google/model",
            "Gemini/model",
            "openai/model",
            "cloudflare/model",
            "plugin/model",
            "unknown/model",
        ] {
            assert_eq!(split_prefix(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn suffix_format_wins_and_legacy_prefix_remains_compatible() {
        assert_eq!(
            split_prefix("glm-4.6/gemini"),
            Some((ChannelType::Gemini, "glm-4.6"))
        );
        assert_eq!(
            split_prefix("deepseek-ai/DeepSeek-V3/openai_compatible"),
            Some((ChannelType::OpenaiCompatible, "deepseek-ai/DeepSeek-V3"))
        );
        // 旧版「供应商/模型」继续可用；后缀不是已知规范供应商时才回退前缀解析
        assert_eq!(
            split_prefix("openai_compatible/vendor/chat-model"),
            Some((ChannelType::OpenaiCompatible, "vendor/chat-model"))
        );
        for invalid in [
            "glm-4.6/Gemini",
            "glm-4.6/unknown",
            "model//gemini",
            " gemini/model",
        ] {
            assert_eq!(split_prefix(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn declaration_follows_channel_whitelist_and_pins_family() {
        let channel: Channel = serde_json::from_value(serde_json::json!({
            "id": "ch",
            "name": "DeepSeek",
            "channel_type": "openai_compatible",
            "models": ["Chat-A"],
            "discovered_models": ["Chat-B"]
        }))
        .unwrap();
        assert!(declares(&channel, ChannelType::OpenaiCompatible, "chat-a"));
        assert!(!declares(&channel, ChannelType::OpenaiCompatible, "chat-b"));
        assert!(!declares(&channel, ChannelType::Anthropic, "chat-a"));
    }

    #[test]
    fn refusal_and_forbidden_are_not_retried_with_qualified_ids() {
        use crate::bridge::{stream_error_from_value, BridgeError, UpstreamWire};
        assert!(stops_recovery(&BridgeError::upstream_status(
            403,
            "forbidden"
        )));
        assert!(stops_recovery(&stream_error_from_value(
            &serde_json::json!({"code": "content_filter"}),
            UpstreamWire::Unknown,
        )));
        assert!(!stops_recovery(&BridgeError::upstream_status(
            503,
            "overloaded"
        )));
        assert!(!stops_recovery(&BridgeError::upstream_status(
            401,
            "invalid_api_key"
        )));
    }

    #[test]
    fn old_policy_and_defaults_leave_prefixes_off() {
        let old: RoutingPolicy = serde_json::from_str(r#"{"enabled":true}"#).unwrap();
        assert!(!old.provider_prefixed_models);
        assert!(!RoutingPolicy::default().provider_prefixed_models);
    }
}
