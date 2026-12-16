//! Store-lock compare-and-set for narrowly scoped sales catalog patches.

use super::{unique_model_ratio_key, ModelPrice, PricingStore, RatioConfig, RATIO_KEY};
use serde::Serialize;
use std::collections::HashSet;
use std::sync::atomic::Ordering;

pub(crate) const MAX_LISTING_CHANGES: usize = 50;
pub(crate) const SALES_BULK_CAPABILITY_VERSION: u8 = 2;

#[derive(Debug)]
pub(crate) struct ListingChange {
    pub model: String,
    pub expected: ModelPrice,
    pub listed: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ListingStatus {
    Applied,
    Unchanged,
    Stale,
    Missing,
    Ambiguous,
    InvalidExistingPrice,
    UnsafeZeroPrice,
    StorageUnknown,
    NotAttempted,
}

#[derive(Debug, Serialize)]
pub(crate) struct ListingRowResult {
    pub model: String,
    pub status: ListingStatus,
    /// For recording the actual before/after under the same store lock, not a
    /// second read outside it.
    #[serde(skip)]
    pub applied: Option<(ModelPrice, ModelPrice)>,
}

fn validate_models<'a>(
    models: impl IntoIterator<Item = (&'a str, Option<&'a ModelPrice>)>,
    count: usize,
) -> Result<(), &'static str> {
    if count == 0 || count > MAX_LISTING_CHANGES {
        return Err("每次必须提交 1 至 50 条定价操作");
    }
    let mut seen = HashSet::with_capacity(count);
    for (model, expected) in models {
        let name = model.trim();
        if name.is_empty()
            || name.len() > 256
            || expected
                .is_some_and(|expected| !name.eq_ignore_ascii_case(expected.model_name.trim()))
        {
            return Err("模型名无效，或者待核对记录不属于此模型");
        }
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err("同一批次不能包含重复的模型");
        }
    }
    Ok(())
}

pub(crate) fn validate_listing_changes(changes: &[ListingChange]) -> Result<(), &'static str> {
    validate_models(
        changes
            .iter()
            .map(|c| (c.model.as_str(), Some(&c.expected))),
        changes.len(),
    )
}

#[derive(Debug)]
pub(crate) struct BasePriceChange {
    pub model: String,
    pub expected: ModelPrice,
    pub input_price: Option<f64>,
    pub output_price: Option<f64>,
    pub cache_price: Option<Option<f64>>,
}

pub(crate) fn validate_base_price_changes(changes: &[BasePriceChange]) -> Result<(), &'static str> {
    validate_models(
        changes
            .iter()
            .map(|c| (c.model.as_str(), Some(&c.expected))),
        changes.len(),
    )?;
    for change in changes {
        if change.input_price.is_none()
            && change.output_price.is_none()
            && change.cache_price.is_none()
        {
            return Err("基础价修改不能为空");
        }
        match change.expected.price_type.as_str() {
            "token" => {}
            "count" if change.output_price.is_none() && change.cache_price.is_none() => {}
            _ => return Err("仅支持修改 token 基础价或按次入价，不能更改价格类型"),
        }
        for value in [
            change.input_price,
            change.output_price,
            change.cache_price.flatten(),
        ]
        .into_iter()
        .flatten()
        {
            if !value.is_finite() || !(0.0..=1_000_000_000.0).contains(&value) {
                return Err("基础价必须是非负有限数，而且不超过单价上限");
            }
        }
    }
    Ok(())
}

#[derive(Debug)]
pub(crate) struct ModelRatioChange {
    pub model: String,
    pub expected: Option<f64>,
    pub value: Option<f64>,
}

#[derive(Debug, Serialize)]
pub(crate) struct ModelRatioRowResult {
    pub model: String,
    pub status: ListingStatus,
    #[serde(skip)]
    pub applied: Option<(Option<f64>, Option<f64>)>,
}

pub(crate) fn validate_model_ratio_changes(
    changes: &[ModelRatioChange],
) -> Result<(), &'static str> {
    validate_models(
        changes.iter().map(|c| (c.model.as_str(), None)),
        changes.len(),
    )?;
    for change in changes {
        if change.value == Some(0.0) && change.expected != Some(0.0) {
            return Err("批量操作不能将模型倍率设为零，请逐条核对");
        }
        if [change.expected, change.value]
            .into_iter()
            .flatten()
            .any(|value| !value.is_finite() || value < 0.0)
        {
            return Err("倍率必须是非负有限数");
        }
    }
    Ok(())
}

impl PricingStore {
    /// Each row is a separate durable write. A rejected input batch writes
    /// nothing; stale/ambiguous/missing rows do not stop other eligible rows.
    /// A storage error stops the batch without claiming whether that write
    /// reached durable storage.
    pub(crate) fn apply_listing_changes(
        &self,
        changes: &[ListingChange],
    ) -> Result<Vec<ListingRowResult>, &'static str> {
        self.apply_listing_changes_with(changes, |key, price| {
            self.store.put(&format!("price:{key}"), price)
        })
    }

    fn apply_listing_changes_with(
        &self,
        changes: &[ListingChange],
        put: impl FnMut(&str, &ModelPrice) -> anyhow::Result<()>,
    ) -> Result<Vec<ListingRowResult>, &'static str> {
        validate_listing_changes(changes)?;
        self.apply_price_changes_with(
            changes,
            |change| (change.model.as_str(), &change.expected),
            |change, after| {
                if change.listed && !after.listed && !safe_to_list(after) {
                    return Err(ListingStatus::InvalidExistingPrice);
                }
                after.listed = change.listed;
                Ok(())
            },
            put,
        )
    }

    pub(crate) fn apply_base_price_changes(
        &self,
        changes: &[BasePriceChange],
    ) -> Result<Vec<ListingRowResult>, &'static str> {
        validate_base_price_changes(changes)?;
        self.apply_price_changes_with(
            changes,
            |change| (change.model.as_str(), &change.expected),
            |change, after| {
                let was_paid = has_positive_base_price(after);
                if let Some(price) = change.input_price {
                    after.input_price = price;
                }
                if let Some(price) = change.output_price {
                    after.output_price = price;
                }
                if let Some(price) = change.cache_price {
                    after.cache_price = price;
                }
                if !safe_to_list(after) {
                    return Err(ListingStatus::InvalidExistingPrice);
                }
                if was_paid && !has_positive_base_price(after) {
                    return Err(ListingStatus::UnsafeZeroPrice);
                }
                Ok(())
            },
            |key, price| self.store.put(&format!("price:{key}"), price),
        )
    }

    fn apply_price_changes_with<C>(
        &self,
        changes: &[C],
        fields: impl for<'a> Fn(&'a C) -> (&'a str, &'a ModelPrice),
        edit: impl Fn(&C, &mut ModelPrice) -> Result<(), ListingStatus>,
        mut put: impl FnMut(&str, &ModelPrice) -> anyhow::Result<()>,
    ) -> Result<Vec<ListingRowResult>, &'static str> {
        let mut prices = self.prices.write();
        if !self.price_catalog_loaded.load(Ordering::Relaxed) {
            return Err("定价目录未成功加载，本批未写入");
        }
        let mut storage_failed = false;
        let mut results = Vec::with_capacity(changes.len());
        for change in changes {
            let (model, expected) = fields(change);
            let mut row = ListingRowResult {
                model: model.trim().to_owned(),
                status: ListingStatus::NotAttempted,
                applied: None,
            };
            if !storage_failed {
                row.status = match Self::find_unique_price(&prices, model) {
                    Err(_) => ListingStatus::Ambiguous,
                    Ok(None) => ListingStatus::Missing,
                    Ok(Some((_, current))) if current != expected => ListingStatus::Stale,
                    Ok(Some((key, current))) => {
                        let key = key.to_owned();
                        let before = current.clone();
                        row.model.clone_from(&current.model_name);
                        let mut after = before.clone();
                        match edit(change, &mut after) {
                            Err(status) => status,
                            Ok(()) if after == before => ListingStatus::Unchanged,
                            Ok(()) => {
                                after.updated_at = chrono::Utc::now().timestamp();
                                match put(&key, &after) {
                                    Ok(()) => {
                                        prices.insert(key, after.clone());
                                        row.applied = Some((before, after));
                                        ListingStatus::Applied
                                    }
                                    Err(error) => {
                                        tracing::error!(%error, "Unable to verify durable price patch");
                                        self.price_catalog_loaded.store(false, Ordering::Relaxed);
                                        storage_failed = true;
                                        ListingStatus::StorageUnknown
                                    }
                                }
                            }
                        }
                    }
                };
            }
            results.push(row);
        }
        Ok(results)
    }

    pub(crate) fn apply_model_ratio_changes(
        &self,
        changes: &[ModelRatioChange],
    ) -> Result<Vec<ModelRatioRowResult>, &'static str> {
        self.apply_model_ratio_changes_with(changes, |next| self.store.put(RATIO_KEY, next))
    }

    fn apply_model_ratio_changes_with(
        &self,
        changes: &[ModelRatioChange],
        write: impl FnOnce(&RatioConfig) -> anyhow::Result<()>,
    ) -> Result<Vec<ModelRatioRowResult>, &'static str> {
        validate_model_ratio_changes(changes)?;
        // Validate the same sale identity the read projection offered. Hold
        // the price read guard until the ratio CAS completes so a concurrent
        // price deletion cannot turn a qualifying row into an orphan.
        let prices = self.prices.read();
        let mut current = self.ratios.write();
        if !self.price_catalog_loaded.load(Ordering::Relaxed)
            || !self.loaded_ratio_config_is_valid(&current)
        {
            return Err("销售定价或倍率目录尚未核对，本批未写入");
        }
        let mut next = current.clone();
        let mut pending = Vec::new();
        let mut results = Vec::with_capacity(changes.len());
        for change in changes {
            let mut row = ModelRatioRowResult {
                model: change.model.trim().to_owned(),
                status: ListingStatus::NotAttempted,
                applied: None,
            };
            row.status = match Self::find_unique_price(&prices, &change.model) {
                Err(_) => ListingStatus::Ambiguous,
                Ok(None) => ListingStatus::Missing,
                Ok(Some((_, price))) if !eligible_v2_ratio_sale(price) => {
                    ListingStatus::InvalidExistingPrice
                }
                Ok(Some((_, sale))) => {
                    match unique_model_ratio_key(&current.model_ratio, &change.model) {
                        Err(_) => ListingStatus::Ambiguous,
                        Ok(existing) => {
                            let before = existing.map(|key| current.model_ratio[key]);
                            if before != change.expected {
                                ListingStatus::Stale
                            } else if before == change.value {
                                ListingStatus::Unchanged
                            } else {
                                let key = existing
                                    .cloned()
                                    .unwrap_or_else(|| sale.model_name.trim().to_owned());
                                if let Some(value) = change.value {
                                    next.model_ratio.insert(key.clone(), value);
                                } else {
                                    next.model_ratio.remove(&key);
                                }
                                row.model = key;
                                pending.push((results.len(), before, change.value));
                                ListingStatus::NotAttempted
                            }
                        }
                    }
                }
            };
            results.push(row);
        }
        if !pending.is_empty() {
            // Model ratios and group ratios share one KV record. Never claim
            // eligible rows succeeded individually when its commit is unknown.
            match write(&next) {
                Ok(()) => {
                    *current = next;
                    for (index, before, after) in pending {
                        results[index].status = ListingStatus::Applied;
                        results[index].applied = Some((before, after));
                    }
                }
                Err(error) => {
                    tracing::error!(%error, "Unable to verify durable model ratio batch");
                    self.ratio_storage_uncertain.store(true, Ordering::Relaxed);
                    for (index, _, _) in pending {
                        results[index].status = ListingStatus::StorageUnknown;
                    }
                }
            }
        }
        Ok(results)
    }
}

fn has_positive_base_price(price: &ModelPrice) -> bool {
    match price.price_type.as_str() {
        "token" => {
            price.input_price > 0.0
                || price.output_price > 0.0
                || price.cache_price.is_some_and(|cache| cache > 0.0)
        }
        "count" => price.input_price > 0.0,
        _ => false,
    }
}

pub(super) fn eligible_v2_ratio_sale(price: &ModelPrice) -> bool {
    let name = price.model_name.trim();
    !name.is_empty() && name.len() <= 256 && safe_to_list(price)
}

pub(super) fn safe_to_list(price: &ModelPrice) -> bool {
    matches!(price.price_type.as_str(), "token" | "count" | "free")
        && [
            Some(price.input_price),
            Some(price.output_price),
            price.cache_price,
            price.count_price,
            price.official_input_price,
            price.official_output_price,
            price.official_cache_price,
        ]
        .into_iter()
        .flatten()
        .all(|value| value.is_finite() && value >= 0.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::FileStore;
    use std::sync::Arc;

    fn fixture() -> (tempfile::TempDir, PricingStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = PricingStore::new(Arc::new(FileStore::new(dir.path().to_owned())));
        (dir, store)
    }

    fn requested(model: &str, expected: ModelPrice, listed: bool) -> ListingChange {
        ListingChange {
            model: model.to_owned(),
            expected,
            listed,
        }
    }

    #[test]
    fn listing_cas_preserves_other_prices_and_explains_each_row() {
        let (_dir, store) = fixture();
        let stable = store
            .upsert_price(ModelPrice::new("Stable", 4.0, 5.0))
            .unwrap();
        let stale = store
            .upsert_price(ModelPrice::new("edited", 1.0, 2.0))
            .unwrap();
        let mut changed = stale.clone();
        changed.official_input_price = Some(3.0);
        let latest = store.upsert_price(changed).unwrap();
        let missing = ModelPrice::new("missing", 1.0, 2.0);
        let noop = store
            .upsert_price(ModelPrice::new("noop", 1.0, 2.0))
            .unwrap();
        store
            .store
            .put("price:Legacy", &ModelPrice::new("Legacy", 2.0, 3.0))
            .unwrap();
        store
            .store
            .put("price:legacy", &ModelPrice::new("legacy", 8.0, 9.0))
            .unwrap();
        store.load().unwrap();
        let legacy = store.get_price("Legacy").unwrap();

        let results = store
            .apply_listing_changes(&[
                requested(" stable ", stable.clone(), false),
                requested("edited", stale, false),
                requested("missing", missing, true),
                requested("noop", noop.clone(), true),
                requested("Legacy", legacy.clone(), false),
            ])
            .unwrap();
        assert_eq!(results[0].status, ListingStatus::Applied);
        assert_eq!(results[1].status, ListingStatus::Stale);
        assert_eq!(results[2].status, ListingStatus::Missing);
        assert_eq!(results[3].status, ListingStatus::Unchanged);
        assert_eq!(results[4].status, ListingStatus::Ambiguous);
        assert_eq!(results[0].model, "Stable");
        let (before, mut after) = results[0].applied.clone().unwrap();
        assert_eq!(before, stable);
        assert!(!after.listed);
        assert_eq!(store.get_price("Stable").unwrap(), after);
        after.listed = stable.listed;
        after.updated_at = stable.updated_at;
        assert_eq!(after, stable);
        assert_eq!(store.get_price("edited").unwrap(), latest);
        assert_eq!(store.get_price("noop").unwrap(), noop);
        assert_eq!(store.get_price("Legacy").unwrap(), legacy);
        assert!(store.get_price("missing").is_none());
    }

    #[test]
    fn duplicate_models_reject_batch_before_any_writes_and_failed_writes_stop_the_batch() {
        let (_dir, store) = fixture();
        let a = store.upsert_price(ModelPrice::new("a", 1.0, 2.0)).unwrap();
        let b = store.upsert_price(ModelPrice::new("b", 1.0, 2.0)).unwrap();
        let c = store.upsert_price(ModelPrice::new("c", 1.0, 2.0)).unwrap();
        assert!(store
            .apply_listing_changes(&[
                requested(" A ", a.clone(), false),
                requested("a", a.clone(), true),
            ])
            .is_err());
        assert_eq!(store.get_price("a").unwrap(), a);
        assert!(store.apply_listing_changes(&[]).is_err());
        let excessive = (0..=MAX_LISTING_CHANGES)
            .map(|i| {
                let name = format!("row-{i}");
                requested(&name, ModelPrice::new(&name, 0.0, 0.0), false)
            })
            .collect::<Vec<_>>();
        assert!(store.apply_listing_changes(&excessive).is_err());

        let results = store
            .apply_listing_changes_with(
                &[
                    requested("a", a, false),
                    requested("b", b.clone(), false),
                    requested("c", c.clone(), false),
                ],
                |key, price| match key {
                    "a" => store.store.put("price:a", price),
                    "b" => anyhow::bail!("simulated storage error"),
                    _ => panic!("must not continue after unknown outcome"),
                },
            )
            .unwrap();
        assert_eq!(results[0].status, ListingStatus::Applied);
        assert_eq!(results[1].status, ListingStatus::StorageUnknown);
        assert_eq!(results[2].status, ListingStatus::NotAttempted);
        assert!(
            !store
                .store
                .get::<ModelPrice>("price:a")
                .unwrap()
                .unwrap()
                .listed
        );
        assert_eq!(store.get_price("b").unwrap(), b);
        assert_eq!(store.get_price("c").unwrap(), c);
        assert!(store
            .apply_listing_changes(&[requested("c", c, false)])
            .is_err());
    }
    #[test]
    fn base_price_batch_only_patches_requested_prices_and_requires_a_complete_before() {
        let (_dir, store) = fixture();
        let mut base = ModelPrice::new("base-price", 2.0, 4.0);
        base.cache_price = Some(0.3);
        base.count_price = Some(0.1);
        base.official_input_price = Some(7.0);
        base.listed = false;
        let original = store.upsert_price(base).unwrap();
        let patch = |expected| BasePriceChange {
            model: " BASE-price ".to_owned(),
            expected,
            input_price: Some(3.0),
            output_price: None,
            cache_price: Some(None),
        };
        let changed = store
            .apply_base_price_changes(&[patch(original.clone())])
            .unwrap();
        assert_eq!(changed[0].status, ListingStatus::Applied);
        let latest = store.get_price("base-price").unwrap();
        let mut wanted = original.clone();
        wanted.input_price = 3.0;
        wanted.cache_price = None;
        wanted.updated_at = latest.updated_at;
        assert_eq!(latest, wanted);
        let stale = store.apply_base_price_changes(&[patch(original)]).unwrap();
        assert_eq!(stale[0].status, ListingStatus::Stale);
        let duplicate =
            store.apply_base_price_changes(&[patch(latest.clone()), patch(latest.clone())]);
        assert!(duplicate.is_err());
        let mut invalid = patch(latest.clone());
        invalid.input_price = Some(-1.0);
        assert!(store.apply_base_price_changes(&[invalid]).is_err());
        assert_eq!(store.get_price("base-price").unwrap(), latest);
    }

    #[test]
    fn bulk_cannot_turn_paid_models_free() {
        let (_dir, store) = fixture();
        for (model, kind) in [("paid-token", "token"), ("paid-count", "count")] {
            let mut price = ModelPrice::new(model, 2.0, 0.0);
            price.price_type = kind.to_owned();
            let original = store.upsert_price(price).unwrap();
            let rows = store
                .apply_base_price_changes(&[BasePriceChange {
                    model: model.to_owned(),
                    expected: original.clone(),
                    input_price: Some(0.0),
                    output_price: None,
                    cache_price: None,
                }])
                .unwrap();
            assert_eq!(rows[0].status, ListingStatus::UnsafeZeroPrice);
            assert_eq!(store.get_price(model).unwrap(), original);
        }
        assert!(store
            .apply_model_ratio_changes(&[ModelRatioChange {
                model: "paid-token".to_owned(),
                expected: None,
                value: Some(0.0),
            }])
            .is_err());
        assert!(store.get_ratios().model_ratio.is_empty());
    }

    #[test]
    fn ratio_batch_uses_exact_expected_and_never_mutates_group_fields() {
        let (_dir, store) = fixture();
        for model in ["Public", "another"] {
            store
                .upsert_price(ModelPrice::new(model, 1.0, 2.0))
                .unwrap();
        }
        let baseline = RatioConfig {
            model_ratio: [("Public".to_owned(), 2.0)].into(),
            group_ratio: [("Group".to_owned(), 3.0)].into(),
        };
        store.update_ratios(baseline.clone()).unwrap();
        let ratio = |model: &str, expected, value| ModelRatioChange {
            model: model.to_owned(),
            expected,
            value,
        };
        let mixed = store
            .apply_model_ratio_changes(&[
                ratio(" public ", None, Some(4.0)),
                ratio("another", None, Some(5.0)),
            ])
            .unwrap();
        assert_eq!(mixed[0].status, ListingStatus::Stale);
        assert_eq!(mixed[1].status, ListingStatus::Applied);
        assert_eq!(store.get_ratios().model_ratio("PUBLIC"), 2.0);
        let before = store.get_ratios();
        assert_eq!(before.group_ratio, baseline.group_ratio);
        assert!(store
            .apply_model_ratio_changes(&[
                ratio(" PUBLIC ", Some(2.0), Some(4.0)),
                ratio("public", Some(2.0), None),
            ])
            .is_err());

        let unknown = store
            .apply_model_ratio_changes_with(
                &[
                    ratio("PUBLIC", Some(2.0), Some(4.0)),
                    ratio("another", Some(5.0), None),
                ],
                |next| {
                    assert_eq!(next.group_ratio, before.group_ratio);
                    assert_eq!(next.model_ratio.get("Public"), Some(&4.0));
                    assert!(!next.model_ratio.contains_key("another"));
                    anyhow::bail!("simulated uncertain commit");
                },
            )
            .unwrap();
        assert!(unknown
            .iter()
            .all(|row| row.status == ListingStatus::StorageUnknown && row.applied.is_none()));
        assert_eq!(store.get_ratios().model_ratio, before.model_ratio);
        assert!(!store.ratio_catalog_ready());
        assert!(store.set_model_ratio("public", Some(7.0)).is_err());
        assert!(store
            .apply_model_ratio_changes(&[ratio("public", Some(2.0), None)])
            .is_err());
        store.load().unwrap();
        assert_eq!(store.get_ratios().group_ratio, baseline.group_ratio);
        assert!(store.set_model_ratio("public", Some(7.0)).is_ok());
    }
    #[test]
    fn v2_ratio_batch_refuses_constructor_defaults_when_persisted_config_is_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let kv = Arc::new(FileStore::new(dir.path().to_owned()));
        let invalid_ratio_config = serde_json::json!({"model_ratio": "broken"});
        kv.put(RATIO_KEY, &invalid_ratio_config).unwrap();
        let store = PricingStore::new(Arc::clone(&kv));
        let change = ModelRatioChange {
            model: "from-unreadable-config".to_owned(),
            expected: None,
            value: Some(2.0),
        };
        assert!(!store.ratio_catalog_ready());
        assert!(store.get_ratios().model_ratio.is_empty());
        assert!(store
            .apply_model_ratio_changes_with(&[change], |_| panic!("failed load must not write"))
            .is_err());
        assert_eq!(
            kv.get::<serde_json::Value>(RATIO_KEY).unwrap(),
            Some(invalid_ratio_config)
        );
    }

    #[test]
    fn failed_reload_hides_capability_and_verified_absence_clears_the_cached_overrides() {
        let (_dir, store) = fixture();
        store
            .upsert_price(ModelPrice::new("known", 1.0, 2.0))
            .unwrap();
        let baseline = RatioConfig {
            model_ratio: [("known".to_owned(), 2.0)].into(),
            group_ratio: [("Group".to_owned(), 3.0)].into(),
        };
        store.update_ratios(baseline.clone()).unwrap();
        assert!(store.ratio_catalog_ready());
        let change = |expected| ModelRatioChange {
            model: "known".to_owned(),
            expected,
            value: Some(4.0),
        };

        // A different unreadable catalog record can prevent the whole reload
        // before reaching its previously known ratio record.
        store.store.put("price:bad-record", &true).unwrap();
        assert!(store.load().is_err());
        assert!(!store.ratio_catalog_ready());
        assert!(store
            .apply_model_ratio_changes_with(&[change(Some(2.0))], |_| {
                panic!("failed reload must not write")
            })
            .is_err());
        assert_eq!(
            store
                .store
                .get::<RatioConfig>(RATIO_KEY)
                .unwrap()
                .unwrap()
                .model_ratio,
            baseline.model_ratio
        );

        store.store.delete("price:bad-record").unwrap();
        store.store.delete(RATIO_KEY).unwrap();
        store.load().unwrap();
        assert!(store.ratio_catalog_ready());
        let observed = store.get_ratios();
        assert!(observed.model_ratio.is_empty());
        assert!(observed.group_ratio.is_empty());
        let written = store.apply_model_ratio_changes(&[change(None)]).unwrap();
        assert_eq!(written[0].status, ListingStatus::Applied);
        assert_eq!(written[0].applied, Some((None, Some(4.0))));
    }
    #[test]
    fn v2_ratio_refuses_orphan_ambiguous_or_unusable_sales_without_touching_them() {
        let (_dir, store) = fixture();
        for model in ["valid-sale", "Legacy", "bad-price"] {
            store
                .upsert_price(ModelPrice::new(model, 1.0, 2.0))
                .unwrap();
        }
        store
            .store
            .put("price: legacy ", &ModelPrice::new(" legacy ", 5.0, 6.0))
            .unwrap();
        store
            .store
            .put("price:miskeyed", &ModelPrice::new("payload-only", 1.0, 2.0))
            .unwrap();
        store
            .store
            .put("price:bad-price", &ModelPrice::new("bad-price", -1.0, 2.0))
            .unwrap();
        let ratios = RatioConfig {
            model_ratio: [("orphan".to_owned(), 9.0), ("Legacy".to_owned(), 8.0)].into(),
            group_ratio: [("Group".to_owned(), 3.0)].into(),
        };
        store.store.put(RATIO_KEY, &ratios).unwrap();
        store.load().unwrap();
        let edits = [
            ("orphan", Some(9.0)),
            ("LEGACY", Some(8.0)),
            ("payload-only", None),
            ("bad-price", None),
            ("valid-sale", None),
        ]
        .map(|(model, expected)| ModelRatioChange {
            model: model.to_owned(),
            expected,
            value: Some(4.0),
        });
        let results = store.apply_model_ratio_changes(&edits).unwrap();
        assert_eq!(
            results.iter().map(|row| &row.status).collect::<Vec<_>>(),
            vec![
                &ListingStatus::Missing,
                &ListingStatus::Ambiguous,
                &ListingStatus::Ambiguous,
                &ListingStatus::InvalidExistingPrice,
                &ListingStatus::Applied,
            ]
        );
        assert!(results[..4].iter().all(|row| row.applied.is_none()));
        let persisted = store.store.get::<RatioConfig>(RATIO_KEY).unwrap().unwrap();
        let mut expected = ratios.model_ratio;
        expected.insert("valid-sale".to_owned(), 4.0);
        assert_eq!(persisted.model_ratio, expected);
        assert_eq!(persisted.group_ratio, ratios.group_ratio);
    }
}
