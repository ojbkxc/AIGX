//! GPT model-family policy is separate from the public-name allowlist and the billing group.
use super::{resolve_upstream_model_for, AppState, BridgeCandidate};
use crate::api::auth::ApiKey;
use crate::user::User;

fn is_gpt_name(name: &str) -> bool {
    name.trim().split(['/', ':']).any(|part| {
        let lower = part.to_ascii_lowercase();
        lower == "gpt" || lower.starts_with("gpt-") || lower.starts_with("chatgpt-")
    })
}

pub(crate) fn protected(name: &str) -> bool {
    is_gpt_name(name)
        || crate::model::models_dev::lookup(name)
            .and_then(|entry| entry.canonical)
            .is_some_and(|canonical| is_gpt_name(&canonical))
}

/// A default denial is an installation opt-in. Only trusted admins and usable
/// entitlements carrying an explicitly enabled upgrade group lift it. A key's
/// billing group and the user's potentially stale materialized group never do.
pub(crate) fn restricted(state: &AppState, user: Option<&User>) -> bool {
    if state.user_group_store.gpt_access("default") != Some(false)
        || user.is_some_and(User::is_admin)
    {
        return false;
    }
    let Some(user) = user else {
        return true;
    };
    let now = chrono::Utc::now().timestamp();
    !state
        .subscription_store
        .find_active(&user.id, now)
        .iter()
        .any(|sub| {
            usable_grant(sub, now, |group| {
                state.user_group_store.gpt_access(group) == Some(true)
            })
        })
}

fn usable_grant(
    sub: &crate::plan::subscription::UserSubscription,
    now: i64,
    grants_group: impl FnOnce(&str) -> bool,
) -> bool {
    sub.is_active_at(now)
        && sub.amount_total >= 0
        && sub.amount_used >= 0
        && sub.has_available_pool()
        && !sub.upgrade_group.is_empty()
        && grants_group(&sub.upgrade_group)
}

pub(crate) fn key_restricted(state: &AppState, key: &ApiKey) -> bool {
    if state.user_group_store.gpt_access("default") != Some(false) {
        return false;
    }
    let user = key
        .user_id
        .as_deref()
        .and_then(|id| state.user_store.get_by_id(id));
    restricted(state, user.as_ref())
}

pub(crate) fn candidate_allowed(
    state: &AppState,
    model: &str,
    candidate: &BridgeCandidate,
) -> bool {
    !protected(model)
        && !candidate.3.as_deref().is_some_and(protected)
        && !protected(&resolve_upstream_model_for(
            model,
            candidate.2.as_ref(),
            &state.model_mapper,
            candidate.3.as_deref(),
        ))
}

pub(crate) fn filter_candidates(
    restricted: bool,
    state: &AppState,
    model: &str,
    candidates: &mut Vec<BridgeCandidate>,
) -> Result<(), (axum::http::StatusCode, axum::Json<serde_json::Value>)> {
    if !restricted {
        return Ok(());
    }
    let had_candidates = !candidates.is_empty();
    candidates.retain(|candidate| candidate_allowed(state, model, candidate));
    if protected(model) || (had_candidates && candidates.is_empty()) {
        return Err(super::openai_error_response(
            "model_not_allowed",
            "Model is not allowed",
            axum::http::StatusCode::FORBIDDEN,
        ));
    }
    Ok(())
}

/// Non-dispatching catalog check. If an alias has mixed destinations, only
/// advertise it when a saved eligible channel offers the unrestricted target.
pub(crate) fn catalog_allowed(state: &AppState, model: &str) -> bool {
    if protected(model) {
        return false;
    }
    let channels = state.channel_store.snapshot();
    let bindings = super::explicit_routing_bindings(&state.model_mapper, model);
    super::selection_targets(&state.model_mapper, model)
        .iter()
        .any(|target| {
            if protected(target) {
                return false;
            }
            let mut declared = false;
            for channel in channels.iter().filter(|channel| channel.is_enabled()) {
                if !channel.auto_pick_supports(target) {
                    continue;
                }
                declared = true;
                if super::model_binding_exclusion(
                    &state.model_rules,
                    model,
                    target,
                    channel.channel_type.as_str(),
                    &bindings,
                )
                .is_none()
                    && !protected(&resolve_upstream_model_for(
                        model,
                        Some(channel),
                        &state.model_mapper,
                        Some(target),
                    ))
                {
                    return true;
                }
            }
            !declared && bindings.iter().all(|(_, provider)| provider.is_none())
        })
}

#[cfg(test)]
mod tests {
    use super::is_gpt_name;

    #[test]
    fn only_live_usable_entitlement_to_an_explicitly_authorized_group_grants_gpt() {
        let mut sub: crate::plan::subscription::UserSubscription =
            serde_json::from_value(serde_json::json!({
                "id": "grant", "user_id": "user", "plan_id": "opaque-id",
                "amount_total": 100, "amount_used": 99, "start_time": 10, "end_time": 20,
                "upgrade_group": "Plus", "created_at": 10, "status": "active",
            }))
            .unwrap();
        let grants = |sub: &crate::plan::subscription::UserSubscription, now| {
            super::usable_grant(sub, now, |group| group == "Plus")
        };
        assert!(!grants(&sub, 9));
        assert!(grants(&sub, 10));
        assert!(grants(&sub, 19));
        assert!(!grants(&sub, 20));
        sub.amount_used = 100;
        assert!(!grants(&sub, 15));
        sub.amount_used = 1;
        sub.upgrade_group.clear();
        assert!(!grants(&sub, 15));
        sub.upgrade_group = "Plus".into();
        sub.status = "cancelled".into();
        assert!(!grants(&sub, 15));
    }

    #[test]
    fn qualified_versioned_and_tuned_gpt_ids_are_protected() {
        for id in [
            "GPT-6.3-Astra",
            "openai/gpt-4o:2024",
            "ft:gpt-4o:org",
            "chatgpt-latest",
        ] {
            assert!(is_gpt_name(id), "{id}");
        }
        for id in ["openai/whisper-1", "adapter-gpt", "gptish", "GLM-5"] {
            assert!(!is_gpt_name(id), "{id}");
        }
    }
}
