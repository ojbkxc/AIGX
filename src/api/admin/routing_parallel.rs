//! 路由并发请求配置端点（对齐 Agent2API v3.7.4 `GET/PUT /api/routing/parallel`）。
//!
//! - `GET /api/routing/parallel`：当前设置 + 默认值 + 版本摘要 + 候选目标（路由组 / 模型）。
//! - `PUT /api/routing/parallel`：body `{settings, revision}`；revision 不符 → 409。
//!
//! 存储：`AppConfig.parallel_policy`（`[parallel_policy]` 段），与 `[error_policy]`
//! 同一套 `update_admin_config` + 进程快照机制。
//!
//! 执行面（#28 已接通）：流式 chat completions（`src/api/openai/chat.rs`）在
//! 目标命中本配置白名单时，会用 `src/api/openai/parallel_exec.rs` 在既有顺序
//! failover 之前做一轮有界并发发车（首个有效输出胜出，其余取消；稳定单 Key /
//! UpstreamManaged 专线不参与并发；`bypassWhenStickyHit` 命中粘滞时保持单路）。
//! 视图里的 `executionWired: true` 表示配置已改变真实调度。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, update_admin_config, verify_admin};
use crate::parallel_policy::{
    self, group_target_id, model_target_id, ParallelPolicySnapshot, ParallelSettings,
};

fn view(state: &AppState, snapshot: &ParallelPolicySnapshot) -> Value {
    let channels = state.channel_store.snapshot();
    let enabled: Vec<_> = channels.iter().filter(|c| c.is_enabled()).collect();

    // 1) 模型目标：启用渠道声明过的模型（models 为空 = 全部模型 → 不参与列表，避免无限）。
    let mut model_providers: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for channel in &enabled {
        let provider = channel.channel_type.as_str().to_string();
        for model in &channel.models {
            let model = model.trim();
            if model.is_empty() {
                continue;
            }
            model_providers
                .entry(model.to_string())
                .or_default()
                .insert(provider.clone());
        }
    }

    let routing = state.routing_policy.snapshot();
    let mut targets: Vec<Value> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();

    // 2) 自定义路由组
    for group in &routing.profiles.groups {
        let id = group_target_id(&group.id);
        seen.insert(parallel_policy::target_lookup_key(&id));
        let providers: BTreeSet<&str> = group
            .members
            .iter()
            .filter(|m| m.included && !m.provider.trim().is_empty())
            .map(|m| m.provider.as_str())
            .collect();
        let account_count = enabled
            .iter()
            .filter(|c| providers.contains(c.channel_type.as_str()))
            .count();
        // candidates：组成员模型在启用渠道里的 (provider × model) 清单，供前端推演/
        // 弹窗展示真实候选（A2A 同键）。AIGX 无账号池 → `name` 用渠道名。
        let member_models: Vec<&str> = group
            .members
            .iter()
            .filter(|m| m.included && !m.model.trim().is_empty())
            .map(|m| m.model.trim())
            .collect();
        let candidates: Vec<Value> = enabled
            .iter()
            .filter(|c| providers.contains(c.channel_type.as_str()))
            .filter(|c| {
                member_models.iter().any(|wanted| {
                    c.models
                        .iter()
                        .any(|m| m.trim().eq_ignore_ascii_case(wanted))
                        || c.models.is_empty()
                })
            })
            .map(|c| {
                let provider = c.channel_type.as_str();
                json!({
                    "id": c.id,
                    "name": c.name,
                    "providerId": provider,
                    "providerLabel": super::routing_workspace::provider_label(provider),
                })
            })
            .collect();
        targets.push(json!({
            "id": id,
            "kind": "group",
            "groupId": group.id,
            "label": group.name,
            "modelId": group.model,
            "providerCount": providers.len(),
            "accountCount": account_count,
            "candidates": candidates,
        }));
    }

    // 3) 模型（命中路由组的对话请求走组级配置，故排除组内模型）
    let grouped_models: BTreeSet<String> = routing
        .profiles
        .groups
        .iter()
        .map(|g| g.model.trim().to_ascii_lowercase())
        .filter(|m| !m.is_empty())
        .collect();
    for (model, providers) in &model_providers {
        if grouped_models.contains(&model.to_ascii_lowercase()) {
            continue;
        }
        let id = model_target_id(model);
        if !seen.insert(parallel_policy::target_lookup_key(&id)) {
            continue;
        }
        let candidates: Vec<Value> = enabled
            .iter()
            .filter(|c| {
                c.models
                    .iter()
                    .any(|m| m.trim().eq_ignore_ascii_case(model))
            })
            .map(|c| {
                let provider = c.channel_type.as_str();
                json!({
                    "id": c.id,
                    "name": c.name,
                    "providerId": provider,
                    "providerLabel": super::routing_workspace::provider_label(provider),
                })
            })
            .collect();
        targets.push(json!({
            "id": id,
            "kind": "model",
            "label": model,
            "modelId": model,
            "providerCount": providers.len(),
            "accountCount": candidates.len(),
            "candidates": candidates,
        }));
    }

    // 4) 白名单里已保存但当前目录暂未出现的条目：保留显示（missing=true）
    for key in &snapshot.settings.enabled_targets {
        let lookup = parallel_policy::target_lookup_key(key);
        if seen.contains(&lookup) {
            continue;
        }
        if let Some(model) = key.strip_prefix("model:") {
            targets.push(json!({
                "id": key,
                "kind": "model",
                "label": model,
                "modelId": model,
                "providerCount": 0,
                "accountCount": 0,
                "candidates": [],
                "missing": true,
            }));
        } else if let Some(group) = key.strip_prefix("group:") {
            targets.push(json!({
                "id": key,
                "kind": "group",
                "groupId": group,
                "label": group,
                "modelId": "",
                "providerCount": 0,
                "accountCount": 0,
                "candidates": [],
                "missing": true,
            }));
        }
    }

    json!({
        "settings": snapshot.settings,
        "defaults": ParallelSettings::default(),
        "revision": parallel_policy::revision(snapshot),
        "configured": snapshot.configured,
        "targets": targets,
        "executionWired": true,
    })
}

/// GET /api/routing/parallel
pub async fn handle_get_routing_parallel(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let snapshot = parallel_policy::snapshot();
    Ok(Json(json!({
        "success": true,
        "data": view(&state, &snapshot),
    })))
}

/// PUT /api/routing/parallel —— body `{settings, revision}`；409 = 版本已变化。
pub async fn handle_update_routing_parallel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let settings_value = body
        .get("settings")
        .cloned()
        .ok_or_else(|| error_response("缺少并发请求设置", StatusCode::BAD_REQUEST))?;
    let mut settings = serde_json::from_value::<ParallelSettings>(settings_value).map_err(|e| {
        error_response(
            &format!("并发请求设置格式不正确：{e}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    settings.normalize();
    settings.validate().map_err(|e| {
        error_response(
            &format!("并发请求设置校验失败：{e}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    let revision = body
        .get("revision")
        .and_then(|v| v.as_str())
        .ok_or_else(|| error_response("缺少设置版本，请重新读取", StatusCode::BAD_REQUEST))?
        .to_string();
    let current = parallel_policy::revision(&parallel_policy::snapshot());
    if current != revision {
        return Err(error_response(
            "并发请求设置已在其他窗口修改，请重新读取后保存",
            StatusCode::CONFLICT,
        ));
    }
    let saved = settings.clone();
    update_admin_config(&state, &headers, move |config| {
        config.parallel_policy = Some(saved);
        Ok(())
    })
    .await?;
    let config = state.config_manager.get().await;
    let snapshot = parallel_policy::build_snapshot(&config);
    parallel_policy::install_snapshot(Arc::new(snapshot.clone()));
    Ok(Json(json!({
        "success": true,
        "data": view(&state, &snapshot),
    })))
}
