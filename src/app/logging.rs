/// JSON 日志格式化器（`AIGX_LOG_FORMAT=json` 时启用）。
///
/// 不依赖 tracing-subscriber 的 `json` feature（未在依赖特性中开启），
/// 手写一个 `FormatEvent`：每行一个 JSON 对象，字段为
/// `timestamp / level / target / message / span` 加上事件自带的结构化字段。
/// 默认（不设该环境变量）仍走文本格式，避免影响现有日志采集。
pub(crate) struct JsonLogFormat;

struct JsonVisitor<'a> {
    map: &'a mut serde_json::Map<String, serde_json::Value>,
}

impl tracing::field::Visit for JsonVisitor<'_> {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        self.map.insert(
            field.name().to_string(),
            serde_json::Value::String(value.to_string()),
        );
    }

    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        self.map
            .insert(field.name().to_string(), serde_json::Value::Bool(value));
    }

    fn record_i64(&mut self, field: &tracing::field::Field, value: i64) {
        self.map
            .insert(field.name().to_string(), serde_json::json!(value));
    }

    fn record_u64(&mut self, field: &tracing::field::Field, value: u64) {
        self.map
            .insert(field.name().to_string(), serde_json::json!(value));
    }

    fn record_f64(&mut self, field: &tracing::field::Field, value: f64) {
        self.map
            .insert(field.name().to_string(), serde_json::json!(value));
    }

    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.map.insert(
            field.name().to_string(),
            serde_json::Value::String(format!("{value:?}")),
        );
    }
}

impl<S, N> tracing_subscriber::fmt::FormatEvent<S, N> for JsonLogFormat
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
    N: for<'a> tracing_subscriber::fmt::FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        ctx: &tracing_subscriber::fmt::FmtContext<'_, S, N>,
        mut writer: tracing_subscriber::fmt::format::Writer<'_>,
        event: &tracing::Event<'_>,
    ) -> std::fmt::Result {
        let meta = event.metadata();
        let mut map = serde_json::Map::new();
        map.insert(
            "timestamp".to_string(),
            serde_json::Value::String(chrono::Utc::now().to_rfc3339()),
        );
        map.insert(
            "level".to_string(),
            serde_json::Value::String(meta.level().as_str().to_string()),
        );
        map.insert(
            "target".to_string(),
            serde_json::Value::String(meta.target().to_string()),
        );
        if let Some(span) = ctx.lookup_current() {
            map.insert(
                "span".to_string(),
                serde_json::Value::String(span.name().to_string()),
            );
        }
        event.record(&mut JsonVisitor { map: &mut map });
        let line = serde_json::to_string(&serde_json::Value::Object(map)).unwrap_or_else(|_| {
            "{\"level\":\"ERROR\",\"message\":\"log serialize failed\"}".into()
        });
        writeln!(writer, "{line}")
    }
}
