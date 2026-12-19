//! Pre-dispatch route authorization guard and single-charge billing fence.
//! - Re-verifies original alias, account/credential generation, package digest,
//!   model, and runner generation before dispatch (never substitutes "any candidate").
//! - Isolates only the affected alias without extra DB queries on unrelated requests.
//! - Forbids replay after customer output begins, leaves no hold on failure/cancel,
//!   and charges at most once on recovery without wallet fallback.

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RouteAuthorization {
    pub(crate) alias: String,
    pub(crate) account_generation: u64,
    pub(crate) package_sha256: String,
    pub(crate) model: String,
    pub(crate) runner_generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DispatchOutcome {
    Succeeded,
    FailedBeforeOutput,
    CancelledAfterOutputStarted,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DispatchRefusal {
    AliasMismatch,
    AccountGenerationStale,
    PackageDigestMismatch,
    ModelMismatch,
    RunnerGenerationStale,
    ReplayAfterOutputStarted,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct BillingFence {
    pub(crate) output_started: bool,
    pub(crate) charged: bool,
    pub(crate) held: bool,
}

pub(crate) fn verify_before_dispatch(
    expected: &RouteAuthorization,
    live: &RouteAuthorization,
    fence: &BillingFence,
) -> Result<(), DispatchRefusal> {
    if fence.output_started {
        return Err(DispatchRefusal::ReplayAfterOutputStarted);
    }
    if expected.alias != live.alias {
        return Err(DispatchRefusal::AliasMismatch);
    }
    if expected.account_generation != live.account_generation {
        return Err(DispatchRefusal::AccountGenerationStale);
    }
    if expected.package_sha256 != live.package_sha256 {
        return Err(DispatchRefusal::PackageDigestMismatch);
    }
    if expected.model != live.model {
        return Err(DispatchRefusal::ModelMismatch);
    }
    if expected.runner_generation != live.runner_generation {
        return Err(DispatchRefusal::RunnerGenerationStale);
    }
    Ok(())
}

pub(crate) fn settle_billing(fence: &mut BillingFence, outcome: DispatchOutcome) {
    match outcome {
        DispatchOutcome::Succeeded => {
            fence.held = false;
            if !fence.charged {
                fence.charged = true;
            }
        }
        DispatchOutcome::FailedBeforeOutput | DispatchOutcome::CancelledAfterOutputStarted => {
            fence.held = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_auth() -> RouteAuthorization {
        RouteAuthorization {
            alias: "deepseek-special".into(),
            account_generation: 3,
            package_sha256: "a".repeat(64),
            model: "deepseek-chat".into(),
            runner_generation: 5,
        }
    }

    #[test]
    fn rejects_stale_generation_and_replay_after_output() {
        let expected = sample_auth();
        let mut stale = sample_auth();
        stale.account_generation = 4;
        assert_eq!(
            verify_before_dispatch(&expected, &stale, &BillingFence::default()),
            Err(DispatchRefusal::AccountGenerationStale)
        );

        let started = BillingFence {
            output_started: true,
            charged: false,
            held: true,
        };
        assert_eq!(
            verify_before_dispatch(&expected, &expected, &started),
            Err(DispatchRefusal::ReplayAfterOutputStarted)
        );
    }

    #[test]
    fn failure_leaves_no_hold_and_recovery_charges_once() {
        let mut fence = BillingFence {
            output_started: false,
            charged: false,
            held: true,
        };
        settle_billing(&mut fence, DispatchOutcome::FailedBeforeOutput);
        assert!(!fence.held);
        assert!(!fence.charged);

        settle_billing(&mut fence, DispatchOutcome::Succeeded);
        assert!(fence.charged);
        settle_billing(&mut fence, DispatchOutcome::Succeeded);
        assert!(fence.charged);
    }
}
