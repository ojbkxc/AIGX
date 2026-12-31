//! A2A warmup schedule. Opt-in only. Claim a slot in durable storage before
//! making any upstream request. Never replay a missed slot after a restart.
use super::*;
use crate::storage::FileStore;
use chrono::{Datelike, Days, Local, NaiveTime, TimeZone};
use std::sync::Arc;

const KEY: &str = "plugin:provider-account-warmup:v1";
const HOUR: u64 = 3_600_000;
const SCAN: u64 = 60_000;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Weekly,
    Daily,
    Hourly,
    OnReset,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plan {
    targets: Vec<Target>,
    window_target: Window,
    only_full_window: bool,
    prompt: String,
    schedule_mode: Mode,
    weekly_days: Vec<u8>,
    run_time: String,
    every_days: u32,
    every_hours: u32,
    cooldown_hours: u32,
}

impl Plan {
    fn valid(&self) -> bool {
        valid_selection(&self.targets, &self.prompt)
            && (1..=30).contains(&self.every_days)
            && (1..=168).contains(&self.every_hours)
            && (1..=168).contains(&self.cooldown_hours)
            && self.run_time.len() == 5
            && NaiveTime::parse_from_str(&self.run_time, "%H:%M").is_ok()
            && self.weekly_days.iter().all(|d| *d < 7)
            && self.weekly_days.iter().collect::<HashSet<_>>().len() == self.weekly_days.len()
            && (self.schedule_mode != Mode::Weekly || !self.weekly_days.is_empty())
            && (self.schedule_mode != Mode::OnReset || self.only_full_window)
    }

    // Use the server's local calendar, as in A2A. Advance calendar days
    // instead of adding 24 hours across daylight-saving transitions.
    fn next(&self, now: u64, after_run: bool) -> Option<u64> {
        match self.schedule_mode {
            Mode::OnReset => return now.checked_add(SCAN),
            Mode::Hourly => return now.checked_add(u64::from(self.every_hours) * HOUR),
            _ => {}
        }
        let time = NaiveTime::parse_from_str(&self.run_time, "%H:%M").ok()?;
        let today = Local
            .timestamp_millis_opt(now.try_into().ok()?)
            .single()?
            .date_naive();
        let first = if after_run {
            if self.schedule_mode == Mode::Daily {
                u64::from(self.every_days)
            } else {
                1
            }
        } else {
            0
        };
        for offset in first..=first + 14 {
            let date = today.checked_add_days(Days::new(offset))?;
            if self.schedule_mode == Mode::Weekly
                && !self
                    .weekly_days
                    .contains(&(date.weekday().num_days_from_sunday() as u8))
            {
                continue;
            }
            if let Some(dt) = date.and_time(time).and_local_timezone(Local).earliest() {
                let ms = u64::try_from(dt.timestamp_millis()).ok()?;
                if ms > now {
                    return Some(ms);
                }
            }
        }
        None
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Schedule {
    revision: u64,
    enabled: bool,
    plan: Option<Plan>,
    next_run_at: Option<u64>,
    last_run_at: Option<u64>,
    cooldowns: HashMap<usize, u64>,
}

impl Schedule {
    pub(super) fn view(&self) -> Value {
        json!({"revision":self.revision,"enabled":self.enabled,"plan":self.plan,
            "nextRunAt":self.next_run_at,"lastRunAt":self.last_run_at,
            "serverOffset":Local::now().format("%:z").to_string()})
    }

    fn due(&self, now: u64) -> bool {
        self.enabled
            && self.next_run_at.is_some_and(|at| at <= now)
            && self.plan.as_ref().is_some_and(Plan::valid)
    }
}

pub(super) fn read(store: &FileStore) -> anyhow::Result<Schedule> {
    Ok(store.get::<Schedule>(KEY)?.unwrap_or_default())
}

pub(crate) fn card(state: &AppState) -> Option<Value> {
    if !state.plugin_account_registry_local {
        return None;
    }
    let config = read(&state.alert_store).ok()?;
    Some(json!({
        "id":TASK, "enabled":config.enabled, "running":RUN.available_permits()==0,
        "lastRunAt":config.last_run_at, "nextRunAt":config.next_run_at,
        "scheduleMode":config.plan.as_ref().map(|p| p.schedule_mode),
        "interval":0, "min":0,"max":0
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Patch {
    expected_revision: u64,
    confirm: bool,
    enabled: bool,
    plan: Option<Plan>,
}

fn replace(store: &FileStore, patch: Patch, now: u64) -> anyhow::Result<Schedule> {
    store.mutate::<Schedule, _>(KEY, move |old| {
        let mut current = old.unwrap_or_default();
        anyhow::ensure!(
            patch.confirm && current.revision == patch.expected_revision,
            "stale"
        );
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("revision"))?;
        current.enabled = patch.enabled;
        current.next_run_at = None;
        if patch.enabled {
            let plan = patch
                .plan
                .filter(Plan::valid)
                .ok_or_else(|| anyhow::anyhow!("invalid plan"))?;
            current.next_run_at = Some(
                plan.next(now, false)
                    .ok_or_else(|| anyhow::anyhow!("time"))?,
            );
            // Do not reset the cooldown by editing or reordering the plan.
            let mut carry = HashMap::new();
            if let Some(previous) = &current.plan {
                for (i, target) in plan.targets.iter().enumerate() {
                    if let Some(last) = previous
                        .targets
                        .iter()
                        .position(|t| {
                            t.account_id == target.account_id
                                && t.model_id == target.model_id
                                && t.tenant_id == target.tenant_id
                        })
                        .and_then(|j| current.cooldowns.get(&j))
                    {
                        carry.insert(i, *last);
                    }
                }
            }
            current.cooldowns = carry;
            current.plan = Some(plan);
        }
        Ok(current)
    })
}

pub(crate) async fn save(state: AppState, patch: Patch) -> Reply {
    if !patch.confirm
        || patch.enabled != patch.plan.is_some()
        || patch.plan.as_ref().is_some_and(|p| !p.valid())
    {
        return Err(error_response(
            "Invalid warmup schedule or confirmation",
            StatusCode::BAD_REQUEST,
        ));
    }
    if let Some(plan) = &patch.plan {
        if !state.plugin_transport.supports_warmup() || !state.plugin_transport.ready() {
            return Err(unavailable());
        }
        let routes = candidates(state.clone()).await.ok_or_else(unavailable)?;
        if plan
            .targets
            .iter()
            .any(|target| binding_for(&routes, target).is_none())
        {
            return Err(error_response(
                "Warmup target changed",
                StatusCode::CONFLICT,
            ));
        }
    }
    // Disabling never depends on the old provider still being installed.
    let updated = tokio::task::spawn_blocking(move || replace(&state.alert_store, patch, now_ms()))
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| {
            error_response(
                "Warmup configuration changed or could not be saved",
                StatusCode::CONFLICT,
            )
        })?;
    ok_data(json!({"taskId":TASK, "schedule":updated.view()}))
}

#[derive(Clone, Copy)]
pub(super) struct Slot {
    revision: u64,
    started: u64,
}

fn claim(store: &FileStore, snapshot: &Schedule, now: u64) -> anyhow::Result<Schedule> {
    let revision = snapshot.revision;
    let expected = snapshot.next_run_at;
    store.mutate::<Schedule, _>(KEY, move |old| {
        let mut current = old.unwrap_or_default();
        anyhow::ensure!(
            current.revision == revision && current.next_run_at == expected && current.due(now),
            "slot changed"
        );
        let plan = current
            .plan
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("no plan"))?;
        let missed = plan.schedule_mode != Mode::OnReset
            && now.saturating_sub(expected.unwrap_or(now)) > 2 * SCAN;
        current.next_run_at = Some(
            plan.next(now, !missed)
                .ok_or_else(|| anyhow::anyhow!("time"))?,
        );
        if !missed {
            current.last_run_at = Some(now);
        }
        Ok(current)
    })
}

// A new or disabled configuration invalidates even queued items. Reserve
// cooldown before dispatch because a lost response may still use quota.
pub(super) async fn reserve(store: Arc<FileStore>, slot: Slot, index: usize) -> bool {
    tokio::task::spawn_blocking(move || {
        store
            .mutate::<Schedule, _>(KEY, move |old| {
                let mut config = old.unwrap_or_default();
                anyhow::ensure!(
                    config.enabled
                        && config.revision == slot.revision
                        && config.last_run_at == Some(slot.started),
                    "slot cancelled"
                );
                let plan = config
                    .plan
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("no plan"))?;
                if plan.schedule_mode == Mode::OnReset {
                    let now = now_ms();
                    anyhow::ensure!(cooled(&config, plan, index, now), "cooldown");
                    config.cooldowns.insert(index, now);
                }
                Ok(config)
            })
            .is_ok()
    })
    .await
    .unwrap_or(false)
}

fn cooled(config: &Schedule, plan: &Plan, index: usize, now: u64) -> bool {
    config
        .cooldowns
        .get(&index)
        .is_none_or(|at| now.saturating_sub(*at) >= u64::from(plan.cooldown_hours) * HOUR)
}

// Like A2A, the reset watcher only scans existing usage snapshots.
// A positive signal must still pass a fresh, model-specific usage query.
fn ready(store: &FileStore, target: &Target, window: Window, now: u64) -> Option<()> {
    let summary = store
        .get::<UsageReceipt>(&super::super::usage_receipt_key(&target.account_id))
        .ok()??;
    if summary.generation != target.generation
        || !summary.supported
        || summary.started_at_ms == 0
        || summary.started_at_ms > summary.checked_at_ms
        || summary.checked_at_ms > now
        || now - summary.checked_at_ms > HOUR
    {
        return None;
    }
    let rows = store
        .get::<window_readings::WindowReceipt>(&window_readings::key(&target.account_id))
        .ok()??
        .matching(&summary);
    rows.into_iter()
        .any(|row| {
            // Projected group indices are opaque. The live check resolves the actual model.
            full(
                &json!({"supported":true,"usage":{"windows":[row]}}),
                window,
                &target.model_id,
            )
        })
        .then_some(())
}

async fn tick(state: &AppState) -> anyhow::Result<()> {
    let Ok(_permit) = RUN.try_acquire() else {
        return Ok(());
    };
    let store = state.alert_store.clone();
    let work = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let now = now_ms();
        let config = read(&store)?;
        if !config.due(now) {
            return Ok(None);
        }
        let Some(plan) = config.plan.as_ref() else {
            return Ok(None);
        };
        let indices: Vec<_> = plan
            .targets
            .iter()
            .enumerate()
            .filter_map(|(i, t)| {
                if plan.schedule_mode == Mode::OnReset
                    && (!cooled(&config, plan, i, now)
                        || ready(&store, t, plan.window_target, now).is_none())
                {
                    return None;
                }
                Some(i)
            })
            .collect();
        if indices.is_empty() {
            return Ok(None);
        }
        let claimed = claim(&store, &config, now)?;
        if claimed.last_run_at != Some(now) {
            return Ok(None);
        }
        Ok(Some((
            Slot {
                revision: claimed.revision,
                started: now,
            },
            plan.clone(),
            indices,
        )))
    })
    .await??;
    let Some((slot, plan, indices)) = work else {
        return Ok(());
    };
    let recorder = Recorder::start(state.maintenance.store.clone(), TASK, "automatic", None)
        .map_err(anyhow::Error::msg)?;
    let routes = candidates(state.clone()).await.unwrap_or_default();
    let mut rows = Vec::new();
    for i in indices {
        if !rows.is_empty() {
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
        let target = &plan.targets[i];
        let Some(binding) = binding_for(&routes, target) else {
            rows.push(types::item(
                &json!({"provider":target.provider,"accountId":target.account_id,"status":"skipped",
                "message":"账号或路由不可用，请重新确认排期","warmupModel":target.model_id}),
                i,
            ));
            continue;
        };
        rows.push(
            execute(
                state,
                i,
                target,
                binding,
                &Dispatch {
                    only_full: plan.only_full_window,
                    window: plan.window_target,
                    prompt: &plan.prompt,
                    slot: Some(slot),
                },
            )
            .await,
        );
    }
    recorder.finish(rows, None).map_err(anyhow::Error::msg)?;
    Ok(())
}

pub(crate) fn spawn(state: AppState) {
    if !state.plugin_account_registry_local || !state.plugin_transport.supports_warmup() {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if state.plugin_transport.ready() && tick(&state).await.is_err() {
                tracing::warn!("Account warmup scheduler could not claim or record this slot");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(mode: Mode) -> Plan {
        Plan {
            targets: vec![Target {
                account_id: "account".into(),
                tenant_id: "t".into(),
                provider: "provider".into(),
                generation: 1,
                revision: 1,
                route_account_id: "route".into(),
                route_version: 1,
                catalog_revision: 1,
                public_model: "alias".into(),
                model_id: "mini".into(),
                archive_sha256: "hash".into(),
            }],
            window_target: Window::Weekly,
            only_full_window: true,
            prompt: "hi".into(),
            schedule_mode: mode,
            weekly_days: vec![1],
            run_time: "08:00".into(),
            every_days: 3,
            every_hours: 5,
            cooldown_hours: 4,
        }
    }

    fn patch(revision: u64, plan: Option<Plan>) -> Patch {
        Patch {
            expected_revision: revision,
            enabled: plan.is_some(),
            confirm: true,
            plan,
        }
    }

    #[test]
    fn reset_candidates_need_a_recent_matching_unstarted_window() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let target = plan(Mode::OnReset).targets.remove(0);
        let check = |at| ready(&store, &target, Window::Weekly, at).is_some();
        assert!(!check(100));
        let save = |at, window: Value| {
            let result = json!({"supported":true,"usage":{"windows":[window]}});
            let summary = UsageReceipt::project(1, at - 1, at, &result);
            daily_history::save(
                &store,
                &target.account_id,
                summary,
                window_readings::project(&result),
                None,
            )
            .unwrap();
        };
        save(
            100,
            json!({"window":"weekly","remainingPercent":"99.99","group":"opaque"}),
        );
        assert!(check(100));
        assert!(!check(99));
        assert!(!check(HOUR + 101));
        assert!(ready(&store, &target, Window::FiveHour, 100).is_none());
        let mut rotated = target.clone();
        rotated.generation += 1;
        assert!(ready(&store, &rotated, Window::Weekly, 100).is_none());
        for (i, flag) in ["aside", "countdownActive", "unlimited"]
            .into_iter()
            .enumerate()
        {
            let at = 200 + i as u64;
            let mut window = json!({"window":"weekly","remainingPercent":100});
            window[flag] = true.into();
            save(at, window);
            assert!(!check(at));
        }
    }

    #[test]
    fn calendar_and_interval_slots_match_local_time() {
        let at = |day, hour| {
            Local
                .with_ymd_and_hms(2026, 1, day, hour, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis() as u64
        };
        let mon = at(5, 8);
        let mut rule = plan(Mode::Weekly);
        assert!(rule.valid());
        assert_eq!(rule.next(at(5, 7), false), Some(mon));
        assert_eq!(rule.next(mon, true), Some(at(12, 8)));
        rule.weekly_days = vec![];
        assert!(!rule.valid());
        rule.schedule_mode = Mode::Daily;
        assert_eq!(rule.next(mon, true), Some(at(8, 8)));
        assert_eq!(rule.next(at(5, 9), false), Some(at(6, 8)));
        rule.schedule_mode = Mode::Hourly;
        assert_eq!(rule.next(mon, false), Some(mon + 5 * HOUR));
        rule.every_hours = 0;
        assert!(!rule.valid());
        let mut automatic = plan(Mode::OnReset);
        assert_eq!(automatic.next(mon, false), Some(mon + SCAN));
        automatic.only_full_window = false;
        assert!(!automatic.valid());
    }

    #[tokio::test]
    async fn durable_claim_rejects_stale_settings_duplicate_run_and_disabled_queue() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().into()).unwrap());
        let now = now_ms();
        assert!(!read(&store).unwrap().enabled);
        let saved = replace(&store, patch(0, Some(plan(Mode::OnReset))), now).unwrap();
        assert!(replace(&store, patch(0, None), now).is_err());
        assert!(claim(&store, &saved, now).is_err());
        let started = now + SCAN;
        let claimed = claim(&store, &saved, started).unwrap();
        assert!(claim(&store, &saved, started).is_err());
        let slot = Slot {
            revision: claimed.revision,
            started,
        };
        assert!(reserve(store.clone(), slot, 0).await);
        assert!(!reserve(store.clone(), slot, 0).await);
        let updated = replace(&store, patch(1, Some(plan(Mode::OnReset))), started).unwrap();
        assert!(!cooled(
            &updated,
            updated.plan.as_ref().unwrap(),
            0,
            started
        ));
        assert!(cooled(
            &updated,
            updated.plan.as_ref().unwrap(),
            0,
            started + 4 * HOUR
        ));
        let disabled = replace(&store, patch(2, None), started).unwrap();
        assert!(!disabled.enabled);
        assert_eq!(disabled.next_run_at, None);
        assert!(!reserve(store, slot, 0).await);
    }

    #[test]
    fn restart_skips_missed_slot_instead_of_replaying_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().into()).unwrap();
        let now = now_ms();
        let saved = replace(&store, patch(0, Some(plan(Mode::Hourly))), now).unwrap();
        let later = now + 7 * HOUR;
        let skipped = claim(&store, &saved, later).unwrap();
        assert_eq!(skipped.last_run_at, None);
        assert_eq!(skipped.next_run_at, Some(later + 5 * HOUR));
    }
}
