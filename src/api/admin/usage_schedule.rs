//! 余额自动查询调度策略接口：`GET / PUT /api/usage-schedule`。
//!
//! 只有启用了本机账号查询调度器的部署可以写入。策略与任务台账一起原子更新，
//! 仅影响已授权且跟随全局策略的账号。无消费者时保留配置回显，禁止非空写入。

use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde_json::{json, Map, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin};
use super::plugin_catalog::provider_accounts::usage_jobs;
use crate::config::usage_schedule::{
    DisabledAccountScheduleMode, UsageSchedulePatch, UsageScheduleSettings,
    MAX_ACTIVE_RECHECK_SECONDS, MAX_ACTIVE_SETTLE_SECONDS, MAX_ACTIVE_WINDOW_MINUTES,
    MAX_DISABLED_INTERVAL_MINUTES, MAX_IDLE_INTERVAL_MINUTES, MAX_SHARED_EGRESS_STAGGER_SECONDS,
    MIN_ACTIVE_RECHECK_SECONDS, MIN_ACTIVE_SETTLE_SECONDS, MIN_ACTIVE_WINDOW_MINUTES,
    MIN_DISABLED_INTERVAL_MINUTES, MIN_IDLE_INTERVAL_MINUTES, MIN_SHARED_EGRESS_STAGGER_SECONDS,
};

/// GET /api/usage-schedule —— 返回当前全局余额自动查询调度策略（扁平完整对象）。
pub async fn handle_get_usage_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    respond(&state, UsageSchedulePatch::default()).await
}

/// PUT /api/usage-schedule —— 仅保存可执行字段，空补丁只读。
pub async fn handle_update_usage_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).map_err(|error| {
            error_response(
                &format!("请求体不是有效 JSON：{error}"),
                StatusCode::BAD_REQUEST,
            )
        })?
    };
    let Some(object) = payload.as_object() else {
        return Err(error_response(
            "请求体必须是 JSON 对象",
            StatusCode::BAD_REQUEST,
        ));
    };
    let patch =
        patch_from(object).map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    respond(&state, patch).await
}

async fn respond(
    state: &AppState,
    patch: UsageSchedulePatch,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let available = usage_jobs::pacing_available(state);
    if !available {
        ensure_patch_executable(&patch)
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    }
    if patch
        .disabled_mode
        .is_some_and(|mode| mode != DisabledAccountScheduleMode::Skip)
        || patch.disabled_min_interval_minutes.is_some()
    {
        return Err(error_response(
            "已禁用账号固定跳过自动查询，不支持设置查询间隔",
            StatusCode::BAD_REQUEST,
        ));
    }
    let current = state.config_manager.get().await.usage_schedule;
    #[cfg(feature = "sqlite-kv")]
    let current = if available {
        usage_jobs::global_policy(state, current, patch)
            .await
            .map_err(|_| {
                error_response(
                    "无法读取或保存额度查询调度，请重新读取确认",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?
    } else {
        current
    };
    let mut view = state_json(&current);
    view["workerAvailable"] = json!(available);
    Ok(Json(view))
}

/// 非空补丁在无消费者时拒绝应用（纯函数，便于单测锁死「不可保存假生效配置」）。
fn ensure_patch_executable(patch: &UsageSchedulePatch) -> Result<(), String> {
    if *patch == UsageSchedulePatch::default() {
        return Ok(());
    }
    Err(
        "当前部署未接入全局额度自动查询巡检，无法保存调度策略。请检查本地 SQLite 账号库和 AIGX_ENABLE_ACCOUNT_USAGE_SCHEDULES。"
            .to_string(),
    )
}

/// 严格解析部分更新补丁：出现即校验，非法类型/越界直接 400（中文消息）。
fn patch_from(object: &Map<String, Value>) -> Result<UsageSchedulePatch, String> {
    let known = state_json(&UsageScheduleSettings::default());
    if object.keys().any(|key| known.get(key).is_none()) {
        return Err("调度补丁包含未知或只读字段".to_owned());
    }
    let mut patch = UsageSchedulePatch::default();

    let parse_bool = |key: &str| -> Result<Option<bool>, String> {
        let Some(value) = object.get(key) else {
            return Ok(None);
        };
        value
            .as_bool()
            .map(Some)
            .ok_or_else(|| format!("{key} 必须是 true 或 false"))
    };
    let parse_int =
        |key: &str, min: i64, max: i64, label: &str, unit: &str| -> Result<Option<i64>, String> {
            let Some(value) = object.get(key) else {
                return Ok(None);
            };
            value
                .as_i64()
                .filter(|value| (min..=max).contains(value))
                .map(Some)
                .ok_or_else(|| format!("{label}必须是 {min}~{max} {unit}的整数"))
        };

    patch.active_recheck_enabled = parse_bool("activeRecheckEnabled")?;
    patch.active_window_minutes = parse_int(
        "activeWindowMinutes",
        MIN_ACTIVE_WINDOW_MINUTES,
        MAX_ACTIVE_WINDOW_MINUTES,
        "活跃时间窗口",
        "分钟",
    )?;
    patch.active_recheck_seconds = parse_int(
        "activeRecheckSeconds",
        MIN_ACTIVE_RECHECK_SECONDS,
        MAX_ACTIVE_RECHECK_SECONDS,
        "调用后补查间隔",
        "秒",
    )?;
    patch.active_settle_seconds = parse_int(
        "activeSettleSeconds",
        MIN_ACTIVE_SETTLE_SECONDS,
        MAX_ACTIVE_SETTLE_SECONDS,
        "调用落账缓冲",
        "秒",
    )?;
    patch.idle_throttle_enabled = parse_bool("idleThrottleEnabled")?;
    patch.idle_min_interval_minutes = parse_int(
        "idleMinIntervalMinutes",
        MIN_IDLE_INTERVAL_MINUTES,
        MAX_IDLE_INTERVAL_MINUTES,
        "空闲最短刷新间隔",
        "分钟",
    )?;
    patch.shared_egress_idle_min_minutes = parse_int(
        "sharedEgressIdleMinMinutes",
        MIN_IDLE_INTERVAL_MINUTES,
        MAX_IDLE_INTERVAL_MINUTES,
        "同出口空闲最短间隔",
        "分钟",
    )?;
    if let Some(value) = object.get("disabledMode") {
        let Some(mode) = value.as_str().and_then(DisabledAccountScheduleMode::parse) else {
            return Err("disabledMode 必须是 throttle、followAccount 或 skip".to_string());
        };
        patch.disabled_mode = Some(mode);
    }
    patch.disabled_min_interval_minutes = parse_int(
        "disabledMinIntervalMinutes",
        MIN_DISABLED_INTERVAL_MINUTES,
        MAX_DISABLED_INTERVAL_MINUTES,
        "已禁用账号最短间隔",
        "分钟",
    )?;
    patch.shared_egress_stagger_enabled = parse_bool("sharedEgressStaggerEnabled")?;
    patch.shared_egress_stagger_seconds = parse_int(
        "sharedEgressStaggerSeconds",
        MIN_SHARED_EGRESS_STAGGER_SECONDS,
        MAX_SHARED_EGRESS_STAGGER_SECONDS,
        "同出口错峰间隔",
        "秒",
    )?;

    Ok(patch)
}

/// 扁平完整对象（无 envelope，与 checkin `auto_state` 同风格）。
fn state_json(settings: &UsageScheduleSettings) -> Value {
    serde_json::to_value(settings).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合法部分更新只带给出的字段；非法模式/越界/类型错全部 400。
    #[test]
    fn patch_from_accepts_partial_and_rejects_invalid() {
        let ok = json!({
            "activeRecheckEnabled": false,
            "disabledMode": "skip",
            "sharedEgressStaggerSeconds": 45
        });
        let patch = patch_from(ok.as_object().unwrap()).expect("合法补丁");
        assert_eq!(patch.active_recheck_enabled, Some(false));
        assert_eq!(patch.disabled_mode, Some(DisabledAccountScheduleMode::Skip));
        assert_eq!(patch.shared_egress_stagger_seconds, Some(45));
        assert_eq!(patch.idle_min_interval_minutes, None);

        for unknown in [json!({"workerAvailable":true}), json!({"idleMinMinutes":1})] {
            assert!(patch_from(unknown.as_object().unwrap()).is_err());
        }
        let bad_mode = json!({ "disabledMode": "unknown" });
        assert!(patch_from(bad_mode.as_object().unwrap()).is_err());

        let bad_range = json!({ "activeRecheckSeconds": 10 });
        assert!(patch_from(bad_range.as_object().unwrap()).is_err());

        let wrong_type = json!({ "activeWindowMinutes": "ten" });
        assert!(patch_from(wrong_type.as_object().unwrap()).is_err());

        let boolean_type = json!({ "idleThrottleEnabled": 1 });
        assert!(patch_from(boolean_type.as_object().unwrap()).is_err());

        // 空对象 = 无字段（调用方据此幂等回显）
        assert_eq!(
            patch_from(&Map::new()).unwrap(),
            UsageSchedulePatch::default()
        );
    }

    /// 无全局 sweep 消费者：即使是范围合法的非空补丁也必须拒绝写入；空补丁才允许幂等回显。
    #[test]
    fn non_empty_patch_is_rejected_without_consumer() {
        let valid_nonempty = [
            json!({ "activeRecheckEnabled": false }),
            json!({ "activeWindowMinutes": 25 }),
            json!({ "disabledMode": "skip" }),
            json!({ "sharedEgressStaggerEnabled": true, "sharedEgressStaggerSeconds": 45 }),
        ];
        for value in valid_nonempty {
            let patch = patch_from(value.as_object().unwrap()).expect("字段本身合法");
            assert_ne!(patch, UsageSchedulePatch::default());
            let message = ensure_patch_executable(&patch).expect_err("非空补丁必须拒绝");
            assert!(
                message.contains("未接入全局额度自动查询巡检"),
                "提示应说明未接入：{message}"
            );
        }

        assert!(ensure_patch_executable(&UsageSchedulePatch::default()).is_ok());
        let noop = patch_from(&Map::new()).unwrap();
        assert!(ensure_patch_executable(&noop).is_ok());
    }

    /// 边界值可保存；响应是扁平 camelCase 完整对象（无 envelope）。
    #[test]
    fn state_json_is_flat_and_complete() {
        let settings = UsageScheduleSettings {
            active_window_minutes: MAX_ACTIVE_WINDOW_MINUTES,
            active_recheck_seconds: MIN_ACTIVE_RECHECK_SECONDS,
            active_settle_seconds: MIN_ACTIVE_SETTLE_SECONDS,
            idle_min_interval_minutes: MIN_IDLE_INTERVAL_MINUTES,
            shared_egress_idle_min_minutes: MAX_IDLE_INTERVAL_MINUTES,
            disabled_min_interval_minutes: MAX_DISABLED_INTERVAL_MINUTES,
            shared_egress_stagger_seconds: MAX_SHARED_EGRESS_STAGGER_SECONDS,
            ..UsageScheduleSettings::default()
        };
        assert!(settings.validate().is_ok());
        let value = state_json(&settings);
        assert!(value.get("success").is_none(), "不得带 envelope");
        assert!(value.get("data").is_none(), "不得带 envelope");
        assert_eq!(value["activeWindowMinutes"], json!(1440));
        assert_eq!(value["disabledMode"], json!("throttle"));
        assert_eq!(value["sharedEgressStaggerSeconds"], json!(600));
    }
}
