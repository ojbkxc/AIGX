//! Agent2API v3.7.4 scheduled task plugin declarations, job/run views and
//! bounded Cron helpers.
//!
//! A task plugin is a single QuickJS script whose leading block comment
//! (`/* @agent2api-task-plugin {json} */`) declares its identity, default
//! schedule, permissions, form fields, interactive actions and status fields.
//! Parsing and normalization mirror Agent2API `core/task_plugins/types.rs`;
//! nothing in this module executes script bytes.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::task_calendar;

pub(crate) const HEADER_MARKER: &str = "@agent2api-task-plugin";
pub(crate) const MAX_SCRIPT_BYTES: usize = 256 * 1024;
/// Raw single-file imports may carry the declared header plus whitespace around
/// it; the stored script body itself is still bounded by [`MAX_SCRIPT_BYTES`].
const MAX_RAW_FILE_BYTES: usize = MAX_SCRIPT_BYTES + 64 * 1024;
pub(crate) const MAX_FIELDS: usize = 64;
pub(crate) const MAX_ACTIONS: usize = 16;
pub(crate) const MAX_STATUS_FIELDS: usize = 16;
pub(crate) const MAX_DOMAINS: usize = 32;
pub(crate) const MAX_OUTPUT_CHARS: usize = 100_000;
pub(crate) const MAX_RUNS_PER_JOB: usize = 50;
pub(crate) const DEFAULT_CRON: &str = "0 9 * * *";
pub(crate) const DEFAULT_TIMEZONE: &str = "Asia/Shanghai";
pub(crate) const DEFAULT_TIMEOUT_SECONDS: i64 = 30;
pub(crate) const INTERRUPTED_MESSAGE: &str = "服务重启，执行已中断（结果不确定，不自动重试）";

/// Structured refusal shared by the task store, scheduler and admin API.
#[derive(Debug, thiserror::Error)]
pub(crate) enum TaskRefusal {
    #[error("{0}")]
    Input(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("task storage is unavailable")]
    Storage,
    #[error("task state is corrupt")]
    Corrupt,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FieldOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FieldCondition {
    pub key: String,
    pub equals: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskFieldDef {
    pub key: String,
    #[serde(default)]
    pub label: String,
    #[serde(rename = "type")]
    pub field_type: String,
    #[serde(default)]
    pub placeholder: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub secret: bool,
    #[serde(default = "default_group")]
    pub group: String,
    #[serde(default)]
    pub default_value: Option<Value>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub unit: String,
    #[serde(default)]
    pub options: Vec<FieldOption>,
    #[serde(default)]
    pub when: Option<FieldCondition>,
}

fn default_group() -> String {
    "basic".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskActionDef {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default = "default_variant")]
    pub variant: String,
    #[serde(default = "default_placement")]
    pub placement: String,
    #[serde(default)]
    pub attach_to_field: Option<String>,
    #[serde(default)]
    pub confirm: Option<String>,
    #[serde(default)]
    pub cooldown_seconds: Option<u32>,
}

fn default_variant() -> String {
    "outline".to_string()
}

fn default_placement() -> String {
    "footer".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskStatusFieldDef {
    pub key: String,
    #[serde(default)]
    pub label: String,
}

/// Normalized declaration parsed from an approved task script header.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskPluginView {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub icon: String,
    pub default_cron: String,
    pub default_timezone: String,
    pub default_timeout: i64,
    pub domains: Vec<String>,
    pub declares_notify: bool,
    pub declares_captcha: bool,
    pub fields: Vec<TaskFieldDef>,
    pub actions: Vec<TaskActionDef>,
    pub status_fields: Vec<TaskStatusFieldDef>,
    #[serde(skip)]
    pub script_body: String,
}

/// An enabled, approved task plugin resolved from plugin-center metadata and
/// the content-addressed script artifact store.
#[derive(Clone, Debug)]
pub(crate) struct ResolvedTaskPlugin {
    pub view: TaskPluginView,
    pub version: String,
    pub archive_sha256: String,
    pub module_sha256: String,
    pub runtime_ready: bool,
}

impl TaskPluginView {
    /// Parse and normalize the header of a single-file task script. Read only:
    /// no script body is evaluated and no plugin is installed.
    pub(crate) fn parse_script(raw: &str) -> Result<Self, String> {
        let (meta, body) = split_script_header(raw)?;
        let fields: Vec<TaskFieldDef> = match meta.get("fields") {
            Some(value) if !value.is_null() => serde_json::from_value(value.clone())
                .map_err(|error| format!("表单字段声明有误：{error}"))?,
            _ => Vec::new(),
        };
        let actions: Vec<TaskActionDef> = match meta.get("actions") {
            Some(value) if !value.is_null() => serde_json::from_value(value.clone())
                .map_err(|error| format!("自定义按钮声明有误：{error}"))?,
            _ => Vec::new(),
        };
        let status_fields: Vec<TaskStatusFieldDef> = match meta.get("statusFields") {
            Some(value) if !value.is_null() => serde_json::from_value(value.clone())
                .map_err(|error| format!("状态指标声明有误：{error}"))?,
            _ => Vec::new(),
        };
        let domains = meta
            .pointer("/permissions/domains")
            .or_else(|| meta.get("domains"))
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let declares_notify = meta
            .pointer("/permissions/notify")
            .or_else(|| meta.get("declaresNotify"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let declares_captcha = meta
            .pointer("/permissions/captcha")
            .or_else(|| meta.get("declaresCaptcha"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let plugin = Self {
            id: meta["id"].as_str().unwrap_or("").to_string(),
            name: meta["name"].as_str().unwrap_or("").to_string(),
            description: meta["description"].as_str().unwrap_or("").to_string(),
            version: meta["version"].as_str().unwrap_or("0.1.0").to_string(),
            icon: meta["icon"].as_str().unwrap_or("").to_string(),
            default_cron: meta["defaultCron"]
                .as_str()
                .unwrap_or(DEFAULT_CRON)
                .to_string(),
            default_timezone: meta["defaultTimezone"]
                .as_str()
                .unwrap_or(DEFAULT_TIMEZONE)
                .to_string(),
            default_timeout: meta["defaultTimeout"]
                .as_i64()
                .unwrap_or(DEFAULT_TIMEOUT_SECONDS),
            domains,
            declares_notify,
            declares_captcha,
            fields,
            actions,
            status_fields,
            script_body: body,
        };
        normalize_plugin(plugin)
    }

    /// Serialize a clean single-file script. Account values and job storage are
    /// never part of this representation.
    pub(crate) fn serialize_single_file(&self) -> String {
        let header = json!({
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "description": self.description,
            "icon": self.icon,
            "defaultCron": self.default_cron,
            "defaultTimezone": self.default_timezone,
            "defaultTimeout": self.default_timeout,
            "permissions": {
                "domains": self.domains,
                "notify": self.declares_notify,
                "captcha": self.declares_captcha,
            },
            "fields": self.fields,
            "actions": self.actions,
            "statusFields": self.status_fields,
        });
        let pretty = serde_json::to_string_pretty(&header).unwrap_or_else(|_| "{}".to_string());
        format!(
            "/* {HEADER_MARKER}\n{pretty}\n*/\n\n{}",
            self.script_body.trim_start()
        )
    }

    /// Key set of fields stored encrypted instead of in plain job values.
    pub(crate) fn secret_keys(&self) -> HashSet<&str> {
        self.fields
            .iter()
            .filter(|field| field.secret || field.field_type == "password")
            .map(|field| field.key.as_str())
            .collect()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskJobView {
    pub id: String,
    pub plugin_id: String,
    pub name: String,
    pub cron_expression: String,
    pub timezone: String,
    pub timeout_seconds: i64,
    /// A2A v3.7.4 job views carry `proxyId`; AIGX has no task proxy pool, so
    /// this is always the empty string (system/no proxy) and is accepted only
    /// empty on write paths.
    #[serde(default)]
    pub proxy_id: String,
    pub enabled: bool,
    pub values: BTreeMap<String, Value>,
    pub saved_secrets: BTreeMap<String, bool>,
    pub status_summary: BTreeMap<String, String>,
    pub next_run_at: Option<i64>,
    pub last_run_at: Option<i64>,
    pub last_status: Option<String>,
    pub last_duration_ms: Option<i64>,
    pub last_error: Option<String>,
    /// Failure classification of the latest non-action run (`cancelled`,
    /// `timeout`, `task_failed`, `interrupted`, ...). Lets clients distinguish
    /// 「已停止」(cancelled) from 「结果未知」(uncertain) without string matching.
    #[serde(default)]
    pub last_failure_code: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskJobRun {
    pub id: i64,
    pub job_id: String,
    pub trigger_type: String,
    pub trigger_label: String,
    pub status: String,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub output: String,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
}

fn split_script_header(raw: &str) -> Result<(Value, String), String> {
    if raw.len() > MAX_RAW_FILE_BYTES {
        return Err("插件文件内容过大".to_string());
    }
    let start = raw
        .find("/*")
        .ok_or_else(|| "缺少头部声明块：请以 /* @agent2api-task-plugin ... */ 开头".to_string())?;
    let after_open = &raw[start + 2..];
    let end_rel = after_open
        .find("*/")
        .ok_or_else(|| "头部声明块未正确闭合（缺少 */）".to_string())?;
    let block = after_open[..end_rel].trim();
    let json_text = block
        .strip_prefix(HEADER_MARKER)
        .ok_or_else(|| format!("头部声明块必须以 {HEADER_MARKER} 开头"))?
        .trim();
    let meta: Value = serde_json::from_str(json_text)
        .map_err(|error| format!("头部声明 JSON 格式有误：{error}"))?;
    if !meta.is_object() {
        return Err("头部声明必须是 JSON 对象".to_string());
    }
    let body = after_open[end_rel + 2..].trim_start().to_string();
    Ok((meta, body))
}

pub(crate) fn valid_slug(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn valid_identifier(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if matches!(key, "__proto__" | "prototype" | "constructor" | "signal") {
        return false;
    }
    (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

/// Normalize one declared network domain: trim scheme/path/port, lowercase and
/// reject local-only hosts. The runtime still performs its own DNS and private
/// IP checks before any request is made.
fn normalize_domain(raw: &str) -> Result<String, String> {
    let mut text = raw.trim().to_ascii_lowercase();
    if text.is_empty() {
        return Err("域名不能为空".to_string());
    }
    if text == "*" {
        return Ok("*".to_string());
    }
    if let Some(rest) = text
        .strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))
    {
        text = rest.to_string();
    }
    if let Some((host, _)) = text.split_once('/') {
        text = host.to_string();
    }
    if let Some((host, _)) = text.split_once(':') {
        text = host.to_string();
    }
    let wildcard = text.starts_with("*.");
    let check_host = if wildcard { &text[2..] } else { text.as_str() };
    if check_host.is_empty()
        || !check_host.contains('.')
        || check_host.len() > 253
        || check_host == "localhost"
        || check_host.ends_with(".local")
        || !check_host.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'.' || byte == b'-'
        })
    {
        return Err(format!("无效域名白名单项：{raw}"));
    }
    Ok(text)
}

fn normalize_cron(raw: &str) -> Result<String, String> {
    let normalized = raw.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    task_calendar::parse_cron(&normalized)
        .map_err(|_| "定时计划必须是有效的 5 段 Cron 表达式（分 时 日 月 周）".to_string())?;
    Ok(normalized)
}

fn normalize_timezone(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    let name = if name.is_empty() {
        DEFAULT_TIMEZONE
    } else {
        name
    };
    task_calendar::parse_timezone(name).map_err(|_| format!("无效时区：{name}"))?;
    Ok(name.to_string())
}

pub(crate) fn validate_cron(raw: &str) -> Result<String, TaskRefusal> {
    normalize_cron(raw).map_err(TaskRefusal::Input)
}

pub(crate) fn validate_timezone(raw: &str) -> Result<String, TaskRefusal> {
    normalize_timezone(raw).map_err(TaskRefusal::Input)
}

fn normalize_plugin(mut plugin: TaskPluginView) -> Result<TaskPluginView, String> {
    plugin.id = plugin.id.trim().to_ascii_lowercase();
    if !valid_slug(&plugin.id) {
        return Err(
            "插件标识必须以小写字母开头，仅含小写字母、数字和短横线（1–64 字符）".to_string(),
        );
    }
    plugin.name = plugin.name.trim().chars().take(100).collect();
    if plugin.name.is_empty() {
        return Err("插件名称不能为空".to_string());
    }
    plugin.description = plugin.description.trim().chars().take(2000).collect();
    plugin.icon = plugin.icon.trim().chars().take(64).collect();
    plugin.version = plugin.version.trim().chars().take(40).collect();
    if plugin.version.is_empty() {
        plugin.version = "0.1.0".to_string();
    }
    plugin.default_cron = normalize_cron(&plugin.default_cron)?;
    plugin.default_timezone = normalize_timezone(&plugin.default_timezone)?;
    if !(1..=300).contains(&plugin.default_timeout) {
        return Err("默认超时时间必须在 1–300 秒之间".to_string());
    }
    if plugin.script_body.len() > MAX_SCRIPT_BYTES {
        return Err("脚本代码超过 256 KB 上限".to_string());
    }
    if plugin.domains.len() > MAX_DOMAINS {
        return Err(format!("域名白名单最多声明 {MAX_DOMAINS} 项"));
    }
    let mut dedup_domains = Vec::with_capacity(plugin.domains.len());
    for raw in &plugin.domains {
        let normalized = normalize_domain(raw)?;
        if !dedup_domains.contains(&normalized) {
            dedup_domains.push(normalized);
        }
    }
    plugin.domains = dedup_domains;

    if plugin.fields.len() > MAX_FIELDS {
        return Err(format!("表单输入项最多声明 {MAX_FIELDS} 个"));
    }
    let mut field_keys = HashSet::new();
    for field in &mut plugin.fields {
        field.key = field.key.trim().to_string();
        if !valid_identifier(&field.key) {
            return Err(format!("输入项标识无效：{}", field.key));
        }
        if !field_keys.insert(field.key.clone()) {
            return Err(format!("存在重复的输入项标识：{}", field.key));
        }
        field.label = field.label.trim().chars().take(80).collect();
        if field.label.is_empty() {
            field.label = field.key.clone();
        }
        if !matches!(
            field.field_type.as_str(),
            "text"
                | "password"
                | "textarea"
                | "number"
                | "switch"
                | "select"
                | "segmented"
                | "multiselect"
        ) {
            return Err(format!("不支持的表单控件类型：{}", field.field_type));
        }
        if field.field_type == "password" {
            field.secret = true;
        }
        if field.secret {
            field.default_value = None;
        }
        if field.group != "advanced" {
            field.group = "basic".to_string();
        }
        if matches!(
            field.field_type.as_str(),
            "select" | "segmented" | "multiselect"
        ) {
            if field.options.is_empty() {
                return Err(format!("选择控件「{}」至少需要一个选项", field.label));
            }
            let mut seen_options = HashSet::new();
            for option in &mut field.options {
                option.value = option.value.trim().to_string();
                if option.value.is_empty() || !seen_options.insert(option.value.clone()) {
                    return Err(format!("选择控件「{}」存在空值或重复选项", field.label));
                }
                if option.label.trim().is_empty() {
                    option.label = option.value.clone();
                }
            }
        }
    }
    for field in &plugin.fields {
        if let Some(when) = &field.when {
            if !field_keys.contains(&when.key) {
                return Err(format!(
                    "输入项「{}」的联动条件引用了不存在的字段：{}",
                    field.label, when.key
                ));
            }
        }
    }

    if plugin.actions.len() > MAX_ACTIONS {
        return Err(format!("自定义按钮最多声明 {MAX_ACTIONS} 个"));
    }
    let mut action_ids = HashSet::new();
    for action in &mut plugin.actions {
        action.id = action.id.trim().to_string();
        if !valid_identifier(&action.id) {
            return Err(format!("按钮动作标识无效：{}", action.id));
        }
        if !action_ids.insert(action.id.clone()) {
            return Err(format!("存在重复的按钮动作标识：{}", action.id));
        }
        action.label = action.label.trim().chars().take(60).collect();
        if action.label.is_empty() {
            action.label = action.id.clone();
        }
        if !matches!(
            action.variant.as_str(),
            "default" | "outline" | "destructive"
        ) {
            action.variant = "outline".to_string();
        }
        if action.placement != "inline" {
            action.placement = "footer".to_string();
            action.attach_to_field = None;
        } else if let Some(key) = &action.attach_to_field {
            if !field_keys.contains(key) {
                action.attach_to_field = None;
                action.placement = "footer".to_string();
            }
        }
        if action
            .cooldown_seconds
            .is_some_and(|seconds| seconds > 3600)
        {
            action.cooldown_seconds = Some(3600);
        }
    }

    if plugin.status_fields.len() > MAX_STATUS_FIELDS {
        return Err(format!("状态指标最多声明 {MAX_STATUS_FIELDS} 项"));
    }
    let mut status_keys = HashSet::new();
    for field in &mut plugin.status_fields {
        field.key = field.key.trim().to_string();
        if !valid_identifier(&field.key) || !status_keys.insert(field.key.clone()) {
            return Err(format!("状态指标标识无效或重复：{}", field.key));
        }
        field.label = field.label.trim().chars().take(40).collect();
        if field.label.is_empty() {
            field.label = field.key.clone();
        }
    }
    Ok(plugin)
}

/// Next occurrence strictly after `after_ms` in the given IANA timezone.
pub(crate) fn next_run_ms(
    cron_expr: &str,
    timezone: &str,
    after_ms: i64,
) -> Result<i64, TaskRefusal> {
    let expr = validate_cron(cron_expr)?;
    let tz_name = validate_timezone(timezone)?;
    let tz: chrono_tz::Tz = tz_name
        .parse()
        .map_err(|_| TaskRefusal::Input(format!("无效时区：{tz_name}")))?;
    let cron = task_calendar::parse_cron(&expr)
        .map_err(|_| TaskRefusal::Input("定时计划格式无效".to_string()))?;
    let base = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(after_ms)
        .ok_or_else(|| TaskRefusal::Input("时间戳无效".to_string()))?;
    let local = base.with_timezone(&tz);
    let next = cron
        .find_next_occurrence(&local, false)
        .map_err(|_| TaskRefusal::Input("无法计算下次执行时间".to_string()))?;
    Ok(next.timestamp_millis())
}

/// Bounded next-run preview for the cron validation endpoint.
pub(crate) fn preview_next_runs(
    cron_expr: &str,
    timezone: &str,
    after_ms: i64,
    count: u8,
) -> Result<Vec<i64>, TaskRefusal> {
    let count = usize::from(count.clamp(1, 5));
    let cron = validate_cron(cron_expr)?;
    let timezone = validate_timezone(timezone)?;
    let mut cursor = after_ms;
    let mut runs = Vec::with_capacity(count);
    for _ in 0..count {
        let next = next_run_ms(&cron, &timezone, cursor)?;
        runs.push(next);
        cursor = next;
    }
    Ok(runs)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCRIPT: &str = r#"/* @agent2api-task-plugin
{
  "id": "fixture-task",
  "name": "Fixture Task",
  "version": "1.2.3",
  "description": "fixture",
  "defaultCron": "5 6 * * *",
  "defaultTimezone": "UTC",
  "defaultTimeout": 45,
  "permissions": {"domains": ["https://Example.COM/path", "*.cdn.example.test", "example.com"], "notify": true, "captcha": true},
  "fields": [
    {"key": "account", "label": "账号", "type": "text", "required": true},
    {"key": "pass", "label": "密码", "type": "password"},
    {"key": "mode", "label": "模式", "type": "select", "options": [{"value": "fast", "label": "Fast"}]}
  ],
  "actions": [{"id": "echo", "label": "回显", "placement": "inline", "attachToField": "account"}],
  "statusFields": [{"key": "last", "label": "最近"}]
}
*/
export async function onSchedule(ctx) { return { message: "ok" }; }
"#;

    #[test]
    fn parses_and_normalizes_the_task_header() {
        let view = TaskPluginView::parse_script(SCRIPT).unwrap();
        assert_eq!(view.id, "fixture-task");
        assert_eq!(view.name, "Fixture Task");
        assert_eq!(view.version, "1.2.3");
        assert_eq!(view.default_cron, "5 6 * * *");
        assert_eq!(view.default_timezone, "UTC");
        assert_eq!(view.default_timeout, 45);
        assert_eq!(
            view.domains,
            vec!["example.com", "*.cdn.example.test"],
            "domains normalize, dedupe and lowercase"
        );
        assert!(view.declares_notify);
        assert!(view.declares_captcha);
        assert_eq!(view.fields.len(), 3);
        assert!(view.fields[1].secret, "password fields are always secret");
        assert_eq!(view.actions[0].label, "回显");
        assert_eq!(view.status_fields[0].key, "last");
        assert!(view.secret_keys().contains("pass"));
        assert!(!view.secret_keys().contains("account"));
        assert!(view.script_body.contains("onSchedule(ctx)"));
    }

    #[test]
    fn single_file_roundtrip_keeps_declarations_and_body() {
        let view = TaskPluginView::parse_script(SCRIPT).unwrap();
        let roundtrip = view.serialize_single_file();
        let parsed = TaskPluginView::parse_script(&roundtrip).unwrap();
        assert_eq!(parsed.id, view.id);
        assert_eq!(parsed.domains, view.domains);
        assert_eq!(parsed.actions.len(), 1);
        assert_eq!(parsed.status_fields.len(), 1);
        assert!(parsed.script_body.contains("onSchedule(ctx)"));
    }

    #[test]
    fn rejects_malformed_headers_and_invalid_declarations() {
        assert!(TaskPluginView::parse_script("export function onSchedule() {}").is_err());
        for header in [
            r#"{"id":"Bad_ID","name":"x"}"#,
            r#"{"id":"fixture","name":"x","defaultCron":"0 0 * * * *"}"#,
            r#"{"id":"fixture","name":"x","defaultTimezone":"+08:00"}"#,
            r#"{"id":"fixture","name":"x","defaultTimeout":301}"#,
            r#"{"id":"fixture","name":"x","permissions":{"domains":["localhost"]}}"#,
            r#"{"id":"fixture","name":"x","fields":[{"key":"a","label":"A","type":"file"}]}"#,
            r#"{"id":"fixture","name":"x","fields":[{"key":"a","label":"A","type":"text"},{"key":"a","label":"B","type":"text"}]}"#,
            r#"{"id":"fixture","name":"x","fields":[{"key":"a","label":"A","type":"text","when":{"key":"missing","equals":"1"}}]}"#,
            r#"{"id":"fixture","name":"x","fields":[{"key":"a","label":"A","type":"select"}]}"#,
            r#"{"id":"fixture","name":"x","actions":[{"id":"a","label":"A"},{"id":"a","label":"B"}]}"#,
        ] {
            let script = format!("/* @agent2api-task-plugin\n{header}\n*/\n");
            assert!(
                TaskPluginView::parse_script(&script).is_err(),
                "must reject {header}"
            );
        }
    }

    #[test]
    fn cron_and_timezone_helpers_are_strict_and_timezone_aware() {
        assert_eq!(validate_cron(" 0  8 *  * * ").unwrap(), "0 8 * * *");
        assert!(validate_cron("0 0 * * * *").is_err());
        assert_eq!(validate_timezone("").unwrap(), DEFAULT_TIMEZONE);
        assert_eq!(
            validate_timezone(" America/New_York ").unwrap(),
            "America/New_York"
        );
        assert!(validate_timezone("+08:00").is_err());
        let after = chrono::DateTime::parse_from_rfc3339("2026-01-15T00:00:00Z")
            .unwrap()
            .timestamp_millis();
        let utc = next_run_ms("0 8 * * *", "UTC", after).unwrap();
        assert_eq!(utc, after + 8 * 3_600_000);
        let shanghai = next_run_ms("0 8 * * *", "Asia/Shanghai", after).unwrap();
        assert_eq!(shanghai, after + 24 * 3_600_000);
        let preview = preview_next_runs("0 8 * * *", "UTC", after, 3).unwrap();
        assert_eq!(preview.len(), 3);
        assert_eq!(preview[0], utc);
        assert!(preview[1] > preview[0] && preview[2] > preview[1]);
    }
}
