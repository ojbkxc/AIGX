//! Opt-in, once-per-local-day recovery for a missed primary slot.
//! A spent day is never retried, even after a negative status query.
use super::*;
use crate::plugin_package::checkin_settings::{self, Settings};
use chrono::TimeZone;
use std::path::Path;

/// Agent2API provider_retry_time: later of the configured time and end + gap.
/// Never carry a late window into the following local day.
fn target(base: u16, end: u16, gap: u16) -> Option<u16> {
    let minute = base.max(end.checked_add(gap.max(1))?);
    (minute < 1440).then_some(minute)
}

fn due(
    plan: &Plan,
    calendar: Option<&calendar_window::Calendar>,
    settings: &Settings,
    plugin: &str,
    now_ms: i64,
) -> Option<(String, i64)> {
    let rule = settings.makeup_for(plugin);
    if !settings.auto_enabled || !rule.enabled {
        return None;
    }
    let tz = task_calendar::parse_timezone(&plan.timezone).ok()?;
    let date = DateTime::<Utc>::from_timestamp_millis(now_ms)?
        .with_timezone(&tz)
        .date_naive();
    let day = date.to_string();
    let instant = |minute: u16| {
        let wall = date.and_hms_opt(u32::from(minute / 60), u32::from(minute % 60), 0)?;
        tz.from_local_datetime(&wall)
            .single()
            .map(|dt| dt.timestamp_millis())
    };
    let (end, primary) = if plan.auto_enabled {
        // Only a single wall time has an unambiguous end. Preserve weekday,
        // month and day restrictions by asking the real cron matcher.
        let mut parts = plan.cron.split_ascii_whitespace();
        let minute = parts.next()?.parse::<u16>().ok()?;
        let hour = parts.next()?.parse::<u16>().ok()?;
        if minute >= 60 || hour >= 24 {
            return None;
        }
        let end = hour * 60 + minute;
        let primary = instant(end)?;
        if primary >= now_ms {
            return None;
        }
        scheduled_occurrence(plan, primary).ok()??;
        (end, primary)
    } else {
        let cal = calendar?;
        let (slot, outcome) = cal.previous.as_ref()?;
        if !cal.enabled
            || slot.local_date != day
            || outcome != "missed"
            || slot.at_utc_ms < instant(cal.window.start_minute)?
            || slot.at_utc_ms > instant(cal.window.end_minute)?
        {
            return None;
        }
        (cal.window.end_minute, slot.at_utc_ms)
    };
    let at = target(rule.minute()?, end, rule.gap_minutes)?;
    let earliest = instant(at)?;
    let gap_ms = i64::from(rule.gap_minutes.max(1)) * MINUTE_MS;
    // No retroactive enrollment. A DST jump must not shorten the wait.
    (primary
        > plan
            .updated_utc_ms
            .max(settings.updated_utc_ms)
            .max(rule.updated_utc_ms)
        && earliest >= instant(end)? + gap_ms
        && now_ms >= earliest)
        .then_some((day, primary))
}

fn eligible(ledger: &Ledger, day: &str, primary: i64) -> bool {
    ledger.checkin_participation
        && ledger.checkin_enabled
        && ledger.account_active
        && ledger.updated_utc_ms < primary
        && ledger.makeup_day.as_deref().is_none_or(|last| last < day)
        && !ledger.occurrences.contains_key(day)
}

fn bound(ledger: &Ledger, auth: &AccountAuthority) -> bool {
    valid_authority(auth)
        && auth.active
        && auth.account_generation > 0
        && auth.provider_account_id.is_some()
        && saved_plan_evidence(ledger, auth).is_some()
        && ledger.manifest_requires == auth.manifest_requires
        && ledger.capability_supported(&auth.plugin_id)
}

pub(super) async fn process<F>(
    store: Arc<FileStore>,
    data_dir: &Path,
    host: Arc<dyn CheckinHost>,
    key: &str,
    settings: &Settings,
    resolve: &F,
) -> anyhow::Result<Option<RunResult>>
where
    F: Fn(&FileStore, &Path, &Ledger, i64) -> AccountAuthority + Send + Sync,
{
    let Some(ledger) = store.get::<Ledger>(key)? else {
        return Ok(None);
    };
    ledger.validate()?;
    let Some(plan) = &ledger.plan else {
        return Ok(None);
    };
    if !ledger.checkin_participation
        || !ledger.checkin_enabled
        || !ledger.account_active
        || ledger_key(&ledger.account_id) != key
    {
        return Ok(None);
    }
    let now = Utc::now().timestamp_millis();
    let local_day = local_today_day(&plan.timezone, now);
    if !eligible(&ledger, &local_day, now) {
        return Ok(None);
    }
    let calendar = if plan.auto_enabled {
        None
    } else {
        calendar_window::from_ledger(&store, &authority_from_ledger(&ledger), &ledger)?
    };
    let Some((day, primary)) = due(plan, calendar.as_ref(), settings, &ledger.plugin_id, now)
    else {
        return Ok(None);
    };
    if !eligible(&ledger, &day, primary) {
        return Ok(None);
    }
    let auth = resolve(&store, data_dir, &ledger, now);
    if !bound(&ledger, &auth)
        || !host.ready_for(&auth.plugin_id, &auth.plugin_version, &auth.package_digest)
        || checkin_settings::get(&store)? != *settings
    {
        return Ok(None);
    }
    let fence = manual_fence(&ledger, &auth, now)?;
    let expected = fence.clone();
    let snapshot = auth.clone();
    let reserved = mutate_ledger(&store, &auth.account_id, move |current| {
        if !eligible(current, &day, primary)
            || manual_fence(current, &snapshot, Utc::now().timestamp_millis())? != expected
        {
            return Ok(false);
        }
        current.makeup_day = Some(day.clone());
        push_history(
            current,
            now,
            Some(Trigger::Scheduled),
            Some(&day),
            "makeup_probe",
            None,
            None,
        );
        current.updated_utc_ms = now;
        Ok(true)
    })?;
    if !reserved {
        return Ok(None);
    }

    let provider = auth.provider_account_id.clone().ok_or(Refusal::Conflict)?;
    let status = probe_status(host.as_ref(), &auth, &ledger, provider).await;
    let after = Utc::now().timestamp_millis();
    let active = status == VerificationOutcome::NotCheckedIn
        && bound(&ledger, &resolve(&store, data_dir, &ledger, after))
        && checkin_settings::get(&store)? == *settings;
    let expected = fence.clone();
    let snapshot = auth.clone();
    let dispatch = mutate_ledger(&store, &auth.account_id, move |current| {
        let day = &expected.occurrence_day;
        let dispatch = active
            && current.checkin_participation
            && current.makeup_day.as_ref() == Some(day)
            && !current.occurrences.contains_key(day)
            && manual_fence(current, &snapshot, after).ok().as_ref() == Some(&expected);
        let outcome = match status {
            VerificationOutcome::Unknown => "makeup_unknown",
            VerificationOutcome::CheckedIn => "makeup_already_checked_in",
            VerificationOutcome::NotCheckedIn if dispatch => "makeup_not_checked_in",
            VerificationOutcome::NotCheckedIn => "makeup_cancelled",
        };
        push_history(
            current,
            after,
            Some(Trigger::Scheduled),
            Some(day),
            outcome,
            None,
            None,
        );
        current.updated_utc_ms = after.max(current.updated_utc_ms);
        Ok(dispatch)
    })?;
    if !dispatch || checkin_settings::get(&store)? != *settings {
        return Ok(None);
    }
    run_fenced_checkin(
        store,
        host,
        auth,
        Trigger::Scheduled,
        None,
        after,
        DEFAULT_CLAIM_TIMEOUT_MS,
        Some(fence),
        Some(ExtraSlot {
            minute: floor_minute(after),
            makeup: true,
        }),
    )
    .await
    .map(Some)
}

pub(super) async fn tick(
    store: Arc<FileStore>,
    data_dir: std::path::PathBuf,
    host: Arc<dyn CheckinHost>,
) -> anyhow::Result<WorkerTickOutcome> {
    let mut tick = WorkerTickOutcome::default();
    if !host.available() {
        return Ok(tick);
    }
    let settings = checkin_settings::get(&store)?;
    if !settings.makeup_enabled() {
        return Ok(tick);
    }
    for key in store.list(KEY_PREFIX)? {
        match process(
            store.clone(),
            &data_dir,
            host.clone(),
            &key,
            &settings,
            &worker_authority,
        )
        .await
        {
            Ok(Some(run)) => {
                if !matches!(run.outcome, "already_claimed" | "ineligible") {
                    tick.processed += 1;
                }
                if let Some(line) = scheduled_failure_line(&run.account_id, run.outcome, run.reason)
                {
                    tick.failures.push(line);
                }
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, account_key = %key, "skipped check-in makeup"),
        }
    }
    Ok(tick)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::checkin_settings::MakeupSettings;

    fn ms(stamp: &str) -> i64 {
        DateTime::parse_from_rfc3339(stamp)
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn makeup_time_respects_gap_and_never_rolls_into_tomorrow() {
        assert_eq!(target(10, 480, 10), Some(490));
        assert_eq!(target(540, 480, 10), Some(540));
        assert_eq!(target(0, 480, 0), Some(481));
        assert_eq!(target(0, 1439, 0), None);
        assert_eq!(target(10, 1320, 120), None);
        let mut plan = Plan {
            cron: "0 8 * * *".into(),
            timezone: "Asia/Shanghai".into(),
            auto_enabled: true,
            revision: 1,
            updated_utc_ms: 1,
        };
        let mut settings = Settings {
            schema: 1,
            auto_enabled: true,
            updated_utc_ms: 1,
            makeup_platforms: BTreeMap::new(),
            makeup: MakeupSettings {
                enabled: true,
                revision: 1,
                updated_utc_ms: 1,
                ..Default::default()
            },
        };
        let now = ms("2026-12-01T00:10:00Z");
        assert!(due(&plan, None, &settings, "sample", now - 1).is_none());
        assert_eq!(
            due(&plan, None, &settings, "sample", now),
            Some(("2026-12-01".to_owned(), now - 10 * MINUTE_MS))
        );
        assert!(due(&plan, None, &settings, "sample", ms("2026-12-01T16:00:00Z")).is_none());
        settings.makeup.updated_utc_ms = now - 5 * MINUTE_MS;
        assert!(due(&plan, None, &settings, "sample", now).is_none());
        settings.makeup.updated_utc_ms = 1;
        plan.cron = "0 8 2 * *".into();
        assert!(due(&plan, None, &settings, "sample", now).is_none());
        plan.cron = "*/5 * * * *".into();
        assert!(due(&plan, None, &settings, "sample", now).is_none());
        plan.timezone = "America/New_York".into();
        plan.cron = "55 1 * * *".into();
        assert!(due(&plan, None, &settings, "sample", ms("2026-03-08T09:00:00Z")).is_none());
        plan.auto_enabled = false;
        plan.timezone = "UTC".into();
        let mut calendar = calendar_window::Calendar {
            schema: 1,
            enabled: true,
            plan_revision: 1,
            authority_revision: 1,
            timezone: "UTC".into(),
            window: calendar_window::Window {
                start_minute: 60,
                end_minute: 100,
            },
            previous: Some((
                calendar_window::Slot {
                    local_date: "2026-12-01".into(),
                    at_utc_ms: ms("2026-12-01T01:10:00Z"),
                },
                "missed".into(),
            )),
            next: None,
        };
        let at = ms("2026-12-01T01:50:00Z");
        assert!(due(&plan, Some(&calendar), &settings, "sample", at - 1).is_none());
        assert!(due(&plan, Some(&calendar), &settings, "sample", at).is_some());
        calendar.previous.as_mut().unwrap().1 = "day_spent".into();
        assert!(due(&plan, Some(&calendar), &settings, "sample", at).is_none());
    }
}
