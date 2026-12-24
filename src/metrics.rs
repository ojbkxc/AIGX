//! Prometheus 指标暴露 — 自实现无依赖统计聚合 + /metrics 文本格式输出。
//!
//! 参照 aisix/new-api 的 prometheus 集成思路，但不引入额外依赖：
//! 用原子计数器聚合关键业务指标，`/metrics` 输出 Prometheus 文本协议
//! （OpenMetrics text/plain；version=0.0.4）。
//!
//! 指标清单：
//! - `aigx_requests_total{model,channel,status}` 请求计数（含流式/非流式）
//! - `aigx_request_errors_total{model,channel,error_type}` 错误类型计数
//!   （timeout/upstream_error/rate_limit_error…，区分 429/5xx/超时）
//! - `aigx_tokens_total{model,type}` token 用量（prompt/completion）
//! - `aigx_latency_ms_sum{model}` 延迟毫秒累计（供 rate 计算）
//! - `aigx_latency_ms_count{model}` 延迟采样数
//! - `aigx_request_latency_bucket{model,le}` 延迟直方图分桶（p95 数据源）
//! - `aigx_channel_requests_total{channel,result}` 渠道级结果计数
//!   （成功率 = ok/(ok+error)）
//! - `aigx_channel_latency_bucket{channel,le}` 渠道级延迟直方图（渠道 p95）
//! - `aigx_ttft_ms_bucket{model,le}` 首字节延迟直方图（TTFT）
//! - `aigx_requests_inflight` 当前在途请求数（队列深度代理指标）
//! - `aigx_health_level{model}` 模型健康等级（0/1/2）
//! - `aigx_channels{status}` 渠道数量（enabled/disabled）
//! - `aigx_channels_cooldown` 冷却中渠道数
//! - `aigx_assessed_sales_cny_total` 累计名义销售额（人民币，不是实收或采购成本）
//!
//! 全部线程安全、无锁读取。`Metrics::record_request` 由请求处理路径在
//! 收尾处调用（见 main.rs 挂载的 tower middleware）。
//!
//! P1 性能：延迟三件套（sum/count/hist）合并为一把锁（record_request 从
//! 4 把全局锁降到 2 把）；所有标签组合 map 加序列上限防无界增长（超限的
//! 新组合跳过并告警一次，存量序列不受影响）。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

/// 模型健康等级说明（与 health::HealthLevel 对齐，仅文档用途）。
#[allow(dead_code)]
const HEALTH_LEVELS: [&str; 3] = ["healthy", "degraded", "down"];

/// 延迟直方图分桶边界（毫秒）。参照 Prometheus 客户端常用桶：
/// 覆盖 10ms ~ 60s 的推理延迟谱系，便于 Grafana p95/p99 计算。
const LATENCY_BUCKETS_MS: [u64; 12] = [
    10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 20_000, 40_000, 60_000,
];

const PHASE_BUCKETS_US: [u64; 15] = [
    50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000,
    1_000_000, 5_000_000,
];
const PHASE_LABELS: [&str; 22] = [
    "admission",
    "prompt_estimate",
    "reserve",
    "plan_assemble",
    "upstream_attempt",
    "settle",
    "stream_finish",
    "prompt_estimate_queue",
    "prompt_estimate_compute",
    "prompt_estimate_resume",
    "wallet_reserve_lock_wait",
    "wallet_reserve_lock_held",
    "wallet_settle_lock_wait",
    "wallet_settle_lock_held",
    "wallet_release_lock_wait",
    "wallet_release_lock_held",
    "prompt_estimate_inline",
    "chat_auth_preflight",
    "chat_rate_limit",
    "chat_route_preflight",
    "chat_normalize_preflight",
    "chat_service_to_handler",
];

#[derive(Clone, Copy)]
#[repr(usize)]
pub(crate) enum GatewayPhase {
    Admission,
    PromptEstimate,
    Reserve,
    PlanAssemble,
    UpstreamAttempt,
    Settle,
    StreamFinish,
    PromptEstimateQueue,
    PromptEstimateCompute,
    PromptEstimateResume,
    WalletReserveLockWait,
    WalletReserveLockHeld,
    WalletSettleLockWait,
    WalletSettleLockHeld,
    WalletReleaseLockWait,
    WalletReleaseLockHeld,
    PromptEstimateInline,
    ChatAuthPreflight,
    ChatRateLimit,
    ChatRoutePreflight,
    ChatNormalizePreflight,
    ChatServiceToHandler,
}

#[must_use]
pub(crate) struct GatewayPhaseSample {
    phase: GatewayPhase,
    started: std::time::Instant,
}

impl Drop for GatewayPhaseSample {
    fn drop(&mut self) {
        global().record_gateway_phase(self.phase, micros(self.started.elapsed()));
    }
}

fn micros(elapsed: std::time::Duration) -> u64 {
    elapsed.as_micros().min(u64::MAX as u128) as u64
}

pub(crate) fn record_chat_ingress(elapsed: std::time::Duration) {
    global().record_gateway_phase(GatewayPhase::ChatServiceToHandler, micros(elapsed));
}

pub(crate) fn record_prompt_estimate_parts(
    queue: std::time::Duration,
    compute: std::time::Duration,
    resume: std::time::Duration,
) {
    global().record_prompt_estimate_parts(queue, compute, resume);
}

// Disabled by default. Each phase has its own sample sequence so a regular
// request visiting several phases cannot systematically skip some phases.
fn should_sample_gateway_phase(phase: GatewayPhase) -> bool {
    static EVERY: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    static SEQUENCE: [AtomicU64; PHASE_LABELS.len()] =
        [const { AtomicU64::new(0) }; PHASE_LABELS.len()];
    let Some(every) = *EVERY.get_or_init(|| {
        std::env::var("AIGX_PHASE_SAMPLE_EVERY")
            .ok()
            .and_then(|value| value.parse().ok())
            .filter(|every| (1..=1024).contains(every))
    }) else {
        return false;
    };
    let sample = SEQUENCE[phase as usize].fetch_add(1, Ordering::Relaxed);
    sample.is_multiple_of(every)
}

pub(crate) fn sample_gateway_phase(phase: GatewayPhase) -> Option<GatewayPhaseSample> {
    should_sample_gateway_phase(phase).then(|| GatewayPhaseSample {
        phase,
        started: std::time::Instant::now(),
    })
}

/// Wait and held metrics always use the same sampling decision.
#[derive(Clone, Copy)]
pub(crate) enum WalletQuotaLockOp {
    Reserve,
    Settle,
    Release,
}

impl WalletQuotaLockOp {
    fn phases(self) -> (GatewayPhase, GatewayPhase) {
        use GatewayPhase::*;
        match self {
            Self::Reserve => (WalletReserveLockWait, WalletReserveLockHeld),
            Self::Settle => (WalletSettleLockWait, WalletSettleLockHeld),
            Self::Release => (WalletReleaseLockWait, WalletReleaseLockHeld),
        }
    }

    pub(crate) fn should_sample(self) -> bool {
        should_sample_gateway_phase(self.phases().0)
    }

    pub(crate) fn record(self, wait: std::time::Duration, held: std::time::Duration) {
        global().record_wallet_quota_lock(self, wait, held);
    }
}

struct PhaseHistogram {
    counts: [AtomicU64; PHASE_BUCKETS_US.len() + 1],
    sum: AtomicU64,
}

impl PhaseHistogram {
    fn new() -> Self {
        Self {
            counts: std::array::from_fn(|_| AtomicU64::new(0)),
            sum: AtomicU64::new(0),
        }
    }
}

/// 单指标序列上限（防标签组合无界增长：模型×渠道×状态理论上可随渠道
/// 增删无限膨胀）。超限的**新**组合跳过记录（存量序列不受影响），
/// 损失的是个别新组合的计数精度，换取内存上界。
const MAX_LABEL_SERIES: usize = 4096;

/// 全局指标注册表（进程级单例）。
static METRICS: std::sync::OnceLock<Metrics> = std::sync::OnceLock::new();

pub fn global() -> &'static Metrics {
    METRICS.get_or_init(Metrics::new)
}

/// 请求计数键：(model, channel, status)。
/// 用 BTreeMap 保证输出顺序稳定，且无需并发锁读（写入在锁内）。
type ReqKey = (String, String, String);

/// 延迟聚合条目：sum/count/直方图分桶合并为一把锁的存储单元。
struct LatencyEntry {
    sum: AtomicU64,
    count: AtomicU64,
    buckets: Vec<AtomicU64>,
}

impl LatencyEntry {
    fn new() -> Self {
        Self {
            sum: AtomicU64::new(0),
            count: AtomicU64::new(0),
            buckets: LATENCY_BUCKETS_MS
                .iter()
                .map(|_| AtomicU64::new(0))
                .collect(),
        }
    }
}

/// 渠道级延迟聚合（成功率 + p95 数据源）。
struct ChannelLatencyEntry {
    success: AtomicU64,
    count: AtomicU64,
    sum: AtomicU64,
    buckets: Vec<AtomicU64>,
}

impl ChannelLatencyEntry {
    fn new() -> Self {
        Self {
            success: AtomicU64::new(0),
            count: AtomicU64::new(0),
            sum: AtomicU64::new(0),
            buckets: LATENCY_BUCKETS_MS
                .iter()
                .map(|_| AtomicU64::new(0))
                .collect(),
        }
    }
}

/// 指标聚合器。
pub struct Metrics {
    requests: parking_lot::Mutex<BTreeMap<ReqKey, AtomicU64>>,
    tokens: parking_lot::Mutex<BTreeMap<(String, String), AtomicU64>>,
    /// 延迟聚合（sum/count/直方图分桶合并为一把锁）：record_request 原本
    /// 每请求 4 把全局锁（requests/sum/count/hist），合并后 2 把。
    latency: parking_lot::Mutex<BTreeMap<String, LatencyEntry>>,
    /// 渠道级结果（成功率/p95 数据源）：成功样本计延迟分桶；失败样本只计
    /// 次数（record_channel_failure 无延迟参数，避免改签名波及其他调用方；
    /// 成功率指标不受影响）。
    channel_results: parking_lot::Mutex<BTreeMap<String, ChannelLatencyEntry>>,
    /// 错误类型计数（error_type 标签：timeout/upstream_error/rate_limit_error…）
    errors: parking_lot::Mutex<BTreeMap<(String, String, String), AtomicU64>>,
    /// TTFT 分桶（model → 分桶聚合）
    ttft: parking_lot::Mutex<BTreeMap<String, LatencyEntry>>,
    health: parking_lot::Mutex<BTreeMap<String, u8>>,
    inflight: AtomicI64,
    channels_enabled: AtomicU64,
    channels_disabled: AtomicU64,
    /// 冷却中渠道数（push 式快照，由 channel/mod.rs 的冷却事件刷新）
    channels_cooldown: AtomicU64,
    assessed_sales_micro_cny: AtomicU64,
    recovery_capacity_admitted: AtomicU64,
    recovery_capacity_denied: AtomicU64,
    gateway_phases: [PhaseHistogram; PHASE_LABELS.len()],
    /// 标签组合超限告警（每进程一次，防刷屏）
    series_overflow_warned: AtomicBool,
}

/// A request stays in-flight until its response body is dropped.
#[must_use]
pub(crate) struct InflightMetricGuard<'a>(&'a Metrics);

impl Drop for InflightMetricGuard<'_> {
    fn drop(&mut self) {
        self.0.request_finished();
    }
}

impl Metrics {
    fn new() -> Self {
        Self {
            requests: parking_lot::Mutex::new(BTreeMap::new()),
            tokens: parking_lot::Mutex::new(BTreeMap::new()),
            latency: parking_lot::Mutex::new(BTreeMap::new()),
            channel_results: parking_lot::Mutex::new(BTreeMap::new()),
            errors: parking_lot::Mutex::new(BTreeMap::new()),
            ttft: parking_lot::Mutex::new(BTreeMap::new()),
            health: parking_lot::Mutex::new(BTreeMap::new()),
            inflight: AtomicI64::new(0),
            channels_enabled: AtomicU64::new(0),
            channels_disabled: AtomicU64::new(0),
            channels_cooldown: AtomicU64::new(0),
            assessed_sales_micro_cny: AtomicU64::new(0),
            recovery_capacity_admitted: AtomicU64::new(0),
            recovery_capacity_denied: AtomicU64::new(0),
            gateway_phases: std::array::from_fn(|_| PhaseHistogram::new()),
            series_overflow_warned: AtomicBool::new(false),
        }
    }

    /// 标签组合超限告警（每进程一次）。
    fn warn_series_overflow(&self) {
        if !self.series_overflow_warned.swap(true, Ordering::Relaxed) {
            tracing::warn!(
                "metrics label series overflow: new combinations beyond MAX_LABEL_SERIES are skipped"
            );
        }
    }

    /// 记录一次请求。`status` 取 `"ok"` / `"error"`；`channel` 为空时用 `"unknown"`。
    pub fn record_request(&self, model: &str, channel: &str, status: &str, latency_ms: u64) {
        let model = model.to_string();
        let channel = if channel.is_empty() {
            "unknown".to_string()
        } else {
            channel.to_string()
        };
        let status = status.to_string();
        let key = (model.clone(), channel, status);
        {
            let mut map = self.requests.lock();
            if map.len() < MAX_LABEL_SERIES || map.contains_key(&key) {
                map.entry(key).or_default().fetch_add(1, Ordering::Relaxed);
            } else {
                self.warn_series_overflow();
            }
        }
        {
            let mut map = self.latency.lock();
            if map.len() < MAX_LABEL_SERIES || map.contains_key(&model) {
                let entry = map.entry(model).or_insert_with(LatencyEntry::new);
                entry.sum.fetch_add(latency_ms, Ordering::Relaxed);
                entry.count.fetch_add(1, Ordering::Relaxed);
                for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
                    if latency_ms <= *bound {
                        entry.buckets[i].fetch_add(1, Ordering::Relaxed);
                    }
                }
            } else {
                self.warn_series_overflow();
            }
        }
    }

    /// 记录错误类型计数（error_type 标签）。由请求处理路径的失败分支调用，
    /// `error_type` 取 `BridgeError::error_type()`（timeout/upstream_error/
    /// rate_limit_error/transport_error…）。
    pub fn record_request_error(&self, model: &str, channel: &str, error_type: &str) {
        let key = (
            model.to_string(),
            channel.to_string(),
            error_type.to_string(),
        );
        let mut map = self.errors.lock();
        if map.len() < MAX_LABEL_SERIES || map.contains_key(&key) {
            map.entry(key).or_default().fetch_add(1, Ordering::Relaxed);
        } else {
            self.warn_series_overflow();
        }
    }

    fn record_gateway_phase(&self, phase: GatewayPhase, micros: u64) {
        let histogram = &self.gateway_phases[phase as usize];
        let bucket = PHASE_BUCKETS_US.partition_point(|upper| *upper < micros);
        histogram.counts[bucket].fetch_add(1, Ordering::Relaxed);
        histogram.sum.fetch_add(micros, Ordering::Relaxed);
    }

    fn record_prompt_estimate_parts(
        &self,
        queue: std::time::Duration,
        compute: std::time::Duration,
        resume: std::time::Duration,
    ) {
        self.record_gateway_phase(GatewayPhase::PromptEstimateQueue, micros(queue));
        self.record_gateway_phase(GatewayPhase::PromptEstimateCompute, micros(compute));
        self.record_gateway_phase(GatewayPhase::PromptEstimateResume, micros(resume));
    }

    fn record_wallet_quota_lock(
        &self,
        op: WalletQuotaLockOp,
        wait: std::time::Duration,
        held: std::time::Duration,
    ) {
        let (wait_phase, held_phase) = op.phases();
        self.record_gateway_phase(wait_phase, micros(wait));
        self.record_gateway_phase(held_phase, micros(held));
    }

    /// Count one recovery-pool capacity check on a process with that pool enabled.
    pub(crate) fn record_recovery_capacity(&self, admitted: bool) {
        let counter = if admitted {
            &self.recovery_capacity_admitted
        } else {
            &self.recovery_capacity_denied
        };
        counter.fetch_add(1, Ordering::Relaxed);
    }

    /// 记录渠道级结果（成功率/p95 数据源）：`success=true` 计 ok 并计延迟
    /// 分桶，`false` 只计次数（不计延迟——失败路径无延迟参数）。
    /// 由 channel/mod.rs 的渠道成功/失败记录点调用。
    pub fn record_channel_result(&self, channel: &str, success: bool, latency_ms: u64) {
        let mut map = self.channel_results.lock();
        if map.len() >= MAX_LABEL_SERIES && !map.contains_key(channel) {
            self.warn_series_overflow();
            return;
        }
        let entry = map
            .entry(channel.to_string())
            .or_insert_with(ChannelLatencyEntry::new);
        entry.count.fetch_add(1, Ordering::Relaxed);
        if success {
            entry.success.fetch_add(1, Ordering::Relaxed);
            entry.sum.fetch_add(latency_ms, Ordering::Relaxed);
            for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
                if latency_ms <= *bound {
                    entry.buckets[i].fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }

    /// 记录 TTFT（首字节延迟毫秒）。
    pub fn record_ttft(&self, model: &str, ttft_ms: u64) {
        let mut map = self.ttft.lock();
        if map.len() >= MAX_LABEL_SERIES && !map.contains_key(model) {
            self.warn_series_overflow();
            return;
        }
        let entry = map
            .entry(model.to_string())
            .or_insert_with(LatencyEntry::new);
        entry.sum.fetch_add(ttft_ms, Ordering::Relaxed);
        entry.count.fetch_add(1, Ordering::Relaxed);
        for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
            if ttft_ms <= *bound {
                entry.buckets[i].fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// 冷却中渠道数快照（push 式：由 channel/mod.rs 的冷却事件刷新）。
    pub fn set_channels_cooldown(&self, n: u64) {
        self.channels_cooldown.store(n, Ordering::Relaxed);
    }

    pub(crate) fn track_inflight(&self) -> InflightMetricGuard<'_> {
        self.request_started();
        InflightMetricGuard(self)
    }

    /// 记录一次请求开始（in-flight 计数 +1）。
    pub fn request_started(&self) {
        self.inflight.fetch_add(1, Ordering::Relaxed);
    }

    /// 记录一次请求结束（in-flight 计数 -1）。
    pub fn request_finished(&self) {
        self.inflight.fetch_sub(1, Ordering::Relaxed);
    }

    /// 记录 token 用量。`ty` 取 `"prompt"` / `"completion"`。
    pub fn record_tokens(&self, model: &str, ty: &str, tokens: u64) {
        let key = (model.to_string(), ty.to_string());
        let mut map = self.tokens.lock();
        if map.len() < MAX_LABEL_SERIES || map.contains_key(&key) {
            map.entry(key)
                .or_default()
                .fetch_add(tokens, Ordering::Relaxed);
        } else {
            self.warn_series_overflow();
        }
    }

    /// Accumulate assessed customer sales in micro-CNY, before collection.
    pub fn record_assessed_sales_cny(&self, micro_cny: u64) {
        self.assessed_sales_micro_cny
            .fetch_add(micro_cny, Ordering::Relaxed);
    }

    /// 渠道数量快照（调度层在每次渠道增删后刷新）。
    pub fn set_channels(&self, enabled: u64, disabled: u64) {
        self.channels_enabled.store(enabled, Ordering::Relaxed);
        self.channels_disabled.store(disabled, Ordering::Relaxed);
    }

    /// 模型健康等级（0/1/2）快照，由健康追踪层刷新。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn set_health(&self, model: &str, level: u8) {
        self.health.lock().insert(model.to_string(), level.min(2));
    }

    /// 用完整快照替换健康等级表（后台定时刷新用）。
    ///
    /// 与逐条 `set_health` 不同：已从 HealthTracker 消失的模型会被移除，
    /// 避免运行期长期暴露过期模型的 `aigx_health_level` 序列。
    pub fn replace_health<I>(&self, levels: I)
    where
        I: IntoIterator<Item = (String, u8)>,
    {
        let mut map = self.health.lock();
        map.clear();
        for (model, level) in levels {
            map.insert(model, level.min(2));
        }
    }

    /// 渲染 Prometheus 文本格式。
    pub fn render(&self) -> String {
        let mut out = String::with_capacity(2048);
        out.push_str("# HELP aigx_requests_total Total number of AI requests.\n");
        out.push_str("# TYPE aigx_requests_total counter\n");
        {
            let map = self.requests.lock();
            for ((model, channel, status), v) in map.iter() {
                out.push_str(&format!(
                    "aigx_requests_total{{model=\"{}\",channel=\"{}\",status=\"{}\"}} {}\n",
                    escape(model),
                    escape(channel),
                    escape(status),
                    v.load(Ordering::Relaxed)
                ));
            }
        }
        out.push_str("# HELP aigx_recovery_capacity_total Recovery pool capacity checks.\n");
        out.push_str("# TYPE aigx_recovery_capacity_total counter\n");
        for (result, counter) in [
            ("admitted", &self.recovery_capacity_admitted),
            ("denied", &self.recovery_capacity_denied),
        ] {
            out.push_str(&format!(
                "aigx_recovery_capacity_total{{result=\"{result}\"}} {}\n",
                counter.load(Ordering::Relaxed)
            ));
        }

        out.push_str(
            "# HELP aigx_gateway_phase_us Sampled gateway phase duration in microseconds.\n",
        );
        out.push_str("# TYPE aigx_gateway_phase_us histogram\n");
        for (label, histogram) in PHASE_LABELS.iter().zip(&self.gateway_phases) {
            let mut cumulative = 0;
            for (upper, count) in PHASE_BUCKETS_US.iter().zip(&histogram.counts) {
                cumulative += count.load(Ordering::Relaxed);
                out.push_str(&format!(
                    "aigx_gateway_phase_us_bucket{{phase=\"{label}\",le=\"{upper}\"}} {cumulative}\n"
                ));
            }
            cumulative += histogram.counts[PHASE_BUCKETS_US.len()].load(Ordering::Relaxed);
            out.push_str(&format!(
                "aigx_gateway_phase_us_bucket{{phase=\"{label}\",le=\"+Inf\"}} {cumulative}\n"
            ));
            out.push_str(&format!(
                "aigx_gateway_phase_us_count{{phase=\"{label}\"}} {cumulative}\n"
            ));
            out.push_str(&format!(
                "aigx_gateway_phase_us_sum{{phase=\"{label}\"}} {}\n",
                histogram.sum.load(Ordering::Relaxed)
            ));
        }

        out.push_str("# HELP aigx_request_errors_total Requests by error type.\n");
        out.push_str("# TYPE aigx_request_errors_total counter\n");
        {
            let map = self.errors.lock();
            for ((model, channel, error_type), v) in map.iter() {
                out.push_str(&format!(
                    "aigx_request_errors_total{{model=\"{}\",channel=\"{}\",error_type=\"{}\"}} {}\n",
                    escape(model),
                    escape(channel),
                    escape(error_type),
                    v.load(Ordering::Relaxed)
                ));
            }
        }
        out.push_str("# HELP aigx_tokens_total Total tokens used.\n");
        out.push_str("# TYPE aigx_tokens_total counter\n");
        {
            let map = self.tokens.lock();
            for ((model, ty), v) in map.iter() {
                out.push_str(&format!(
                    "aigx_tokens_total{{model=\"{}\",type=\"{}\"}} {}\n",
                    escape(model),
                    escape(ty),
                    v.load(Ordering::Relaxed)
                ));
            }
        }
        out.push_str("# HELP aigx_latency_ms Request latency in milliseconds.\n");
        out.push_str("# TYPE aigx_latency_ms summary\n");
        out.push_str("# HELP aigx_request_latency_bucket Cumulative latency buckets.\n");
        out.push_str("# TYPE aigx_request_latency histogram\n");
        {
            let latency = self.latency.lock();
            for (model, entry) in latency.iter() {
                let sum = entry.sum.load(Ordering::Relaxed);
                let count = entry.count.load(Ordering::Relaxed);
                out.push_str(&format!(
                    "aigx_latency_ms_sum{{model=\"{}\"}} {}\n",
                    escape(model),
                    sum
                ));
                out.push_str(&format!(
                    "aigx_latency_ms_count{{model=\"{}\"}} {}\n",
                    escape(model),
                    count
                ));
                for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
                    out.push_str(&format!(
                        "aigx_request_latency_bucket{{model=\"{}\",le=\"{}\"}} {}\n",
                        escape(model),
                        bound,
                        entry.buckets[i].load(Ordering::Relaxed)
                    ));
                }
                out.push_str(&format!(
                    "aigx_request_latency_bucket{{model=\"{}\",le=\"+Inf\"}} {}\n",
                    escape(model),
                    count
                ));
                out.push_str(&format!(
                    "aigx_request_latency_sum{{model=\"{}\"}} {}\n",
                    escape(model),
                    sum
                ));
                out.push_str(&format!(
                    "aigx_request_latency_count{{model=\"{}\"}} {}\n",
                    escape(model),
                    count
                ));
            }
        }
        out.push_str(
            "# HELP aigx_channel_requests_total Channel-level request results (success rate derivable).\n",
        );
        out.push_str("# TYPE aigx_channel_requests_total counter\n");
        out.push_str("# HELP aigx_channel_latency Channel latency histogram (p95 via buckets).\n");
        out.push_str("# TYPE aigx_channel_latency histogram\n");
        {
            let map = self.channel_results.lock();
            for (channel, e) in map.iter() {
                let ok = e.success.load(Ordering::Relaxed);
                let total = e.count.load(Ordering::Relaxed);
                out.push_str(&format!(
                    "aigx_channel_requests_total{{channel=\"{}\",result=\"ok\"}} {}\n",
                    escape(channel),
                    ok
                ));
                out.push_str(&format!(
                    "aigx_channel_requests_total{{channel=\"{}\",result=\"error\"}} {}\n",
                    escape(channel),
                    total.saturating_sub(ok)
                ));
                for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
                    out.push_str(&format!(
                        "aigx_channel_latency_bucket{{channel=\"{}\",le=\"{}\"}} {}\n",
                        escape(channel),
                        bound,
                        e.buckets[i].load(Ordering::Relaxed)
                    ));
                }
                out.push_str(&format!(
                    "aigx_channel_latency_bucket{{channel=\"{}\",le=\"+Inf\"}} {}\n",
                    escape(channel),
                    total
                ));
                out.push_str(&format!(
                    "aigx_channel_latency_sum{{channel=\"{}\"}} {}\n",
                    escape(channel),
                    e.sum.load(Ordering::Relaxed)
                ));
                out.push_str(&format!(
                    "aigx_channel_latency_count{{channel=\"{}\"}} {}\n",
                    escape(channel),
                    total
                ));
            }
        }
        out.push_str("# HELP aigx_ttft_ms Time to first byte in milliseconds.\n");
        out.push_str("# TYPE aigx_ttft_ms histogram\n");
        {
            let map = self.ttft.lock();
            for (model, entry) in map.iter() {
                let sum = entry.sum.load(Ordering::Relaxed);
                let count = entry.count.load(Ordering::Relaxed);
                for (i, bound) in LATENCY_BUCKETS_MS.iter().enumerate() {
                    out.push_str(&format!(
                        "aigx_ttft_ms_bucket{{model=\"{}\",le=\"{}\"}} {}\n",
                        escape(model),
                        bound,
                        entry.buckets[i].load(Ordering::Relaxed)
                    ));
                }
                out.push_str(&format!(
                    "aigx_ttft_ms_bucket{{model=\"{}\",le=\"+Inf\"}} {}\n",
                    escape(model),
                    count
                ));
                out.push_str(&format!(
                    "aigx_ttft_ms_sum{{model=\"{}\"}} {}\n",
                    escape(model),
                    sum
                ));
                out.push_str(&format!(
                    "aigx_ttft_ms_count{{model=\"{}\"}} {}\n",
                    escape(model),
                    count
                ));
            }
        }
        out.push_str(
            "# HELP aigx_health_level Model health level (0=healthy,1=degraded,2=down).\n",
        );
        out.push_str("# TYPE aigx_health_level gauge\n");
        {
            let map = self.health.lock();
            for (model, level) in map.iter() {
                out.push_str(&format!(
                    "aigx_health_level{{model=\"{}\"}} {}\n",
                    escape(model),
                    level
                ));
            }
        }
        out.push_str(&format!(
            "# TYPE aigx_requests_inflight gauge\naigx_requests_inflight {}\n",
            self.inflight.load(Ordering::Relaxed)
        ));
        out.push_str(&format!(
            "# TYPE aigx_channels_enabled gauge\naigx_channels_enabled {}\n",
            self.channels_enabled.load(Ordering::Relaxed)
        ));
        out.push_str(&format!(
            "# TYPE aigx_channels_disabled gauge\naigx_channels_disabled {}\n",
            self.channels_disabled.load(Ordering::Relaxed)
        ));
        out.push_str(&format!(
            "# TYPE aigx_channels_cooldown gauge\naigx_channels_cooldown {}\n",
            self.channels_cooldown.load(Ordering::Relaxed)
        ));
        let assessed_cny = self.assessed_sales_micro_cny.load(Ordering::Relaxed) as f64 / 1e6;
        out.push_str(
            "# HELP aigx_assessed_sales_cny_total Assessed gateway sales in CNY before collection.\n",
        );
        out.push_str(&format!(
            "# TYPE aigx_assessed_sales_cny_total counter\naigx_assessed_sales_cny_total {}\n",
            assessed_cny
        ));
        out
    }
}

/// 转义 label 值中的双引号与反斜杠，避免破坏 Prometheus 文本协议。
fn escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wallet_quota_lock_uses_fixed_paired_labels() {
        use std::time::Duration;
        let m = Metrics::new();
        let cases = [
            (WalletQuotaLockOp::Reserve, "reserve", 1),
            (WalletQuotaLockOp::Settle, "settle", 2),
            (WalletQuotaLockOp::Release, "release", 3),
        ];
        for (op, _, repeats) in cases {
            for _ in 0..repeats {
                m.record_wallet_quota_lock(
                    op,
                    Duration::from_micros(37),
                    Duration::from_micros(83),
                );
            }
        }
        let text = m.render();
        for (_, name, repeats) in cases {
            for (part, micros) in [("wait", 37), ("held", 83)] {
                let label = format!("wallet_{name}_lock_{part}");
                let sum = repeats * micros;
                assert!(text.contains(&format!(
                    "aigx_gateway_phase_us_count{{phase=\"{label}\"}} {repeats}\n"
                )));
                assert!(text.contains(&format!(
                    "aigx_gateway_phase_us_sum{{phase=\"{label}\"}} {sum}\n"
                )));
            }
        }
    }

    #[test]
    fn chat_preflight_histograms_have_distinct_fixed_labels() {
        let m = Metrics::new();
        for (phase, n) in [
            (GatewayPhase::ChatAuthPreflight, 1),
            (GatewayPhase::ChatRateLimit, 2),
            (GatewayPhase::ChatRoutePreflight, 3),
            (GatewayPhase::ChatNormalizePreflight, 4),
        ] {
            for _ in 0..n {
                m.record_gateway_phase(phase, 50);
            }
        }
        let text = m.render();
        for (label, n) in [
            ("chat_auth_preflight", 1),
            ("chat_rate_limit", 2),
            ("chat_route_preflight", 3),
            ("chat_normalize_preflight", 4),
        ] {
            assert!(text.contains(&format!(
                "aigx_gateway_phase_us_count{{phase=\"{label}\"}} {n}\n"
            )));
        }
        assert!(text.contains("aigx_gateway_phase_us_count{phase=\"prompt_estimate\"} 0\n"));
    }

    #[test]
    fn sampled_prompt_estimate_parts_record_distinct_durations() {
        let m = Metrics::new();
        m.record_prompt_estimate_parts(
            std::time::Duration::from_micros(510),
            std::time::Duration::from_micros(75),
            std::time::Duration::from_micros(1250),
        );
        let text = m.render();
        for (phase, value) in [
            ("prompt_estimate_queue", 510),
            ("prompt_estimate_compute", 75),
            ("prompt_estimate_resume", 1250),
        ] {
            assert!(text.contains(&format!(
                "aigx_gateway_phase_us_count{{phase=\"{phase}\"}} 1\n"
            )));
            assert!(text.contains(&format!(
                "aigx_gateway_phase_us_sum{{phase=\"{phase}\"}} {value}\n"
            )));
        }
        assert!(text.contains("aigx_gateway_phase_us_count{phase=\"prompt_estimate\"} 0\n"));
    }

    #[test]
    fn sampled_gateway_phase_histogram_has_fixed_labels_and_cumulative_buckets() {
        let m = Metrics::new();
        m.record_gateway_phase(super::GatewayPhase::Admission, 50);
        m.record_gateway_phase(super::GatewayPhase::Admission, 51);
        m.record_gateway_phase(super::GatewayPhase::Admission, 6_000_000);
        let text = m.render();
        assert!(text.contains("aigx_gateway_phase_us_bucket{phase=\"admission\",le=\"50\"} 1\n"));
        assert!(text.contains("aigx_gateway_phase_us_bucket{phase=\"admission\",le=\"100\"} 2\n"));
        assert!(text.contains("aigx_gateway_phase_us_bucket{phase=\"admission\",le=\"+Inf\"} 3\n"));
        assert!(text.contains("aigx_gateway_phase_us_sum{phase=\"admission\"} 6000101\n"));
        assert!(text.contains("aigx_gateway_phase_us_count{phase=\"settle\"} 0\n"));
    }

    #[test]
    fn inflight_metric_returns_to_zero_on_early_rejection() {
        let metrics = Metrics::new();
        let reject = || {
            let _guard = metrics.track_inflight();
            assert!(metrics.render().contains("aigx_requests_inflight 1"));
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        };
        for _ in 0..3 {
            assert_eq!(reject(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
            assert!(metrics.render().contains("aigx_requests_inflight 0"));
        }
    }

    #[test]
    fn recovery_pool_metrics_count_checks_without_route_labels() {
        let metrics = Metrics::new();
        metrics.record_recovery_capacity(true);
        metrics.record_recovery_capacity(false);
        metrics.record_recovery_capacity(false);
        let text = metrics.render();
        assert!(text.contains("aigx_recovery_capacity_total{result=\"admitted\"} 1\n"));
        assert!(text.contains("aigx_recovery_capacity_total{result=\"denied\"} 2\n"));
    }

    #[test]
    fn render_contains_expected_metrics() {
        let m = Metrics::new();
        m.record_request("gpt-4", "ch1", "ok", 120);
        m.record_request("gpt-4", "ch1", "ok", 80);
        m.record_request("claude-3", "ch2", "error", 500);
        m.record_tokens("gpt-4", "prompt", 1000);
        m.record_tokens("gpt-4", "completion", 500);
        m.request_started();
        m.request_finished();
        m.set_channels(3, 1);
        m.record_assessed_sales_cny(1_000_000);

        let out = m.render();
        assert!(
            out.contains("aigx_requests_total{model=\"gpt-4\",channel=\"ch1\",status=\"ok\"} 2")
        );
        assert!(out.contains(
            "aigx_requests_total{model=\"claude-3\",channel=\"ch2\",status=\"error\"} 1"
        ));
        assert!(out.contains("aigx_tokens_total{model=\"gpt-4\",type=\"prompt\"} 1000"));
        assert!(out.contains("aigx_latency_ms_sum{model=\"gpt-4\"} 200"));
        assert!(out.contains("aigx_latency_ms_count{model=\"gpt-4\"} 2"));
        assert!(out.contains("aigx_requests_inflight 0"));
        assert!(out.contains("aigx_channels_enabled 3"));
        assert!(out.contains("aigx_channels_disabled 1"));
        assert!(out.contains("aigx_assessed_sales_cny_total 1"));
        assert!(!out.contains("aigx_cost_usd_total"));
        assert!(!out.contains("aigx_cost_cny_total"));
    }

    #[test]
    fn label_escaping() {
        let m = Metrics::new();
        m.record_request("model\"x", "ch\"1", "ok", 1);
        let out = m.render();
        assert!(out.contains("model=\"model\\\"x\""));
    }

    #[test]
    fn replace_health_drops_stale_models() {
        let m = Metrics::new();
        m.set_health("old-model", 2);
        m.replace_health(vec![("new-model".to_string(), 1u8)]);
        let out = m.render();
        // 已被替换掉的模型不再输出
        assert!(!out.contains("aigx_health_level{model=\"old-model\"}"));
        assert!(out.contains("aigx_health_level{model=\"new-model\"} 1"));
    }

    #[test]
    fn latency_histogram_buckets() {
        let m = Metrics::new();
        // 120ms 落入 le=250 及以上所有桶
        m.record_request("gpt-4", "ch1", "ok", 120);
        // 5ms 只落入 le=10 桶（含全部更大桶）
        m.record_request("gpt-4", "ch1", "ok", 5);
        let out = m.render();
        assert!(out.contains("aigx_request_latency_bucket{model=\"gpt-4\",le=\"10\"} 1"));
        assert!(out.contains("aigx_request_latency_bucket{model=\"gpt-4\",le=\"250\"} 2"));
        assert!(out.contains("aigx_request_latency_bucket{model=\"gpt-4\",le=\"+Inf\"} 2"));
        assert!(out.contains("aigx_request_latency_count{model=\"gpt-4\"} 2"));
        assert!(out.contains("aigx_request_latency_sum{model=\"gpt-4\"} 125"));
    }

    #[test]
    fn channel_result_metrics_and_cooldown_gauge() {
        let m = Metrics::new();
        m.record_channel_result("ch1", true, 120);
        m.record_channel_result("ch1", true, 80);
        m.record_channel_result("ch1", false, 0);
        m.record_channel_result("ch2", false, 0);
        m.set_channels_cooldown(2);
        let out = m.render();
        assert!(out.contains("aigx_channel_requests_total{channel=\"ch1\",result=\"ok\"} 2"));
        assert!(out.contains("aigx_channel_requests_total{channel=\"ch1\",result=\"error\"} 1"));
        assert!(out.contains("aigx_channel_requests_total{channel=\"ch2\",result=\"error\"} 1"));
        assert!(out.contains("aigx_channel_latency_bucket{channel=\"ch1\",le=\"250\"} 2"));
        assert!(out.contains("aigx_channel_latency_count{channel=\"ch1\"} 3"));
        assert!(out.contains("aigx_channels_cooldown 2"));
    }

    #[test]
    fn error_type_and_ttft_metrics() {
        let m = Metrics::new();
        m.record_request_error("gpt-4", "ch1", "rate_limit_error");
        m.record_request_error("gpt-4", "ch1", "upstream_error");
        m.record_ttft("gpt-4", 150);
        m.record_ttft("gpt-4", 5);
        let out = m.render();
        assert!(out.contains(
            "aigx_request_errors_total{model=\"gpt-4\",channel=\"ch1\",error_type=\"rate_limit_error\"} 1"
        ));
        assert!(out.contains(
            "aigx_request_errors_total{model=\"gpt-4\",channel=\"ch1\",error_type=\"upstream_error\"} 1"
        ));
        assert!(out.contains("aigx_ttft_ms_bucket{model=\"gpt-4\",le=\"250\"} 2"));
        assert!(out.contains("aigx_ttft_ms_bucket{model=\"gpt-4\",le=\"10\"} 1"));
        assert!(out.contains("aigx_ttft_ms_count{model=\"gpt-4\"} 2"));
        assert!(out.contains("aigx_ttft_ms_sum{model=\"gpt-4\"} 155"));
    }

    #[test]
    fn escape_handles_newlines() {
        assert_eq!(escape("a\"b\\c\nd\re"), "a\\\"b\\\\c\\nd\\re");
    }

    #[test]
    fn latency_map_respects_series_cap() {
        let m = Metrics::new();
        for i in 0..(MAX_LABEL_SERIES + 5) {
            m.record_request(&format!("m-{i}"), "ch", "200", 10);
        }
        assert_eq!(m.latency.lock().len(), MAX_LABEL_SERIES);
        // 既有序列仍可继续更新
        m.record_request("m-0", "ch", "200", 20);
        assert_eq!(m.latency.lock()["m-0"].count.load(Ordering::Relaxed), 2);
    }
}
