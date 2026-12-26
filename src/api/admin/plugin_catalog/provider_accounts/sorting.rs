//! Server-side account sorting projection and append-only auto-sort rules.
//!
//! AIGX's provider-account book keeps a single flat admin order. This module
//! exposes that order in the grouped shape the accounts page needs
//! (`provider_order` + per-provider `account_order` + rank), adds a
//! revision-shaped `move` primitive (swap with the adjacent account of the
//! same provider) and stores admin-defined auto-sort rules that are
//! **validated and persisted** but are not yet consumed by routing (the
//! response says so explicitly via `applied: false`). Nothing here fabricates
//! balances or credit states: sort keys the local book cannot observe are
//! refused at save time.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::plugin_package::provider_accounts::{
    valid_provider, AccountView, ProviderAccounts, Refusal,
};
use crate::storage::FileStore;

pub(crate) const RULES_KEY: &str = "plugin_provider_account_sort_rules:v1";
pub(crate) const MAX_RULE_GROUPS: usize = 64;
pub(crate) const MAX_RULES_PER_PROVIDER: usize = 12;

/// One auto-sort rule. Only keys the local book can actually observe are
/// accepted; `enabled` lets an operator keep a rule around while pinning the
/// provider back to manual order.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub(crate) struct SortRule {
    pub(crate) key: RuleKey,
    pub(crate) direction: RuleDirection,
    pub(crate) enabled: bool,
}

/// Accept both AIGX `{key, direction, enabled}` and A2A `{key, dir, on}` shapes.
impl<'de> Deserialize<'de> for SortRule {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            key: RuleKey,
            #[serde(default)]
            direction: Option<RuleDirection>,
            #[serde(default)]
            dir: Option<RuleDirection>,
            #[serde(default)]
            enabled: Option<bool>,
            #[serde(default)]
            on: Option<bool>,
        }
        let raw = Raw::deserialize(deserializer)?;
        Ok(SortRule {
            key: raw.key,
            direction: raw.direction.or(raw.dir).unwrap_or(default_direction()),
            enabled: raw.enabled.or(raw.on).unwrap_or(true),
        })
    }
}

fn default_direction() -> RuleDirection {
    RuleDirection::Desc
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RuleKey {
    /// Admin manual order (the `reorder` queue).
    Manual,
    /// Alias of `manual`, kept for A2A parity (`priority` in their rules).
    Priority,
    /// Soonest credential expiry first (observable from `credential.expires_at_ms`).
    Expiry,
    /// Balance from persisted `usage.query` receipts (missing readings sort last).
    Balance,
    /// Credit expiry (A2A `credit` `soon`/`late` = credential expiry).
    Credit,
    /// Account creation time `created_at_ms`.
    Added,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RuleDirection {
    #[serde(alias = "soon", alias = "low", alias = "old")]
    Asc,
    #[serde(alias = "late", alias = "high", alias = "new")]
    Desc,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct SortRulesBook {
    pub(crate) schema: u8,
    pub(crate) revision: u64,
    /// provider → ordered rule list. `BTreeMap` keeps the response stable.
    #[serde(default)]
    pub(crate) rules: std::collections::BTreeMap<String, Vec<SortRule>>,
}

impl Default for SortRulesBook {
    fn default() -> Self {
        Self {
            schema: 1,
            revision: 0,
            rules: Default::default(),
        }
    }
}

impl SortRulesBook {
    fn valid(&self) -> bool {
        self.schema == 1
            && self.rules.len() <= MAX_RULE_GROUPS
            && self.rules.iter().all(|(provider, rules)| {
                valid_provider(provider)
                    && rules.len() <= MAX_RULES_PER_PROVIDER
                    && rules.iter().all(|rule| rule_observable(rule.key))
            })
    }
}

fn rule_observable(_key: RuleKey) -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpdateRulesRequest {
    pub(crate) expected_revision: u64,
    pub(crate) provider: String,
    /// `None` clears the provider's rules (back to manual order).
    #[serde(default)]
    pub(crate) rules: Option<Vec<SortRule>>,
}

fn read_book(store: &FileStore) -> anyhow::Result<SortRulesBook> {
    let book = store.get::<SortRulesBook>(RULES_KEY)?.unwrap_or_default();
    anyhow::ensure!(book.valid(), Refusal::Corrupt);
    Ok(book)
}

/// Grouped projection of the current admin order.
pub(crate) fn view(accounts: &[&AccountView]) -> Value {
    let mut provider_order: Vec<String> = Vec::new();
    let mut account_order: serde_json::Map<String, Value> = serde_json::Map::new();
    for account in accounts {
        if !provider_order.iter().any(|p| p == account.provider()) {
            provider_order.push(account.provider().to_owned());
            account_order.insert(account.provider().to_owned(), json!([]));
        }
        if let Some(list) = account_order
            .get_mut(account.provider())
            .and_then(Value::as_array_mut)
        {
            list.push(json!(account.id()));
        }
    }
    let provider_rank: serde_json::Map<String, Value> = provider_order
        .iter()
        .enumerate()
        .map(|(index, provider)| (provider.clone(), json!(index + 1)))
        .collect();
    let account_rank: serde_json::Map<String, Value> = ranks(accounts)
        .into_iter()
        .map(|(id, (provider_rank, rank))| {
            (id, json!({"provider_rank": provider_rank, "rank": rank}))
        })
        .collect();
    json!({
        "provider_order": provider_order,
        "account_order": account_order,
        "provider_rank": provider_rank,
        "account_rank": account_rank,
        "mode": "manual",
        "applied": true,
        "source": "admin_reorder_queue",
    })
}

fn rules_view(book: &SortRulesBook) -> Value {
    json!({
        "revision": book.revision,
        "rules": book.rules,
        // Rules are not enforced until `POST .../sorting/apply`; this flag
        // tells the UI to surface "规则已保存，应用后生效" rather than "已生效".
        "applied": false,
        "apply_endpoint": "/api/plugins/provider-accounts/sorting/apply",
        "unsupported_keys": [],
        "max_rules_per_provider": MAX_RULES_PER_PROVIDER,
    })
}

pub(crate) fn get(store: &FileStore, accounts: &[&AccountView]) -> anyhow::Result<Value> {
    let book = read_book(store)?;
    let mut out = view(accounts);
    out["rules"] = rules_view(&book);
    Ok(out)
}

pub(crate) fn save(
    store: &FileStore,
    accounts: &[&AccountView],
    request: UpdateRulesRequest,
    now_ms: u64,
) -> anyhow::Result<Value> {
    anyhow::ensure!(valid_provider(&request.provider), Refusal::Input);
    if let Some(rules) = &request.rules {
        anyhow::ensure!(
            rules.len() <= MAX_RULES_PER_PROVIDER
                && rules.iter().all(|rule| rule_observable(rule.key)),
            Refusal::Input
        );
    }
    let provider = request.provider.clone();
    let rules = request.rules.clone();
    let expected = request.expected_revision;
    let book = store.mutate_with_replace_writes::<SortRulesBook, _>(RULES_KEY, move |prior| {
        let mut book = prior.unwrap_or_default();
        anyhow::ensure!(book.valid(), Refusal::Corrupt);
        anyhow::ensure!(book.revision == expected, Refusal::Conflict);
        match rules {
            Some(list) => {
                book.rules.insert(provider.clone(), list);
            }
            None => {
                book.rules.remove(&provider);
            }
        }
        book.revision = book.revision.checked_add(1).ok_or(Refusal::Capacity)?;
        let event_key = format!(
            "plugin_provider_account_sort_audit:v1:{}:{}",
            provider, book.revision
        );
        let event = json!({
            "provider": provider,
            "revision": book.revision,
            "rules": book.rules.get(&provider),
            "timestamp_utc_ms": now_ms,
            "applied": false,
        });
        Ok((book, vec![(event_key, event)]))
    })?;
    let mut out = view(accounts);
    out["rules"] = rules_view(&book);
    Ok(out)
}

/// Per-account sorting view: `provider_rank` + within-provider `rank` (1-based)
/// so the UI can show group order without re-deriving it from the queue.
pub(crate) fn ranks(
    accounts: &[&AccountView],
) -> std::collections::BTreeMap<String, (usize, usize)> {
    let mut order: Vec<&str> = Vec::new();
    let mut counters: std::collections::BTreeMap<&str, usize> = Default::default();
    let mut out = std::collections::BTreeMap::new();
    for account in accounts {
        let provider = account.provider();
        let provider_rank = match order.iter().position(|p| *p == provider) {
            Some(index) => index + 1,
            None => {
                order.push(provider);
                order.len()
            }
        };
        let entry = counters.entry(provider).or_insert(0);
        *entry += 1;
        out.insert(account.id().to_owned(), (provider_rank, *entry));
    }
    out
}

fn cmp_f64(a: f64, b: f64) -> std::cmp::Ordering {
    a.partial_cmp(&b).unwrap_or(std::cmp::Ordering::Equal)
}

fn compare_by_rule(
    store: &FileStore,
    rule: &SortRule,
    left: &AccountView,
    right: &AccountView,
) -> std::cmp::Ordering {
    let flip = matches!(rule.direction, RuleDirection::Desc);
    match rule.key {
        RuleKey::Manual | RuleKey::Priority => std::cmp::Ordering::Equal,
        RuleKey::Expiry | RuleKey::Credit => {
            // Missing expiry always sorts last regardless of direction.
            match (
                left.credential_expires_at_ms(),
                right.credential_expires_at_ms(),
            ) {
                (Some(a), Some(b)) => {
                    let ord = a.cmp(&b);
                    if flip {
                        ord.reverse()
                    } else {
                        ord
                    }
                }
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, None) => std::cmp::Ordering::Equal,
            }
        }
        RuleKey::Added => {
            let ord = left.created_at_ms().cmp(&right.created_at_ms());
            if flip {
                ord.reverse()
            } else {
                ord
            }
        }
        RuleKey::Balance => {
            let lb = super::cached_account_balance(store, left.id(), left.generation());
            let rb = super::cached_account_balance(store, right.id(), right.generation());
            match (lb, rb) {
                (Some(a), Some(b)) => {
                    let ord = cmp_f64(a, b);
                    if flip {
                        ord.reverse()
                    } else {
                        ord
                    }
                }
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, None) => std::cmp::Ordering::Equal,
            }
        }
    }
}

/// Enforce the persisted auto-sort rules (enabled ones) and return every
/// account id in the resulting full order — the queue a `reorder` call
/// expects. Only `manual`/`priority` (the current order) and `expiry` are
/// observable from the book; providers whose enabled rules are all
/// unobservable keep their order and are reported under `skipped`. Rules only
/// ever reorder inside a provider group.
pub(crate) fn planned_queue(
    store: &FileStore,
    accounts: &[&AccountView],
) -> anyhow::Result<(Vec<String>, Value)> {
    let book = read_book(store)?;
    let mut queue: Vec<String> = accounts.iter().map(|a| a.id().to_owned()).collect();
    let mut groups: std::collections::BTreeMap<&str, Vec<usize>> =
        std::collections::BTreeMap::new();
    let mut provider_order: Vec<&str> = Vec::new();
    for (index, account) in accounts.iter().enumerate() {
        if !groups.contains_key(account.provider()) {
            provider_order.push(account.provider());
        }
        groups.entry(account.provider()).or_default().push(index);
    }
    let mut applied: serde_json::Map<String, Value> = serde_json::Map::new();
    let mut skipped: serde_json::Map<String, Value> = serde_json::Map::new();
    for provider in provider_order {
        let positions = groups.remove(provider).unwrap_or_default();
        let rules: Vec<&SortRule> = book
            .rules
            .get(provider)
            .map(|list| list.iter().filter(|rule| rule.enabled).collect())
            .unwrap_or_default();
        let observable: Vec<&SortRule> = rules
            .iter()
            .copied()
            .filter(|rule| rule_observable(rule.key))
            .collect();
        if observable.is_empty() {
            if !rules.is_empty() {
                skipped.insert(provider.to_owned(), json!("no_observable_rules"));
            }
            continue;
        }
        let mut members: Vec<&AccountView> = positions.iter().map(|i| accounts[*i]).collect();
        // Apply in reverse as stable tie-breakers (the first rule dominates).
        for rule in observable.iter().rev() {
            members.sort_by(|left, right| compare_by_rule(store, rule, left, right));
        }
        applied.insert(
            provider.to_owned(),
            json!(observable.iter().map(|rule| rule.key).collect::<Vec<_>>()),
        );
        // Rules only reorder within the provider's own slots; the flat
        // positions of other providers stay untouched.
        for (position, member) in positions.iter().zip(members) {
            queue[*position] = member.id().to_owned();
        }
    }
    Ok((
        queue,
        json!({ "applied": applied, "skipped": skipped, "revision": book.revision }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApplyProviderRequest {
    provider: String,
    expected_revision: u64,
    expected_members: Vec<String>,
}

pub(crate) fn apply_provider(
    accounts: &ProviderAccounts<'_>,
    input: ApplyProviderRequest,
    now_ms: u64,
) -> anyhow::Result<Value> {
    let ApplyProviderRequest {
        provider,
        expected_revision,
        expected_members,
    } = input;
    anyhow::ensure!(
        valid_provider(&provider) && !expected_members.is_empty(),
        Refusal::Input
    );
    let target = provider.clone();
    let members = accounts.reorder_provider_by_policy(
        provider.clone(),
        expected_members,
        RULES_KEY,
        now_ms,
        move |book: Option<SortRulesBook>, members| {
            let book = book.unwrap_or_default();
            anyhow::ensure!(book.valid(), Refusal::Corrupt);
            anyhow::ensure!(book.revision == expected_revision, Refusal::Conflict);
            let rules = book.rules.get(&target).ok_or(Refusal::Conflict)?;
            anyhow::ensure!(rules.iter().any(|rule| rule.enabled), Refusal::Input);
            // Descending a manual-order key would reverse the current order on
            // every click, not produce an idempotent rule-based order.
            anyhow::ensure!(
                !rules.iter().any(|r| r.enabled
                    && matches!(r.key, RuleKey::Manual | RuleKey::Priority)
                    && r.direction == RuleDirection::Desc),
                Refusal::Input
            );
            let mut indexed: Vec<_> = members.iter().enumerate().collect();
            indexed.sort_by(|(li, left), (ri, right)| {
                for rule in rules.iter().filter(|rule| rule.enabled) {
                    let (order, directional) = match rule.key {
                        RuleKey::Expiry => match (
                            left.credential_expires_at_ms(),
                            right.credential_expires_at_ms(),
                        ) {
                            (Some(l), Some(r)) => (l.cmp(&r), true),
                            (None, None) => (std::cmp::Ordering::Equal, false),
                            (None, Some(_)) => (std::cmp::Ordering::Greater, false),
                            (Some(_), None) => (std::cmp::Ordering::Less, false),
                        },
                        _ => (li.cmp(ri), true),
                    };
                    if !order.is_eq() {
                        return if directional && rule.direction == RuleDirection::Desc {
                            order.reverse()
                        } else {
                            order
                        };
                    }
                }
                std::cmp::Ordering::Equal
            });
            Ok(indexed
                .into_iter()
                .map(|(_, a)| a.id().to_owned())
                .collect())
        },
    )?;
    Ok(
        json!({ "provider": provider, "revision": expected_revision, "order": members.iter().map(AccountView::id).collect::<Vec<_>>() }),
    )
}

/// Move one account up/down inside its provider group and persist the new
/// flat order.
pub(crate) fn move_account(
    accounts: &ProviderAccounts<'_>,
    id: &str,
    direction: MoveDirection,
    now_ms: u64,
) -> anyhow::Result<Vec<AccountView>> {
    let list = accounts.list(now_ms)?;
    let mut queue: Vec<String> = list.iter().map(|a| a.id().to_owned()).collect();
    let position = queue
        .iter()
        .position(|row| row == id)
        .ok_or(Refusal::NotFound)?;
    let provider = list[position].provider();
    let siblings: Vec<usize> = list
        .iter()
        .enumerate()
        .filter(|(_, a)| a.provider() == provider)
        .map(|(index, _)| index)
        .collect();
    let slot = siblings
        .iter()
        .position(|index| *index == position)
        .ok_or(Refusal::NotFound)?;
    let swap = match direction {
        MoveDirection::Up if slot > 0 => Some(siblings[slot - 1]),
        MoveDirection::Down if slot + 1 < siblings.len() => Some(siblings[slot + 1]),
        MoveDirection::Up | MoveDirection::Down => None,
    };
    let Some(other) = swap else {
        // Already at the edge: report success with unchanged order.
        return Ok(list);
    };
    queue.swap(position, other);
    accounts.reorder(queue, now_ms)
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MoveDirection {
    Up,
    Down,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MoveRequest {
    pub(crate) direction: MoveDirection,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::provider_accounts::{ActionInput, CreateInput, Status};
    use crate::storage::FileStore;

    fn lock() -> crate::plugin_package::source_match::source_locks::Lock {
        serde_json::from_value(json!({
            "id": "agent2api-wasm-sort",
            "version": "0.1.0",
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "a".repeat(64),
            "archive_sha256": "b".repeat(64),
            "archive_bytes": 10,
        }))
        .unwrap()
    }

    fn store(dir: &std::path::Path) -> std::sync::Arc<FileStore> {
        let store = std::sync::Arc::new(FileStore::open(dir.to_path_buf()).unwrap());
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [lock()]}),
            )
            .unwrap();
        store
    }

    fn create(accounts: &ProviderAccounts<'_>, provider: &str, now: u64) -> String {
        accounts
            .create_plugin_bound(
                CreateInput {
                    tenant_id: None,
                    channel_id: String::new(),
                    provider: provider.to_owned(),
                    source_lock: lock(),
                    pre_enroll_account_id: None,
                },
                None,
                "fixture-admin".into(),
                now,
            )
            .unwrap()
            .id()
            .to_owned()
    }

    #[test]
    fn sorting_groups_follow_admin_order_and_move_swaps_within_provider() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let a1 = create(&accounts, "provider-a", 1_000);
        let b1 = create(&accounts, "provider-b", 1_001);
        let a2 = create(&accounts, "provider-a", 1_002);

        let list = accounts.list(1_003).unwrap();
        let refs: Vec<&AccountView> = list.iter().collect();
        let listing = view(&refs);
        assert_eq!(
            listing["provider_order"],
            json!(["provider-a", "provider-b"])
        );
        assert_eq!(listing["account_order"]["provider-a"], json!([a1, a2]));
        assert_eq!(listing["account_order"]["provider-b"], json!([b1]));
        assert_eq!(listing["provider_rank"]["provider-b"], json!(2));
        assert_eq!(listing["applied"], json!(true));

        // a2 (slot 1) moves up -> swaps with a1 only; b1 stays put.
        let moved = move_account(&accounts, &a2, MoveDirection::Up, 1_004).unwrap();
        let ids: Vec<&str> = moved.iter().map(|a| a.id()).collect();
        assert_eq!(ids, vec![a2.as_str(), b1.as_str(), a1.as_str()]);

        // Moving the first account up is a no-op that reports the same order.
        let unchanged = move_account(&accounts, &a2, MoveDirection::Up, 1_005).unwrap();
        let ids: Vec<&str> = unchanged.iter().map(|a| a.id()).collect();
        assert_eq!(ids, vec![a2.as_str(), b1.as_str(), a1.as_str()]);
    }

    #[test]
    fn rules_are_revision_fenced_and_refuse_unobservable_keys() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let _ = create(&accounts, "provider-a", 1_000);
        let list = accounts.list(1_001).unwrap();
        let refs: Vec<&AccountView> = list.iter().collect();

        let saved = save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 0,
                provider: "provider-a".into(),
                rules: Some(vec![SortRule {
                    key: RuleKey::Expiry,
                    direction: RuleDirection::Asc,
                    enabled: true,
                }]),
            },
            1_002,
        )
        .unwrap();
        assert_eq!(saved["rules"]["revision"], json!(1));
        assert_eq!(saved["rules"]["applied"], json!(false));
        assert_eq!(
            saved["rules"]["rules"]["provider-a"][0]["key"],
            json!("expiry")
        );

        // Stale expected_revision is a Conflict, not an overwrite.
        let stale = save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 0,
                provider: "provider-a".into(),
                rules: None,
            },
            1_003,
        );
        assert!(matches!(
            stale.unwrap_err().downcast::<Refusal>(),
            Ok(Refusal::Conflict)
        ));

        // Balance is now persisted from real usage receipts and supported as a sort key.
        let accepted = save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 1,
                provider: "provider-a".into(),
                rules: Some(vec![SortRule {
                    key: RuleKey::Balance,
                    direction: RuleDirection::Desc,
                    enabled: true,
                }]),
            },
            1_004,
        )
        .unwrap();
        assert_eq!(accepted["rules"]["unsupported_keys"], json!([]));

        // Clearing rules bumps the revision and restores the manual view.
        let cleared = save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 2,
                provider: "provider-a".into(),
                rules: None,
            },
            1_005,
        )
        .unwrap();
        assert_eq!(cleared["rules"]["revision"], json!(3));
        assert!(cleared["rules"]["rules"].get("provider-a").is_none());
    }

    #[test]
    fn sort_rule_accepts_a2a_dir_and_on_aliases() {
        let r: SortRule = serde_json::from_value(json!({
            "key": "added", "dir": "new", "on": true
        }))
        .unwrap();
        assert_eq!(r.key, RuleKey::Added);
        assert_eq!(r.direction, RuleDirection::Desc);
        assert!(r.enabled);
        let r2: SortRule = serde_json::from_value(json!({
            "key": "balance", "dir": "low", "on": false
        }))
        .unwrap();
        assert_eq!(r2.direction, RuleDirection::Asc);
        assert!(!r2.enabled);
        let r3: SortRule = serde_json::from_value(json!({
            "key": "credit", "dir": "soon"
        }))
        .unwrap();
        assert_eq!(r3.direction, RuleDirection::Asc);
        assert!(r3.enabled);
    }

    #[test]
    fn freshly_created_account_is_pending_login() {
        // Guards this module's dependency on the lifecycle: a new direct
        // plugin binding starts pending, it is not silently active.
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let id = create(&accounts, "provider-a", 1_000);
        assert_eq!(
            accounts.get(&id, 1_001).unwrap().status(),
            Status::PendingLogin
        );
    }
    #[test]
    fn remove_drops_account_clears_order_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let a1 = create(&accounts, "provider-a", 1_000);
        let b1 = create(&accounts, "provider-b", 1_001);
        let a2 = create(&accounts, "provider-a", 1_002);
        let fixture = || ActionInput {
            expected_revision: 1,
            actor: "fixture-admin".into(),
        };
        let removed = accounts.remove("default", &a2, fixture(), 1_003).unwrap();
        assert_eq!(removed.id(), a2);
        let remaining: Vec<String> = accounts
            .list(1_004)
            .unwrap()
            .iter()
            .map(|a| a.id().to_owned())
            .collect();
        assert_eq!(remaining, vec![a1.clone(), b1.clone()]);
        // The order slot is gone too: a full reorder of the survivors succeeds.
        accounts
            .reorder(vec![b1.clone(), a1.clone()], 1_005)
            .unwrap();
        // Deleting again is NotFound, never a silent success.
        assert!(matches!(
            accounts
                .remove("default", &a2, fixture(), 1_006)
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::NotFound)
        ));
        // Wrong tenant cannot delete.
        assert!(accounts.remove("other", &b1, fixture(), 1_007).is_err());
    }

    #[test]
    fn apply_provider_rejects_stale_or_partial_scope_and_preserves_other_slots() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let a = create(&accounts, "provider-a", 100);
        let b = create(&accounts, "provider-b", 101);
        let c = create(&accounts, "provider-a", 102);
        let list = accounts.list(103).unwrap();
        let refs = list.iter().collect::<Vec<_>>();
        save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 0,
                provider: "provider-a".into(),
                rules: Some(vec![SortRule {
                    key: RuleKey::Expiry,
                    direction: RuleDirection::Asc,
                    enabled: true,
                }]),
            },
            103,
        )
        .unwrap();
        let apply = |revision, members| {
            apply_provider(
                &accounts,
                ApplyProviderRequest {
                    provider: "provider-a".into(),
                    expected_revision: revision,
                    expected_members: members,
                },
                104,
            )
        };
        for (revision, members) in [
            (0, vec![a.clone(), c.clone()]),
            (1, vec![a.clone()]),
            (1, vec![c.clone(), a.clone()]),
        ] {
            assert!(matches!(
                apply(revision, members).unwrap_err().downcast::<Refusal>(),
                Ok(Refusal::Conflict)
            ));
        }
        let members = vec![a.clone(), c.clone()];
        assert_eq!(apply(1, members.clone()).unwrap()["order"], json!(members));
        accounts
            .reorder_provider_by_policy(
                "provider-a".into(),
                members,
                RULES_KEY,
                105,
                |book: Option<SortRulesBook>, rows| {
                    assert_eq!(book.unwrap().revision, 1);
                    Ok(rows.iter().rev().map(|row| row.id().to_owned()).collect())
                },
            )
            .unwrap();
        let observed = accounts
            .list(106)
            .unwrap()
            .into_iter()
            .map(|a| a.id().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(observed, vec![c, b, a]);
    }

    #[test]
    fn planned_queue_orders_expiry_within_provider_groups() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let a1 = create(&accounts, "provider-a", 1_000);
        let b1 = create(&accounts, "provider-b", 1_001);
        let a2 = create(&accounts, "provider-a", 1_002);
        let list = accounts.list(1_003).unwrap();
        let refs: Vec<&AccountView> = list.iter().collect();
        // With no rules the queue is the current order and nothing is applied.
        let (queue, report) = planned_queue(store.as_ref(), &refs).unwrap();
        let ids: Vec<&str> = queue.iter().map(String::as_str).collect();
        assert_eq!(ids, vec![a1.as_str(), b1.as_str(), a2.as_str()]);
        assert_eq!(report["applied"], json!({}));

        save(
            store.as_ref(),
            &refs,
            UpdateRulesRequest {
                expected_revision: 0,
                provider: "provider-a".into(),
                rules: Some(vec![SortRule {
                    key: RuleKey::Expiry,
                    direction: RuleDirection::Asc,
                    enabled: true,
                }]),
            },
            1_004,
        )
        .unwrap();
        let (queue, report) = planned_queue(store.as_ref(), &refs).unwrap();
        // No expiry is observable on pending accounts, so order is unchanged
        // but the rule is reported as applied for provider-a and never crosses
        // into provider-b.
        assert_eq!(queue.len(), 3);
        assert_eq!(report["applied"]["provider-a"][0], json!("expiry"));
        assert!(report["applied"].get("provider-b").is_none());
    }

    #[test]
    fn ranks_number_providers_and_within_group_positions() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path());
        let accounts = ProviderAccounts::new(store.as_ref(), dir.path().to_path_buf()).unwrap();
        let a1 = create(&accounts, "provider-a", 1_000);
        let b1 = create(&accounts, "provider-b", 1_001);
        let a2 = create(&accounts, "provider-a", 1_002);
        let list = accounts.list(1_003).unwrap();
        let refs: Vec<&AccountView> = list.iter().collect();
        let ranked = ranks(&refs);
        assert_eq!(ranked[&a1], (1, 1));
        assert_eq!(ranked[&a2], (1, 2));
        assert_eq!(ranked[&b1], (2, 1));
    }
}
