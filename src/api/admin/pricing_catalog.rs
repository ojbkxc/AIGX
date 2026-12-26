//! Admin-only projection of sales models and saved declared channel bindings.
//! This never discovers upstream models or runs a provider request.
use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::Serialize;

use crate::api::openai::{
    explicit_routing_bindings, model_binding_exclusion, resolve_upstream_model_for,
    selection_targets, AppState,
};
use crate::channel::{Channel, ChannelType};
use crate::pricing::ModelPrice;

#[derive(Serialize)]
pub(super) struct SalesRow {
    sales_model: String,
    price_status: &'static str,
    provider_count: usize,
    channel_count: usize,
    upstream_model_count: usize,
    eligible_channel_count: usize,
    coverage: &'static str,
    relationships: Vec<Relationship>,
}

#[derive(Serialize)]
struct Relationship {
    channel_id: String,
    channel_name: String,
    provider: String,
    routing_model: String,
    upstream_model: String,
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    pricing_risk: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cost: Option<ConfiguredCost>,
}

#[derive(Serialize)]
struct ConfiguredCost {
    price_type: String,
    unit_status: &'static str,
    input_price: f64,
    output_price: f64,
    cache_price: Option<f64>,
    count_price: Option<f64>,
}

fn identity(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

fn price_status(prices: &[&ModelPrice]) -> &'static str {
    match prices {
        [] => "pending",
        [price] if !price.listed => "unlisted",
        [price] if price.is_free() => "free",
        [_] => "priced",
        _ => "conflict",
    }
}

fn configured_cost(price: &ModelPrice) -> Option<ConfiguredCost> {
    // Older channel editors write missing token inputs as zero. Absent a
    // positive value or an explicit free / per-call price, don't imply free.
    let known = price.is_free()
        || price.count_price.is_some()
        || price.input_price > 0.0
        || price.output_price > 0.0
        || price.cache_price.is_some_and(|p| p > 0.0);
    let valid = [
        Some(price.input_price),
        Some(price.output_price),
        price.cache_price,
        price.count_price,
    ]
    .into_iter()
    .flatten()
    .all(|p| p.is_finite() && p >= 0.0);
    // Channel tariffs are not part of the global price:* unit migration.
    // Stored ModelPrice numbers alone do not prove currency or denominator.
    // Only a consistent explicit free configuration is unit-independent.
    if price.is_free()
        && (price.input_price != 0.0
            || price.output_price != 0.0
            || price.cache_price.unwrap_or_default() != 0.0
            || price.count_price.unwrap_or_default() != 0.0)
    {
        return None;
    }
    (known && valid && matches!(price.price_type.as_str(), "free" | "count" | "token")).then(|| {
        ConfiguredCost {
            price_type: price.price_type.clone(),
            unit_status: if price.is_free() {
                "unit_independent_free"
            } else {
                "unverified"
            },
            input_price: price.input_price,
            output_price: price.output_price,
            cache_price: price.cache_price,
            count_price: price.count_price,
        }
    })
}

pub(super) fn sales_catalog(state: &AppState, prices: &[ModelPrice]) -> Vec<SalesRow> {
    let channels = state.channel_store.snapshot();
    let mut names = BTreeMap::<String, String>::new();
    let mut priced_by_name = BTreeMap::<String, Vec<&ModelPrice>>::new();
    let mut channels_by_target = HashMap::<String, Vec<&Channel>>::new();

    // Use the stored display spelling for the sale; related upstream names
    // keep their exact outbound spelling and are never sale keys.
    for price in prices {
        let key = identity(&price.model_name);
        if !key.is_empty() {
            names
                .entry(key.clone())
                .or_insert_with(|| price.model_name.trim().to_string());
            priced_by_name.entry(key).or_default().push(price);
        }
    }
    for channel in channels
        .iter()
        .filter(|ch| !matches!(ch.channel_type, ChannelType::Account | ChannelType::Plugin))
    {
        let mut seen = BTreeSet::new();
        for model in channel.effective_models() {
            let key = identity(model);
            if !key.is_empty() && seen.insert(key.clone()) {
                names
                    .entry(key.clone())
                    .or_insert_with(|| model.trim().to_string());
                channels_by_target.entry(key).or_default().push(channel);
            }
        }
    }
    for name in state
        .model_mapper
        .all_mapping_entries()
        .into_iter()
        .map(|m| m.alias)
        .chain(state.model_mapper.custom_models().into_iter().map(|m| m.id))
        .chain(crate::api::openai::resolve::plugin_route_public_models(
            state,
        ))
    {
        let key = identity(&name);
        if !key.is_empty() {
            names.entry(key).or_insert_with(|| name.trim().to_string());
        }
    }

    let mut blocked_by_target = HashMap::<String, HashMap<String, &'static str>>::new();
    names
        .into_iter()
        .map(|(key, sales_model)| {
            let bindings = explicit_routing_bindings(&state.model_mapper, &sales_model);
            let mut routes = BTreeMap::new();
            for target in selection_targets(&state.model_mapper, &sales_model) {
                let target_key = identity(&target);
                let Some(matches) = channels_by_target.get(&target_key) else {
                    continue;
                };
                let excluded = blocked_by_target.entry(target_key).or_insert_with(|| {
                    state
                        .channel_store
                        .explain_filtered(&target)
                        .into_iter()
                        .collect()
                });
                for ch in matches {
                    let provider = ch.channel_type.as_str();
                    let rule = model_binding_exclusion(
                        &state.model_rules,
                        &sales_model,
                        &target,
                        provider,
                        &bindings,
                    );
                    if rule == Some("alias_provider_not_mapped") {
                        continue;
                    }
                    let upstream = resolve_upstream_model_for(
                        &sales_model,
                        Some(ch),
                        &state.model_mapper,
                        Some(&target),
                    );
                    let reason = if !ch.is_enabled() {
                        Some("channel_disabled")
                    } else {
                        rule.or_else(|| excluded.get(&ch.id).copied()).or_else(|| {
                            (!ch.api_keys.is_empty() && ch.active_keys().is_empty())
                                .then_some("no_usable_channel_keys")
                        })
                    };
                    let cost = ch.cost_price_for(&upstream).and_then(configured_cost);
                    routes
                        .entry((ch.id.clone(), upstream.clone()))
                        .and_modify(|row: &mut Relationship| {
                            if row.reason.is_some() && reason.is_none() {
                                row.reason = None;
                                row.state = "candidate";
                                row.routing_model = target.clone();
                            }
                        })
                        .or_insert_with(|| Relationship {
                            channel_id: ch.id.clone(),
                            channel_name: ch.name.clone(),
                            provider: provider.to_string(),
                            routing_model: target.clone(),
                            upstream_model: upstream,
                            state: if reason.is_none() {
                                "candidate"
                            } else {
                                "blocked"
                            },
                            reason,
                            // No persisted supplier tariff provenance or effective
                            // billing context means no meaningful risk comparison.
                            pricing_risk: "not_comparable",
                            cost,
                        });
                }
            }
            let relationships: Vec<_> = routes.into_values().collect();
            let provider_count = relationships
                .iter()
                .map(|r| &r.provider)
                .collect::<BTreeSet<_>>()
                .len();
            let channel_count = relationships
                .iter()
                .map(|r| &r.channel_id)
                .collect::<BTreeSet<_>>()
                .len();
            let upstream_model_count = relationships
                .iter()
                .map(|r| (&r.provider, &r.upstream_model))
                .collect::<BTreeSet<_>>()
                .len();
            let eligible_channel_count = relationships
                .iter()
                .filter(|r| r.reason.is_none())
                .map(|r| &r.channel_id)
                .collect::<BTreeSet<_>>()
                .len();
            SalesRow {
                sales_model,
                price_status: price_status(priced_by_name.get(&key).map_or(&[], Vec::as_slice)),
                provider_count,
                channel_count,
                upstream_model_count,
                eligible_channel_count,
                coverage: "saved_declared_channels_only",
                relationships,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_status_preserves_free_unlisted_pending_and_conflict() {
        let paid = ModelPrice::new("Model", 10.0, 30.0);
        let mut free = ModelPrice::new("model", 0.0, 0.0);
        free.price_type = "free".into();
        assert_eq!(identity(" Model "), identity("model"));
        assert_eq!(price_status(&[]), "pending");
        assert_eq!(price_status(&[&paid]), "priced");
        assert_eq!(price_status(&[&free]), "free");
        assert_eq!(price_status(&[&paid, &free]), "conflict");
        free.listed = false;
        assert_eq!(price_status(&[&free]), "unlisted");
    }

    #[test]
    fn procurement_projection_does_not_invent_free_cost() {
        let mut price = ModelPrice::new("upstream", 0.0, 0.0);
        assert!(configured_cost(&price).is_none());
        price.count_price = Some(0.0);
        let count = configured_cost(&price).unwrap();
        assert_eq!(count.count_price, Some(0.0));
        assert_eq!(count.unit_status, "unverified");
        price.count_price = None;
        price.price_type = "free".into();
        assert_eq!(
            configured_cost(&price).unwrap().unit_status,
            "unit_independent_free"
        );
        price.input_price = 1.0;
        assert!(configured_cost(&price).is_none());
        price.input_price = f64::INFINITY;
        assert!(configured_cost(&price).is_none());
    }
    #[test]
    fn positive_token_count_and_cache_amounts_do_not_prove_supplier_units() {
        let mut price = ModelPrice::new("upstream", 2.0, 4.0);
        price.cache_price = Some(0.2);
        let cost = serde_json::to_value(configured_cost(&price)).unwrap();
        assert_eq!(cost["input_price"], 2.0);
        assert_eq!(cost["cache_price"], 0.2);
        assert_eq!(cost["unit_status"], "unverified");
        price.price_type = "count".into();
        price.count_price = Some(0.03);
        let cost = serde_json::to_value(configured_cost(&price)).unwrap();
        assert_eq!(cost["count_price"], 0.03);
        assert_eq!(cost["unit_status"], "unverified");
    }
}
