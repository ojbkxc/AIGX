//! Persisted, opt-in local-calendar windows. No rolling/provider-reward inference.
use super::*;
use chrono::{NaiveDate, TimeZone};
use rand::seq::IteratorRandom;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Window {
    pub(crate) start_minute: u16,
    pub(crate) end_minute: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Slot {
    pub(crate) local_date: String,
    pub(crate) at_utc_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Calendar {
    pub(crate) schema: u8,
    pub(crate) enabled: bool,
    pub(crate) plan_revision: u64,
    pub(crate) authority_revision: u64,
    pub(crate) timezone: String,
    pub(crate) window: Window,
    pub(crate) previous: Option<(Slot, String)>,
    pub(crate) next: Option<Slot>,
}

impl Window {
    pub(crate) fn valid(&self) -> bool {
        self.start_minute <= self.end_minute && self.end_minute < 1440
    }

    fn candidates(&self, date: NaiveDate, tz: chrono_tz::Tz) -> impl Iterator<Item = i64> + '_ {
        (self.start_minute..=self.end_minute).filter_map(move |m| {
            let naive = date.and_hms_opt(u32::from(m / 60), u32::from(m % 60), 0)?;
            // Do not invent a skipped spring minute; on a repeated autumn
            // minute use only the first real instant for that wall time.
            tz.from_local_datetime(&naive)
                .earliest()
                .map(|t| t.timestamp_millis())
        })
    }

    fn after(
        &self,
        timezone: &str,
        now: i64,
        spent: &BTreeMap<String, Occurrence>,
    ) -> anyhow::Result<Slot> {
        anyhow::ensure!(self.valid(), Refusal::Input);
        let tz = task_calendar::parse_timezone(timezone).map_err(|_| Refusal::Input)?;
        let mut date = Utc
            .timestamp_millis_opt(now)
            .single()
            .ok_or(Refusal::Input)?
            .with_timezone(&tz)
            .date_naive();
        // Planning never joins a window already in progress or backfills an old
        // date. Bounded search covers a skipped DST window and a skipped date.
        for _ in 0..4 {
            let day = date.to_string();
            let mut candidates = self.candidates(date, tz).peekable();
            if !spent.contains_key(&day) && candidates.peek().is_some_and(|&t| t > now) {
                if let Some(at) = candidates.choose(&mut rand::thread_rng()) {
                    return Ok(Slot {
                        local_date: day,
                        at_utc_ms: at,
                    });
                }
            }
            date = date.succ_opt().ok_or(Refusal::Input)?;
        }
        Err(Refusal::Conflict.into())
    }
}

const PREFIX: &str = "plugin_checkin:v1:local_window:";
fn key(id: &str) -> String {
    format!("{PREFIX}{id}")
}

impl Calendar {
    fn current(&self, ledger: &Ledger) -> bool {
        self.schema == 1
            && self.window.valid()
            && self.authority_revision == ledger.authority_revision
            && ledger.plan.as_ref().is_some_and(|p| {
                !p.auto_enabled && p.revision == self.plan_revision && p.timezone == self.timezone
            })
    }
    fn can_run(&self, ledger: &Ledger) -> bool {
        self.current(ledger)
            && self.enabled
            && ledger.account_active
            && ledger.checkin_enabled
            && ledger.capability_supported(&ledger.plugin_id)
    }
}

pub(crate) fn current(
    store: &FileStore,
    authority: &AccountAuthority,
) -> anyhow::Result<Option<Calendar>> {
    let Some(ledger) = store.get::<Ledger>(&ledger_key(&authority.account_id))? else {
        return Ok(None);
    };
    ledger.validate()?;
    from_ledger(store, authority, &ledger)
}

pub(super) fn from_ledger(
    store: &FileStore,
    authority: &AccountAuthority,
    ledger: &Ledger,
) -> anyhow::Result<Option<Calendar>> {
    let Some(cal) = store.get::<Calendar>(&key(&authority.account_id))? else {
        return Ok(None);
    };
    if ledger.account_revision != authority.account_revision
        || ledger.package_digest != authority.package_digest
        || ledger.account_active != authority.active
        || !cal.current(ledger)
    {
        return Ok(None);
    }
    Ok(Some(cal))
}

pub(crate) fn set(
    store: &FileStore,
    authority: &AccountAuthority,
    expected_plan_revision: u64,
    timezone: &str,
    window: Window,
    enable: bool,
    actor: String,
) -> anyhow::Result<Calendar> {
    anyhow::ensure!(window.valid(), Refusal::Input);
    let timezone = task_calendar::parse_timezone(timezone)
        .map_err(|_| Refusal::Input)?
        .to_string();
    let now = Utc::now().timestamp_millis();
    let auth = authority.clone();
    let returned = Arc::new(std::sync::Mutex::new(None));
    let result = returned.clone();
    // Keep the old ledger shape and disable its Cron worker atomically with the
    // new record. Downgraded binaries safely ignore this separate namespace.
    store.mutate_with_replace_writes::<Ledger, _>(&ledger_key(&auth.account_id), move |prior| {
        let mut ledger = prior.ok_or(Refusal::Unsupported)?;
        ledger.validate()?;
        anyhow::ensure!(
            auth.account_id == ledger.account_id
                && auth.account_revision == ledger.account_revision
                && auth.account_generation == ledger.account_generation
                && auth.package_digest == ledger.package_digest
                && auth.plugin_id == ledger.plugin_id
                && auth.plugin_version == ledger.plugin_version,
            Refusal::Conflict
        );
        anyhow::ensure!(
            !enable
                || (auth.active
                    && ledger.account_active
                    && ledger.checkin_enabled
                    && ledger.capability_supported(&auth.plugin_id)),
            Refusal::Unsupported
        );
        let revision = ledger.plan.as_ref().map_or(0, |p| p.revision);
        anyhow::ensure!(expected_plan_revision == revision, Refusal::Conflict);
        let next = if enable {
            Some(window.after(&timezone, now, &ledger.occurrences)?)
        } else {
            None
        };
        let revision = revision.checked_add(1).ok_or(Refusal::Conflict)?;
        let cron = ledger
            .plan
            .as_ref()
            .map_or_else(|| DEFAULT_CRON.to_owned(), |p| p.cron.clone());
        ledger.plan = Some(Plan {
            cron,
            timezone: timezone.clone(),
            auto_enabled: false,
            revision,
            updated_utc_ms: now,
        });
        ledger.authority_revision = ledger
            .authority_revision
            .checked_add(1)
            .ok_or(Refusal::Conflict)?;
        let calendar = Calendar {
            schema: 1,
            enabled: enable,
            plan_revision: revision,
            authority_revision: ledger.authority_revision,
            window,
            timezone,
            next,
            previous: None,
        };
        push_history(
            &mut ledger,
            now,
            None,
            None,
            "calendar_window_updated",
            Some(if enable { "enabled" } else { "disabled" }),
            Some(&actor),
        );
        ledger.updated_utc_ms = now;
        let writes = vec![(key(&auth.account_id), serde_json::to_value(&calendar)?)];
        *result.lock().map_err(|_| Refusal::Storage)? = Some(calendar);
        Ok((ledger, writes))
    })?;
    let calendar = returned
        .lock()
        .map_err(|_| Refusal::Storage)?
        .take()
        .ok_or(Refusal::Storage)?;
    Ok(calendar)
}

// Per-ledger check called by the scheduler only for eligible accounts, never from
// a customer request. A plan edit or revoke fences a previously obtained slot.
pub(super) fn due(store: &FileStore, ledger: &Ledger, now: i64) -> anyhow::Result<Option<Slot>> {
    let k = key(&ledger.account_id);
    let Some(cal) = store.get::<Calendar>(&k)? else {
        return Ok(None);
    };
    if !cal.can_run(ledger) {
        return Ok(None);
    }
    let Some(s) = cal.next.as_ref() else {
        return Ok(None);
    };
    let minute = floor_minute(now);
    let spent = ledger.occurrences.contains_key(&s.local_date);
    if !spent && s.at_utc_ms >= minute {
        if s.at_utc_ms != minute {
            return Ok(None);
        }
        let day =
            NaiveDate::parse_from_str(&s.local_date, "%Y-%m-%d").map_err(|_| Refusal::Corrupt)?;
        let tz = task_calendar::parse_timezone(&cal.timezone).map_err(|_| Refusal::Corrupt)?;
        anyhow::ensure!(
            cal.window.candidates(day, tz).any(|at| at == s.at_utc_ms),
            Refusal::Corrupt
        );
        return Ok(Some(s.clone()));
    }
    let next = cal.window.after(&cal.timezone, now, &ledger.occurrences)?;
    let old = s.clone();
    let _ = store.mutate_with_writes::<Calendar, _>(&k, move |prior| {
        let mut current = prior.ok_or(Refusal::Conflict)?;
        if current.plan_revision == cal.plan_revision
            && current.authority_revision == cal.authority_revision
            && current.enabled
            && current.next.as_ref() == Some(&old)
        {
            current.previous = Some((old, if spent { "day_spent" } else { "missed" }.to_owned()));
            current.next = Some(next);
        }
        Ok((current, Vec::new()))
    })?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skips_nonexistent_minutes_and_chooses_first_repeated_minute() {
        let ms = |stamp: &str| {
            DateTime::parse_from_rfc3339(stamp)
                .unwrap()
                .timestamp_millis()
        };
        let window = Window {
            start_minute: 150,
            end_minute: 150,
        };
        let spring = window
            .after(
                "America/New_York",
                ms("2026-03-07T12:00:00Z"),
                &BTreeMap::new(),
            )
            .unwrap();
        assert_eq!(spring.at_utc_ms, ms("2026-03-09T06:30:00Z"));
        let window = Window {
            start_minute: 90,
            end_minute: 90,
        };
        let fall = window
            .after(
                "America/New_York",
                ms("2026-10-31T12:00:00Z"),
                &BTreeMap::new(),
            )
            .unwrap();
        assert_eq!(fall.at_utc_ms, ms("2026-11-01T05:30:00Z"));
    }
}
