//! Read-only shared settings preview. The account registry selects the channel;
//! the request never supplies an endpoint, provider, credential or tenant.
use super::{authorized, AppState, HeaderMap, Path, Reply, State};
#[cfg(feature = "sqlite-kv")]
use super::{now_ms, provider_accounts::Refusal, run, ChannelType};
#[cfg(feature = "sqlite-kv")]
use serde_json::{json, Value};

#[cfg(feature = "sqlite-kv")]
fn project(ch: &crate::channel::Channel, id: &str, provider: &str) -> Result<Value, Refusal> {
    if id.is_empty()
        || provider.is_empty()
        || ch.id != id
        || ch.channel_type != ChannelType::Plugin
        || ch.plugin_provider != provider
    {
        return Err(Refusal::Conflict);
    }
    let origin = if ch.base_url.is_empty() {
        None
    } else {
        let url = url::Url::parse(&ch.base_url).map_err(|_| Refusal::Conflict)?;
        if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
            return Err(Refusal::Conflict);
        }
        Some(url.origin().ascii_serialization())
    };
    // Never echo free-form server configuration such as custom header names or
    // body keys, even when historically stored in a nominal enum field.
    let protocol = match ch.quirks.protocol.as_str() {
        "" => None,
        p @ ("chat_completions" | "responses" | "anthropic" | "gemini" | "images"
        | "images_edits" | "embeddings" | "rerank" | "decisions" | "systemone" | "tts"
        | "gemini_tts") => Some(p),
        _ => Some("other"),
    };
    let body_mode = match ch.quirks.extra_body_mode.as_str() {
        "" | "default" => "default",
        "override" => "override",
        _ => "other",
    };
    Ok(json!({
        "origin": origin, "declared_protocol": protocol,
        "configured_headers": ch.quirks.headers.len(),
        "configured_body_fields": ch.quirks.extra_body.len(), "body_mode": body_mode
    }))
}

pub(crate) async fn read(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let channels = state.channel_store.clone();
        run(state, move |accounts| {
            let rows = accounts.list(now_ms())?;
            let account = rows.iter().find(|row| row.id() == id).ok_or(Refusal::NotFound)?;
            let channel = channels.get(account.channel_id()).ok_or(Refusal::Conflict)?;
            let connection = project(&channel, account.channel_id(), account.provider())?;
            let count = rows.iter().filter(|row| row.tenant_id() == account.tenant_id()
                && row.provider() == account.provider() && row.channel_id() == account.channel_id()).count();
            let current = accounts.get(&id, now_ms())?;
            if current.channel_id() != account.channel_id() || current.tenant_id() != account.tenant_id()
                || current.provider() != account.provider() || current.usage_revision() != account.usage_revision()
                || current.generation() != account.generation() {
                return Err(Refusal::Conflict.into());
            }
            // Re-read the bound channel before returning. Its updated_at is
            // informational (second granularity, also changed by channel tests),
            // not an optimistic-lock token or proof that only configuration changed.
            let latest = channels.get(account.channel_id()).ok_or(Refusal::Conflict)?;
            if channel.updated_at != latest.updated_at
                || project(&latest, account.channel_id(), account.provider())? != connection
            {
                return Err(Refusal::Conflict.into());
            }
            Ok(json!({
                "checked_at_ms": now_ms(),
                "channel_updated_at_ms": latest.updated_at.checked_mul(1000).filter(|n| *n > 0),
                "account_id": id, "tenant_id": account.tenant_id(), "provider": account.provider(),
                "channel_id": account.channel_id(), "generation": account.generation(), "revision": account.usage_revision(),
                "tenant_bound_accounts": count, "connection": connection
            }))
        }).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(super::unavailable())
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    #[test]
    fn preview_is_an_allowlist_and_never_returns_connection_secrets() {
        let req: crate::api::admin::channels::ChannelRequest =
            serde_json::from_value(json!({"name":"test"})).unwrap();
        let mut ch = req.to_channel("bound".into());
        ch.channel_type = ChannelType::Plugin;
        ch.plugin_provider = "a".into();
        ch.api_key = "private-key".into();
        ch.base_url = "https://u:private@host.invalid:8041/secret?session=private#token".into();
        ch.quirks.protocol = "responses".into();
        ch.quirks
            .headers
            .insert("private-header".into(), "private-value".into());
        ch.quirks
            .extra_body
            .insert("private-field".into(), json!("private"));
        ch.quirks.extra_body_mode = "override".into();
        assert_eq!(
            project(&ch, "bound", "a").unwrap(),
            json!({
                "origin":"https://host.invalid:8041","declared_protocol":"responses",
                "configured_headers":1,"configured_body_fields":1,"body_mode":"override"
            })
        );
        ch.base_url.clear();
        ch.quirks.protocol = "nonpublic-custom-value".into();
        ch.quirks.extra_body_mode = "nonpublic-mode".into();
        let preview = project(&ch, "bound", "a").unwrap();
        assert_eq!(preview["declared_protocol"], "other");
        assert_eq!(preview["body_mode"], "other");
        assert!(preview["origin"].is_null());
        assert!(project(&ch, "other", "a").is_err());
        assert!(project(&ch, "bound", "other").is_err());
        ch.base_url = "file:///private".into();
        assert!(project(&ch, "bound", "a").is_err());
        ch.base_url.clear();
        ch.channel_type = ChannelType::OpenaiCompatible;
        assert!(project(&ch, "bound", "a").is_err());
    }
}
