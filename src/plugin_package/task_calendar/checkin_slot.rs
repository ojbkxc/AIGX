//! Shared PostgreSQL admission for an authorized check-in host.
use std::future::Future;

use sea_orm::sqlx::{self, PgPool, Postgres, Transaction};

const SCHEMA: &str = include_str!("checkin_slot.sql");

/// Snapshot produced by the host from the approved schedule and pinned account.
#[derive(Clone, Copy)]
pub(crate) struct Slot<'a> {
    pub(crate) tenant: &'a str,
    pub(crate) account: &'a str,
    pub(crate) task: &'a str,
    pub(crate) revision: i64,
    pub(crate) account_generation: i64,
    pub(crate) package_digest: &'a [u8; 32],
    pub(crate) due_utc_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpstreamResult {
    Confirmed,
    Rejected,
    Indeterminate,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Dispatch {
    Ineligible,
    AlreadyClaimed,
    Recorded(UpstreamResult),
    Indeterminate,
    StaleCompletion,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum DispatchError {
    #[error("check-in slot admission could not be established")]
    Admission(#[source] sqlx::Error),
    #[error("check-in slot returned an unrecognized admission status")]
    InvalidAdmission,
    #[error("check-in was dispatched but its completion could not be recorded")]
    CompletionPersistence(#[source] sqlx::Error),
}

/// Historical evidence for this exact approved version, not a new dispatch grant.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SlotStatus {
    NoStartRecorded,
    StartedUnconfirmed,
    Confirmed,
    Rejected,
}

/// Every backend passes the same shared database. A failed pool or transaction
/// propagates the error before dispatch. This type has no local storage path.
pub(crate) struct CheckinSlots(PgPool);

impl CheckinSlots {
    /// Install the slot contract in the host's explicitly configured authority.
    pub(crate) async fn initialize(pool: PgPool) -> Result<Self, sqlx::Error> {
        let mut tx = pool.begin().await?;
        // Serialize installation when several hosts start against a fresh database.
        sqlx::query("SELECT pg_advisory_xact_lock(2064209097785171847)")
            .execute(&mut *tx)
            .await?;
        sqlx::raw_sql(SCHEMA).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(Self(pool))
    }

    /// Publish or revoke a schedule using the host's trusted configuration path.
    /// `None` creates a missing schedule. For an existing schedule, pass the
    /// revision on which the change was authorized. `false` requires rechecking
    /// the current state and authorization before a new change is attempted.
    pub(crate) async fn set_schedule(
        &self,
        slot: Slot<'_>,
        enabled: bool,
        expected_revision: Option<i64>,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.durable_transaction().await?;
        let updated = sqlx::query_scalar(
            "SELECT aigx_plugin_checkin.set_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(slot.tenant)
        .bind(slot.account)
        .bind(slot.task)
        .bind(slot.revision)
        .bind(slot.account_generation)
        .bind(slot.package_digest.as_slice())
        .bind(slot.due_utc_ms)
        .bind(enabled)
        .bind(expected_revision)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(updated)
    }

    /// Read a spent slot without claiming it or exposing its private owner token.
    /// None means no matching evidence, not permission to retry. In particular a
    /// different generation may already have spent the same account/task/minute.
    pub(crate) async fn status(&self, slot: Slot<'_>) -> Result<Option<SlotStatus>, sqlx::Error> {
        let row: Option<(String, bool)> = sqlx::query_as(
            "SELECT outcome, started_at IS NOT NULL FROM aigx_plugin_checkin.slots
             WHERE tenant=$1 AND account=$2 AND task=$3 AND due=$4
               AND revision=$5 AND account_generation=$6 AND pin=$7",
        )
        .bind(slot.tenant)
        .bind(slot.account)
        .bind(slot.task)
        .bind(slot.due_utc_ms)
        .bind(slot.revision)
        .bind(slot.account_generation)
        .bind(slot.package_digest.as_slice())
        .fetch_optional(&self.0)
        .await?;
        match row.as_ref().map(|(s, started)| (s.as_str(), *started)) {
            None => Ok(None),
            Some(("indeterminate", false)) => Ok(Some(SlotStatus::NoStartRecorded)),
            Some(("indeterminate", true)) => Ok(Some(SlotStatus::StartedUnconfirmed)),
            Some(("confirmed", _)) => Ok(Some(SlotStatus::Confirmed)),
            Some(("rejected", _)) => Ok(Some(SlotStatus::Rejected)),
            _ => Err(sqlx::Error::Protocol(
                "invalid check-in slot outcome".into(),
            )),
        }
    }

    /// Both manual and scheduled triggers must call this boundary before any
    /// upstream side effect. The host supplies a single-attempt dispatcher.
    /// Revocation fences starts until their authorization commits; it cannot
    /// cancel a start that already committed.
    pub(crate) async fn dispatch<'a, F>(
        &self,
        slot: Slot<'a>,
        run_once: impl FnOnce(Slot<'a>) -> F,
    ) -> Result<Dispatch, DispatchError>
    where
        F: Future<Output = UpstreamResult>,
    {
        let owner = uuid::Uuid::new_v4().to_string();
        let admission = self
            .claim(slot, &owner)
            .await
            .map_err(DispatchError::Admission)?;
        match admission.as_str() {
            "ineligible" => return Ok(Dispatch::Ineligible),
            "already_claimed" => return Ok(Dispatch::AlreadyClaimed),
            "admitted" => {}
            _ => return Err(DispatchError::InvalidAdmission),
        }

        if !self
            .authorize_start(slot, &owner)
            .await
            .map_err(DispatchError::Admission)?
        {
            return Ok(Dispatch::Ineligible);
        }

        // Start authorization committed. Cancellation, loss of the worker, or
        // an ambiguous upstream outcome leaves the slot permanently spent.
        let outcome = run_once(slot).await;
        let recorded = match outcome {
            UpstreamResult::Confirmed => "confirmed",
            UpstreamResult::Rejected => "rejected",
            UpstreamResult::Indeterminate => return Ok(Dispatch::Indeterminate),
        };
        if self
            .complete(slot, &owner, recorded)
            .await
            .map_err(DispatchError::CompletionPersistence)?
        {
            Ok(Dispatch::Recorded(outcome))
        } else {
            Ok(Dispatch::StaleCompletion)
        }
    }

    async fn durable_transaction(&self) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
        let mut tx = self.0.begin().await?;
        sqlx::query("SET LOCAL synchronous_commit = on")
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    async fn claim(&self, slot: Slot<'_>, owner: &str) -> Result<String, sqlx::Error> {
        let mut tx = self.durable_transaction().await?;
        let result =
            sqlx::query_scalar("SELECT aigx_plugin_checkin.claim_slot($1,$2,$3,$4,$5,$6,$7,$8)")
                .bind(slot.tenant)
                .bind(slot.account)
                .bind(slot.task)
                .bind(slot.revision)
                .bind(slot.account_generation)
                .bind(slot.package_digest.as_slice())
                .bind(slot.due_utc_ms)
                .bind(owner)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(result)
    }

    async fn authorize_start(&self, slot: Slot<'_>, owner: &str) -> Result<bool, sqlx::Error> {
        let mut tx = self.durable_transaction().await?;
        let result: bool = sqlx::query_scalar(
            "SELECT aigx_plugin_checkin.authorize_start($1,$2,$3,$4,$5,$6,$7,$8)",
        )
        .bind(slot.tenant)
        .bind(slot.account)
        .bind(slot.task)
        .bind(slot.revision)
        .bind(slot.account_generation)
        .bind(slot.package_digest.as_slice())
        .bind(slot.due_utc_ms)
        .bind(owner)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(result)
    }

    async fn complete(
        &self,
        slot: Slot<'_>,
        owner: &str,
        result: &str,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.durable_transaction().await?;
        let updated = sqlx::query_scalar(
            "SELECT aigx_plugin_checkin.complete_slot($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(slot.tenant)
        .bind(slot.account)
        .bind(slot.task)
        .bind(slot.revision)
        .bind(slot.account_generation)
        .bind(slot.package_digest.as_slice())
        .bind(slot.due_utc_ms)
        .bind(owner)
        .bind(result)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(updated)
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
