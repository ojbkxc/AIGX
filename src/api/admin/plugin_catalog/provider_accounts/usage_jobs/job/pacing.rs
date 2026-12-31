//! Global pacing applies only to previously authorized jobs. It never enrolls
//! accounts, alters disabled-account admission or consumes manual receipt slots.
use super::{AccountView, Ledger, Schedule};
use crate::config::usage_schedule::{
    DisabledAccountScheduleMode, UsageSchedulePatch, UsageScheduleSettings as Settings,
};
use crate::plugin_package::provider_accounts::runtime_stats;

pub(super) fn update(
    current: Option<Settings>,
    defaults: Settings,
    patch: UsageSchedulePatch,
) -> anyhow::Result<Settings> {
    // Old, unused config values are not an opt-in to additional upstream reads.
    let base = current.unwrap_or(Settings {
        active_recheck_enabled: false,
        idle_throttle_enabled: false,
        shared_egress_stagger_enabled: false,
        disabled_mode: DisabledAccountScheduleMode::Skip,
        ..defaults
    });
    let next = base.apply(patch);
    next.validate().map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        next.disabled_mode == DisabledAccountScheduleMode::Skip
            && patch.disabled_min_interval_minutes.is_none(),
        "disabled accounts cannot be scheduled"
    );
    Ok(next)
}

// Reserve all normal reads before allowing extra activity-triggered probes.
pub(super) fn reserved(ledger: &Ledger, replacing: Option<&str>) -> u64 {
    let extra = ledger
        .records
        .iter()
        .filter(|r| r.scheduled && r.accelerated)
        .count() as u64;
    extra
        + ledger
            .schedules
            .iter()
            .filter(|(id, q)| q.enabled && Some(id.as_str()) != replacing)
            .map(|(_, q)| 1440u64.div_ceil(q.interval_minutes.max(1)))
            .sum::<u64>()
}
pub(super) fn has_headroom(ledger: &Ledger) -> bool {
    reserved(ledger, None) < super::SCHEDULE_BUDGET
}

#[derive(Default)]
struct Activity {
    previous: u64,
    call: Option<u64>,
    shared: bool,
    latest_on_egress: u64,
    headroom: bool,
}

fn adjusted(base: u64, s: Settings, a: Activity, now: u64) -> u64 {
    let mut due = base;
    let recent = a
        .call
        .filter(|at| *at <= now && now - *at <= (s.active_window_minutes as u64) * 60_000);
    if let Some(call) = recent {
        if s.active_recheck_enabled && call > a.previous && a.previous != 0 && a.headroom {
            let settle = call.saturating_add(s.active_settle_seconds as u64 * 1000);
            let cooldown = a
                .previous
                .saturating_add(s.active_recheck_seconds as u64 * 1000);
            due = due.min(cooldown).max(settle);
        }
    } else if s.idle_throttle_enabled && a.previous != 0 {
        let minutes = if a.shared {
            s.shared_egress_idle_min_minutes
        } else {
            s.idle_min_interval_minutes
        };
        due = due.max(a.previous.saturating_add(minutes as u64 * 60_000));
    }
    if s.shared_egress_stagger_enabled && a.shared && a.latest_on_egress != 0 {
        due = due.max(
            a.latest_on_egress
                .saturating_add(s.shared_egress_stagger_seconds as u64 * 1000),
        );
    }
    due
}

pub(super) fn due(
    ledger: &Ledger,
    rows: &[AccountView],
    q: &Schedule,
    now: u64,
    headroom: bool,
) -> Option<u64> {
    if !q.enabled {
        return None;
    }
    let base = q.next_run_ms?;
    let account = rows.iter().find(|a| a.id() == q.pin.id)?;
    let query = account.usage_query_settings();
    if !query.enabled {
        return None;
    }
    let Some(settings) = ledger.pacing else {
        return Some(base);
    };
    if query.schedule_mode != "global" || super::eligible(rows, &q.pin, Some(&q.tenant)).is_none() {
        return Some(base);
    }
    let previous = q
        .last_job
        .as_ref()
        .and_then(|id| ledger.records.iter().find(|r| &r.job.id == id))
        .filter(|r| super::confirmed(r))
        .map(|r| r.job.created_at_ms)
        .or(q.expired_success_ms)
        .unwrap_or_default();
    let call = runtime_stats::last_request_ms(account.id());
    let mut activity = Activity {
        previous,
        call,
        headroom,
        ..Activity::default()
    };
    if settings.shared_egress_stagger_enabled || settings.idle_throttle_enabled {
        let egress = account.usage_egress();
        for other in rows
            .iter()
            .filter(|row| row.provider() == account.provider() && row.id() != account.id())
        {
            let Some(peer) = ledger.schedules.get(other.id()).filter(|s| s.enabled) else {
                continue;
            };
            if !other.usage_query_settings().enabled
                || other.usage_egress() != egress
                || super::eligible(rows, &peer.pin, Some(&peer.tenant)).is_none()
            {
                continue;
            }
            activity.shared = true;
            if let Some(job) = peer
                .last_job
                .as_ref()
                .and_then(|id| ledger.records.iter().find(|r| &r.job.id == id))
            {
                activity.latest_on_egress = activity.latest_on_egress.max(job.job.created_at_ms);
            }
        }
    }
    Some(adjusted(base, settings, activity, now))
}

pub(super) fn pick(ledger: &Ledger, rows: &[AccountView], now: u64) -> Option<String> {
    let spare = ledger.pacing.is_some_and(|s| s.active_recheck_enabled) && has_headroom(ledger);
    ledger
        .schedules
        .iter()
        .filter_map(|(id, q)| {
            let at = due(ledger, rows, q, now, spare)?;
            (at <= now).then_some((at, id))
        })
        .min()
        .map(|(_, id)| id.clone())
}

pub(super) fn next(
    ledger: &Ledger,
    rows: &[AccountView],
    schedule: &Schedule,
    now: u64,
) -> Option<u64> {
    due(ledger, rows, schedule, now, has_headroom(ledger))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn calls_settle_before_rechecking_and_cannot_consume_reserved_slots() {
        let cfg = Settings {
            active_recheck_enabled: true,
            active_settle_seconds: 10,
            active_recheck_seconds: 60,
            ..Settings::default()
        };
        let activity = |headroom, call| Activity {
            previous: 100_000,
            call: Some(call),
            headroom,
            ..Activity::default()
        };
        assert_eq!(
            adjusted(900_000, cfg, activity(true, 110_000), 120_000),
            160_000
        );
        assert_eq!(
            adjusted(900_000, cfg, activity(true, 899_000), 900_000),
            909_000
        );
        assert_eq!(
            adjusted(900_000, cfg, activity(true, 180_000), 181_000),
            190_000
        );
        assert_eq!(
            adjusted(900_000, cfg, activity(false, 110_000), 120_000),
            900_000
        );
        assert_eq!(
            adjusted(900_000, cfg, activity(true, 100_000), 120_000),
            900_000
        );
    }
    #[test]
    fn idle_and_shared_egress_floors_only_delay_jobs() {
        let cfg = Settings {
            idle_throttle_enabled: true,
            idle_min_interval_minutes: 20,
            shared_egress_idle_min_minutes: 30,
            shared_egress_stagger_enabled: true,
            shared_egress_stagger_seconds: 60,
            ..Settings::default()
        };
        let idle = |shared| Activity {
            previous: 60_000,
            shared,
            ..Activity::default()
        };
        assert_eq!(adjusted(960_000, cfg, idle(false), 960_000), 1_260_000);
        assert_eq!(adjusted(960_000, cfg, idle(true), 960_000), 1_860_000);
        assert_eq!(adjusted(2_000_000, cfg, idle(true), 960_000), 2_000_000);
        let shared = Activity {
            shared: true,
            latest_on_egress: 910_000,
            ..Activity::default()
        };
        assert_eq!(adjusted(960_000, cfg, shared, 960_000), 970_000);
    }
    #[test]
    fn updates_are_partial_without_implicitly_activating_legacy_values() {
        let cfg = update(
            None,
            Settings::default(),
            UsageSchedulePatch {
                idle_throttle_enabled: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(cfg.idle_throttle_enabled);
        assert!(!cfg.active_recheck_enabled);
        assert!(!cfg.shared_egress_stagger_enabled);
        assert_eq!(cfg.disabled_mode, DisabledAccountScheduleMode::Skip);
        assert!(update(
            Some(cfg),
            Settings::default(),
            UsageSchedulePatch {
                disabled_mode: Some(DisabledAccountScheduleMode::Throttle),
                ..Default::default()
            }
        )
        .is_err());
        assert!(update(
            Some(cfg),
            Settings::default(),
            UsageSchedulePatch {
                active_window_minutes: Some(-1),
                ..Default::default()
            }
        )
        .is_err());
    }
}
