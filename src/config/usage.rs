use serde::{Deserialize, Serialize};

/// 换账号次数默认值：失败后最多换 32 个账号（对齐 Agent2API v3.5.1
/// `DEFAULT_RETRY_SWITCH_COUNT`，此前是 5）。
///
/// 比同账号重发那档宽得多是刻意的：换号的成本主要在「等到下一个可用账号」，
/// 而一个账号失败往往说明它这份额度确实不通，多换几个比快速失败更符合预期。
pub const DEFAULT_RETRY_SWITCH_COUNT: u32 = 32;
/// 换账号次数的上界（对齐上游 `RETRY_MAX_SWITCH_COUNT`，此前借用
/// 「同账号重发」的 10）。与转发层单请求尝试上限同源，避免配置能填、
/// 转发层却提前截断。
pub const RETRY_MAX_SWITCH_COUNT: u32 = 100;
/// 单请求最多尝试的账号数 = 首发 1 次 + 最多换 [`RETRY_MAX_SWITCH_COUNT`] 个
/// （= 上游转发层 `MAX_ROUTE_ATTEMPTS + 1` 的循环口径）。
pub const MAX_SWITCH_ATTEMPTS: u32 = RETRY_MAX_SWITCH_COUNT + 1;

/// 每日消费上限默认 10000（配额单位：额度）。
fn default_daily_limit() -> u64 {
    10000
}

/// 每月消费上限默认 100_000（配额单位：额度）。
fn default_monthly_limit() -> u64 {
    100_000
}

/// 注册赠送默认 500（配额单位：额度）。
fn default_register_quota() -> i64 {
    500
}

/// 注册开关默认开启（向后兼容：升级不停用既有注册入口）。
fn default_register_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageConfig {
    /// 每日消费上限（配额单位：额度，1 元 = 200 额度）。
    #[serde(default = "default_daily_limit")]
    pub daily_limit: u64,
    /// 每月消费上限（配额单位：额度）。
    #[serde(default = "default_monthly_limit")]
    pub monthly_limit: u64,
    /// 新用户注册赠送配额（配额单位：额度；与 monthly_limit 分离，避免"月度限额"被当作
    /// 充值配额赠送——原实现二者混用导致计费口径错乱）。
    #[serde(default = "default_register_quota")]
    pub register_quota: i64,
    /// 是否开放自助注册（对齐 new-api RegisterEnabled，false 时注册端点 403）
    #[serde(default = "default_register_enabled")]
    pub register_enabled: bool,
    /// 每个邀请人的奖励配额（对齐 new-api QuotaForInviter，0=关闭邀请奖励）
    #[serde(default)]
    pub quota_for_inviter: i64,
    /// 每个受邀新用户的奖励配额（对齐 new-api QuotaForInvitee，0=无奖励）
    #[serde(default)]
    pub quota_for_invitee: i64,
    /// 是否启用注册邮箱白名单（对齐 v2board email_whitelist_enable）
    #[serde(default)]
    pub email_whitelist_enable: bool,
    /// 允许注册的邮箱后缀（对齐 v2board email_whitelist_suffix，如 ["gmail.com"]）
    #[serde(default)]
    pub email_whitelist_suffix: Vec<String>,
    /// 签到设置（对齐 new-api CheckinSetting：开关 + 奖励区间）
    #[serde(default)]
    pub checkin: crate::user::checkin::CheckinSetting,
    #[serde(default)]
    pub threshold: f64,
    #[serde(default = "default_api_timeout")]
    pub api_timeout_secs: u64,
    /// 建立连接超时（秒）——上游握手阶段，默认 10。
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout_secs: u64,
    /// 响应头等待上限（秒）——同时用作 SSE 首事件守卫，默认 60。
    #[serde(default = "default_headers_timeout")]
    pub headers_timeout_secs: u64,
    /// 流空闲超时（秒）——两次读取之间的最长静默，默认 30。
    #[serde(default = "default_stream_idle_secs")]
    pub stream_idle_secs: u64,
    /// 非流式响应体超时（秒）——非流式请求读完整 body 的上限，默认 300。
    /// 与 `api_timeout_secs`（请求总超时）独立：长上下文非流式请求可单独放宽。
    #[serde(default = "default_body_timeout_secs")]
    pub body_timeout_secs: u64,
    /// Hub 兜底（无渠道的 `hub:<provider>`）总开关，默认 **开**（兼容存量）。
    ///
    /// 关闭后数据面不再追加 Hub 兜底候选（`hub_disabled_by_config`），用于
    /// 停止坏凭证/他人账号池带来的 `hub:cloudflare` 401 噪音。只影响
    /// **无渠道兜底**：模型由启用渠道声明时的 Keep 规则、第一级 CF 渠道、
    /// Key 显式 `allowed_providers=["cloudflare"]` 的渠道候选均不受影响。
    #[serde(default = "default_true")]
    pub hub_fallback_enabled: bool,
    /// Gemini/Vertex 流式首事件/响应头等待上限（秒），0 = 继承全局
    /// `headers_timeout_secs`。
    ///
    /// 只对 `gemini` / `vertex` 桥生效（`bridge::first_event_deadline_for`）：
    /// Google 大 prompt / flash 冷启动接近 60s 时会被全局窗口误杀
    /// （审计 P1-4）。非流式 body 300s、流空闲 30s、api_timeout 均不变。
    #[serde(default)]
    pub gemini_first_event_timeout_secs: u64,
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
    /// 同一账号内的重试次数（0~10，默认 1）——上游抖动时先原地重试，
    /// 避免立刻换号放大上游压力。换号次数由账号池的「账号路由」
    /// （`RotationPolicy.max_attempts`）单独控制，两者职责不重叠。
    #[serde(default = "default_retry_self_count")]
    pub retry_self_count: u32,
    /// 切换账号重试次数（0~100，默认 32）——单次请求最多尝试几个账号。
    /// 映射到 `RotationPolicy.max_attempts`（账号池路由），保存即生效。
    #[serde(default = "default_retry_switch_count")]
    pub retry_switch_count: u32,
    /// 账号换号之间的重试间隔（毫秒），默认 0（立即换号）。
    #[serde(default)]
    pub retry_interval_ms: u64,
    /// 命中这些上游状态码时不给指数退避冷却（只给基础冷却），直接换号。
    /// 默认 402（积分/余额不足）——账号已被上游判死，换号比冷却更有意义。
    #[serde(default = "default_retry_on_status")]
    pub retry_on_status: Vec<u16>,
    /// 请求体大小上限（MB），作用于数据面接口（OpenAI/Anthropic 兼容
    /// 端点与音频 multipart 上传）。运行期经管理员后台「使用限额」页
    /// 修改后立即生效（build_router 每次请求实时读配置）。
    #[serde(default = "default_max_request_body_mb")]
    pub max_request_body_mb: usize,
    /// 请求日志快照开关（log_body）：开启后把客户端请求体/上游响应体
    /// 截断快照进请求日志（每字段 4KB 上限），用于排障回放。
    /// 默认关闭——关闭时零开销（无序列化、无存储、无字符截断拷贝）。
    #[serde(default)]
    pub log_body: bool,
    /// 路由回放快照开关（route_replay，Phase1-B）：开启后每次转发的
    /// resolve 过滤原因 / 路由策略快照 / 账号级逐账号跳过细因落进请求日志，
    /// 供 `GET /api/routing/replay/{request_id}` 只读回放。
    /// 性能约束（Phase1 红线）：关闭时**零增量**——不捕获、不序列化、不落库；
    /// 开启时捕获走请求栈上小结构，落库复用 LogWriter 既有异步有界队列
    /// （满队列丢弃不阻塞），读路径无新增锁。默认关闭。
    #[serde(default)]
    pub route_replay: bool,
    /// 聊天助手工具回路开关（#34）：开启后管理员的聊天助手可执行
    /// registry 非 HighRisk 工具（≈53 个，含审计）；关闭=纯聊天。
    /// 默认关闭——关闭时助手端点只多两次 verify_user。
    #[serde(default)]
    pub assistant_tools: bool,
    /// 调试模式（上游原始报文）：开启后抓取 AIGX **实际发往上游**的
    /// URL / 脱敏头 / 请求体，落在进程内环形缓冲（不写库），供设置页查看。
    /// 与 `log_body` 互补——那边是下游（客户端）侧，这边是上游侧。
    /// 默认关闭——关闭时桥接层零开销（`try_clone`/`build` 都不执行）。
    #[serde(default)]
    pub debug_traffic: bool,
    /// 丢弃上游「换行保活帧」（对齐 Agent2API `stripNewlineKeepalive`）。
    ///
    /// 部分上游会在正文分片之间插 content 只含换行的帧给自己保活；客户端按
    /// markdown 渲染就成了一行一个词。开启后在下发前丢掉这类帧（只改下发字节，
    /// 不动上游请求）。默认关闭。
    #[serde(default)]
    pub strip_newline_keepalive: bool,
    /// models.dev 模型元数据补齐开关（对齐 Agent2API `modelsDevEnabled`，默认**开**）。
    ///
    /// 开启时：内置推断未声明的上下文长度 / 能力标签用 models.dev 目录只填
    /// 空位（管理员覆盖永远优先）；定时刷新 + 手动刷新照常。关闭时：补值
    /// 与刷新都停，已装载目录也不再参与展示。
    #[serde(default = "default_models_dev_enabled")]
    pub models_dev_enabled: bool,
    /// 按次计费每次固定扣减的额度数（全局统一，`billing_mode=count` 的
    /// 订阅套餐生效）。默认 2，与聊天页「1 次 = 2 额度」口径一致。
    /// 与 token 计费互斥：订阅计费模式为 count 时按此固定值扣，否则按 token 量。
    #[serde(default = "default_billing_flat_quota")]
    pub billing_flat_quota: i64,
    /// 是否允许上游地址指向内网/环回地址（SSRF 防护的逃生阀）。
    ///
    /// 默认 `false`：保存渠道/账号时拒绝 `127.0.0.1`、`10.x`、`169.254.169.254`
    /// 这类地址，避免网关被当成内网探测跳板。自托管 Ollama / 内网 vLLM 等
    /// 确实需要指向内网的场景，由管理员显式开启。
    #[serde(default)]
    pub allow_internal_upstream: bool,
    /// 排队退避最多等待次数（对齐 Agent2API `queueMaxWaits`，0~10，默认 2）。
    ///
    /// Qoder 类上游在模型繁忙时不报错而是排队：回「暂不可服务，建议 N 秒后
    /// 再来」（HTTP 403 + 业务码 10605，或 SSE 信封 statusCodeValue 403）。
    /// 桥接层在**首字节下发之前**按建议时长睡一觉再重发同一请求（每轮重建
    /// request_id 与签名——重放旧签名会被上游判成重复请求）。0 = 不等：
    /// 排队直接落 503 快速失败。
    #[serde(default = "default_queue_max_waits")]
    pub queue_max_waits: u8,
    /// 排队单次等待秒数（对齐 Agent2API `queueWaitSeconds`，0~120，默认 0）。
    ///
    /// 0 = 跟随上游建议（`retryAfterSeconds`，钳在 5~30 秒，上游没给时 15 秒）；
    /// `>0` = 写死这个间隔。排队等待吃的是「响应头等待超时」那份预算，
    /// 本设置不会突破该预算。
    #[serde(default)]
    pub queue_wait_seconds: u8,
    /// 截断自动续写总开关（对齐 Agent2API `autoContinue`，默认**关**）。
    ///
    /// 开启时：网关判定上游答复被截断（`length` 停止原因、围栏/括号没闭合、
    /// 句子吊尾等六条判据，见 `crate::continuation`）后，自动把半截原文当
    /// 上下文再发一轮「请继续」，直到自然停止或触到轮数上限。关闭时数据面
    /// 连包装都不做，零开销。
    #[serde(default)]
    pub auto_continue: bool,
    /// 续写最多额外轮数（对齐 Agent2API `autoContinueMaxRounds`，1~8，默认 3）。
    ///
    /// 只统计续写轮，不含首轮；复读检测（两轮文本几乎一模一样）会提前收手。
    #[serde(default = "default_auto_continue_max_rounds")]
    pub auto_continue_max_rounds: u8,
    /// 出站指纹脱敏开关（对齐 Agent2API `sanitizeBlacklistFingerprints`，默认**开**）。
    ///
    /// 开启时转发层在发送上游前剥离请求体里的上游审核黑名单指纹
    /// （表头键值整段删除、模板句最小改写，见 `crate::sanitize`）。与
    /// `/api/sanitize` 的「额外脱敏请求头名单」（表头侧）互补：那边管
    /// 请求头，这边管请求体。关掉等于把客户端 system 模板原样发给上游
    /// ——那正是模板句被误拦的原因，所以默认开启。
    #[serde(default = "default_sanitize_fingerprints")]
    pub sanitize_fingerprints: bool,
    /// Cline 伪装头覆盖表（对齐 Agent2API `clineHeaders`，只存用户改过的键）。
    ///
    /// 默认值取自 `account_session::registry::SESSION_PROVIDERS` 里 cline
    /// 渠道的请求头模板，不落盘；空串值 = 这个头不发；键缺失 = 回落默认。
    #[serde(default)]
    pub cline_headers: ClineHeadersConfig,
    /// ZCode 验证码令牌池的库存目标（对齐 Agent2API `zcodeCaptchaPoolTarget`，1~10，默认 3）。
    ///
    /// 只影响**前端铸造节奏**：库存低于它才补。「够下一条请求立刻有得用」即可，
    /// 铸多了纯属烧阿里云风控配额（令牌寿命只有两分钟，见 `zcode_captcha::TOKEN_TTL_MS`）。
    #[serde(default = "default_zcode_captcha_pool_target")]
    pub zcode_captcha_pool_target: u8,
    /// 令牌池轮询间隔毫秒（对齐 Agent2API `zcodeCaptchaPoolPollMs`，1000~30000，默认 2500）。
    #[serde(default = "default_zcode_captcha_pool_poll_ms")]
    pub zcode_captcha_pool_poll_ms: u32,
    /// 单轮铸造上限（对齐 Agent2API `zcodeCaptchaPoolMaxPerRound`，1~5，默认 1）。
    ///
    /// 1 = 单实例单次铸造，避开并发冲突与 DOM 重建竞态（SDK 同一个实例连铸两轮会互踩）。
    #[serde(default = "default_zcode_captcha_pool_max_per_round")]
    pub zcode_captcha_pool_max_per_round: u8,
    /// 缺省模型（对齐 Agent2API `defaultModel`，默认空 = 不回落）。
    ///
    /// 仅当请求体**完全没带 `model`** 时用它：把「客户端没指定模型」从 400
    /// 变成走一个运维选定的低成本/默认模型。显式传了 model（哪怕空串）一律
    /// 以请求为准，不做静默改写 —— 计费与模型映射必须能解析这个名字，否则
    /// 回落本身会失败（报「模型未定价」），这比静默换模型更好排障。
    #[serde(default)]
    pub default_model: String,
    /// 第三方模型回答完自动折叠过程（对齐 Agent2API `thirdPartyReasoningCollapse`，默认关）。
    ///
    /// Codex 桌面端只在最后一条助手消息带 `phase: "final_answer"` 时才把这一轮的
    /// 过程折叠起来；网关把 Chat 转成 Responses 时默认不带该字段，于是非原生
    /// （第三方模型）答复在 Codex 里会摊开成长条。开启后：正常结束且没有工具
    /// 调用的非空回答补 `final_answer`，工具调用前的说明补 `commentary`；
    /// 错误、截断与缺结束证据时不补。只对识别为 Codex 的客户端生效。
    #[serde(default)]
    pub third_party_reasoning_collapse: bool,
}

/// 令牌池库存目标默认值（够下一条请求立刻有得用）。
fn default_zcode_captcha_pool_target() -> u8 {
    3
}

/// 令牌池轮询间隔默认值（毫秒）。
fn default_zcode_captcha_pool_poll_ms() -> u32 {
    2_500
}

/// 单轮铸造上限默认值。
fn default_zcode_captcha_pool_max_per_round() -> u8 {
    1
}

/// Cline 伪装头覆盖表（键 → 值；只存用户改过/新增的键）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClineHeadersConfig {
    /// 用户改过的头（原样持久化；空串 = 不发这个头）。
    #[serde(default)]
    pub overrides: std::collections::HashMap<String, String>,
}

/// 续写最多额外轮数的默认值（对齐上游 autoContinueMaxRounds）。
fn default_auto_continue_max_rounds() -> u8 {
    3
}

/// 指纹脱敏默认开启（关闭意味着客户端模板原样出站，可能被上游误拦）。
fn default_sanitize_fingerprints() -> bool {
    true
}

/// 排队退避次数上限的默认值（对齐上游 queueMaxWaits）。
fn default_queue_max_waits() -> u8 {
    2
}

fn default_billing_flat_quota() -> i64 {
    // 配额单位是「额度」：每次固定扣 200 额度（1 元 = 200 额度）。
    200
}

fn default_api_timeout() -> u64 {
    300
}

fn default_connect_timeout() -> u64 {
    10
}

fn default_headers_timeout() -> u64 {
    60
}

fn default_stream_idle_secs() -> u64 {
    30
}

fn default_body_timeout_secs() -> u64 {
    300
}

/// 缺省 true 的开关（Hub 兜底开关等）：缺省必须保持存量行为。
fn default_true() -> bool {
    true
}

fn default_retry_self_count() -> u32 {
    1
}

fn default_retry_switch_count() -> u32 {
    DEFAULT_RETRY_SWITCH_COUNT
}

fn default_retry_on_status() -> Vec<u16> {
    vec![402]
}

fn default_max_retries() -> u32 {
    2
}

/// 请求体大小上限默认 25MB（对齐 audio multipart 原有阈值）。
pub(super) fn default_max_request_body_mb() -> usize {
    25
}

fn default_models_dev_enabled() -> bool {
    true
}

impl Default for UsageConfig {
    fn default() -> Self {
        Self {
            daily_limit: default_daily_limit(),
            monthly_limit: default_monthly_limit(),
            register_quota: default_register_quota(),
            register_enabled: default_register_enabled(),
            quota_for_inviter: 0,
            quota_for_invitee: 0,
            email_whitelist_enable: false,
            email_whitelist_suffix: Vec::new(),
            checkin: Default::default(),
            threshold: 0.0,
            api_timeout_secs: default_api_timeout(),
            connect_timeout_secs: default_connect_timeout(),
            headers_timeout_secs: default_headers_timeout(),
            stream_idle_secs: default_stream_idle_secs(),
            body_timeout_secs: default_body_timeout_secs(),
            hub_fallback_enabled: default_true(),
            gemini_first_event_timeout_secs: 0,
            max_retries: default_max_retries(),
            retry_self_count: default_retry_self_count(),
            retry_switch_count: default_retry_switch_count(),
            retry_interval_ms: 0,
            retry_on_status: default_retry_on_status(),
            max_request_body_mb: default_max_request_body_mb(),
            log_body: false,
            route_replay: false,
            assistant_tools: false,
            debug_traffic: false,
            strip_newline_keepalive: false,
            models_dev_enabled: default_models_dev_enabled(),
            allow_internal_upstream: false,
            queue_max_waits: default_queue_max_waits(),
            queue_wait_seconds: 0,
            auto_continue: false,
            auto_continue_max_rounds: default_auto_continue_max_rounds(),
            sanitize_fingerprints: default_sanitize_fingerprints(),
            cline_headers: Default::default(),
            zcode_captcha_pool_target: default_zcode_captcha_pool_target(),
            zcode_captcha_pool_poll_ms: default_zcode_captcha_pool_poll_ms(),
            zcode_captcha_pool_max_per_round: default_zcode_captcha_pool_max_per_round(),
            default_model: String::new(),
            third_party_reasoning_collapse: false,
            billing_flat_quota: default_billing_flat_quota(),
        }
    }
}
