//! Store-lock compare-and-set for the availability flag, not a price writer.

use super::{ModelPrice, PricingStore};
use serde::Serialize;
use std::collections::HashSet;

pub(crate) const MAX_LISTING_CHANGES: usize = 50;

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

pub(crate) fn validate_listing_changes(changes: &[ListingChange]) -> Result<(), &'static str> {
    if changes.is_empty() || changes.len() > MAX_LISTING_CHANGES {
        return Err("每次必须提交 1 至 50 条上下架操作");
    }
    let mut models = HashSet::with_capacity(changes.len());
    for change in changes {
        let model = change.model.trim();
        if model.is_empty()
            || model.len() > 256
            || !model.eq_ignore_ascii_case(change.expected.model_name.trim())
        {
            return Err("模型名无效，或者待核对记录不属于此模型");
        }
        if !models.insert(model.to_ascii_lowercase()) {
            return Err("同一批次不能包含重复的模型");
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
        mut put: impl FnMut(&str, &ModelPrice) -> anyhow::Result<()>,
    ) -> Result<Vec<ListingRowResult>, &'static str> {
        validate_listing_changes(changes)?;
        let mut prices = self.prices.write();
        if !self
            .price_catalog_loaded
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Err("定价目录未成功加载，本批未写入");
        }
        let mut storage_failed = false;
        let mut results = Vec::with_capacity(changes.len());
        for change in changes {
            let mut row = ListingRowResult {
                model: change.model.trim().to_owned(),
                status: ListingStatus::NotAttempted,
                applied: None,
            };
            if !storage_failed {
                row.status = match Self::find_unique_price(&prices, &change.model) {
                    Err(_) => ListingStatus::Ambiguous,
                    Ok(None) => ListingStatus::Missing,
                    Ok(Some((_, current))) if *current != change.expected => ListingStatus::Stale,
                    Ok(Some((_, current))) if current.listed == change.listed => {
                        ListingStatus::Unchanged
                    }
                    Ok(Some((_, current))) if change.listed && !safe_to_list(current) => {
                        ListingStatus::InvalidExistingPrice
                    }
                    Ok(Some((key, current))) => {
                        let key = key.to_owned();
                        let before = current.clone();
                        row.model.clone_from(&current.model_name);
                        let mut after = before.clone();
                        after.listed = change.listed;
                        after.updated_at = chrono::Utc::now().timestamp();
                        match put(&key, &after) {
                            Ok(()) => {
                                prices.insert(key, after.clone());
                                row.applied = Some((before, after));
                                ListingStatus::Applied
                            }
                            Err(error) => {
                                tracing::error!(%error, "Unable to verify durable listing write");
                                // Do not permit new price writes from a potentially stale
                                // snapshot until an operator can reload/verify the catalog.
                                self.price_catalog_loaded
                                    .store(false, std::sync::atomic::Ordering::Relaxed);
                                storage_failed = true;
                                ListingStatus::StorageUnknown
                            }
                        }
                    }
                };
            }
            results.push(row);
        }
        Ok(results)
    }
}

fn safe_to_list(price: &ModelPrice) -> bool {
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
}
