//! Sort only comparable, recently observed channel wallets within a provider.
//! Account/Key level availability and expiry aren't represented by channels.
use super::{balance, Channel, ChannelType};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;

pub const FAMILIES: &[&str] = &["openai_compatible", "zai"];
const BALANCE_MAX_AGE_SECS: i64 = 24 * 60 * 60;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BalanceOrder {
    High,
    Low,
}

pub type ProviderBalanceOrders = BTreeMap<String, BalanceOrder>;

// Only verified direct-key account balance schemes; a percentage window,
// credit, quota, legacy manual balance, or externally authenticated wallet
// cannot safely stand in for the wallet used by this channel.
fn wallet_source(channel: &Channel) -> Option<(&str, &str, &str)> {
    let scheme = channel.balance_scheme.as_str();
    match (channel.channel_type, scheme) {
        (ChannelType::OpenaiCompatible, balance::SCHEME_DEEPSEEK)
        | (ChannelType::Zai | ChannelType::OpenaiCompatible, balance::SCHEME_ZHIPU_ZAI) => {}
        _ => return None,
    }
    let base = channel.base_url.trim_end_matches('/');
    if base.is_empty()
        || (scheme == balance::SCHEME_ZHIPU_ZAI
            && base != "https://api.z.ai"
            && !base.starts_with("https://api.z.ai/"))
        || channel.quirks.headers.keys().any(|name| {
            ["authorization", "api-key", "x-api-key"]
                .iter()
                .any(|credential| name.eq_ignore_ascii_case(credential))
        })
    {
        return None;
    }
    let key = match channel.api_keys.as_slice() {
        [] => channel.api_key.as_str(),
        [key] if key.status == "enabled" => key.secret.as_str(),
        _ => return None,
    };
    (!key.is_empty()).then_some((base, scheme, key))
}

pub(super) fn same_wallet_source(left: &Channel, right: &Channel) -> bool {
    wallet_source(left).is_some_and(|source| Some(source) == wallet_source(right))
}

pub(super) fn is_confirmed_reading(channel: &Channel, reading: &balance::BalanceReading) -> bool {
    if !matches!(reading.unit.as_str(), "USD" | "CNY")
        || !reading.available.is_some_and(f64::is_finite)
    {
        return false;
    }
    // UI's DeepSeek parser may default an omitted currency to CNY or pick
    // the first of multiple wallets. Neither is a verified sortable balance.
    if channel.balance_scheme == balance::SCHEME_DEEPSEEK {
        let Some(wallets) = reading
            .raw
            .get("balance_infos")
            .and_then(serde_json::Value::as_array)
        else {
            return false;
        };
        return wallets.len() == 1
            && reading
                .raw
                .get("is_available")
                .and_then(serde_json::Value::as_bool)
                != Some(false)
            && wallets[0]
                .get("currency")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                == Some(reading.unit.as_str());
    }
    channel.balance_scheme == balance::SCHEME_ZHIPU_ZAI
}

fn comparable_reading(channel: &Channel, now: i64) -> Option<(&str, &str, &str, f64)> {
    let (base, scheme, _) = wallet_source(channel)?;
    let at = channel.balance_order_observed_at?;
    if at > now
        || now.saturating_sub(at) > BALANCE_MAX_AGE_SECS
        || channel.balance_last_error.is_some()
    {
        return None;
    }
    let unit = channel.balance_unit.as_str();
    let value = channel.balance.filter(|value| value.is_finite())?;
    matches!(unit, "USD" | "CNY").then_some((base, scheme, unit, value))
}

/// Strict all-or-nothing comparison within one family. Never mix providers,
/// units, or unknown values, and preserve current order for equal balances.
/// False means the caller should continue with normal rotation.
pub(super) fn sort_by_balance(members: &mut [Arc<Channel>], order: BalanceOrder, now: i64) -> bool {
    let Some((base, scheme, unit, _)) = members.first().and_then(|ch| comparable_reading(ch, now))
    else {
        return false;
    };
    if !members.iter().all(|ch| {
        comparable_reading(ch, now).is_some_and(|(b, s, u, _)| (b, s, u) == (base, scheme, unit))
    }) {
        return false;
    }
    let balance = |ch: &Channel| ch.balance.unwrap_or_default();
    members.sort_by(|a, b| {
        match order {
            BalanceOrder::High => balance(b).partial_cmp(&balance(a)),
            BalanceOrder::Low => balance(a).partial_cmp(&balance(b)),
        }
        .unwrap_or(std::cmp::Ordering::Equal)
    });
    true
}

/// When a protocol family contains several independent providers, keep
/// their existing slot order and sort only channels of the same upstream
/// inside those slots. Unsupported providers retain their exact positions.
pub(super) fn sort_wallet_slots(members: &mut [Arc<Channel>], order: BalanceOrder, now: i64) {
    let mut groups = BTreeMap::<_, Vec<usize>>::new();
    for (index, channel) in members.iter().enumerate() {
        // Use address+scheme even for unknown single/multi-key channels so
        // such a channel blocks sorting of the same upstream, not another.
        groups
            .entry((
                channel.base_url.trim_end_matches('/').to_owned(),
                channel.balance_scheme.clone(),
            ))
            .or_default()
            .push(index);
    }
    for indices in groups.into_values().filter(|indices| indices.len() > 1) {
        let mut wallet_channels = indices
            .iter()
            .map(|&index| Arc::clone(&members[index]))
            .collect::<Vec<_>>();
        if sort_by_balance(&mut wallet_channels, order, now) {
            for (index, channel) in indices.into_iter().zip(wallet_channels) {
                members[index] = channel;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(id: &str, value: f64) -> Channel {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "channel_type": "openai_compatible",
            "base_url": "https://provider.example", "api_key": "fixture",
            "balance_scheme": "deepseek", "balance": value, "balance_unit": "CNY",
            "balance_order_observed_at": 1_000_000,
        }))
        .unwrap()
    }

    #[test]
    fn compares_fresh_direct_wallets_and_preserves_ties() {
        let mut members = vec![
            Arc::new(channel("low", 1.)),
            Arc::new(channel("high", 10.)),
            Arc::new(channel("high2", 10.)),
        ];
        assert!(sort_by_balance(&mut members, BalanceOrder::High, 1_000_001));
        assert_eq!(
            members.iter().map(|ch| ch.id.as_str()).collect::<Vec<_>>(),
            ["high", "high2", "low"]
        );
        assert!(sort_by_balance(&mut members, BalanceOrder::Low, 1_000_001));
        assert_eq!(
            members.iter().map(|ch| ch.id.as_str()).collect::<Vec<_>>(),
            ["low", "high", "high2"]
        );
    }

    #[test]
    fn compares_wallets_without_moving_another_providers_slot() {
        let mut other = channel("other", 99.);
        other.base_url = "https://other.example".into();
        let mut channels = vec![
            Arc::new(channel("low", 1.)),
            Arc::new(other),
            Arc::new(channel("high", 10.)),
        ];
        sort_wallet_slots(&mut channels, BalanceOrder::High, 1_000_001);
        assert_eq!(
            channels
                .iter()
                .map(|channel| channel.id.as_str())
                .collect::<Vec<_>>(),
            ["high", "other", "low"]
        );
    }

    #[test]
    fn deepseek_implicit_or_multiple_wallet_currencies_are_not_evidence() {
        let channel = channel("test", 1.);
        let mut reading = balance::BalanceReading {
            available: Some(1.),
            unit: "CNY".into(),
            ..Default::default()
        };
        for raw in [
            serde_json::json!({"balance_infos": [{"total_balance": 1}]}),
            serde_json::json!({"balance_infos": [{"currency":"CNY","total_balance":1},{"currency":"USD","total_balance":2}]}),
            serde_json::json!({"is_available": false, "balance_infos": [{"currency":"CNY","total_balance":1}]}),
        ] {
            reading.raw = raw;
            assert!(!is_confirmed_reading(&channel, &reading));
        }
        reading.raw = serde_json::json!({"is_available": true, "balance_infos": [{"currency":"CNY","total_balance":1}]});
        assert!(is_confirmed_reading(&channel, &reading));
    }

    #[test]
    fn retains_original_order_when_source_or_reading_is_incomparable() {
        let first = Arc::new(channel("low", 1.));
        for (field, value) in [
            ("balance", serde_json::Value::Null),
            ("balance_unit", serde_json::json!("USD")),
            ("balance_unit", serde_json::json!("")),
            (
                "base_url",
                serde_json::json!("https://different-provider.example"),
            ),
            ("balance_scheme", serde_json::json!("sub2api")),
            ("balance_order_observed_at", serde_json::Value::Null),
            ("balance_order_observed_at", serde_json::json!(1)),
            (
                "balance_last_error",
                serde_json::json!("previous query failed"),
            ),
        ] {
            let mut second = serde_json::to_value(channel("high", 100.)).unwrap();
            second[field] = value;
            let mut members = vec![
                Arc::clone(&first),
                Arc::new(serde_json::from_value(second).unwrap()),
            ];
            assert!(
                !sort_by_balance(&mut members, BalanceOrder::High, 1_000_001),
                "{field}"
            );
            assert_eq!(members[0].id, "low");
        }
    }
}
