//! 第三方工具导入管理面：
//! - `GET  /api/import/zcode-switch?provider=zcode|zcode-intl`：扫描本机 zcode-switch 目录（不返密钥）。
//! - `POST /api/import/zcode-switch`：按勾选 ID 批量导入 zcode-switch 账号并汇总统计。
//! - `GET  /api/import/cc-switch`：只读扫描 `~/.cc-switch/cc-switch.db`（对齐 A2A `import_ccswitch.rs`）。

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::openai::AppState;

use super::common::{error_response, verify_admin, verify_admin_principal};

#[derive(Debug, Deserialize)]
pub struct ZcodeScanQuery {
    #[serde(default)]
    pub provider: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZcodeImportRequest {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub label_prefix: String,
    #[serde(default)]
    pub group: String,
}

/// GET /api/import/zcode-switch
pub async fn scan_zcode_switch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ZcodeScanQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let provider = normalize_zcode_provider(&query.provider)?;
    let report = crate::plugin_package::zcode_import::scan_zcode_switch(provider);
    Ok(Json(json!({ "ok": true, "data": report })))
}

/// POST /api/import/zcode-switch
pub async fn import_zcode_switch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ZcodeImportRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (_config, actor, _, _) = verify_admin_principal(&state, &headers).await?;
    let provider = normalize_zcode_provider(&body.provider)?;
    if body.ids.is_empty() {
        return Err(error_response(
            "请选择至少一个要导入的账号",
            StatusCode::BAD_REQUEST,
        ));
    }
    if body.ids.len() > 200 {
        return Err(error_response(
            "单次最多导入 200 个账号",
            StatusCode::BAD_REQUEST,
        ));
    }

    #[cfg(feature = "sqlite-kv")]
    {
        if !state.plugin_account_registry_local {
            return Err(error_response(
                "本地插件账号注册表不可用",
                StatusCode::SERVICE_UNAVAILABLE,
            ));
        }
        let report = crate::plugin_package::zcode_import::scan_zcode_switch(provider);
        let selected: std::collections::HashSet<&str> =
            body.ids.iter().map(|s| s.as_str()).collect();
        let records: Vec<Value> = report
            .accounts
            .into_iter()
            .filter(|item| selected.contains(item.id.as_str()))
            .filter_map(|item| {
                if item.importable {
                    Some(item.raw_record)
                } else {
                    None
                }
            })
            .collect();
        let other_skipped = body.ids.len().saturating_sub(records.len());
        let summary = super::plugin_catalog::provider_accounts::import_records_batch(
            &state,
            &actor,
            provider,
            records,
            &body.label_prefix,
            &body.group,
            other_skipped,
        )
        .await?;
        Ok(Json(json!({ "ok": true, "data": summary })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, provider, body);
        Err(error_response(
            "当前构建未启用 sqlite-kv 存储，无法批量导入插件账号",
            StatusCode::NOT_IMPLEMENTED,
        ))
    }
}

fn normalize_zcode_provider(raw: &str) -> Result<&'static str, (StatusCode, Json<Value>)> {
    match raw.trim() {
        "" | "zcode" => Ok("zcode"),
        "zcode-intl" => Ok("zcode-intl"),
        _ => Err(error_response(
            "provider 仅支持 zcode 或 zcode-intl",
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// GET /api/import/cc-switch
pub async fn scan_cc_switch(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let local_names: std::collections::HashSet<String> = state
        .channel_store
        .list()
        .into_iter()
        .map(|ch| ch.name)
        .collect();
    let payload = cc_switch_impl::scan(&local_names);
    Ok(Json(json!({ "ok": true, "data": payload })))
}

#[cfg(feature = "sqlite-kv")]
mod cc_switch_impl {
    use std::collections::HashSet;
    use std::path::PathBuf;

    use rusqlite::{Connection, OpenFlags};
    use serde_json::{json, Value};

    const SUPPORTED_TYPES: [&str; 3] = ["claude", "codex", "claude-desktop"];

    fn unsupported_label(app_type: &str) -> &'static str {
        match app_type {
            "gemini" => "Gemini CLI",
            "grokbuild" => "Grok Build",
            "opencode" => "OpenCode",
            "openclaw" => "OpenClaw",
            "hermes" => "Hermes",
            "pi" => "Pi",
            _ => "该客户端",
        }
    }

    fn home_dir() -> Option<PathBuf> {
        std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    }

    fn cc_switch_db_path() -> Option<PathBuf> {
        home_dir().map(|home| home.join(".cc-switch").join("cc-switch.db"))
    }

    fn string_field(value: Option<&Value>, key: &str) -> String {
        value
            .and_then(|item| item.get(key))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    }

    fn first_non_empty(env: Option<&Value>, keys: &[&str]) -> String {
        for key in keys {
            let text = string_field(env, key);
            if !text.is_empty() {
                return text;
            }
        }
        String::new()
    }

    fn extract_codex_base_url(config_text: &str) -> String {
        let Ok(doc) = toml::from_str::<toml::Table>(config_text) else {
            return String::new();
        };
        if let Some(active) = doc.get("model_provider").and_then(|v| v.as_str()) {
            if let Some(url) = doc
                .get("model_providers")
                .and_then(|providers| providers.get(active))
                .and_then(|provider| provider.get("base_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                return url.to_owned();
            }
        }
        doc.get("base_url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    }

    fn extract_codex_api_key(settings: &Value, config_text: &str) -> String {
        let from_auth = string_field(settings.get("auth"), "OPENAI_API_KEY");
        if !from_auth.is_empty() {
            return from_auth;
        }
        let Ok(doc) = toml::from_str::<toml::Table>(config_text) else {
            return String::new();
        };
        if let Some(active) = doc.get("model_provider").and_then(|v| v.as_str()) {
            let token = doc
                .get("model_providers")
                .and_then(|providers| providers.get(active))
                .and_then(|provider| provider.get("experimental_bearer_token"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if !token.is_empty() {
                return token.to_owned();
            }
        }
        doc.get("experimental_bearer_token")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    }

    fn extract_codex_model(config_text: &str) -> String {
        let Ok(doc) = toml::from_str::<toml::Table>(config_text) else {
            return String::new();
        };
        doc.get("model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_owned()
    }

    fn split_one_m_marker(model: &str) -> (String, String) {
        const MARKER: &str = "[1M]";
        let trimmed = model.trim();
        if trimmed.len() > MARKER.len()
            && trimmed
                .to_ascii_lowercase()
                .ends_with(&MARKER.to_ascii_lowercase())
        {
            let clean = trimmed[..trimmed.len() - MARKER.len()]
                .trim_end()
                .to_owned();
            if !clean.is_empty() {
                return (clean, trimmed.to_owned());
            }
        }
        (trimmed.to_owned(), String::new())
    }

    fn collect_claude_models(env: Option<&Value>) -> (Vec<String>, Vec<Value>) {
        const MAX_MODELS: usize = 6;
        let mut models: Vec<String> = Vec::new();
        let mut mappings: Vec<Value> = Vec::new();
        let mut push = |raw: &str| {
            let (clean, alias) = split_one_m_marker(raw);
            if clean.is_empty() {
                return;
            }
            if !models
                .iter()
                .any(|known| known.eq_ignore_ascii_case(&clean))
            {
                if models.len() >= MAX_MODELS {
                    return;
                }
                models.push(clean.clone());
            }
            if !alias.is_empty() {
                let known = mappings.iter().any(|item| {
                    item.get("alias")
                        .and_then(Value::as_str)
                        .is_some_and(|text| text.eq_ignore_ascii_case(&alias))
                });
                if !known && mappings.len() < MAX_MODELS {
                    mappings.push(json!({ "alias": alias, "target": clean }));
                }
            }
        };
        push(&string_field(env, "ANTHROPIC_MODEL"));
        if let Some(env) = env.and_then(Value::as_object) {
            for (key, value) in env {
                if !key.starts_with("ANTHROPIC_DEFAULT_") || !key.ends_with("_MODEL") {
                    continue;
                }
                if let Some(text) = value.as_str() {
                    push(text);
                }
            }
        }
        (models, mappings)
    }

    fn scan_entry(
        id: &str,
        app_type: &str,
        name: &str,
        notes: &str,
        settings: &Value,
        local_names: &HashSet<String>,
    ) -> Value {
        let mut base_url = String::new();
        let mut api_key = String::new();
        let mut protocol = String::new();
        let mut models: Vec<String> = Vec::new();
        let mut model_mappings: Vec<Value> = Vec::new();

        match app_type {
            "claude" | "claude-desktop" => {
                let env = settings.get("env");
                base_url = string_field(env, "ANTHROPIC_BASE_URL");
                api_key = first_non_empty(
                    env,
                    &[
                        "ANTHROPIC_AUTH_TOKEN",
                        "ANTHROPIC_API_KEY",
                        "OPENROUTER_API_KEY",
                        "GOOGLE_API_KEY",
                    ],
                );
                protocol = "anthropic".to_owned();
                (models, model_mappings) = collect_claude_models(env);
            }
            "codex" => {
                let config_text = string_field(Some(settings), "config");
                base_url = extract_codex_base_url(&config_text);
                api_key = extract_codex_api_key(settings, &config_text);
                protocol = "responses".to_owned();
                let model = extract_codex_model(&config_text);
                if !model.is_empty() {
                    models.push(model);
                }
            }
            _ => {}
        }

        let reason = if !SUPPORTED_TYPES.contains(&app_type) {
            format!(
                "cc-switch 的 {} 配置，暂不支持导入",
                unsupported_label(app_type)
            )
        } else if base_url.is_empty() {
            if app_type.starts_with("claude") {
                "官方直连配置，没有可导入的自定义端点".to_owned()
            } else {
                "未配置自定义端点".to_owned()
            }
        } else if api_key.is_empty() {
            "缺少 API Key".to_owned()
        } else if local_names.contains(name) {
            "本地已存在同名提供商，跳过".to_owned()
        } else {
            String::new()
        };
        let importable = reason.is_empty();

        json!({
            "id": id,
            "appType": app_type,
            "name": name,
            "notes": notes,
            "baseUrl": if importable { base_url.as_str() } else { "" },
            "apiKey": if importable { api_key.as_str() } else { "" },
            "protocol": protocol,
            "models": if importable { models } else { Vec::new() },
            "modelMappings": if importable { model_mappings } else { Vec::new() },
            "importable": importable,
            "reason": reason,
        })
    }

    pub(super) fn scan(local_names: &HashSet<String>) -> Value {
        let Some(db_path) = cc_switch_db_path() else {
            return json!({
                "available": false,
                "reason": "无法定位用户主目录，找不到 cc-switch 的数据文件",
                "total": 0,
                "providers": [],
            });
        };
        if !db_path.is_file() {
            return json!({
                "available": false,
                "reason": "未找到 cc-switch 的数据库（~/.cc-switch/cc-switch.db）——请确认本机安装了 cc-switch，并在里面添加过供应商",
                "total": 0,
                "providers": [],
            });
        }
        let conn = match Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Ok(conn) => conn,
            Err(error) => {
                return json!({
                    "available": false,
                    "reason": format!("无法读取 cc-switch 数据库（可能正被占用）: {error}"),
                    "total": 0,
                    "providers": [],
                });
            }
        };
        let mut stmt = match conn.prepare(
            "SELECT id, app_type, name, COALESCE(notes, ''), settings_config \
             FROM providers ORDER BY app_type, name",
        ) {
            Ok(stmt) => stmt,
            Err(error) => {
                return json!({
                    "available": false,
                    "reason": format!("cc-switch 数据库结构与预期不符（{error}）：可能是不受支持的旧版本"),
                    "total": 0,
                    "providers": [],
                });
            }
        };
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        });
        let Ok(rows) = rows else {
            return json!({
                "available": false,
                "reason": "读取 cc-switch 数据失败：数据库可能正被写入，稍后重试",
                "total": 0,
                "providers": [],
            });
        };
        let mut providers = Vec::new();
        for row in rows.flatten() {
            let (id, app_type, name, notes, settings_raw) = row;
            let settings: Value = serde_json::from_str(&settings_raw).unwrap_or(Value::Null);
            providers.push(scan_entry(
                &id,
                &app_type,
                &name,
                &notes,
                &settings,
                local_names,
            ));
        }
        let total = providers.len();
        json!({
            "available": true,
            "reason": "",
            "total": total,
            "providers": providers,
        })
    }
}

#[cfg(not(feature = "sqlite-kv"))]
mod cc_switch_impl {
    use serde_json::{json, Value};
    use std::collections::HashSet;

    pub(super) fn scan(_local_names: &HashSet<String>) -> Value {
        json!({
            "available": false,
            "reason": "当前构建未启用 sqlite-kv，不支持读取本机 cc-switch SQLite 数据库",
            "total": 0,
            "providers": [],
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_zcode_provider_validates_values() {
        assert_eq!(normalize_zcode_provider("").unwrap(), "zcode");
        assert_eq!(normalize_zcode_provider("zcode").unwrap(), "zcode");
        assert_eq!(
            normalize_zcode_provider("zcode-intl").unwrap(),
            "zcode-intl"
        );
        assert!(normalize_zcode_provider("openai").is_err());
    }
}
