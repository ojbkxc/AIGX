//! Synthetic compatibility cases derived from A2A v3.7.3.
//! No scheduler, account store, guest, or customer reward is invoked here.

use super::{capability_view, manual_occurrence, DeclaredCapability};
use chrono::{DateTime, Utc};

const V373_PROVIDER_SCOPE_REVISION: u64 = 7;

const WORKBUDDY_INTL_PIN: (&str, &str, &str, u64) = (
    "agent2api-wasm-workbuddy-intl",
    "0.1.7",
    "ae2dbe176884f399f33ee29710b753d49755015a27ad91a7ad6652120ec0b7e9",
    2899,
);

fn timestamp(value: &str) -> i64 {
    DateTime::parse_from_rfc3339(value)
        .unwrap()
        .timestamp_millis()
}

#[derive(Debug, PartialEq, Eq)]
enum Preview {
    DailyWindow { earliest: i64, latest: i64 },
    AwaitRollingReset(i64),
    AlreadyCompletedInLocalDay,
    Unknown,
}

#[derive(Clone, Copy)]
enum Evidence {
    Calendar { last_completed: i64 },
    Rolling { observed_at: i64, until: i64 },
    Unknown,
}

// This is a preview of fixture eligibility, not permission to dispatch. A
// rolling reset later than the allowed window is not an executable slot.
fn fixture_preview(evidence: Evidence, now: i64, opens: i64, closes: i64) -> Preview {
    let earliest = opens.max(now.min(closes));
    match evidence {
        Evidence::Calendar { last_completed } => {
            let zone = chrono_tz::Asia::Shanghai;
            let local_date = |millis| {
                DateTime::<Utc>::from_timestamp_millis(millis)
                    .map(|time| time.with_timezone(&zone).date_naive())
            };
            if local_date(now).is_some() && local_date(now) == local_date(last_completed) {
                Preview::AlreadyCompletedInLocalDay
            } else {
                Preview::DailyWindow {
                    earliest,
                    latest: closes,
                }
            }
        }
        Evidence::Rolling { observed_at, until } if until > observed_at && until > closes => {
            Preview::AwaitRollingReset(until)
        }
        Evidence::Rolling { observed_at, until } if until > observed_at => Preview::DailyWindow {
            earliest: earliest.max(until),
            latest: closes,
        },
        _ => Preview::Unknown,
    }
}

#[test]
fn local_midnight_is_not_a_rolling_reset_and_exact_midnight_does_not_disprove_rolling() {
    let midnight = timestamp("2026-12-18T00:00:00+08:00");
    let before = midnight - 1000;
    let opens = timestamp("2026-12-18T00:01:00+08:00");
    let closes = timestamp("2026-12-18T00:10:00+08:00");
    let before_utc_day = DateTime::<Utc>::from_timestamp_millis(before)
        .unwrap()
        .date_naive();
    let after_utc_day = DateTime::<Utc>::from_timestamp_millis(midnight)
        .unwrap()
        .date_naive();
    assert_eq!(before_utc_day, after_utc_day);
    // Verify the actual AIGX default daily ledger is keyed on the local date.
    assert_ne!(
        manual_occurrence(None, before).unwrap().0,
        manual_occurrence(None, midnight).unwrap().0
    );

    let calendar = Evidence::Calendar {
        last_completed: before,
    };
    assert_eq!(
        fixture_preview(calendar, before, opens, closes),
        Preview::AlreadyCompletedInLocalDay
    );
    let expected = Preview::DailyWindow {
        earliest: opens,
        latest: closes,
    };
    assert_eq!(fixture_preview(calendar, midnight, opens, closes), expected);

    let rolling = |until| Evidence::Rolling {
        observed_at: before,
        until,
    };
    assert_eq!(
        fixture_preview(rolling(midnight), midnight, opens, closes),
        expected
    );
    let inside = timestamp("2026-12-18T00:04:00+08:00");
    assert_eq!(
        fixture_preview(rolling(inside), midnight, opens, closes),
        Preview::DailyWindow {
            earliest: inside,
            latest: closes
        }
    );
    let later = timestamp("2026-12-18T16:30:00+08:00");
    assert_eq!(
        fixture_preview(rolling(later), midnight, opens, closes),
        Preview::AwaitRollingReset(later)
    );
    assert_eq!(
        fixture_preview(rolling(before), midnight, opens, closes),
        Preview::Unknown
    );
    assert_eq!(
        fixture_preview(Evidence::Unknown, midnight, opens, closes),
        Preview::Unknown
    );
}

#[derive(Clone, Copy)]
struct LegacyScope {
    all_applicable_confirmed: bool,
    last_provider_scope_revision: u64,
    excluded_provider: bool,
    excluded_account: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Target {
    HostAuthorizedDailyActivityCandidate,
    Excluded,
    AlreadyConsidered,
    Unreviewed,
}

#[test]
fn workbuddy_intl_activities_cannot_become_a_generic_daily_claim() {
    // The fixture's pinned provider.info has declarations checkin=false,
    // claims=true, checkin.daily=true, and keepalive/claim/full modes.
    let declared = DeclaredCapability {
        checkin: false,
        claims: true,
        tasks: false,
    };
    let local = capability_view(WORKBUDDY_INTL_PIN.0, Some(&declared), &[]);
    assert_eq!(local.state, "unsupported");
    assert_eq!(local.reason, "claims_only_not_checkin");
    assert!(
        local.method.is_none(),
        "generic daily RPC must not accept the independent claim"
    );
}

fn restore_in_fixture(scope: LegacyScope, observed: (&str, &str, &str, u64)) -> Target {
    if scope.excluded_provider || scope.excluded_account || !scope.all_applicable_confirmed {
        return Target::Excluded;
    }
    if scope.last_provider_scope_revision >= V373_PROVIDER_SCOPE_REVISION {
        return Target::AlreadyConsidered;
    }
    if observed != WORKBUDDY_INTL_PIN {
        return Target::Unreviewed;
    }
    // Identifies the compatibility obligation only, not a new account or grant.
    Target::HostAuthorizedDailyActivityCandidate
}

#[test]
fn legacy_all_applicable_intent_recognizes_workbuddy_intl_without_overriding_exclusions() {
    let all = LegacyScope {
        all_applicable_confirmed: true,
        last_provider_scope_revision: 6,
        excluded_provider: false,
        excluded_account: false,
    };
    assert_eq!(
        restore_in_fixture(all, WORKBUDDY_INTL_PIN),
        Target::HostAuthorizedDailyActivityCandidate
    );
    for excluded in [
        LegacyScope {
            excluded_account: true,
            ..all
        },
        LegacyScope {
            excluded_provider: true,
            ..all
        },
        LegacyScope {
            all_applicable_confirmed: false,
            ..all
        },
    ] {
        assert_eq!(
            restore_in_fixture(excluded, WORKBUDDY_INTL_PIN),
            Target::Excluded
        );
    }
    let migrated = LegacyScope {
        last_provider_scope_revision: V373_PROVIDER_SCOPE_REVISION,
        ..all
    };
    assert_eq!(
        restore_in_fixture(migrated, WORKBUDDY_INTL_PIN),
        Target::AlreadyConsidered
    );
    assert_eq!(
        restore_in_fixture(
            LegacyScope {
                excluded_account: true,
                ..migrated
            },
            WORKBUDDY_INTL_PIN
        ),
        Target::Excluded
    );
    let (id, version, digest, rev) = WORKBUDDY_INTL_PIN;
    assert_eq!(
        restore_in_fixture(all, (id, "unknown-version", digest, rev)),
        Target::Unreviewed
    );
    assert_eq!(
        restore_in_fixture(all, (id, version, "different-bytes", rev)),
        Target::Unreviewed
    );
    assert_eq!(
        restore_in_fixture(all, (id, version, digest, rev + 1)),
        Target::Unreviewed
    );
}
