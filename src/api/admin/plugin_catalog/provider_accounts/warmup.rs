//! Admin-initiated account warmup. A candidate is a published route, never an
//! arbitrary upstream URL, channel, unvalidated model or bearer token.
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use super::{
    daily_history, error_response, now_ms, ok_data, query_single_account_usage, unavailable,
    window_readings, AppState, ProviderAccounts, Reply, StatusCode, UsageReceipt,
};
use crate::bridge::plugin::{PluginChatCall, PluginRouteBinding};
use crate::maintenance::{storage::Recorder, types};
use crate::plugin_package::account_registry::Registry;
use crate::plugin_package::provider_accounts::{source_lock_evidence, AccountView, Status};

pub(super) mod schedule;

const TASK: &str = "accountWarmup";
const MAX_STEPS: usize = 64;
static RUN: Semaphore = Semaphore::const_new(1);
static RECENT: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    account_id: String,
    tenant_id: String,
    provider: String,
    revision: u64,
    generation: u64,
    route_account_id: String,
    route_version: u64,
    catalog_revision: u16,
    public_model: String,
    model_id: String,
    archive_sha256: String,
}

impl Target {
    fn project(account: &AccountView, binding: &PluginRouteBinding) -> Option<Self> {
        if account.pre_enroll_account_id()? != binding.account_id
            || account.status() != Status::Active
            || !account.credential_present()
            || account.needs_relogin()
            || !account.dispatch_eligible()
            || !account.source_lock().has_release_key(
                &binding.plugin_id,
                &binding.plugin_version,
                &binding.target,
            )
        {
            return None;
        }
        Some(Self {
            account_id: account.id().into(),
            tenant_id: account.tenant_id().into(),
            provider: account.provider().into(),
            revision: account.usage_revision(),
            generation: account.generation(),
            route_account_id: binding.account_id.clone(),
            route_version: binding.route_version,
            catalog_revision: binding.catalog_revision,
            public_model: binding.public_model.clone(),
            model_id: binding.model_id.clone(),
            archive_sha256: account.source_lock().archive_sha256().into(),
        })
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
enum Window {
    #[serde(rename = "weekly")]
    Weekly,
    #[serde(rename = "5h")]
    FiveHour,
    #[serde(rename = "either")]
    Either,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Manual {
    confirm: bool,
    request_id: String,
    targets: Vec<Target>,
    window_target: Window,
    only_full_window: bool,
    prompt: String,
}

fn valid(request: &Manual) -> bool {
    request.confirm
        && super::provider_accounts::canonical_id(&request.request_id)
        && valid_selection(&request.targets, &request.prompt)
}

fn valid_selection(targets: &[Target], prompt: &str) -> bool {
    let Some(first) = targets.first() else {
        return false;
    };
    let mut seen = HashSet::new();
    targets.len() <= MAX_STEPS
        && !prompt.trim().is_empty()
        && prompt.chars().count() <= 200
        && !prompt.contains('\0')
        && targets.iter().all(|target| {
            target.tenant_id == first.tenant_id
                && seen.insert((&target.account_id, &target.model_id))
        })
}

fn permitted(state: &AppState, route: &PluginRouteBinding) -> bool {
    let name = route.model_id.to_ascii_lowercase();
    !name.trim().is_empty()
        && ![
            "image",
            "embedding",
            "rerank",
            "whisper",
            "tts",
            "moderation",
            "video",
            "decision",
        ]
        .iter()
        .any(|part| name.contains(part))
        && !state
            .model_rules
            .is_disabled(&route.plugin_id, &route.public_model)
        && !state
            .model_rules
            .is_disabled(&route.plugin_id, &route.model_id)
}

async fn candidates(state: AppState) -> Option<Vec<(Target, PluginRouteBinding)>> {
    tokio::task::spawn_blocking(move || {
        let registry =
            Registry::with_runtime(&state.alert_store, state.plugin_transport.ready()).ok()?;
        let accounts =
            ProviderAccounts::new(&state.alert_store, crate::crypto::secret::data_dir()).ok()?;
        let rows = accounts.list(now_ms()).ok()?;
        let by_route: HashMap<_, _> = rows
            .iter()
            .filter_map(|a| Some((a.pre_enroll_account_id()?, a)))
            .collect();
        let routes = registry.eligible_bindings().ok()?;
        let mut out = Vec::new();
        for route in routes {
            if !permitted(&state, &route) {
                continue;
            }
            let Some(account) = by_route.get(route.account_id.as_str()) else {
                continue;
            };
            if let Some(target) = Target::project(account, &route) {
                out.push((target, route));
            }
        }
        Some(out)
    })
    .await
    .ok()
    .flatten()
}

fn binding_for(
    routes: &[(Target, PluginRouteBinding)],
    target: &Target,
) -> Option<PluginRouteBinding> {
    let mut matches = routes.iter().filter(|(candidate, _)| candidate == target);
    let (_, binding) = matches.next()?;
    matches.next().is_none().then(|| binding.clone())
}

pub(super) async fn options(state: AppState) -> Reply {
    let schedule = schedule::read(&state.alert_store).map_err(|_| unavailable())?;

    let ready = state.plugin_transport.supports_warmup() && state.plugin_transport.ready();
    let targets: Vec<_> = if ready {
        candidates(state)
            .await
            .ok_or_else(unavailable)?
            .into_iter()
            .map(|(t, _)| t)
            .collect()
    } else {
        Vec::new()
    };
    ok_data(json!({
        "taskId": TASK, "requestId": uuid::Uuid::new_v4().to_string(),
        "ready": ready, "running": RUN.available_permits() == 0, "targets": targets,
        "maxSteps": MAX_STEPS,"schedule":schedule.view()
    }))
}

pub(super) async fn manual(state: AppState, request: Manual) -> Reply {
    if !valid(&request) {
        return Err(error_response(
            "Invalid warmup selection or confirmation",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !state.plugin_transport.supports_warmup() || !state.plugin_transport.ready() {
        return Err(unavailable());
    }
    let permit = RUN
        .try_acquire()
        .map_err(|_| error_response("Account warmup already running", StatusCode::CONFLICT))?;
    let routes = candidates(state.clone()).await.ok_or_else(unavailable)?;
    let mut work = Vec::with_capacity(request.targets.len());
    for target in request.targets {
        let binding = binding_for(&routes, &target).ok_or_else(|| {
            error_response("Warmup target changed or ambiguous", StatusCode::CONFLICT)
        })?;
        work.push((target, binding));
    }
    {
        let mut recent = RECENT.lock();
        if recent.contains(&request.request_id) {
            return Err(error_response(
                "Warmup already submitted",
                StatusCode::CONFLICT,
            ));
        }
        recent.push_front(request.request_id.clone());
        recent.truncate(1024);
    }
    let recorder = Recorder::start(state.maintenance.store.clone(), TASK, "manual", None)
        .map_err(|_| unavailable())?;
    let response = json!({
        "requestId": request.request_id,
        "accepted": work.len(),
        "run": recorder.run,
    });
    tokio::spawn(async move {
        let _permit = permit;
        let mut rows = Vec::with_capacity(work.len());
        for (i, (target, binding)) in work.into_iter().enumerate() {
            if i > 0 {
                tokio::time::sleep(Duration::from_millis(1200)).await;
            }
            rows.push(
                execute(
                    &state,
                    i,
                    &target,
                    binding,
                    &Dispatch {
                        only_full: request.only_full_window,
                        window: request.window_target,
                        prompt: request.prompt.trim(),
                        slot: None,
                    },
                )
                .await,
            );
        }
        if recorder.finish(rows, None).is_err() {
            tracing::warn!("Failed to persist account warmup results");
        }
    });
    ok_data(response)
}

async fn current(
    state: &AppState,
    target: &Target,
    binding: &PluginRouteBinding,
) -> Option<AccountView> {
    let state = state.clone();
    let target = target.clone();
    let binding = binding.clone();
    tokio::task::spawn_blocking(move || {
        if !permitted(&state, &binding) {
            return None;
        }
        let registry =
            Registry::with_runtime(&state.alert_store, state.plugin_transport.ready()).ok()?;
        registry.recheck_binding(&binding).ok()?;
        let accounts =
            ProviderAccounts::new(&state.alert_store, crate::crypto::secret::data_dir()).ok()?;
        let row = accounts.get(&target.account_id, now_ms()).ok()?;
        (Target::project(&row, &binding)? == target).then_some(row)
    })
    .await
    .ok()
    .flatten()
}

// A2A uses usage.models to bind an upstream model to its quota group.
// An absent mapping is usable only when the account has a single quota pool.
fn full(usage: &Value, window: Window, model: &str) -> bool {
    if usage["supported"] != true {
        return false;
    }
    let data = &usage["usage"];
    let Some(rows) = data["windows"].as_array() else {
        return false;
    };
    if rows.len() > 64 {
        return false;
    }
    let mut selected: Option<&str> = None;
    if let Some(models) = data["models"].as_array() {
        for entry in models {
            let id = entry
                .get("id")
                .or_else(|| entry.get("modelId"))
                .and_then(Value::as_str);
            if !id.is_some_and(|id| id.trim().eq_ignore_ascii_case(model)) {
                continue;
            }
            if let Some(key) = entry["group"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if selected
                    .replace(key)
                    .is_some_and(|old| !old.eq_ignore_ascii_case(key))
                {
                    return false;
                }
            }
        }
    }
    let mut group: Option<&str> = None;
    let mut matched = false;
    for row in rows {
        if row.get("aside").is_some_and(|v| v.as_bool() != Some(false)) {
            continue;
        }
        let Some(cycle) = row["window"].as_str() else {
            continue;
        };
        let key = match row.get("group") {
            Some(Value::String(s)) => s.trim(),
            None => "",
            _ => return false,
        };
        if selected.is_some_and(|g| !g.eq_ignore_ascii_case(key)) {
            continue;
        }
        if group
            .replace(key)
            .is_some_and(|g| !g.eq_ignore_ascii_case(key))
        {
            return false;
        }
        if !matches!(
            (window, cycle.trim().to_ascii_lowercase().as_str()),
            (Window::Weekly | Window::Either, "weekly" | "monthly")
                | (Window::FiveHour | Window::Either, "5h" | "daily")
        ) {
            continue;
        }
        let pct = row["remainingPercent"]
            .as_f64()
            .or_else(|| row["remainingPercent"].as_str()?.trim().parse().ok());
        if row
            .get("unlimited")
            .is_none_or(|v| v.as_bool() == Some(false))
            && row["countdownActive"] != true
            && pct.is_some_and(|v| (99.99..=100.0).contains(&v))
        {
            matched = true;
        }
    }
    matched
}

async fn read_usage(state: &AppState, account: &AccountView) -> Option<Value> {
    let started = now_ms();
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        query_single_account_usage(&state.alert_store, account, super::UsageRead::SingleAttempt),
    )
    .await
    .ok()?;
    if result["supported"] != true || result["account_id"].as_str()? != account.id() {
        return None;
    }
    let receipt = UsageReceipt::project(account.generation(), started, now_ms(), &result);
    let windows = window_readings::project(&result);
    let daily = window_readings::daily_usage(
        &result["usage"],
        account.id(),
        account.tenant_id(),
        account.provider(),
        &receipt,
    );
    let store = state.alert_store.clone();
    let id = account.id().to_owned();
    let generation = account.generation();
    let saved = tokio::task::spawn_blocking(move || {
        let accounts = ProviderAccounts::new(&store, crate::crypto::secret::data_dir()).ok()?;
        let row = accounts.get(&id, now_ms()).ok()?;
        if row.generation() != generation || row.status() != Status::Active {
            return None;
        }
        let winner = daily_history::save(&store, &id, receipt, windows, daily).ok()?;
        (winner.generation == generation && winner.started_at_ms == started).then_some(())
    })
    .await
    .ok()
    .flatten();
    saved.map(|_| result)
}

struct Dispatch<'a> {
    only_full: bool,
    window: Window,
    prompt: &'a str,
    slot: Option<schedule::Slot>,
}

async fn execute(
    state: &AppState,
    index: usize,
    target: &Target,
    binding: PluginRouteBinding,
    dispatch: &Dispatch<'_>,
) -> types::Item {
    let started = Instant::now();
    let finish = |status: &str, message: &str| {
        types::item(
            &json!({
                "provider": target.provider, "accountId": target.account_id, "status": status,
                "message": message, "warmupModel": target.model_id,
                "durationMs": started.elapsed().as_millis() as u64,
            }),
            index,
        )
    };
    if dispatch.only_full {
        let Some(account) = current(state, target, &binding).await else {
            return finish("skipped", "账号或路由已变化，未发送");
        };
        let Some(usage) = read_usage(state, &account).await else {
            return finish("skipped", "无法核实当前配额，未发送");
        };
        if !full(&usage, dispatch.window, &target.model_id) {
            return finish("skipped", "指定窗口未满额或缺少明确的分组读数，未发送");
        }
    }
    let Some(account) = current(state, target, &binding).await else {
        return finish("skipped", "账号或路由已变化，未发送");
    };
    if let Some(slot) = dispatch.slot {
        if !schedule::reserve(state.alert_store.clone(), slot, index).await {
            return finish(
                "skipped",
                "排期已变更、处于冷却期或无法确认执行状态，未发送",
            );
        }
    }
    let source = source_lock_evidence(account.source_lock());
    let call = PluginChatCall {
        request: json!({
            "model": binding.model_id, "messages": [{"role":"user","content":dispatch.prompt.trim()}],
            "max_tokens": 16, "stream": false,
        }),
        binding,
        stream: false,
        request_id: uuid::Uuid::new_v4().to_string(),
    };
    let response = tokio::time::timeout(
        Duration::from_secs(45),
        state.plugin_transport.warmup(
            &call,
            account.tenant_id(),
            account.id(),
            account.generation(),
            &source,
        ),
    )
    .await;
    match response {
        Ok(Ok(reply))
            if reply
                .content
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || reply
                    .reasoning
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty()) => {}
        Ok(Err(err)) if err.pre_send => {
            return finish("failed", "运行器未就绪或账号准入失败，未发送")
        }
        _ => return finish("failed", "预热响应未确认，请先核对额度，未自动重试"),
    }
    if current(state, target, &call.binding).await.is_none() {
        return finish("failed", "请求后账号或路由发生变化，结果未确认");
    }
    if read_usage(state, &account).await.is_some() {
        finish("refreshed", "已收到预热响应，已回查额度")
    } else {
        finish("refreshed", "已收到预热响应，额度回查未确认")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn selection() -> Manual {
        serde_json::from_value(json!({
            "confirm":true, "requestId":uuid::Uuid::new_v4().to_string(), "windowTarget":"weekly",
            "onlyFullWindow":true, "prompt":"hi", "targets":[{
                "accountId":"a", "tenantId":"t", "provider":"p", "revision":7, "generation":1,
                "routeAccountId":"r", "routeVersion":3, "catalogRevision":2,
                "publicModel":"alias", "modelId":"mini", "archiveSha256":"digest"
            }]
        }))
        .unwrap()
    }

    #[test]
    fn manual_requires_consent_identity_and_distinct_routes_in_one_tenant() {
        let mut req = selection();
        assert!(valid(&req));
        req.confirm = false;
        assert!(!valid(&req));
        req.confirm = true;
        let mut another = req.targets[0].clone();
        another.public_model = "alias2".into();
        req.targets.push(another);
        assert!(!valid(&req));
        req.targets[1].account_id = "b".into();
        req.targets[1].tenant_id = "other".into();
        assert!(!valid(&req));
        req.targets[1].tenant_id = "t".into();
        assert!(valid(&req));
        req.request_id = "replay".into();
        assert!(!valid(&req));
        req = selection();
        req.prompt = " ".into();
        assert!(!valid(&req));
        req.prompt = "长".repeat(201);
        assert!(!valid(&req));
        req.prompt = "hi".into();
        req.targets.clear();
        assert!(!valid(&req));
    }

    #[test]
    fn full_requires_a_matching_measured_unstarted_window() {
        let mut usage = json!({"supported":true,"usage":{"windows":[
            {"window":"weekly","remainingPercent":"99.99"},
            {"window":"5h","remainingPercent":70}
        ]}});
        assert!(full(&usage, Window::Weekly, "mini"));
        assert!(full(&usage, Window::Either, "mini"));
        assert!(!full(&usage, Window::FiveHour, "mini"));
        for bad in [
            json!({"window":"weekly","remainingPercent":100,"unlimited":true}),
            json!({"window":"weekly","remainingPercent":100,"aside":true}),
            json!({"window":"weekly","remainingPercent":100,"countdownActive":true}),
            json!({"window":"weekly","remainingPercent":101}),
            json!({"window":"weekly","remainingPercent":"NaN"}),
            json!({"window":"weekly","remaining":100}),
        ] {
            usage["usage"]["windows"][0] = bad;
            assert!(!full(&usage, Window::Either, "mini"));
        }
        usage["usage"]["windows"][0] = json!({"window":"daily","remainingPercent":100});
        assert!(full(&usage, Window::FiveHour, "mini"));
        usage["supported"] = json!(false);
        assert!(!full(&usage, Window::Either, "mini"));
    }

    #[test]
    fn ambiguous_or_other_quota_groups_do_not_trigger_warmup() {
        let mut usage = json!({"supported":true,"usage":{"windows":[
            {"group":"a","window":"weekly","remainingPercent":90},
            {"group":"b","window":"weekly","remainingPercent":100}
        ]}});
        assert!(!full(&usage, Window::Weekly, "mini"));
        usage["usage"]["models"] =
            json!([{"id":"mini","group":"a"},{"modelId":"large","group":"B"}]);
        assert!(!full(&usage, Window::Weekly, "mini"));
        assert!(full(&usage, Window::Weekly, "large"));
        usage["usage"]["models"][0]["id"] = json!("large");
        assert!(!full(&usage, Window::Weekly, "large"));
    }
}
