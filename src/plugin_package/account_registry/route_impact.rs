//! Admin-only counterfactuals. Never called by the gateway dispatch path.
use super::*;
use sha2::{Digest, Sha256};

impl Book {
    pub(super) fn proposed_route_channel(
        &self,
        id: &str,
        input: &RouteChannelInput,
    ) -> anyhow::Result<RouteChannel> {
        anyhow::ensure!(
            valid_route_channel_id(id)
                && valid_route_name(&input.name)
                && valid_route_accounts(&input.accounts),
            Refusal::Input
        );
        let existing = self.routes.channels.get(id);
        let current = existing.map_or(0, |channel| channel.revision);
        anyhow::ensure!(
            current == input.expected_revision
                && input
                    .expected_route_version
                    .is_none_or(|version| version == self.routes.version),
            Refusal::Conflict
        );
        anyhow::ensure!(
            existing.is_some() || self.routes.channels.len() < MAX_ROUTE_CHANNELS,
            Refusal::Capacity
        );
        for member in &input.accounts {
            anyhow::ensure!(
                self.accounts.iter().any(|row| row.id == member.account_id),
                Refusal::Input
            );
        }
        Ok(RouteChannel {
            use_account_order: input
                .use_account_order
                .unwrap_or_else(|| existing.is_some_and(|old| old.use_account_order)),
            channel_id: id.into(),
            name: input.name.clone(),
            mode: input.mode,
            accounts: input.accounts.clone(),
            revision: current.checked_add(1).ok_or(Refusal::Exhausted)?,
        })
    }

    // This is an optimistic concurrency precondition, NOT an authorization.
    // A catalog, validation or account may change without increasing routes.version.
    pub(super) fn review_token(
        &self,
        proposed: &RouteChannel,
        ready: bool,
        rollback_from: Option<u64>,
    ) -> anyhow::Result<String> {
        // Keep ordinary draft tokens unchanged. A restore binds both its
        // purpose and selected history revision inside the snapshot digest.
        let bytes = match rollback_from {
            Some(revision) => {
                serde_json::to_vec(&("channel-rollback-v1", self, proposed, ready, revision))?
            }
            None => serde_json::to_vec(&("route-impact-v1", self, proposed, ready))?,
        };
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
}

// Customer alias lookups are case-insensitive; another spelling of the same
// alias must count when deciding whether the last plugin route would be lost.
fn by_alias(
    book: &Book,
    network: RouteNetworkView,
) -> BTreeMap<String, Vec<RouteNetworkCandidateView>> {
    let mut entries: BTreeMap<String, Vec<_>> = BTreeMap::new();
    for model in network.models {
        entries
            .entry(model.public_model.to_ascii_lowercase())
            .or_default()
            .extend(model.candidates);
    }
    for candidates in entries.values_mut() {
        order_network(book, candidates);
    }
    entries
}

impl Registry<'_> {
    pub(crate) fn preview_channel(
        &self,
        id: String,
        input: RouteChannelInput,
    ) -> anyhow::Result<serde_json::Value> {
        anyhow::ensure!(
            input.expected_route_version.is_some() && input.expected_impact_token.is_none(),
            Refusal::Input
        );
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        self.impact_at(&book, id, input, None)
    }

    pub(super) fn impact_at(
        &self,
        book: &Book,
        id: String,
        input: RouteChannelInput,
        rollback_from: Option<u64>,
    ) -> anyhow::Result<serde_json::Value> {
        let proposed = book.proposed_route_channel(&id, &input)?;
        let use_account_order = proposed.use_account_order;
        let token = book.review_token(&proposed, self.runtime_ready, rollback_from)?;
        let mut before = by_alias(book, route_network_from_book(book, self.runtime_ready));
        let mut draft = book.clone();
        draft.routes.channels.insert(id.clone(), proposed);
        // Keep the snapshot's actual global version. There is no newly saved version.
        let mut changes = Vec::new();
        for (alias, after) in by_alias(&draft, route_network_from_book(&draft, self.runtime_ready))
        {
            let prior = before.remove(&alias).unwrap_or_default();
            if prior == after {
                continue;
            }
            let before_eligible = prior.iter().filter(|row| row.eligible).count();
            let after_eligible = after.iter().filter(|row| row.eligible).count();
            changes.push(json!({
                "public_model": after[0].public_model,
                "before_eligible_count": before_eligible,
                "after_eligible_count": after_eligible,
                "lost_last_eligible_plugin_route": before_eligible > 0 && after_eligible == 0,
                "before_candidates": prior,
                "candidates": after,
            }));
        }
        Ok(json!({
            "kind": "draft_impact",
            "scope": "plugin_routes_only",
            "use_account_order": use_account_order,
            "channel_id": id,
            "base_channel_revision": input.expected_revision,
            "base_route_version": book.routes.version,
            "impact_token": token,
            "changed_models": changes,
        }))
    }
}
