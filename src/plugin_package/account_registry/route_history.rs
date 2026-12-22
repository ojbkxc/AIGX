//! Bounded, immutable, revision-addressed *configuration* snapshots. These
//! keys are never consulted from relay/dispatch or added to the live Book.
use super::*;

pub(super) const LIMIT: u64 = 8;

pub(super) fn key(instance: &str, id: &str, revision: u64) -> String {
    format!("plugin_route_channel_history:v1:{instance}:{id}:{revision}")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RollbackInput {
    expected_revision: u64,
    expected_route_version: u64,
    target_revision: u64,
    expected_impact_token: Option<String>,
}

impl Registry<'_> {
    fn archived_channel(
        &self,
        book: &Book,
        id: &str,
        revision: u64,
    ) -> anyhow::Result<Option<RouteChannel>> {
        let archived = self
            .store
            .get::<RouteChannel>(&key(&book.instance_id, id, revision))?;
        if let Some(row) = &archived {
            anyhow::ensure!(
                row.channel_id == id
                    && row.revision == revision
                    && valid_route_name(&row.name)
                    && valid_route_accounts(&row.accounts),
                Refusal::Corrupt
            );
        }
        Ok(archived)
    }

    pub(crate) fn route_history(&self, id: &str) -> anyhow::Result<serde_json::Value> {
        anyhow::ensure!(valid_route_channel_id(id), Refusal::Input);
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let current = book.routes.channels.get(id).ok_or(Refusal::NotFound)?;
        let first = current.revision.saturating_sub(LIMIT).max(1);
        let mut revisions = Vec::new();
        for revision in (first..current.revision).rev() {
            if let Some(row) = self.archived_channel(&book, id, revision)? {
                revisions.push(json!({
                    "revision": row.revision, "name": row.name, "mode": row.mode,
                    "accounts": row.accounts,
                }));
            }
        }
        // A concurrent rotation can evict one of the rows between reads.
        // Fence the page rather than report an incomplete list as current.
        let latest = self.store.get::<Book>(KEY)?.ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            latest.instance_id == book.instance_id
                && latest.routes.version == book.routes.version
                && latest.routes.channels.get(id).map(|row| row.revision) == Some(current.revision),
            Refusal::Conflict
        );
        Ok(json!({
            "channel_id": id, "current_revision": current.revision,
            "route_version": book.routes.version, "retention": LIMIT,
            "revisions": revisions,
        }))
    }

    fn restore_draft(
        &self,
        book: &Book,
        id: &str,
        input: &RollbackInput,
    ) -> anyhow::Result<(RouteChannelInput, Vec<serde_json::Value>)> {
        anyhow::ensure!(valid_route_channel_id(id), Refusal::Input);
        let current = book.routes.channels.get(id).ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            current.revision == input.expected_revision
                && book.routes.version == input.expected_route_version,
            Refusal::Conflict
        );
        anyhow::ensure!(
            input.target_revision > 0
                && input.target_revision < current.revision
                && current.revision - input.target_revision <= LIMIT,
            Refusal::NotFound
        );
        let old = self
            .archived_channel(book, id, input.target_revision)?
            .ok_or(Refusal::NotFound)?;
        let mut draft = RouteChannelInput {
            use_account_order: Some(old.use_account_order),
            expected_revision: current.revision,
            expected_route_version: Some(book.routes.version),
            expected_impact_token: input.expected_impact_token.clone(),
            name: old.name,
            mode: old.mode,
            accounts: old.accounts,
        };
        let mut excluded = Vec::new();
        // Only currently authorized accounts can be restored as available.
        // A disabled member may be visible in history but never revives a grant.
        for member in &mut draft.accounts {
            if !member.available {
                continue;
            }
            let account = book
                .accounts
                .iter()
                .find(|row| row.id == member.account_id)
                .ok_or(Refusal::Conflict)?;
            let reason = if account.status != Status::PreEnrolled {
                Some("account_revoked")
            } else if book.publication_live(&account.id).is_none() {
                Some("no_current_publication")
            } else if !book.catalogs.get(&account.id).is_some_and(|catalog| {
                validation_matches(book, account, catalog)
                    && !(catalog.origin == CatalogOrigin::PluginSync
                        && catalog.sync_state == CatalogSyncState::Stale)
            }) {
                Some("catalog_or_validation_stale")
            } else {
                // A transient runner outage is not a reason to silently save
                // a permanently disabled, otherwise healthy member.
                anyhow::ensure!(self.runtime_ready, Refusal::Conflict);
                None
            };
            if let Some(reason) = reason {
                member.available = false;
                excluded.push(json!({"account_id": member.account_id, "reason": reason}));
            }
        }
        Ok((draft, excluded))
    }

    pub(crate) fn preview_rollback(
        &self,
        id: String,
        input: RollbackInput,
    ) -> anyhow::Result<serde_json::Value> {
        anyhow::ensure!(input.expected_impact_token.is_none(), Refusal::Input);
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let (draft, excluded) = self.restore_draft(&book, &id, &input)?;
        let mut impact = self.impact_at(&book, id, draft, Some(input.target_revision))?;
        impact["kind"] = json!("rollback_impact");
        impact["restored_from_revision"] = json!(input.target_revision);
        impact["forced_unavailable"] = json!(excluded);
        Ok(impact)
    }

    pub(crate) fn rollback_channel(
        &self,
        id: String,
        input: RollbackInput,
        actor: String,
    ) -> anyhow::Result<RouteNetworkView> {
        anyhow::ensure!(input.expected_impact_token.is_some(), Refusal::Input);
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let (draft, _) = self.restore_draft(&book, &id, &input)?;
        // apply_channel recomputes the token on the latest book *inside* the
        // write transaction. Between-read changes cannot slip into the commit.
        self.apply_channel(id, draft, actor, Some(input.target_revision))
    }
}
