//! An administrative CAS snapshot, not an effective pricing calculation.

use super::listing_batch::SALES_BULK_CAPABILITY_VERSION;
use super::{model_ratio_identity, ModelPrice, PricingStore};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Readiness {
    Ready,
    Unavailable,
}

#[derive(Debug, Serialize)]
pub(crate) struct PricingBatchCapability {
    pub version: u8,
    pub base_prices: Readiness,
    pub model_ratios: Readiness,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OverrideState {
    Configured,
    Absent,
    Conflict,
}

#[derive(Debug, Serialize)]
pub(crate) struct RawModelRatio {
    pub model_name: String,
    pub state: OverrideState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
}

pub(crate) struct PricingBatchRead {
    pub prices: Vec<ModelPrice>,
    pub capability: PricingBatchCapability,
    pub model_ratio_expectations: Option<Vec<RawModelRatio>>,
}

impl PricingStore {
    /// Prices shown for V2 expectations and the override inventory come from
    /// one coherent pair of store snapshots. Never use channel targets,
    /// public effective ratios or group rates to fill an expected override.
    pub(crate) fn pricing_batch_read(&self) -> PricingBatchRead {
        // Match reload's lock order (pricing, then ratios).
        let physical = self.prices.read();
        let ratios = self.ratios.read();
        let price_ready = self.price_catalog_loaded.load(Ordering::Relaxed);
        let ratio_ready = price_ready && self.loaded_ratio_config_is_valid(&ratios);
        let model_ratio_expectations =
            ratio_ready.then(|| project_model_ratio_expectations(&physical, &ratios.model_ratio));
        let mut prices: Vec<ModelPrice> = physical.values().cloned().collect();
        drop(ratios);
        drop(physical);
        prices.sort_by(|a, b| a.model_name.cmp(&b.model_name));
        PricingBatchRead {
            prices,
            capability: PricingBatchCapability {
                version: SALES_BULK_CAPABILITY_VERSION,
                base_prices: readiness(price_ready),
                model_ratios: readiness(ratio_ready),
            },
            model_ratio_expectations,
        }
    }
}

fn readiness(ready: bool) -> Readiness {
    if ready {
        Readiness::Ready
    } else {
        Readiness::Unavailable
    }
}

fn project_model_ratio_expectations(
    prices: &HashMap<String, ModelPrice>,
    ratios: &HashMap<String, f64>,
) -> Vec<RawModelRatio> {
    // Each normalized identity must be uniquely backed by a physical price
    // key and a compatible display name. If they disagree, neither spelling
    // qualifies; keep all historical rows in the ordinary pricing response.
    let mut sales: BTreeMap<String, Option<&ModelPrice>> = BTreeMap::new();
    for (physical, price) in prices {
        let key = model_ratio_identity(physical);
        let name = model_ratio_identity(&price.model_name);
        if key != name {
            sales.insert(key, None);
            sales.insert(name, None);
            continue;
        }
        if super::listing_batch::eligible_v2_ratio_sale(price) {
            sales
                .entry(name)
                .and_modify(|row| *row = None)
                .or_insert(Some(price));
        } else {
            // An invalid duplicate must still make an otherwise valid sibling
            // ambiguous rather than falling out of the physical identity check.
            sales.insert(name, None);
        }
    }

    let mut ratio_rows: HashMap<String, Option<f64>> = HashMap::new();
    for (name, value) in ratios {
        ratio_rows
            .entry(model_ratio_identity(name))
            .and_modify(|row| *row = None)
            .or_insert(Some(*value));
    }

    sales
        .into_iter()
        .filter_map(|(identity, price)| {
            let price = price?;
            let (state, value) = match ratio_rows.get(&identity) {
                Some(Some(value)) => (OverrideState::Configured, Some(*value)),
                Some(None) => (OverrideState::Conflict, None),
                None => (OverrideState::Absent, None),
            };
            Some(RawModelRatio {
                model_name: price.model_name.trim().to_owned(),
                state,
                value,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pricing::{RatioConfig, RATIO_KEY};
    use crate::storage::FileStore;
    use serde_json::{json, Value};
    use std::sync::Arc;

    fn fixture() -> (tempfile::TempDir, PricingStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = PricingStore::new(Arc::new(FileStore::new(dir.path().to_owned())));
        (dir, store)
    }

    #[test]
    fn cas_projection_only_exposes_verified_sales_names_and_exact_stored_overrides() {
        let (_dir, store) = fixture();
        for model in [
            "Customer-Name",
            "Configured-Zero",
            "Configured-One",
            "Conflict-Ratio",
            "Conflict-Sale",
            "Rune-Æ",
            "Rune-æ",
            "Physical",
        ] {
            store
                .upsert_price(ModelPrice::new(model, 1.0, 2.0))
                .unwrap();
        }
        store
            .store
            .put(
                "price: conflict-sale ",
                &ModelPrice::new(" conflict-sale ", 9.0, 10.0),
            )
            .unwrap();
        // A disagreeing physical key must also taint a second, clean row of
        // the same logical sale. Don't trust just the visible vector of prices.
        store
            .store
            .put("price:unexpected", &ModelPrice::new("physical", 9.0, 10.0))
            .unwrap();
        let ratios = RatioConfig {
            model_ratio: [
                ("upstream-only".to_owned(), 12.0),
                (" CONFIGURED-zero ".to_owned(), 0.0),
                ("configured-one".to_owned(), 1.0),
                ("Conflict-Ratio".to_owned(), 7.0),
                (" conflict-ratio ".to_owned(), 7.0),
                ("conflict-sale".to_owned(), 9.0),
                ("rune-Æ".to_owned(), 2.0),
                ("rune-æ".to_owned(), 3.0),
            ]
            .into(),
            group_ratio: [("secret-group-name".to_owned(), 4.0)].into(),
        };
        store.store.put(RATIO_KEY, &ratios).unwrap();
        store.load().unwrap();
        let snapshot = store.pricing_batch_read();
        assert_eq!(snapshot.capability.version, 2);
        assert_eq!(snapshot.capability.base_prices, Readiness::Ready);
        assert_eq!(snapshot.capability.model_ratios, Readiness::Ready);
        let rows = snapshot.model_ratio_expectations.unwrap();
        let row = |name| rows.iter().find(|row| row.model_name == name).unwrap();
        assert_eq!(row("Customer-Name").state, OverrideState::Absent);
        assert_eq!(row("Customer-Name").value, None);
        assert_eq!(row("Configured-Zero").state, OverrideState::Configured);
        assert_eq!(row("Configured-Zero").value, Some(0.0));
        assert_eq!(row("Configured-One").value, Some(1.0));
        assert_eq!(row("Conflict-Ratio").state, OverrideState::Conflict);
        assert_eq!(row("Conflict-Ratio").value, None);
        assert_eq!(row("Rune-Æ").value, Some(2.0));
        assert_eq!(row("Rune-æ").value, Some(3.0));
        assert!(!rows.iter().any(|row| [
            "upstream-only",
            "Conflict-Sale",
            "Physical",
            "unexpected",
            "secret-group-name"
        ]
        .contains(&row.model_name.as_str())));
        assert_eq!(
            serde_json::to_value(row("Conflict-Ratio")).unwrap(),
            json!({"model_name": "Conflict-Ratio", "state": "conflict"})
        );
        assert!(snapshot
            .prices
            .iter()
            .any(|price| price.model_name == "Conflict-Sale"));
    }

    #[test]
    fn unavailable_overrides_do_not_fabricate_empty_verified_state() {
        let (_dir, store) = fixture();
        store
            .upsert_price(ModelPrice::new("confirmed", 1.0, 2.0))
            .unwrap();
        let ready = store.pricing_batch_read();
        assert!(ready
            .model_ratio_expectations
            .as_ref()
            .unwrap()
            .iter()
            .any(|row| row.model_name == "confirmed" && row.state == OverrideState::Absent));

        // Simulate a failed write that only affects the separate ratio record.
        store.ratio_storage_uncertain.store(true, Ordering::Relaxed);
        let unavailable = store.pricing_batch_read();
        assert_eq!(
            serde_json::to_value(unavailable.capability).unwrap(),
            json!({"version": 2, "base_prices": "ready", "model_ratios": "unavailable"})
        );
        assert!(unavailable.model_ratio_expectations.is_none());
        store.load().unwrap();
        assert!(store
            .pricing_batch_read()
            .model_ratio_expectations
            .is_some());

        let invalid = json!({"model_ratio": "invalid"});
        store.store.put(RATIO_KEY, &invalid).unwrap();
        assert!(store.load().is_err());
        let failed = store.pricing_batch_read();
        assert_eq!(failed.capability.base_prices, Readiness::Unavailable);
        assert_eq!(failed.capability.model_ratios, Readiness::Unavailable);
        assert!(failed.model_ratio_expectations.is_none());
        // Cached legacy records remain readable but cannot be used as V2 expectations.
        assert!(failed
            .prices
            .iter()
            .any(|price| price.model_name == "confirmed"));
        assert_eq!(store.store.get::<Value>(RATIO_KEY).unwrap(), Some(invalid));
    }
}
