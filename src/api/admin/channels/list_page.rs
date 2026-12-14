//! Opt-in channel listing for server-side tables. Legacy consumers still read
//! the full channel collection and keep their existing all-match operations.

use std::{cmp::Ordering, collections::HashMap};

use serde_json::{json, Value};

use super::mask_channel;
use crate::channel::{Channel, ChannelType};

const DEFAULT_SIZE: usize = 20;
const MAX_SIZE: usize = 100;
const MAX_SEARCH_CHARS: usize = 256;
const MAX_SELECTION_IDS: usize = 2_000;

#[derive(Clone, Copy)]
enum StatusFilter {
    All,
    Enabled,
    Disabled,
}

#[derive(Clone, Copy)]
enum KindFilter {
    All,
    Key,
    Account,
}

#[derive(Clone, Copy)]
enum Sort {
    Default,
    Priority,
    Response,
    Balance,
    Name,
}

pub(super) struct ChannelPageQuery<'a> {
    page: usize,
    size: usize,
    status: StatusFilter,
    kind: KindFilter,
    channel_type: Option<&'a str>,
    sort: Sort,
    search: String,
}

fn positive(
    value: Option<&String>,
    fallback: usize,
    error: &'static str,
) -> Result<usize, &'static str> {
    match value {
        Some(raw) => raw.parse::<usize>().ok().filter(|&n| n > 0).ok_or(error),
        None => Ok(fallback),
    }
}

impl<'a> ChannelPageQuery<'a> {
    pub(super) fn parse(params: &'a HashMap<String, String>) -> Result<Self, &'static str> {
        let get = |k: &str| params.get(k).map(String::as_str);
        let page = positive(params.get("page"), 1, "Invalid channel page")?;
        let size = positive(
            params.get("page_size"),
            DEFAULT_SIZE,
            "Invalid channel page size",
        )?;
        if size > MAX_SIZE {
            return Err("Channel page size cannot exceed 100");
        }
        let status = match get("state") {
            None | Some("all") => StatusFilter::All,
            Some("on") => StatusFilter::Enabled,
            Some("off") => StatusFilter::Disabled,
            _ => return Err("Invalid channel state filter"),
        };
        let kind = match get("kind") {
            None | Some("all") => KindFilter::All,
            Some("key") => KindFilter::Key,
            Some("account") => KindFilter::Account,
            _ => return Err("Invalid channel kind filter"),
        };
        let channel_type = match get("channel_type") {
            None | Some("all") => None,
            Some(name) => match name {
                "cloudflare" | "openai_compatible" | "anthropic" | "gemini" | "zai" | "account"
                | "vertex" | "plugin" => Some(name),
                _ => return Err("Invalid channel type filter"),
            },
        };
        let sort = match get("sort") {
            None | Some("default") => Sort::Default,
            Some("priority") => Sort::Priority,
            Some("response") => Sort::Response,
            Some("balance") => Sort::Balance,
            Some("name") => Sort::Name,
            _ => return Err("Invalid channel sort"),
        };
        let search = get("search").unwrap_or_default().trim();
        if search.chars().count() > MAX_SEARCH_CHARS {
            return Err("Channel search cannot exceed 256 characters");
        }
        Ok(Self {
            page,
            size,
            status,
            kind,
            channel_type,
            sort,
            search: search.to_lowercase(),
        })
    }

    fn matches(&self, channel: &Channel) -> bool {
        let enabled = channel.status == "enabled";
        let account = channel.channel_type == ChannelType::Account;
        let type_name = channel.channel_type.as_str();
        let status_matches = match self.status {
            StatusFilter::All => true,
            StatusFilter::Enabled => enabled,
            StatusFilter::Disabled => !enabled,
        };
        let kind_matches = match self.kind {
            KindFilter::All => true,
            KindFilter::Key => !account,
            KindFilter::Account => account,
        };
        status_matches
            && kind_matches
            && self.channel_type.is_none_or(|kind| kind == type_name)
            && (self.search.is_empty()
                || channel.name.to_lowercase().contains(&self.search)
                || type_name.contains(&self.search)
                || channel.base_url.to_lowercase().contains(&self.search)
                || channel
                    .models
                    .iter()
                    .any(|model| model.to_lowercase().contains(&self.search)))
    }

    pub(super) fn selection(&self, snapshot: &[Channel], scope: &str) -> Option<Value> {
        let qualifies = |channel: &Channel| match scope {
            "filtered" => self.matches(channel),
            "testable" => channel.channel_type != ChannelType::Account,
            _ => false,
        };
        if !matches!(scope, "filtered" | "testable") {
            return None;
        }
        let mut ids = Vec::new();
        let mut total = 0;
        for channel in snapshot.iter().filter(|channel| qualifies(channel)) {
            total += 1;
            if total <= MAX_SELECTION_IDS {
                ids.push(channel.id.as_str());
            }
        }
        let complete = total <= MAX_SELECTION_IDS;
        if complete {
            ids.sort_unstable();
        } else {
            // Do not return a partial list that a client might act on.
            ids.clear();
        }
        Some(json!({
            "success": true,
            "view": "selection",
            "scope": scope,
            "complete": complete,
            "total": total,
            "ids": ids
        }))
    }

    pub(super) fn render(&self, snapshot: &[Channel]) -> Value {
        // Sort references rather than cloned credentials, mapping tables or model
        // arrays. The display sequence belongs to the full snapshot, not a filter.
        let mut created_order: Vec<_> = snapshot.iter().collect();
        created_order
            .sort_unstable_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        let mut matches: Vec<_> = created_order
            .into_iter()
            .enumerate()
            .filter(|(_, channel)| self.matches(channel))
            .collect();
        let total = matches.len();
        let start = self.page.saturating_sub(1).saturating_mul(self.size);
        if start < total {
            match self.sort {
                Sort::Default => {}
                // Case-insensitive Unicode ordering, independent of server locale.
                Sort::Name => {
                    matches
                        .sort_by_cached_key(|(seq, channel)| (channel.name.to_lowercase(), *seq));
                }
                mode => matches.sort_unstable_by(|(seq_a, a), (seq_b, b)| {
                    let result = match mode {
                        Sort::Priority => b.priority.cmp(&a.priority),
                        Sort::Response => known_first(a.response_time, b.response_time, u64::cmp),
                        Sort::Balance => known_first(
                            a.balance.filter(|value| value.is_finite()),
                            b.balance.filter(|value| value.is_finite()),
                            |a, b| b.total_cmp(a),
                        ),
                        _ => Ordering::Equal,
                    };
                    result.then(seq_a.cmp(seq_b))
                }),
            }
        }
        let data: Vec<_> = matches
            .into_iter()
            .skip(start)
            .take(self.size)
            .map(|(seq, channel)| {
                let mut row = mask_channel(channel, Some(seq as u64 + 1));
                row["hidden"] = json!(false);
                row
            })
            .collect();
        json!({
            "success": true,
            "view": "page",
            "data": data,
            "page": self.page,
            "page_size": self.size,
            "total": total,
            "all_total": snapshot.len()
        })
    }
}

fn known_first<T>(
    a: Option<T>,
    b: Option<T>,
    compare: impl FnOnce(&T, &T) -> Ordering,
) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => compare(&a, &b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

#[cfg(test)]
mod tests {
    use super::super::ChannelRequest;
    use super::*;

    fn params(values: &[(&str, &str)]) -> HashMap<String, String> {
        values
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    fn row(id: &str, name: &str, kind: ChannelType, created: i64) -> Channel {
        let req: ChannelRequest = serde_json::from_value(json!({ "name": name })).unwrap();
        let mut row = req.to_channel(id.to_string());
        row.channel_type = kind;
        row.created_at = created;
        row.status = "enabled".into();
        row
    }

    fn rows(response: &Value) -> Vec<(&str, u64)> {
        response["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| (row["id"].as_str().unwrap(), row["seq"].as_u64().unwrap()))
            .collect()
    }

    #[test]
    fn exact_counts_and_cross_page_order_for_combined_filters() {
        let mut a = row("a", "Same", ChannelType::OpenaiCompatible, 10);
        let mut b = row("b", "Same", ChannelType::OpenaiCompatible, 10);
        let mut c = row("c", "Same", ChannelType::Account, 5);
        let mut d = row("d", "Other", ChannelType::OpenaiCompatible, 20);
        let mut e = row("e", "Other", ChannelType::OpenaiCompatible, 30);
        for channel in [&mut a, &mut b, &mut c, &mut d, &mut e] {
            channel.models = vec!["Fixture-Model".into()];
        }
        e.status = "disabled".into();
        d.priority = a.priority + 1;
        let snapshot = [e, b, c, a, d];

        let common = [
            ("sort", "priority"),
            ("state", "on"),
            ("kind", "key"),
            ("channel_type", "openai_compatible"),
            ("search", "  fIXTURE-model "),
            ("page_size", "2"),
        ];
        let first = ChannelPageQuery::parse(&params(&common))
            .unwrap()
            .render(&snapshot);
        assert_eq!(first["total"], 3);
        assert_eq!(first["all_total"], 5);
        assert_eq!(rows(&first), vec![("d", 4), ("a", 2)]);
        let mut second_params = params(&common);
        second_params.insert("page".into(), "2".into());
        let second = ChannelPageQuery::parse(&second_params)
            .unwrap()
            .render(&snapshot);
        assert_eq!(second["total"], 3);
        assert_eq!(rows(&second), vec![("b", 3)]);
    }

    #[test]
    fn missing_metrics_sort_last_in_both_metric_views_and_mask_credentials() {
        let a = row("a", "Zulu", ChannelType::Gemini, 100);
        let mut b = row("b", "Alpha", ChannelType::Gemini, 101);
        b.balance = Some(-1.0);
        b.response_time = Some(10);
        b.api_key = "channel-page-secret-value".into();
        let snapshot = [a, b];
        for sort in ["balance", "response", "name"] {
            let page = ChannelPageQuery::parse(&params(&[("sort", sort)]))
                .unwrap()
                .render(&snapshot);
            assert_eq!(rows(&page), vec![("b", 2), ("a", 1)]);
            assert!(!page.to_string().contains("channel-page-secret-value"));
        }
    }

    #[test]
    fn selection_has_only_ids_and_scope_and_rejects_partial_sets() {
        let params = params(&[("state", "on")]);
        let query = ChannelPageQuery::parse(&params).unwrap();
        let mut disabled = row("b", "Disabled", ChannelType::OpenaiCompatible, 2);
        disabled.status = "disabled".into();
        disabled.api_key = "selection-must-not-return-this".into();
        let snapshot = [
            disabled,
            row("a", "Enabled", ChannelType::OpenaiCompatible, 1),
            row("c", "Account", ChannelType::Account, 3),
        ];
        let filtered = query.selection(&snapshot, "filtered").unwrap();
        assert_eq!(filtered["ids"], json!(["a", "c"]));
        assert_eq!(filtered["total"], 2);
        assert_eq!(filtered["complete"], true);
        assert!(filtered.get("data").is_none());
        assert!(!filtered
            .to_string()
            .contains("selection-must-not-return-this"));
        assert_eq!(
            query.selection(&snapshot, "testable").unwrap()["ids"],
            json!(["a", "b"])
        );
        assert!(query.selection(&snapshot, "disabled").is_none());

        let large: Vec<_> = (0..=MAX_SELECTION_IDS)
            .map(|i| row(&i.to_string(), "fixture", ChannelType::Gemini, 0))
            .collect();
        let refused = query.selection(&large, "filtered").unwrap();
        assert_eq!(refused["total"], json!(MAX_SELECTION_IDS + 1));
        assert_eq!(refused["complete"], false);
        assert_eq!(refused["ids"], json!([]));
    }

    #[test]
    fn invalid_filters_and_sizes_are_rejected_and_out_of_range_keeps_totals() {
        for (key, value) in [
            ("state", "bad"),
            ("kind", "bad"),
            ("channel_type", "bad"),
            ("sort", "bad"),
            ("page_size", "0"),
            ("page_size", "101"),
            ("page", "0"),
        ] {
            assert!(ChannelPageQuery::parse(&params(&[(key, value)])).is_err());
        }
        let snapshot = [row("a", "Alpha", ChannelType::Plugin, 1)];
        let page_number = usize::MAX.to_string();
        let result = ChannelPageQuery::parse(&params(&[
            ("page", &page_number),
            ("channel_type", "plugin"),
        ]))
        .unwrap()
        .render(&snapshot);
        assert_eq!(result["total"], 1);
        assert_eq!(result["all_total"], 1);
        assert!(rows(&result).is_empty());
    }
}
