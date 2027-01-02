//! Installed script (QuickJS `scheduled_task`) inventory and update check.
//!
//! Thin HTTP face over `plugin_package::script_inventory`; automatic maintenance
//! (#30) calls the same shared functions directly. Only real install-book data
//! is returned: an empty book yields empty lists, never synthetic rows.
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
#[cfg(feature = "sqlite-kv")]
use serde_json::json;
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

fn unavailable() -> (StatusCode, Json<Value>) {
    error_response(
        "Installed script inventory requires local SQLite storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<Value>)> {
    let _ = verify_admin_principal(state, headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if !state.alert_store.supports_plugin_metadata() {
            return Err(unavailable());
        }
        Ok(())
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn reply(data: Value) -> ([(axum::http::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(json!({"success": true, "data": data})),
    )
}

/// `GET /api/plugins/scripts/installed` — installed QuickJS task scripts.
pub(crate) async fn installed(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let scripts = tokio::task::spawn_blocking(move || {
            crate::plugin_package::script_inventory::installed_scripts(&store)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not read installed scripts",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not read installed scripts",
                StatusCode::SERVICE_UNAVAILABLE,
            )
        })?;
        Ok(reply(json!({ "scripts": scripts })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// `POST /api/plugins/scripts/update-check` — operator-triggered update check
/// of every installed script against the current catalog snapshots.
pub(crate) async fn update_check(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let outcomes = tokio::task::spawn_blocking(move || {
            crate::plugin_package::script_inventory::installed_script_update_check(&store, true)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not check installed script updates",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not check installed script updates",
                StatusCode::SERVICE_UNAVAILABLE,
            )
        })?;
        Ok(reply(json!({ "outcomes": outcomes })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// `GET /api/plugins/scripts/runtime` — script host runtime status.
///
/// AIGX probes a real Bun binary (system PATH or an operator-configured absolute
/// path) and reports what it actually found. It still does not embed a Bun
/// script-provider execution host, so `supported` stays false and script
/// providers cannot be installed, enabled or run; the admin UI shows that
/// reason instead of fabricating a runtime.
pub(crate) async fn runtime(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        Ok(reply(runtime_json(&state).await))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
const RUNTIME_PREFS_KEY: &str = "plugin_script_runtime";
#[cfg(feature = "sqlite-kv")]
const BUN_MIN_VERSION: &str = "1.2.0";
#[cfg(feature = "sqlite-kv")]
const MAX_RUNTIME_BODY: usize = 4 * 1024;

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
struct BunRuntimePrefs {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    custom_path: String,
}

#[cfg(feature = "sqlite-kv")]
impl Default for BunRuntimePrefs {
    fn default() -> Self {
        Self {
            mode: "system".to_string(),
            custom_path: String::new(),
        }
    }
}

#[cfg(feature = "sqlite-kv")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimePrefsBody {
    #[serde(default)]
    mode: String,
    #[serde(default)]
    custom_path: String,
}

/// Load the saved Bun preference; unreadable records fall back to `system`
/// mode. Anything other than a custom absolute path collapses to system mode.
#[cfg(feature = "sqlite-kv")]
fn load_runtime_prefs(state: &AppState) -> BunRuntimePrefs {
    let mut prefs = state
        .alert_store
        .get::<BunRuntimePrefs>(RUNTIME_PREFS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default();
    if prefs.mode != "custom" || prefs.custom_path.is_empty() {
        prefs.mode = "system".to_string();
        prefs.custom_path.clear();
    }
    prefs
}

#[cfg(feature = "sqlite-kv")]
fn validate_custom_bun_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("请填写 Bun 可执行文件的绝对路径".to_string());
    }
    if path.len() > 512 || path.chars().any(char::is_control) {
        return Err("Bun 路径过长或包含控制字符".to_string());
    }
    let candidate = std::path::Path::new(path);
    if !candidate.is_absolute() {
        return Err("Bun 路径必须是绝对路径".to_string());
    }
    if !candidate.is_file() {
        return Err("指定的 Bun 路径不存在或不是文件".to_string());
    }
    Ok(())
}

/// Validate a `{mode, customPath}` payload. `managed` is refused explicitly:
/// AIGX does not download a managed Bun distribution.
#[cfg(feature = "sqlite-kv")]
fn runtime_prefs_from_body(
    body: &RuntimePrefsBody,
) -> Result<BunRuntimePrefs, (StatusCode, Json<Value>)> {
    let mode = body.mode.trim();
    let mode = if mode.is_empty() { "system" } else { mode };
    if !matches!(mode, "managed" | "system" | "custom") {
        return Err(error_response(
            "Bun 运行环境模式无效（可选 managed / system / custom）",
            StatusCode::BAD_REQUEST,
        ));
    }
    if mode == "managed" {
        return Err(error_response(
            "AIGX 不提供托管 Bun 自动下载：请选择系统已安装或手动指定可执行文件路径",
            StatusCode::BAD_REQUEST,
        ));
    }
    let custom_path = body.custom_path.trim().to_string();
    if mode == "custom" {
        validate_custom_bun_path(&custom_path)
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    }
    Ok(BunRuntimePrefs {
        mode: mode.to_string(),
        custom_path: if mode == "custom" {
            custom_path
        } else {
            String::new()
        },
    })
}

/// First `bun` executable on PATH (Windows: `bun.exe`).
#[cfg(feature = "sqlite-kv")]
fn system_bun_path() -> Option<String> {
    let path = std::env::var_os("PATH")?;
    let name = if cfg!(windows) { "bun.exe" } else { "bun" };
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.display().to_string());
        }
    }
    None
}

/// Parse the first non-empty line of `bun --version` output (e.g. `1.2.3`).
#[cfg(feature = "sqlite-kv")]
fn parse_bun_version(stdout: &str) -> Option<String> {
    let line = stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let token = line.trim_start_matches('v').split_whitespace().next()?;
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    Some(token.to_string())
}

#[cfg(feature = "sqlite-kv")]
async fn probe_bun(path: &str) -> Result<String, String> {
    let mut command = tokio::process::Command::new(path);
    command
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), command.output())
        .await
        .map_err(|_| "Bun 版本检测超时".to_string())?
        .map_err(|error| format!("无法执行 Bun：{error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Bun 版本检测失败（退出码 {}）",
            output.status.code().unwrap_or(-1)
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_bun_version(&stdout).ok_or_else(|| "无法从 bun --version 输出解析版本".to_string())
}

#[cfg(feature = "sqlite-kv")]
async fn runtime_json(state: &AppState) -> Value {
    let prefs = load_runtime_prefs(state);
    let detected_system_path = system_bun_path();
    let candidate = if prefs.mode == "custom" {
        Some(prefs.custom_path.clone())
    } else {
        detected_system_path.clone()
    };
    let probed = match candidate.as_deref() {
        Some(path) => probe_bun(path)
            .await
            .ok()
            .map(|version| (path.to_string(), version)),
        None => None,
    };
    let ready = probed.is_some();
    let (path, version) = match probed {
        Some((path, version)) => (Value::String(path), Value::String(version)),
        None => (Value::Null, Value::Null),
    };
    json!({
        "mode": "script_runtime_status",
        "supported": false,
        "host": if ready { "bun" } else { "none" },
        "reason": if ready { "script_host_not_wired" } else { "no_bun_host" },
        "message": if ready {
            "已检测到 Bun，但 AIGX 尚未接入脚本 provider 执行宿主：仅可检测与保存路径，不能安装或运行脚本。"
        } else {
            "未检测到可用的 Bun，且 AIGX 不内置 Bun 脚本宿主；脚本 provider 无法安装或运行。"
        },
        "bunMode": prefs.mode,
        "customPath": prefs.custom_path,
        "detectedSystemPath": detected_system_path,
        "path": path,
        "version": version,
        "minVersion": BUN_MIN_VERSION,
        "managedInstalled": false,
        "capabilities": {
            "bun_runtime_configure": true,
            "runtime_probe": true,
            "script_install": false,
            "script_enable": false,
            "script_settings": false,
        },
    })
}

/// `POST /api/plugins/scripts/runtime/test` — probe a Bun candidate; read only.
pub(crate) async fn runtime_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if body.len() > MAX_RUNTIME_BODY {
            return Err(error_response(
                "Bun 运行环境请求体过大",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        let parsed: RuntimePrefsBody = serde_json::from_slice(&body).map_err(|_| {
            error_response(
                "请求体必须是 JSON：{mode, customPath}",
                StatusCode::BAD_REQUEST,
            )
        })?;
        let prefs = runtime_prefs_from_body(&parsed)?;
        let candidate = if prefs.mode == "custom" {
            Some(prefs.custom_path.clone())
        } else {
            system_bun_path()
        };
        let Some(path) = candidate else {
            return Ok(reply(json!({
                "ok": false,
                "path": Value::Null,
                "version": Value::Null,
                "message": "未在系统 PATH 中找到 bun 可执行文件",
            })));
        };
        Ok(reply(match probe_bun(&path).await {
            Ok(version) => json!({
                "ok": true,
                "path": path,
                "version": version,
                "message": format!("检测通过：Bun {version}"),
            }),
            Err(message) => json!({
                "ok": false,
                "path": path,
                "version": Value::Null,
                "message": message,
            }),
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, body);
        Err(unavailable())
    }
}

/// `POST /api/plugins/scripts/runtime` — persist the Bun runtime preference.
pub(crate) async fn runtime_save(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if body.len() > MAX_RUNTIME_BODY {
            return Err(error_response(
                "Bun 运行环境请求体过大",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        let parsed: RuntimePrefsBody = serde_json::from_slice(&body).map_err(|_| {
            error_response(
                "请求体必须是 JSON：{mode, customPath}",
                StatusCode::BAD_REQUEST,
            )
        })?;
        let prefs = runtime_prefs_from_body(&parsed)?;
        if state.alert_store.put(RUNTIME_PREFS_KEY, &prefs).is_err() {
            return Err(error_response(
                "无法保存 Bun 运行环境设置",
                StatusCode::INTERNAL_SERVER_ERROR,
            ));
        }
        Ok(reply(json!({ "runtime": runtime_json(&state).await })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, body);
        Err(unavailable())
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    #[test]
    fn parse_bun_version_accepts_semver_lines_only() {
        assert_eq!(parse_bun_version("1.2.3\n"), Some("1.2.3".to_string()));
        assert_eq!(
            parse_bun_version("\nv1.4.2 extra\n"),
            Some("1.4.2".to_string())
        );
        assert_eq!(parse_bun_version("not-a-version"), None);
        assert_eq!(parse_bun_version("1.2"), None);
        assert_eq!(parse_bun_version(""), None);
    }

    #[test]
    fn custom_bun_path_requires_absolute_existing_file() {
        assert!(validate_custom_bun_path("").is_err());
        assert!(validate_custom_bun_path("bun").is_err());
        assert!(validate_custom_bun_path("relative/bun").is_err());
        let missing = std::env::temp_dir().join("aigx-missing-bun-probe");
        assert!(validate_custom_bun_path(&missing.display().to_string()).is_err());
        let file = std::env::temp_dir().join(format!("aigx-bun-probe-{}", std::process::id()));
        std::fs::write(&file, b"#!/bin/sh\n").unwrap();
        assert!(validate_custom_bun_path(&file.display().to_string()).is_ok());
        let _ = std::fs::remove_file(&file);
    }
}
