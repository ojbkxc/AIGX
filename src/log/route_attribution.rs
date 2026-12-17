//! Admin read projection. The persisted channel fields also record failed
//! attempts; they are not, by themselves, proof of a successful final route.
use serde::Serialize;
use serde_json::Value;

use super::{strip_non_admin_fields, RequestLog};

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum RouteStatus {
    Confirmed,
    AttemptedOnly,
    LocalCache,
    Unknown,
}

impl RouteStatus {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::AttemptedOnly => "attempted_only",
            Self::LocalCache => "local_cache",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Serialize)]
pub(crate) struct RouteAttribution<'a> {
    pub(super) status: RouteStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) final_channel_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) final_channel_name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) final_provider: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    logged_channel_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    logged_channel_name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) logged_provider: Option<&'a str>,
}

fn present(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.trim().is_empty())
}

impl RequestLog {
    pub(crate) fn route_attribution(&self) -> RouteAttribution<'_> {
        let mut result = RouteAttribution {
            status: RouteStatus::Unknown,
            final_channel_id: None,
            final_channel_name: None,
            final_provider: None,
            logged_channel_id: present(self.channel_id.as_deref()),
            logged_channel_name: present(self.channel_name.as_deref()),
            logged_provider: present(self.provider.as_deref()),
        };
        if self.cache_hit {
            result.status = RouteStatus::LocalCache;
            return result;
        }
        let success =
            (200..300).contains(&self.status_code) && present(self.error_msg.as_deref()).is_none();
        if !success {
            if self.attempt_details.iter().any(|attempt| attempt.index > 0) {
                result.status = RouteStatus::AttemptedOnly;
            }
            return result;
        }
        let Some(selected) = present(self.selected_channel.as_deref()).filter(|id| *id != "cache")
        else {
            return result;
        };
        if self.attempt_details_truncated > 0
            || result.logged_channel_id.is_some_and(|id| id != selected)
        {
            return result;
        }
        let last = self
            .attempt_details
            .iter()
            .max_by_key(|attempt| attempt.index);
        if let Some(last) = last {
            // The last recorded attempt must be unambiguously successful;
            // an earlier successful stream handshake does not prove this.
            if last.index == 0
                || last.index < self.attempts
                || last.channel_id != selected
                || last.finished_at.is_none()
                || !last.status.is_some_and(|code| (200..300).contains(&code))
                || present(last.error.as_deref()).is_some()
                || self
                    .attempt_details
                    .iter()
                    .filter(|attempt| attempt.index == last.index)
                    .count()
                    != 1
            {
                return result;
            }
            let logged_matches = result.logged_channel_id == Some(selected);
            result.final_provider = present(Some(&last.provider))
                .or_else(|| result.logged_provider.filter(|_| logged_matches));
            result.final_channel_name = present(Some(&last.channel_name))
                .or_else(|| result.logged_channel_name.filter(|_| logged_matches));
        } else {
            // Successful replay with no attempt details needs an exact
            // agreement between the recorded channel and selection.
            if result.logged_channel_id != Some(selected) {
                return result;
            }
            result.final_provider = result.logged_provider;
            result.final_channel_name = result.logged_channel_name;
        }
        result.status = RouteStatus::Confirmed;
        result.final_channel_id = Some(selected);
        result
    }

    pub(crate) fn response_value(&self, admin: bool) -> Value {
        let mut value = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Some(obj) = value.as_object_mut() {
            obj.insert("outcome".into(), serde_json::json!(self.outcome()));
            if admin {
                obj.insert(
                    "route_attribution".into(),
                    serde_json::json!(self.route_attribution()),
                );
            } else {
                strip_non_admin_fields(obj);
            }
        }
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::AttemptDetail;

    #[test]
    fn response_outcome_is_consistent_for_both_viewers() {
        for (status_code, error_msg, cache_hit, expected) in [
            (200, Some("internal error"), false, "error"),
            (200, Some("cache_hit"), true, "ok"),
            (200, Some("  "), false, "ok"),
            (302, None, false, "error"),
            (500, None, false, "error"),
            (0, None, false, "unknown"),
        ] {
            let mut row = RequestLog::new();
            row.status_code = status_code;
            row.error_msg = error_msg.map(str::to_owned);
            row.cache_hit = cache_hit;
            for admin in [true, false] {
                assert_eq!(row.response_value(admin)["outcome"], expected);
            }
        }
    }

    fn attempt(index: u32, channel: &str, status: u16, error: Option<&str>) -> AttemptDetail {
        AttemptDetail {
            index,
            channel_id: channel.into(),
            channel_name: channel.into(),
            provider: "protocol".into(),
            account: String::new(),
            model: "exact-upstream".into(),
            sticky_hit: false,
            started_at: 1,
            finished_at: Some(2),
            status: Some(status),
            error: error.map(str::to_owned),
            notice: None,
            response_at: None,
        }
    }

    #[test]
    fn failed_selected_channel_never_becomes_final() {
        let mut log = RequestLog::new();
        log.status_code = 404;
        log.channel_id = Some("candidate".into());
        log.selected_channel = log.channel_id.clone();
        log.attempt_details = vec![attempt(1, "candidate", 404, Some("not found"))];
        let admin = log.response_value(true);
        assert_eq!(admin["channel_id"], "candidate");
        assert_eq!(admin["route_attribution"]["logged_channel_id"], "candidate");
        assert_eq!(admin["route_attribution"]["status"], "attempted_only");
        assert!(admin["route_attribution"].get("final_channel_id").is_none());
        let user = log.response_value(false);
        assert!(user.get("route_attribution").is_none());
        assert!(user.get("channel_id").is_none());
    }

    #[test]
    fn only_confirmed_successful_winner_is_attributed() {
        let mut log = RequestLog::new();
        log.status_code = 200;
        log.channel_id = Some("deepseek".into());
        log.selected_channel = log.channel_id.clone();
        log.attempt_details = vec![
            attempt(1, "candidate", 404, Some("not found")),
            attempt(2, "deepseek", 200, None),
        ];
        assert_eq!(log.route_attribution().final_channel_id, Some("deepseek"));
        log.attempt_details_truncated = 1;
        assert_eq!(log.route_attribution().final_channel_id, None);
        log.attempt_details_truncated = 0;
        log.attempts = 3;
        assert_eq!(log.route_attribution().final_channel_id, None);
        log.attempts = 2;
        log.selected_channel = Some("candidate".into());
        assert_eq!(log.route_attribution().final_channel_id, None);
        log.selected_channel = log.channel_id.clone();
        log.attempt_details.clear();
        assert_eq!(log.route_attribution().final_channel_id, Some("deepseek"));
        log.cache_hit = true;
        assert_eq!(log.route_attribution().status.as_str(), "local_cache");
        assert_eq!(log.route_attribution().final_channel_id, None);
    }
}
