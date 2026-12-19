//! Strict read-only projection of plugin route fields already captured in a
//! terminal request log. No registry lookup or live route recomputation.
use serde_json::{json, Value};

use crate::bridge::plugin::PLUGIN_ROUTE_CHANNEL_PREFIX;
use crate::log::{RequestLog, ROUTE_REPLAY_MAX_ATTEMPTS, ROUTE_REPLAY_MAX_FILTERED};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginRouteRef<'a> {
    route_version: u64,
    account_id: &'a str,
}

fn plugin_ref(raw: &str) -> Option<PluginRouteRef<'_>> {
    let (version, account) = raw
        .strip_prefix(PLUGIN_ROUTE_CHANNEL_PREFIX)?
        .split_once(':')?;
    let route_version = version.parse::<u64>().ok()?;
    let account_id = uuid::Uuid::parse_str(account).ok()?;
    if route_version == 0
        || version != route_version.to_string()
        || account_id.get_version_num() != 4
        || account != account_id.to_string()
    {
        return None;
    }
    Some(PluginRouteRef {
        route_version,
        account_id: account,
    })
}

fn reason_code(raw: &str) -> &str {
    match raw {
        "runner_unavailable"
        | "route_changed"
        | "route_corrupt"
        | "route_version_changed"
        | "route_binding_changed"
        | "account_missing"
        | "account_revoked"
        | "not_staged"
        | "review_revoked"
        | "model_not_approved"
        | "account_binding_mismatch"
        | "alias_binding_missing"
        | "catalog_stale"
        | "publication_blocked"
        | "publication_stale"
        | "validation_missing"
        | "channel_account_disabled"
        | "shared_authority_unavailable"
        | "model_rules_disabled"
        | "key_provider_not_allowed" => raw,
        _ => "other_recorded_reason",
    }
}

pub(super) fn project(log: &RequestLog) -> Value {
    let logged = log.channel_id.as_deref().and_then(plugin_ref);
    let selected = log.selected_channel.as_deref().and_then(plugin_ref);
    let attempts: Vec<_> = log
        .attempt_details
        .iter()
        .filter_map(|row| {
            let target = plugin_ref(&row.channel_id)?;
            Some(json!({
                "target": target,
                "index": row.index,
                "statusCode": row.status,
            }))
        })
        .take(ROUTE_REPLAY_MAX_ATTEMPTS)
        .collect();
    let excluded: Vec<_> = log
        .filtered_channels
        .iter()
        .filter_map(|row| {
            let target = plugin_ref(&row.channel_id)?;
            Some(json!({"target": target, "reason": reason_code(&row.reason)}))
        })
        .take(ROUTE_REPLAY_MAX_FILTERED)
        .collect();
    let candidates: Vec<_> = log
        .candidate_channels
        .iter()
        .filter_map(|id| plugin_ref(id))
        .take(ROUTE_REPLAY_MAX_FILTERED)
        .collect();
    let evidence = if logged.is_some()
        || selected.is_some()
        || !attempts.is_empty()
        || !excluded.is_empty()
        || !candidates.is_empty()
    {
        "recorded"
    } else {
        "not_recorded"
    };
    json!({
        "source": "terminal_request_log",
        "evidence": evidence,
        "statusCode": log.status_code,
        "loggedTarget": logged,
        "selectedTarget": selected,
        "candidates": candidates,
        "attempts": attempts,
        "exclusions": excluded,
        "attemptsTruncated": log.attempt_details_truncated > 0
            || log.attempt_details.len() > ROUTE_REPLAY_MAX_ATTEMPTS,
        "routingTruncated": log.route_truncated > 0
            || log.candidate_channels.len() > ROUTE_REPLAY_MAX_FILTERED
            || log.filtered_channels.len() > ROUTE_REPLAY_MAX_FILTERED,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_exposes_only_historical_typed_plugin_fields() {
        let account = "00000000-0000-4000-8000-000000000099";
        let channel = format!("plugin-route:17:{account}");
        let mut log = RequestLog::new();
        log.channel_id = Some(channel.clone());
        log.selected_channel = Some(channel.clone());
        log.status_code = 200;
        log.error_msg = Some("secret-error-fixture".into());
        log.candidate_channels = vec![
            channel.clone(),
            format!("plugin-route:0:{account}"),
            format!("plugin-route:017:{account}"),
            "plugin-route:17:secret-account-fixture".into(),
            "ordinary-channel".into(),
        ];
        log.filtered_channels = vec![
            crate::log::FilteredChannel {
                channel_id: channel.clone(),
                reason: "channel_account_disabled".into(),
            },
            crate::log::FilteredChannel {
                channel_id: channel.clone(),
                reason: "secret-filter-fixture".into(),
            },
        ];
        log.attempt_details = vec![crate::log::AttemptDetail {
            index: 2,
            channel_id: channel,
            channel_name: "secret-channel-fixture".into(),
            provider: "secret-provider-fixture".into(),
            account: "secret-display-fixture".into(),
            model: "secret-model-fixture".into(),
            sticky_hit: false,
            started_at: 0,
            finished_at: None,
            status: Some(429),
            error: Some("secret-attempt-fixture".into()),
            notice: None,
            response_at: None,
        }];
        assert_eq!(
            project(&log),
            json!({
                "source": "terminal_request_log",
                "evidence": "recorded",
                "statusCode": 200,
                "loggedTarget": {"accountId": account, "routeVersion": 17},
                "selectedTarget": {"accountId": account, "routeVersion": 17},
                "candidates": [{"accountId": account, "routeVersion": 17}],
                "attempts": [{"target": {"accountId": account, "routeVersion": 17}, "index": 2, "statusCode": 429}],
                "exclusions": [
                    {"target": {"accountId": account, "routeVersion": 17}, "reason": "channel_account_disabled"},
                    {"target": {"accountId": account, "routeVersion": 17}, "reason": "other_recorded_reason"},
                ],
                "attemptsTruncated": false,
                "routingTruncated": false,
            })
        );
    }

    #[test]
    fn native_and_old_logs_do_not_invent_plugin_history() {
        let mut log = RequestLog::new();
        log.channel_id = Some("ordinary-channel".into());
        log.provider = Some("plugin".into());
        let projection = project(&log);
        assert_eq!(projection["evidence"], "not_recorded");
        assert!(projection["loggedTarget"].is_null());
        assert!(projection["attempts"].as_array().unwrap().is_empty());
    }
}
