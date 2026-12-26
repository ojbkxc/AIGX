//! 运行日志环形缓冲 + tracing layer 捕获（P1-1 运行日志页后端）。
//!
//! 对照 Agent2API「运行日志页」：level/category 字典 + 500 条环形 +
//! sinceId 未读水位 + JSONL 导出。
//!
//! tracing layer 在每个事件产生时捕获到环形缓冲（不阻塞数据面——
//! 缓冲写入是 O(1) 的 VecDeque push_back + 偶发 pop_front）。

use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};

use tracing::field::Visit;

/// 环形缓冲最大条数。
pub const MAX_ENTRIES: usize = 500;

/// 一条运行日志记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeLogEntry {
    /// 自增 ID（sinceId 未读水位用）。
    pub id: u64,
    /// 毫秒 Unix 时间戳。
    pub ts: i64,
    /// 日志级别：error/warn/info/debug/trace。
    pub level: String,
    /// 模块分类（tracing target，如 "aigx::api::admin::settings"）。
    pub category: String,
    /// 日志消息（message 字段；无则空串）。
    pub message: String,
    /// 结构化事件字段（仅 `target = "plugin"` 的生命周期事件捕获）。
    ///
    /// 对齐 A2A `logs_store/plugin_events.rs`：插件启停事件带 `action` /
    /// `pluginId` / `routine` 等字段，日志页据此归类（`routine` = 常规启停，
    /// 不是异常）。普通日志为 None，不增加序列化体积。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// 环形缓冲 + 自增 ID。
static BUFFER: Mutex<VecDeque<RuntimeLogEntry>> = Mutex::new(VecDeque::new());
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// 记录一条日志。
fn push(entry: RuntimeLogEntry) {
    let mut buffer = BUFFER.lock();
    while buffer.len() >= MAX_ENTRIES {
        buffer.pop_front();
    }
    buffer.push_back(entry);
}

/// 提取 tracing 事件的 message 字段，并为插件事件收集结构化字段。
struct EventVisitor {
    message: String,
    /// `Some` = 收集结构化字段（仅插件生命周期事件）。
    data: Option<serde_json::Map<String, Value>>,
}

impl EventVisitor {
    /// 把一个非 message 字段塞进结构化数据（无收集目标时忽略）。
    fn put(&mut self, field: &tracing::field::Field, value: Value) {
        if let Some(data) = self.data.as_mut() {
            data.insert(field.name().to_string(), value);
        }
    }
}

impl Visit for EventVisitor {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{:?}", value);
            return;
        }
        // `%value`（Display）与 `?value`（Debug）都走这里；去掉 Debug 可能带的
        // 外层引号，让 `pluginId = %id` 落成纯字符串。
        let text = format!("{:?}", value);
        let cleaned = text
            .strip_prefix('"')
            .and_then(|inner| inner.strip_suffix('"'))
            .unwrap_or(&text)
            .to_string();
        self.put(field, Value::String(cleaned));
    }
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "message" {
            self.message = value.to_string();
            return;
        }
        self.put(field, Value::String(value.to_string()));
    }
    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.put(field, Value::Bool(value));
    }
    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.put(field, Value::from(value));
    }
    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        self.put(field, Value::from(value));
    }
    fn record_f64(&mut self, field: &tracing::field::Field, value: f64) {
        self.put(field, Value::from(value));
    }
}

/// tracing layer 回调：捕获事件到环形缓冲。
pub fn capture_event(event: &tracing::Event<'_>) {
    let meta = event.metadata();
    let level = meta.level().to_string().to_lowercase();
    let category = meta.target().to_string();

    // 只有插件生命周期事件需要结构化字段（与 A2A plugin_events 同范围）。
    let capture_data = meta.target() == "plugin";
    let mut visitor = EventVisitor {
        message: String::new(),
        data: capture_data.then(serde_json::Map::new),
    };
    event.record(&mut visitor);

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);

    let data = visitor
        .data
        .filter(|fields| !fields.is_empty())
        .map(Value::Object);

    push(RuntimeLogEntry {
        id,
        ts,
        level,
        category,
        message: visitor.message,
        data,
    });
}

/// tracing Layer：每个事件推入环形缓冲。
pub struct RuntimeLogLayer;

impl<S: tracing::Subscriber> tracing_subscriber::layer::Layer<S> for RuntimeLogLayer {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        capture_event(event);
    }
}

/// 读取日志快照（最新在前）。`since_id` 用于未读水位筛选；`level` /
/// `category` 做不区分大小写的子串过滤（与 A2A 日志页级别/分类筛选同口径，
/// 前端下拉给的是字典值，子串匹配对「error」「aigx::api::admin」都成立）；
/// `limit` 夹在 1..=MAX_ENTRIES，缺省不截断。
pub fn snapshot(
    since_id: Option<u64>,
    level: Option<&str>,
    category: Option<&str>,
    limit: Option<usize>,
) -> Value {
    let buffer = BUFFER.lock();
    let level = level
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let category = category
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let mut entries: Vec<RuntimeLogEntry> = buffer
        .iter()
        .rev()
        .filter(|e| since_id.is_none_or(|sid| e.id > sid))
        .filter(|e| {
            level
                .as_deref()
                .is_none_or(|l| e.level.to_lowercase().contains(l))
        })
        .filter(|e| {
            category
                .as_deref()
                .is_none_or(|c| e.category.to_lowercase().contains(c))
        })
        .cloned()
        .collect();
    if let Some(limit) = limit {
        entries.truncate(limit.clamp(1, MAX_ENTRIES));
    }
    serde_json::json!({
        "entries": entries,
        "maxEntries": MAX_ENTRIES,
        "latestId": NEXT_ID.load(Ordering::Relaxed) - 1,
    })
}

/// 清空运行日志环形缓冲。返回清空前的条数（供前端提示「已清空 N 条」）。
///
/// 只清内存环形缓冲（进程生命周期内的运行日志），不触碰落库的请求日志/
/// 审计日志——与 A2A `clearLogs(query)` 的「清空运行日志」语义一致，不是
/// 清空请求明细。清空后 `latestId` 归零，前端未读水位随之重置。
pub fn clear() -> usize {
    let mut buffer = BUFFER.lock();
    let removed = buffer.len();
    buffer.clear();
    removed
}

/// 导出全部日志为 JSONL（每行一条）。
pub fn export_jsonl() -> String {
    let buffer = BUFFER.lock();
    export_matching_jsonl(buffer.iter(), &RuntimeLogFilter::default())
}

/// 运行日志导出 / 筛选清空的筛选条件（与前端 `RuntimeLogsPanel` 的过滤谓词逐条对齐）。
///
/// - `view`：只保留归一化后的 `important`（非 debug/trace）/ `debug`（仅 debug/trace），
///   `None`（含 `all`）不限制视图；与前端一样，`view` 与 `level` 两个条件叠加生效。
/// - `level`：只保留收窄档 `error` / `warn`（warn+error）/ `info`（info+warn+error），
///   其余（含 `debug`）一律归一化为 `None`（不产生恒真筛选却误判为有筛选）。
/// - `category`：不区分大小写子串；`keyword`：不区分大小写子串，比 `message category level`。
/// - `until_id`：固定快照水位（只作用于 `id <= until_id` 的条目，防止清空/导出期间新到的
///   日志被顺手带走）。水位不算「收窄筛选」，单独给 `until_id` 不解除全清护栏。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuntimeLogFilter {
    view: Option<String>,
    level: Option<String>,
    category: Option<String>,
    keyword: Option<String>,
    until_id: Option<u64>,
}

impl RuntimeLogFilter {
    pub fn new(
        view: Option<&str>,
        level: Option<&str>,
        category: Option<&str>,
        keyword: Option<&str>,
        until_id: Option<u64>,
    ) -> Self {
        fn non_empty_lower(value: Option<&str>) -> Option<String> {
            value
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_lowercase)
        }
        let view = non_empty_lower(view).and_then(|v| match v.as_str() {
            "important" | "debug" => Some(v),
            _ => None,
        });
        let level = non_empty_lower(level).and_then(|v| match v.as_str() {
            "error" | "warn" | "info" => Some(v),
            _ => None,
        });
        Self {
            view,
            level,
            category: non_empty_lower(category),
            keyword: non_empty_lower(keyword),
            until_id,
        }
    }

    /// 是否带**生效的收窄筛选**（清空全清护栏判据：`until_id` / 恒真 level 不算）。
    pub fn has_active_filter(&self) -> bool {
        self.view.is_some()
            || self.level.is_some()
            || self.category.is_some()
            || self.keyword.is_some()
    }

    /// 单条是否命中筛选（与前端 `filtered` memo 逐分支一致）。
    pub fn matches(&self, entry: &RuntimeLogEntry) -> bool {
        if self.until_id.is_some_and(|until| entry.id > until) {
            return false;
        }
        match self.view.as_deref() {
            Some("debug") if entry.level != "debug" && entry.level != "trace" => return false,
            Some("important") if entry.level == "debug" || entry.level == "trace" => return false,
            _ => {}
        }
        match self.level.as_deref() {
            Some("error") if entry.level != "error" => return false,
            Some("warn") if entry.level != "warn" && entry.level != "error" => return false,
            Some("info") if !matches!(entry.level.as_str(), "info" | "warn" | "error") => {
                return false
            }
            _ => {}
        }
        if self
            .category
            .as_deref()
            .is_some_and(|cat| !entry.category.to_lowercase().contains(cat.as_str()))
        {
            return false;
        }
        if self.keyword.as_deref().is_some_and(|kw| {
            let hay =
                format!("{} {} {}", entry.message, entry.category, entry.level).to_lowercase();
            !hay.contains(kw)
        }) {
            return false;
        }
        true
    }
}

/// 纯函数：从给定缓冲上删除命中项并返回删除条数（测试直接喂局部 VecDeque，不碰全局态）。
fn clear_matching(buffer: &mut VecDeque<RuntimeLogEntry>, filter: &RuntimeLogFilter) -> usize {
    let before = buffer.len();
    buffer.retain(|entry| !filter.matches(entry));
    before - buffer.len()
}

fn export_matching_jsonl<'a, I>(entries: I, filter: &RuntimeLogFilter) -> String
where
    I: IntoIterator<Item = &'a RuntimeLogEntry>,
{
    let mut lines = String::new();
    for entry in entries {
        if !filter.matches(entry) {
            continue;
        }
        if let Ok(json) = serde_json::to_string(entry) {
            lines.push_str(&json);
            lines.push('\n');
        }
    }
    lines
}

/// 按筛选清空运行日志环形缓冲。返回实际删除的条数（不清除其它条目，不重置自增 ID）。
pub fn clear_filtered(filter: &RuntimeLogFilter) -> usize {
    clear_matching(&mut BUFFER.lock(), filter)
}

/// 按筛选导出运行日志为 JSONL（每行一条）。
pub fn export_jsonl_filtered(filter: &RuntimeLogFilter) -> String {
    let buffer = BUFFER.lock();
    export_matching_jsonl(buffer.iter(), filter)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: u64, level: &str, category: &str, message: &str) -> RuntimeLogEntry {
        RuntimeLogEntry {
            id,
            ts: 1_700_000_000_000 + id as i64,
            level: level.to_string(),
            category: category.to_string(),
            message: message.to_string(),
            data: None,
        }
    }

    fn sample_buffer() -> VecDeque<RuntimeLogEntry> {
        VecDeque::from(vec![
            entry(1, "info", "aigx::api", "started"),
            entry(2, "warn", "aigx::api::admin", "slow request"),
            entry(3, "error", "aigx::channel", "boom"),
            entry(4, "debug", "aigx::detail", "trace me"),
        ])
    }

    #[test]
    fn view_and_level_predicates_match_frontend_filter_memo() {
        let important = RuntimeLogFilter::new(Some("important"), None, None, None, None);
        let ids: Vec<u64> = sample_buffer()
            .iter()
            .filter(|e| important.matches(e))
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, vec![1, 2, 3]);

        let debug_view = RuntimeLogFilter::new(Some("debug"), None, None, None, None);
        assert_eq!(
            sample_buffer()
                .iter()
                .filter(|e| debug_view.matches(e))
                .map(|e| e.id)
                .collect::<Vec<_>>(),
            vec![4]
        );

        let warn_plus = RuntimeLogFilter::new(Some("all"), Some("warn"), None, None, None);
        assert_eq!(
            sample_buffer()
                .iter()
                .filter(|e| warn_plus.matches(e))
                .map(|e| e.id)
                .collect::<Vec<_>>(),
            vec![2, 3]
        );

        // view=debug 与 level=error 叠加（前端不清 level 时）严格为空集
        let debug_and_error = RuntimeLogFilter::new(Some("debug"), Some("error"), None, None, None);
        assert!(sample_buffer().iter().all(|e| !debug_and_error.matches(e)));
    }

    #[test]
    fn category_and_keyword_are_case_insensitive_and_match_ui_haystack() {
        let f = RuntimeLogFilter::new(Some("all"), None, Some("API::ADMIN"), Some("SLOW"), None);
        let buf = sample_buffer();
        assert_eq!(buf.iter().filter(|e| f.matches(e)).count(), 1);
        // 关键词命中 category 字段（前端 haystack 含 category/level）
        let kw_cat = RuntimeLogFilter::new(None, None, None, Some("channel"), None);
        assert_eq!(buf.iter().filter(|e| kw_cat.matches(e)).count(), 1);
    }

    #[test]
    fn guard_only_treats_narrowing_conditions_as_filters() {
        assert!(!RuntimeLogFilter::default().has_active_filter());
        // all 视图 + 单独水位不是收窄筛选，不能靠它绕过全清护栏
        assert!(
            !RuntimeLogFilter::new(Some("all"), None, None, None, Some(99)).has_active_filter()
        );
        // level=debug 在 AIGX 档位里不做恒真筛选，同样不能绕过护栏
        assert!(!RuntimeLogFilter::new(None, Some("debug"), None, None, None).has_active_filter());
        assert!(
            RuntimeLogFilter::new(Some("important"), None, None, None, None).has_active_filter()
        );
        assert!(RuntimeLogFilter::new(None, Some("error"), None, None, None).has_active_filter());
        assert!(RuntimeLogFilter::new(None, None, Some("aigx"), None, None).has_active_filter());
        assert!(RuntimeLogFilter::new(None, None, None, Some("boom"), None).has_active_filter());
    }

    #[test]
    fn clear_matching_only_removes_filtered_entries_before_watermark() {
        let mut buf = sample_buffer();
        // 在筛选之后新到的日志（id=5）即使级别命中也不得被这次清空带走
        buf.push_back(entry(5, "error", "aigx::channel", "late boom"));
        let f = RuntimeLogFilter::new(None, Some("error"), None, None, Some(4));
        let before_jsonl = export_matching_jsonl(buf.iter(), &f);
        assert_eq!(
            before_jsonl.lines().count(),
            1,
            "only id=3 is error before watermark"
        );
        assert!(before_jsonl.contains("\"id\":3"));

        let removed = clear_matching(&mut buf, &f);
        assert_eq!(removed, 1);
        assert_eq!(
            buf.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![1, 2, 4, 5]
        );
        assert_eq!(
            export_matching_jsonl(buf.iter(), &f).lines().count(),
            0,
            "cleared rows are absent from filtered export; id=5 was beyond watermark"
        );
    }
}
