use super::usage::{DEFAULT_RETRY_SWITCH_COUNT, RETRY_MAX_SWITCH_COUNT};
use super::REPORT_TZ_DEFAULT_OFFSET;

/// 网页工具调用模拟开关的进程级快照（缺省开启）。
static WEB_TOOL_EMULATION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 读取网页工具调用模拟开关。
pub fn web_tool_emulation_enabled() -> bool {
    WEB_TOOL_EMULATION.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 `/api/web-tool-emulation` 保存后写入快照。
pub fn set_web_tool_emulation(v: bool) {
    WEB_TOOL_EMULATION.store(v, std::sync::atomic::Ordering::Relaxed);
}

// ── ConfigManager ────────────────────────────────────────────────────

/// 是否信任代理头的进程级快照（由 main 启动时写入）。
///
/// `extract_client_ip` 是同步函数（18 个调用点都无法 await），而配置
/// 在运行期可经管理端修改——这里取启动时快照即可：改这个开关需要
/// 同时调整反代部署方式，重启进程应用是合理语义。
static TRUST_PROXY_HEADERS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 读取 trust_proxy_headers 快照（供 `extract_client_ip` 同步访问）
pub fn trust_proxy_headers() -> bool {
    TRUST_PROXY_HEADERS.load(std::sync::atomic::Ordering::Relaxed)
}

/// 启动时由 main 写入快照（见 main.rs）
pub fn set_trust_proxy_headers(v: bool) {
    TRUST_PROXY_HEADERS.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 请求日志快照开关的进程级快照（由 main 启动时写入）。
///
/// 数据面计费/日志路径是同步代码（StreamBillingState::finalize 无法
/// await config_manager.get()），走原子快照零开销：关闭时分支预测
/// 直通，无锁无拷贝。管理端改 log_body 后重启进程生效。
static LOG_BODY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 读取 log_body 快照（供数据面日志路径同步访问）
pub fn log_body_enabled() -> bool {
    LOG_BODY.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照
pub fn set_log_body(v: bool) {
    LOG_BODY.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 路由回放快照开关的进程级快照（由 main 启动时写入）。
///
/// 与 `log_body` 同理：数据面 resolve/选号路径每个请求都要判一次开关，
/// 走原子快照零开销（关闭时分支预测直通，不构造捕获结构）。管理端保存后
/// 立即生效（settings 端点同步写快照）。
static ROUTE_REPLAY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 读取路由回放快照开关（供数据面 resolve/日志路径同步访问）
pub fn route_replay_enabled() -> bool {
    ROUTE_REPLAY.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照
pub fn set_route_replay(v: bool) {
    ROUTE_REPLAY.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// Hub 兜底总开关的进程级快照（默认开；数据面选路每请求同步读取）。
///
/// 与 `route_replay` 同构：选路是同步函数，无法 await 配置；关掉后 Hub
/// 兜底候选不再追加（审计 P1-3 的最小安全实现）。
static HUB_FALLBACK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 读取 Hub 兜底总开关。
pub fn hub_fallback_enabled() -> bool {
    HUB_FALLBACK.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 启动与限额更新端点写入快照（保存即生效）。
pub fn set_hub_fallback_enabled(v: bool) {
    HUB_FALLBACK.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 聊天助手工具回路开关的进程级快照（由 main 启动时写入）。
static ASSISTANT_TOOLS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 读取聊天助手工具回路开关
pub fn assistant_tools_enabled() -> bool {
    ASSISTANT_TOOLS.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照
pub fn set_assistant_tools(v: bool) {
    ASSISTANT_TOOLS.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 调试模式（上游原始报文）开关的进程级快照（由 main 启动时写入）。
///
/// 与 `log_body` 同理：桥接层每个请求都要判一次开关，走原子快照零开销
/// （关闭时分支预测直通，不做 `try_clone`/`build`）。管理端保存后立即生效，
/// 无需重启（与 `log_body` 的区别——这里读出后直接决定抓不抓，没有缓存）。
static DEBUG_TRAFFIC: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 读取调试模式开关（供桥接层同步访问）
pub fn debug_traffic_enabled() -> bool {
    DEBUG_TRAFFIC.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照
pub fn set_debug_traffic(v: bool) {
    DEBUG_TRAFFIC.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 换行保活帧过滤开关（桥接层每条 SSE 帧读取；关闭时零开销）。
static STRIP_NEWLINE_KEEPALIVE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 读取「丢弃换行保活帧」开关（桥接层同步访问）。
pub fn strip_newline_keepalive() -> bool {
    STRIP_NEWLINE_KEEPALIVE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照。
pub fn set_strip_newline_keepalive(v: bool) {
    STRIP_NEWLINE_KEEPALIVE.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 缺省模型快照（数据面各协议入口在请求未带 model 时读取）。
static DEFAULT_MODEL: std::sync::RwLock<String> = std::sync::RwLock::new(String::new());

/// 读取缺省模型（空串 = 不回落）。
pub fn default_model() -> String {
    DEFAULT_MODEL
        .read()
        .map(|value| value.clone())
        .unwrap_or_default()
}

/// 由 main 与 settings 更新端点写入快照。
pub fn set_default_model(value: &str) {
    if let Ok(mut slot) = DEFAULT_MODEL.write() {
        *slot = value.trim().to_string();
    }
}

/// 第三方模型回答完自动折叠过程（协议重建层逐请求读取，关闭时零开销）。
static THIRD_PARTY_REASONING_COLLAPSE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 读取「回答完自动折叠」开关。
pub fn third_party_reasoning_collapse_enabled() -> bool {
    THIRD_PARTY_REASONING_COLLAPSE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照。
pub fn set_third_party_reasoning_collapse(v: bool) {
    THIRD_PARTY_REASONING_COLLAPSE.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// models.dev 元数据补齐开关（默认开；模型元信息查询与刷新协程同步读取）。
static MODELS_DEV_ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 读取 models.dev 补齐开关。
pub fn models_dev_enabled() -> bool {
    MODELS_DEV_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 启动与模型元数据更新端点写入快照。
pub fn set_models_dev_enabled(v: bool) {
    MODELS_DEV_ENABLED.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 排队等待设置快照（桥接层每个请求同步读取，管理端保存即生效）。
///
/// `max_waits = 0` 表示快速失败（排队立即落 503）；`wait_seconds = 0` 表示
/// 单次时长跟随上游建议。与上游 `config::queue_settings` 同语义。
static QUEUE_MAX_WAITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(2);
static QUEUE_WAIT_SECONDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 读取排队设置：`(最多等待次数, 单次秒数; 0=跟随上游建议)`。
pub fn queue_settings() -> (u64, u64) {
    (
        QUEUE_MAX_WAITS.load(std::sync::atomic::Ordering::Relaxed),
        QUEUE_WAIT_SECONDS.load(std::sync::atomic::Ordering::Relaxed),
    )
}

/// 由 main 启动与限额更新端点写入快照（越界值钳制后再存，快照即合法域）。
pub fn set_queue_settings(max_waits: u64, wait_seconds: u64) {
    QUEUE_MAX_WAITS.store(max_waits.min(10), std::sync::atomic::Ordering::Relaxed);
    QUEUE_WAIT_SECONDS.store(wait_seconds.min(120), std::sync::atomic::Ordering::Relaxed);
}

/// 截断自动续写开关的进程级快照（数据面每个请求同步读取，管理端保存即生效）。
static AUTO_CONTINUE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 续写最多额外轮数的进程级快照（1~8）。
static AUTO_CONTINUE_MAX_ROUNDS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(3);

/// 续写开关是否开启（关闭时数据面不做任何包装，零开销）。
pub fn auto_continue_enabled() -> bool {
    AUTO_CONTINUE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 续写最多额外轮数（已钳 1~8）。
pub fn auto_continue_max_rounds() -> u64 {
    AUTO_CONTINUE_MAX_ROUNDS.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 启动与限额更新端点写入快照（越界值钳制后再存，快照即合法域）。
pub fn set_auto_continue_settings(enabled: bool, max_rounds: u64) {
    AUTO_CONTINUE.store(enabled, std::sync::atomic::Ordering::Relaxed);
    AUTO_CONTINUE_MAX_ROUNDS.store(max_rounds.clamp(1, 8), std::sync::atomic::Ordering::Relaxed);
}

/// 按次计费每次固定扣减额度的进程级快照（数据面同步路径读取）。
///
/// 数据面计费路径（charge/reserve/settle）是同步函数，无法 await
/// config_manager.get()；与 log_body 同理，走原子快照零开销。默认 2。
static BILLING_FLAT_QUOTA: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(2);

/// 读取 billing_flat_quota 快照（供数据面按次计费同步访问）
pub fn billing_flat_quota() -> i64 {
    BILLING_FLAT_QUOTA.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照
pub fn set_billing_flat_quota(v: i64) {
    BILLING_FLAT_QUOTA.store(v, std::sync::atomic::Ordering::Relaxed);
}

// ── 安全策略的进程级快照 ──────────────────────────────────────
//
// 登录 handler 里读这三项是同步比较（限流上限 / 锁定阈值 / 锁定开关），
// 与 log_body 同理走原子快照：管理端保存后（`handle_update_security_policy`）
// 与启动时（main）各写一次，数据面无锁零开销。
// 锁定时长（`lock_minutes`）不在此列 —— 它是失败计数缓存的 TTL，建缓存时固定。

/// 是否启用连续失败锁定（默认开）。
static SECURITY_LOCKOUT_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);
/// 连续失败锁定阈值（默认 5）。
static SECURITY_FAIL_THRESHOLD: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(5);
/// 每分钟登录尝试上限（默认 10）。
static SECURITY_RATE_LIMIT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(10);
/// 是否启用机器人校验（ALTCHA proof-of-work，默认开）。
static SECURITY_CAPTCHA_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);
/// 机器人校验提供方（`altcha` / `turnstile`；空 = 默认 altcha）。
static SECURITY_CAPTCHA_PROVIDER: parking_lot::RwLock<String> =
    parking_lot::RwLock::new(String::new());
/// Turnstile site key（公开；未配置时 turnstile 模式视为不可用）。
static SECURITY_TURNSTILE_SITE_KEY: parking_lot::RwLock<String> =
    parking_lot::RwLock::new(String::new());

/// 读取「是否启用失败锁定」快照。
pub fn security_lockout_enabled() -> bool {
    SECURITY_LOCKOUT_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 读取「连续失败锁定阈值」快照（至少 1，避免 0 导致首次失败即锁）。
pub fn security_fail_threshold() -> u32 {
    SECURITY_FAIL_THRESHOLD
        .load(std::sync::atomic::Ordering::Relaxed)
        .max(1)
}

/// 读取「每分钟登录尝试上限」快照（至少 1）。
pub fn security_rate_limit_per_minute() -> u32 {
    SECURITY_RATE_LIMIT
        .load(std::sync::atomic::Ordering::Relaxed)
        .max(1)
}

/// 读取「是否启用机器人校验」快照（登录 / 注册 handler 同步读取）。
pub fn security_captcha_enabled() -> bool {
    SECURITY_CAPTCHA_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 启动与 settings 更新端点写入三个快照。
pub fn set_security_policy(lockout_enabled: bool, fail_threshold: u32, rate_limit_per_minute: u32) {
    SECURITY_LOCKOUT_ENABLED.store(lockout_enabled, std::sync::atomic::Ordering::Relaxed);
    SECURITY_FAIL_THRESHOLD.store(fail_threshold.max(1), std::sync::atomic::Ordering::Relaxed);
    SECURITY_RATE_LIMIT.store(
        rate_limit_per_minute.max(1),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// 由 main 启动与 settings 更新端点写入机器人校验开关。
pub fn set_security_captcha(v: bool) {
    SECURITY_CAPTCHA_ENABLED.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// 读取机器人校验提供方（`altcha` / `turnstile`；登录路径同步读取）。
pub fn security_captcha_provider() -> String {
    let current = SECURITY_CAPTCHA_PROVIDER.read().clone();
    if current.is_empty() {
        "altcha".to_string()
    } else {
        current
    }
}

/// 读取 Turnstile site key（公开；空 = 未配置）。
pub fn security_turnstile_site_key() -> String {
    SECURITY_TURNSTILE_SITE_KEY.read().clone()
}

/// 由 main 启动与 settings 更新端点写入提供方快照。
pub fn set_security_captcha_provider(provider: &str, turnstile_site_key: &str) {
    let provider = provider.trim().to_ascii_lowercase();
    *SECURITY_CAPTCHA_PROVIDER.write() = match provider.as_str() {
        "turnstile" => "turnstile".to_string(),
        _ => "altcha".to_string(),
    };
    *SECURITY_TURNSTILE_SITE_KEY.write() = turnstile_site_key.trim().to_string();
}

// ── 报表时区快照（`[report]` 段）────────────────────────────────
//
// 记账热路径每条日志都要算一次日界（`log::writer::group_log` 批量折叠 +
// `DailyAggStore::record`），读侧每条明细也要分组一次。走原子快照：一次
// atomic load，无锁、无 `ConfigManager::try_read`（后者既违反 Phase1 性能
// 守门「热路径不新增锁/原子竞争」，try_read 失败还得兜默认值 → 口径会随机漂移）。
// 与签到族 `CHECKIN_TZ_OFFSET`（`checkin/scheduler.rs`）同构。

/// 报表时区偏移（小时）的进程级快照，缺省 8 = 北京日界；`0` = 系统本地。
static REPORT_TZ_OFFSET: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(REPORT_TZ_DEFAULT_OFFSET);

/// 读取报表时区偏移快照（供 `log::daily_agg` 的日界函数与报表窗口使用）。
pub fn report_tz_offset() -> i32 {
    REPORT_TZ_OFFSET.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 启动与 `PUT /api/report/settings` 写入快照（保存即生效）。
pub fn set_report_tz_offset(offset: i32) {
    REPORT_TZ_OFFSET.store(offset, std::sync::atomic::Ordering::Relaxed);
}

/// 报表时区偏移合法区间（含端点）：UTC-12 … UTC+14，覆盖地球上真实存在的固定偏移。
pub const REPORT_TZ_OFFSET_MIN: i32 = -12;
/// 见 [`REPORT_TZ_OFFSET_MIN`]。
pub const REPORT_TZ_OFFSET_MAX: i32 = 14;

/// 偏移是否合法（env 侧越界静默忽略、`PUT /api/report/settings` 侧返回 400）。
pub fn report_tz_offset_valid(offset: i32) -> bool {
    (REPORT_TZ_OFFSET_MIN..=REPORT_TZ_OFFSET_MAX).contains(&offset)
}

/// 渠道级最大重试次数的进程级快照（数据面选路同步读取，默认 2）。
///
/// `resolve_bridges` 是同步函数且在每个数据面端点共用，无法 await 配置；
/// 用原子快照把「最大重试次数」落到候选渠道截断（重试次数 = 额外尝试数，
/// 因此最多尝试 `max_retries + 1` 个渠道）。
static MAX_RETRIES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(2);

/// 读取渠道级最大重试次数（供数据面选路同步访问）。
pub fn max_retries() -> u32 {
    MAX_RETRIES.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照（上限 10）。
pub fn set_max_retries(v: u32) {
    MAX_RETRIES.store(v.min(10), std::sync::atomic::Ordering::Relaxed);
}

/// 管理员额外指定的「脱敏请求头」名单（大小写不敏感）。
///
/// 内置清单（`channel::is_sensitive_header` 与 `debug_traffic`）覆盖通用凭据头，
/// 但各家上游的自定义头名会变——管理员可在设置页「网关 → 指纹脱敏」补充。
/// 支持两种形态：完整头名（`x-foo-token`）与尾部通配（`x-foo-*`）。
static EXTRA_SENSITIVE_HEADERS: parking_lot::RwLock<Vec<String>> =
    parking_lot::RwLock::new(Vec::new());

/// 归一化一条名单项：去空白、转小写；空串丢弃。
fn normalize_sensitive_pattern(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// 写入额外脱敏头名单（去重、去空、归一化、上限 200 条）。
pub fn set_extra_sensitive_headers(list: Vec<String>) {
    let mut cleaned: Vec<String> = Vec::new();
    for raw in list {
        if let Some(pat) = normalize_sensitive_pattern(&raw) {
            if !cleaned.contains(&pat) {
                cleaned.push(pat);
            }
        }
        if cleaned.len() >= 200 {
            break;
        }
    }
    {
        let mut guard = EXTRA_SENSITIVE_HEADERS.write();
        *guard = cleaned;
    }
}

/// 读取额外脱敏头名单（管理页回显用）。
pub fn extra_sensitive_headers() -> Vec<String> {
    EXTRA_SENSITIVE_HEADERS.read().clone()
}

/// 命中额外名单？`name` 需已是小写。支持尾部 `*` 通配前缀匹配。
pub fn is_extra_sensitive_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    EXTRA_SENSITIVE_HEADERS
        .read()
        .iter()
        .any(|pat| match pat.strip_suffix('*') {
            Some(prefix) => lower.starts_with(prefix),
            None => lower == *pat,
        })
}

/// 非流式响应体超时（秒）的进程级快照。
///
/// 共享 client 的总超时是 `api_timeout_secs`；该快照用于给**非流式**请求
/// 单独覆盖请求级超时（`RequestBuilder::timeout`），保存设置后立即生效。
static BODY_TIMEOUT_SECS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(300);

/// 读取非流式响应体超时（秒）。
pub fn body_timeout_secs() -> u64 {
    BODY_TIMEOUT_SECS.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照（1–3600）。
pub fn set_body_timeout_secs(v: u64) {
    BODY_TIMEOUT_SECS.store(v.clamp(1, 3_600), std::sync::atomic::Ordering::Relaxed);
}

/// 出站指纹脱敏开关的进程级快照（转发层每请求同步读取，默认**开**）。
///
/// 数据面转发路径无法 await 配置，与 `log_body` 同理走原子快照零开销。
static SANITIZE_FINGERPRINTS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

/// 读取指纹脱敏开关（供转发层同步访问）。
pub fn sanitize_fingerprints_enabled() -> bool {
    SANITIZE_FINGERPRINTS.load(std::sync::atomic::Ordering::Relaxed)
}

/// 由 main 与 settings 更新端点写入快照。
pub fn set_sanitize_fingerprints(v: bool) {
    SANITIZE_FINGERPRINTS.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// Cline 伪装头覆盖表的进程级快照（键值对列表；空表 = 全部回落代码内默认）。
///
/// `HashMap::new` 不是 const fn，与 `RETRY_ON_STATUS` 同型用
/// `Vec<(String, String)>` 承载（写少读多：读路径拷贝列表，写路径仅管理端
/// 保存时触发）。键值对顺序不保证——消费方按需重建 HashMap。
static CLINE_HEADER_OVERRIDES: parking_lot::RwLock<Vec<(String, String)>> =
    parking_lot::RwLock::new(Vec::new());

/// 读取 Cline 伪装头覆盖表快照（转发层同步访问）。
pub fn cline_header_overrides() -> Vec<(String, String)> {
    CLINE_HEADER_OVERRIDES.read().clone()
}

/// 由 main 与 cline-headers 更新端点写入快照。
pub fn set_cline_header_overrides(entries: Vec<(String, String)>) {
    {
        let mut list = CLINE_HEADER_OVERRIDES.write();
        *list = entries;
    }
}

/// Cline 伪装头里网关保留、**不允许覆盖**的固定头（小写比较）。
///
/// `Authorization` 由桥接层按账号凭证逐请求生成，覆盖它等于把请求发成别人
/// 身份；`Content-Type` 是协议必需。管理端写入口与转发侧合并都按这张表拦截
/// （前者的作用是把非法配置挡在落盘之前，后者是配置文件被手改后的兜底）。
pub const CLINE_FIXED_HEADER_NAMES: [&str; 2] = ["authorization", "content-type"];

/// 把 Cline 伪装头覆盖表应用到一组请求头上。
///
/// - 仅对 `cline*` 渠道生效（`cline` / `cline-free` / `cline-pass` 共用同一套头）；
/// - 大小写不敏感：覆盖表里的键先把已存在的同名头摘掉，再按覆盖表里的原样写法插入；
/// - 值为**空串 = 主动不发这个头**（对齐 Agent2API 的 `merge_headers`）；
/// - 固定头（Authorization / Content-Type）不做覆盖，防止配置文件被手改后顶掉凭证。
pub fn apply_cline_header_overrides(
    provider: &str,
    headers: Vec<(String, String)>,
) -> Vec<(String, String)> {
    if !provider.starts_with("cline") {
        return headers;
    }
    merge_cline_header_overrides(headers, &cline_header_overrides())
}

/// 覆盖表合并的纯函数本体（不读快照，便于单测与复用）。
pub fn merge_cline_header_overrides(
    headers: Vec<(String, String)>,
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let mut merged = headers;
    for (name, value) in overrides {
        let lower = name.to_ascii_lowercase();
        if CLINE_FIXED_HEADER_NAMES.contains(&lower.as_str()) {
            continue;
        }
        merged.retain(|(existing, _)| existing.to_ascii_lowercase() != lower);
        if !value.is_empty() {
            merged.push((name.clone(), value.clone()));
        }
    }
    merged
}

// ── ZCode 验证码令牌池的节奏设置 ───────────────────────────────
//
// 与其余网关设置同构：进程级快照，写少读多。
// 读方是「每轮都问一次「要不要铸」的前端铸造器」（`GET /api/zcode/captcha`
// 把这三个值随概况一起下发），所以它们必须是同步、零 IO 的 —— 每 2.5 秒
// 就走一次配置文件的文件 I/O 毫不合理。

/// 库存目标的合法范围（与前端铸造器的夹取区间同源）。
pub const ZCODE_POOL_TARGET_MIN: u8 = 1;
pub const ZCODE_POOL_TARGET_MAX: u8 = 10;
/// 轮询间隔的合法范围（毫秒）。
pub const ZCODE_POOL_POLL_MIN_MS: u32 = 1_000;
pub const ZCODE_POOL_POLL_MAX_MS: u32 = 30_000;
/// 单轮铸造上限的合法范围。
pub const ZCODE_POOL_PER_ROUND_MIN: u8 = 1;
pub const ZCODE_POOL_PER_ROUND_MAX: u8 = 5;

static ZCODE_POOL_TARGET: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(3);
static ZCODE_POOL_POLL_MS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(2_500);
static ZCODE_POOL_MAX_PER_ROUND: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(1);

/// 读取令牌池节奏设置 `(target, poll_ms, max_per_round)`。
pub fn zcode_captcha_pool_settings() -> (u8, u32, u8) {
    use std::sync::atomic::Ordering::Relaxed;
    let target = ZCODE_POOL_TARGET.load(Relaxed);
    let poll = ZCODE_POOL_POLL_MS.load(Relaxed);
    let per_round = ZCODE_POOL_MAX_PER_ROUND.load(Relaxed);
    (target as u8, poll, per_round as u8)
}

/// 由 main 与 `PUT /api/zcode/captcha-pool` 写入快照（越界值夹进合法范围）。
pub fn set_zcode_captcha_pool_settings(target: u8, poll_ms: u32, max_per_round: u8) {
    use std::sync::atomic::Ordering::Relaxed;
    ZCODE_POOL_TARGET.store(
        target.clamp(ZCODE_POOL_TARGET_MIN, ZCODE_POOL_TARGET_MAX) as u32,
        Relaxed,
    );
    ZCODE_POOL_POLL_MS.store(
        poll_ms.clamp(ZCODE_POOL_POLL_MIN_MS, ZCODE_POOL_POLL_MAX_MS),
        Relaxed,
    );
    ZCODE_POOL_MAX_PER_ROUND.store(
        max_per_round.clamp(ZCODE_POOL_PER_ROUND_MIN, ZCODE_POOL_PER_ROUND_MAX) as u32,
        Relaxed,
    );
}

/// 账号池「同账号重试」次数的进程级快照（对齐 Agent2API retryCount）。
/// 换号次数由账号池「账号路由」的 `RotationPolicy.max_attempts` 控制。
static RETRY_SELF_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

/// 读取同一账号内的重试次数。
pub fn retry_self_count() -> u32 {
    RETRY_SELF_COUNT.load(std::sync::atomic::Ordering::Relaxed)
}

/// 写入同一账号内的重试次数（上限 10）。
pub fn set_retry_self_count(v: u32) {
    RETRY_SELF_COUNT.store(v.min(10), std::sync::atomic::Ordering::Relaxed);
}

/// 切换账号重试次数的进程级快照（映射到 `RotationPolicy.max_attempts`）。
static RETRY_SWITCH_COUNT: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(DEFAULT_RETRY_SWITCH_COUNT);

/// 读取切换账号重试次数（0~[`RETRY_MAX_SWITCH_COUNT`]）。
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub fn retry_switch_count() -> u32 {
    RETRY_SWITCH_COUNT.load(std::sync::atomic::Ordering::Relaxed)
}

/// 写入切换账号重试次数（上限 [`RETRY_MAX_SWITCH_COUNT`]）。
pub fn set_retry_switch_count(v: u32) {
    RETRY_SWITCH_COUNT.store(
        v.min(RETRY_MAX_SWITCH_COUNT),
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// 「直接换号/换渠道状态码」的进程级快照（数据面同步判定）。
///
/// 该名单同时影响两处：
/// - 账号池：命中即不做指数退避冷却（只给基础冷却），立刻换号；
/// - 渠道级 failover：命中即视为可重试，切到下一个候选渠道。
static RETRY_ON_STATUS: parking_lot::RwLock<Vec<u16>> = parking_lot::RwLock::new(Vec::new());

/// 判断状态码是否命中「直接换号/换渠道」名单。
pub fn is_retry_status(code: u16) -> bool {
    RETRY_ON_STATUS.read().contains(&code)
}

/// 由 main 与 settings 更新端点写入快照（去重、100–599、上限 50）。
pub fn set_retry_on_status_codes(codes: Vec<u16>) {
    let mut cleaned: Vec<u16> = Vec::new();
    for code in codes {
        if !(100..=599).contains(&code) {
            continue;
        }
        if !cleaned.contains(&code) {
            cleaned.push(code);
        }
        if cleaned.len() >= 50 {
            break;
        }
    }
    {
        let mut list = RETRY_ON_STATUS.write();
        *list = cleaned;
    }
}
