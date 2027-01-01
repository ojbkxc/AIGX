use std::sync::Arc;
use std::time::Duration;

use crate::api;
use crate::api::auth::ApiKeyStore;
use crate::api::openai::AppState;
use crate::bridge::cf::CloudflareBridge;
use crate::channel;
use crate::channel::ChannelStore;
use crate::config;
use crate::config::ConfigManager;
use crate::cron;
#[cfg(feature = "sea-orm")]
use crate::db;
use crate::health::{HealthTracker, LivezState};
use crate::hub::Hub;
use crate::ip::IpFilterStore;
use crate::log::LogStore;
use crate::model;
use crate::model::ModelMapper;
use crate::notify;
use crate::notify::NotifyService;
use crate::payment;
use crate::payment::order_store::OrderStore;
use crate::payment::stripe::StripeClient;
use crate::payment::EpayClient;
use crate::plan;
use crate::pricing::exchange_rate::ExchangeRateService;
use crate::pricing::price_sync::PriceSyncService;
use crate::pricing::PricingStore;
use crate::proxy::CfApiClient;
use crate::ratelimit::RateLimiter;
use crate::redemption::RedemptionStore;
use crate::server_planes;
use crate::storage::FileStore;
use crate::ticket::TicketStore;
use crate::usage::UsageTracker;
use crate::user::UserStore;
use crate::user_group::UserGroupStore;

use super::metrics_task::{refresh_metrics_snapshot, shutdown_signal, spawn_metrics_refresh_task};
use super::middleware::legacy_kv_sweep;
use super::router::build_router;
use super::session::{ensure_default_admin, ensure_session_secret};

#[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
#[path = "bridge_gateway_tests.rs"]
mod bridge_gateway_tests;

pub(crate) async fn run() -> anyhow::Result<()> {
    // 记录进程启动时刻（/api/system-info 的 uptime 读数；须在配置加载前登记）
    crate::api::admin::system_info::record_start();

    // 加载配置
    let config_manager = Arc::new(ConfigManager::new(None).await);
    // 启动时确保 session_secret 非空并持久化，避免登录后 token 无法鉴权
    ensure_session_secret(&config_manager).await;
    let config = config_manager.get().await;
    // XFF/X-Real-IP 信任快照：默认不信任（客户端可伪造），
    // 部署在可信反代后时在 config.toml 设 trust_proxy_headers = true
    crate::config::set_trust_proxy_headers(config.trust_proxy_headers);
    // 请求日志开关快照（数据面同步路径读取，见 config::log_body_enabled）
    crate::config::set_log_body(config.usage.log_body);
    // 兑换倍率全局快照（1 元 = ? 额度；计费/充值/展示同口径，默认 200）
    crate::pricing::set_quota_per_yuan(config.epay.quota_per_yuan());
    // 路由回放快照开关快照（resolve/选号路径读取，见 config::route_replay_enabled）
    crate::config::set_route_replay(config.usage.route_replay);
    // Hub 兜底总开关快照（数据面选路每请求同步读取；见 config::hub_fallback_enabled）
    crate::config::set_hub_fallback_enabled(config.usage.hub_fallback_enabled);
    // 聊天助手工具回路开关快照（见 config::assistant_tools_enabled）
    crate::config::set_assistant_tools(config.usage.assistant_tools);
    // 调试模式（上游原始报文）开关快照（桥接层同步读取，见 config::debug_traffic_enabled）
    crate::config::set_debug_traffic(config.usage.debug_traffic);
    // 换行保活帧过滤开关快照（桥接层同步读取，见 config::strip_newline_keepalive）
    crate::config::set_strip_newline_keepalive(config.usage.strip_newline_keepalive);
    // models.dev 元数据补齐开关快照（模型元信息查询与刷新协程同步读取）
    crate::config::set_models_dev_enabled(config.usage.models_dev_enabled);
    // 排队等待设置快照（Qoder 桥每个请求同步读取，见 config::queue_settings）
    crate::config::set_queue_settings(
        config.usage.queue_max_waits as u64,
        config.usage.queue_wait_seconds as u64,
    );
    // 截断自动续写设置快照（数据面每个请求同步读取，见 config::auto_continue_enabled）
    crate::config::set_auto_continue_settings(
        config.usage.auto_continue,
        config.usage.auto_continue_max_rounds as u64,
    );
    // 按次计费固定额度快照（数据面同步路径读取，见 config::billing_flat_quota）
    crate::config::set_billing_flat_quota(config.usage.billing_flat_quota);
    // 会话图片压缩与图片兼容设置快照（数据面每请求读快照；压缩默认开、
    // 视觉兼容默认关，未配置段时快照回落内置默认值）
    crate::image_compat::set_settings(config.image_compat.clone());
    // 统一错误处理策略快照（数据面 failover / 重试判定读取）
    crate::error_policy::install_snapshot(std::sync::Arc::new(
        crate::error_policy::build_snapshot(&config),
    ));
    // 路由并发请求策略快照（GET/PUT /api/routing/parallel；数据面执行尚未接入）
    crate::parallel_policy::install_snapshot(std::sync::Arc::new(
        crate::parallel_policy::build_snapshot(&config),
    ));
    // 运行容量设置快照（数据面准入中间件读取）
    crate::runtime_capacity::install_settings(config.runtime_capacity.clone());
    // 网页工具调用模拟开关快照（缺省开启）
    crate::config::set_web_tool_emulation(config.web_tools.emulation);

    // 初始化存储（默认 SQLite 后端；--no-default-features 构建降级为 JSON 文件）
    let data_dir = crate::config::expand_path(&config.server.data_dir);
    tokio::fs::create_dir_all(&data_dir).await?;
    // 凭证加密的密钥文件落在数据目录下（account.key，与库同目录、0600 权限）。
    // 必须在任何账号读写之前设定 —— 密钥路径错了会导致解不开存量凭证。
    crate::crypto::secret::set_data_dir(&data_dir);
    #[cfg(feature = "sqlite-kv")]
    let store = {
        // PostgreSQL 后端：database.url 非空且启用了 postgres feature 时走 PG，
        // 否则用默认 SQLite 文件后端。二者同为 FileStore 类型，业务层无感知。
        // 打开 PG 时顺带做一次 SQLite→PG 历史数据迁移（幂等）：老版本 SQLite
        // 库在 data_dir 或 data_dir/data 下，两个路径都探测。
        #[cfg(feature = "postgres")]
        let s = if config.database.is_enabled() {
            // 旧布局优先（老版本直接 data_dir/aigx.db），避免被新布局空库干扰
            let sqlite_dirs = vec![data_dir.clone(), data_dir.join("data")];
            match FileStore::open_postgres(
                &config.database.url,
                config.database.max_connections,
                &sqlite_dirs,
            ) {
                Ok(pg) => {
                    tracing::info!(
                        "PostgreSQL KV store enabled: {}",
                        crate::config::redact_url_credentials(&config.database.url)
                    );
                    pg
                }
                Err(e) => {
                    tracing::error!(
                        "Failed to open PostgreSQL KV store ({}), falling back to SQLite: {}",
                        crate::config::redact_url_credentials(&config.database.url),
                        e
                    );
                    FileStore::open(data_dir.join("data"))?
                }
            }
        } else {
            FileStore::open(data_dir.join("data"))?
        };
        #[cfg(not(feature = "postgres"))]
        let s = FileStore::open(data_dir.join("data"))?;
        Arc::new(s)
    };
    #[cfg(not(feature = "sqlite-kv"))]
    let store = Arc::new(FileStore::new(data_dir.join("data")));
    #[cfg(feature = "sqlite-kv")]
    let plugin_account_registry_local = store.supports_plugin_metadata()
        && !matches!(
            std::env::var("AIGX_PLUGIN_ACCOUNT_REGISTRY")
                .ok()
                .as_deref(),
            Some("disabled")
        );
    #[cfg(not(feature = "sqlite-kv"))]
    let plugin_account_registry_local = false;

    // 上游插件签到：PostgreSQL 配置存在时安装共享时段契约，供手动/定时
    // 派发前的第二道共享准入使用；失败只告警，管理员接口仍返回真实不可用，
    // 不会伪造签到成功。
    #[cfg(feature = "postgres")]
    if config.database.is_enabled() {
        let url = config.database.url.trim();
        let lower = url.to_ascii_lowercase();
        if lower.starts_with("postgres://") || lower.starts_with("postgresql://") {
            match crate::plugin_package::checkin::install_postgres_slots(
                url,
                config.database.max_connections,
            )
            .await
            {
                Ok(()) => tracing::info!("plugin check-in PostgreSQL slot authority initialized"),
                Err(error) => {
                    tracing::error!(
                        "plugin check-in PostgreSQL slot authority unavailable: {error}"
                    )
                }
            }
        }
    }

    // 调试报文持久化：注入 FileStore + 从上次运行恢复最近报文
    crate::debug_traffic::set_store(store.clone());
    crate::debug_traffic::load_persisted();

    // API Key 用量台账：注入统一存储句柄（默认构建建 `api_key_usage_events`
    // 专用表并吃 `(key_id, ts)` 索引；PG/JSON 后端降级为 KV 台账）。
    crate::key_usage::install(Some(store.clone()));

    // 初始化模型映射
    let model_mapper = Arc::new(ModelMapper::new(store.clone()));
    if let Err(e) = model_mapper.load() {
        tracing::error!("Failed to load model mapper: {e}");
    }

    // 初始化模型元信息注册表（P1：owned_by/上下文长度/能力 + 管理员覆盖）
    let model_metadata = Arc::new(model::metadata::ModelMetadataRegistry::new(store.clone()));
    if let Err(e) = model_metadata.load() {
        tracing::error!("Failed to load model metadata registry: {e}");
    }

    // models.dev 元数据目录：KV 缓存优先、内嵌快照保底（补值层，见 model::models_dev）
    {
        let (source, count) = model::models_dev::init(&store);
        tracing::info!("models.dev metadata catalog loaded: {count} entries from {source}");
    }

    // 模型能力三态覆盖存储：单例注入（未注入时管理面写入返回 500，数据面
    // `/v1/models` 静默按「无覆盖」降级）。
    crate::model::capability_overrides::install(store.clone());

    // 初始化统一模型管理的启停规则（provider × model）
    let model_rules = Arc::new(model::manage::ModelRules::new(store.clone()));
    if let Err(e) = model_rules.load() {
        tracing::error!("Failed to load model rules: {e}");
    }

    // 初始化用量追踪
    let usage_tracker = Arc::new(UsageTracker::new(store.clone()));

    // 初始化 API 密钥存储（数据目录与库同目录：enc1: 信封密钥文件落在这里）
    let mut api_key_store = ApiKeyStore::new(store.clone(), data_dir.clone());
    if let Err(e) = api_key_store.load() {
        tracing::error!("Failed to load API key store: {e}");
    }

    // 初始化用户系统
    let user_store = Arc::new(UserStore::new(store.clone()));

    // 确保默认管理员账户存在
    ensure_default_admin(&user_store);

    // 注入用户存储到 API Key 存储（余额预检：零余额用户拒绝请求）
    api_key_store.with_user_store(user_store.clone());
    let api_key_store = Arc::new(api_key_store);

    // 发布初始 Key 权威代（撤销闸；之后运营改 Key 时经 /api/model-key-source/refresh 刷新）。
    crate::model_key_source::publish_keys(
        api_key_store
            .list()
            .into_iter()
            .map(|key| crate::model_key_source::KeyDefinition {
                id: key.id,
                name: key.name,
                key: key.key,
                enabled: key.is_active && key.status == "active",
                allowed_providers: key.allowed_providers.unwrap_or_default(),
            })
            .collect(),
        true,
    );

    // 初始化订单存储
    let order_store = Arc::new(OrderStore::new(store.clone()));

    // 初始化订阅订单存储（用户购订阅的旁路账本）
    let subscription_order_store = Arc::new(
        payment::subscription_order::SubscriptionOrderStore::new(store.clone()),
    );

    // 初始化签到存储（对齐 new-api 签到送配额）
    let checkin_store = Arc::new(crate::user::checkin::CheckinStore::new(store.clone()));

    // 同步报表时区偏移到进程级快照（报表日口径单一来源，见 config::report_tz_offset）
    crate::config::set_report_tz_offset(config.report.timezone_offset);

    // 初始化易支付客户端（运行时按配置即时构造，无需常驻）
    let epay_client = Arc::new(EpayClient::new(config.epay.clone()));
    let stripe_client = Arc::new(StripeClient::new(config.stripe.clone()));

    // 初始化 CF API 客户端（AI Binding 桥接方式；出口为配置的兜底 Worker）
    let mut cf_api_client = CfApiClient::new(model_mapper.clone())
        .with_allow_internal_upstream(config.usage.allow_internal_upstream);
    // 配置兜底 cf-ai-gw Worker 地址与凭证（无账号时使用）。
    // 凭证来自 `cf_binding_key`（env `AIGX_CF_BINDING_KEY`）：空 key 的匿名
    // 兜底曾把 Hub 401 掩盖成客户端 invalid_api_key，故默认不再匿名调用；
    // 本地无需鉴权的 Worker 需显式 `cf_binding_allow_anonymous = true`。
    cf_api_client.with_fallback(config.cf_binding_url.clone(), config.cf_binding_key.clone());
    cf_api_client = cf_api_client.with_fallback_anonymous(config.cf_binding_allow_anonymous);
    let api_client = Arc::new(cf_api_client);

    // 初始化 Hub 并注册 Cloudflare Bridge
    let hub = Arc::new(Hub::new());
    let cf_bridge = Arc::new(CloudflareBridge::new(
        api_client.clone(),
        model_mapper.clone(),
    ));
    hub.register_specialized("cloudflare", cf_bridge);

    // 初始化健康检查
    let health_tracker = Arc::new(HealthTracker::new());
    let livez_state = Arc::new(LivezState::new());

    // 初始化通用渠道存储（混用 CF + 第三方 OpenAI 兼容上游）
    let channel_store = Arc::new(ChannelStore::new(store.clone()));

    // 路由策略（对照 Agent2API「设置 → 路由」）：策略/粘性/断路器/调度权重
    // 可配可热更；数据面 resolve_bridges 每请求读快照分派
    let routing_policy =
        Arc::new(crate::channel::routing_policy::RoutingPolicyStore::with_store(store.clone()));
    // 启动时把持久化的路由策略热应用到各组件（免重启生效）：
    // 断路器（开关+三参）、亲和 TTL、调度权重
    {
        let p = routing_policy.snapshot();
        channel_store
            .circuit_breaker()
            .set_enabled(p.breaker.enabled);
        if p.breaker.enabled {
            channel_store.circuit_breaker().update_params(
                p.breaker.threshold,
                p.breaker.cooldown_secs,
                p.breaker.success_threshold,
            );
        }
        if let Some((sticky_secs, hard_secs)) = p.sticky.ttls() {
            channel_store.affinity_cache().update_ttls(
                Duration::from_secs(sticky_secs),
                Duration::from_secs(hard_secs),
            );
        }
        channel_store.set_scheduler_config(p.scheduler_weights.clone());
    }

    // 系统提示词注入（对照 Agent2API「设置 → 网关 → 系统提示词」）：
    // passthrough/custom/append 三模式，保存即生效
    let gateway_prompt = Arc::new(crate::prompt::GatewayPromptStore::with_store(store.clone()));
    crate::prompt::install_snapshot(gateway_prompt.snapshot());
    // 破甲控制台：配置热更新；启动时刻只用于页面展示运行时长
    let purge = Arc::new(crate::purge::PurgeStore::with_store(store.clone()));
    crate::purge::init_started_at();
    // 护栏（输入/输出黑名单 + 200 假答复门控）：进程级存储，默认全关；
    // 启动时从盘恢复，管理面保存即热生效
    crate::guardrail::install(store.clone());

    // 额外脱敏请求头名单（对照 Agent2API「设置 → 网关 → 指纹脱敏」）：
    // 启动时从盘恢复进程级快照；保存设置时热更新
    if let Ok(Some(list)) = store.get::<Vec<String>>("sanitize_header_blacklist") {
        crate::config::set_extra_sensitive_headers(list);
    }

    // 用户脱敏词表（SPEC-1.0.49 §8）：与上面同一模式 —— 词表落 KV，进程内快照
    // （`sanitize::USER_RULES`）不在这里回填的话，重启后 `GET /api/sanitize` 会
    // 报「未配置」（它读快照）而 KV 里其实还留着旧词表，脱敏也静默回落内置规则
    // —— 管理端看着已保存、实际不生效，属假成功。缺省 / `null` = 沿用内置，不动。
    match store.get::<Option<Vec<crate::sanitize::SanitizeRule>>>(
        crate::api::admin::settings::SANITIZE_RULES_KEY,
    ) {
        Ok(Some(rules)) => {
            if let Err(e) = crate::sanitize::set_rules(rules) {
                tracing::warn!("恢复脱敏词表失败，沿用内置规则：{e}");
            }
        }
        Ok(None) => {}
        Err(e) => tracing::warn!("读取脱敏词表失败，沿用内置规则：{e}"),
    }

    // 脱敏 provider 作用域（SPEC-1.0.49 §8）：同款启动恢复；缺省 / 空数组 = 全部。
    match store.get::<Vec<String>>(crate::api::admin::settings::SANITIZE_PROVIDERS_KEY) {
        Ok(Some(list)) => crate::sanitize::set_providers(list),
        Ok(None) => {}
        Err(e) => tracing::warn!("读取脱敏 provider 作用域失败，按「全部」处理：{e}"),
    }

    // 渠道级重试次数（「请求重试」设置；保存设置时也会实时更新）
    crate::config::set_max_retries(config.usage.max_retries);
    crate::config::set_body_timeout_secs(config.usage.body_timeout_secs);
    // 出站指纹脱敏开关（请求体侧；保存设置时实时更新）
    crate::config::set_sanitize_fingerprints(config.usage.sanitize_fingerprints);
    // 第三方模型回答完自动折叠过程（Responses phase 标记；保存设置时热更新）
    crate::config::set_third_party_reasoning_collapse(config.usage.third_party_reasoning_collapse);
    // 缺省模型回落（请求未带 model 时的默认值；保存设置时热更新）
    crate::config::set_default_model(&config.usage.default_model);
    // Cline 伪装头覆盖表（对齐 Agent2API「设置 → 网关 → Cline 伪装头」）：
    // 启动时从配置恢复进程级快照；保存设置时热更新
    crate::config::set_cline_header_overrides(
        config
            .usage
            .cline_headers
            .overrides
            .clone()
            .into_iter()
            .collect(),
    );
    // 直接换号/换渠道状态码名单（选路时同步判定，保存设置时实时更新）
    crate::config::set_retry_on_status_codes(config.usage.retry_on_status.clone());
    // 初始化模型定价目录
    let pricing_store = Arc::new(PricingStore::new(store.clone()));

    // 初始化全局 IP 过滤（白名单/黑名单，批次3）
    let ip_filter = Arc::new(IpFilterStore::new(store.clone()));
    if let Err(e) = ip_filter.load() {
        tracing::error!("Failed to load IP filter: {e}");
    }
    // IP 黑名单与防爆破（封禁条目 + 递增记录持久化，重启恢复）
    let ip_ban_store = Arc::new(crate::ip::ban::IpBanStore::new(store.clone()));
    if let Err(e) = ip_ban_store.load() {
        tracing::error!("Failed to load IP ban store: {e}");
    }

    // 初始化价格同步服务（多源定价同步，批次3；tokio Mutex 跨 await 持锁）
    let price_sync = Arc::new(tokio::sync::Mutex::new(PriceSyncService::new(
        pricing_store.clone(),
    )));

    // 初始化汇率服务（多币种转换，批次4）
    let exchange_rate = Arc::new(ExchangeRateService::with_store(store.clone()));
    // 计费口径：USD→CNY 快照（未配置 = 1.0，保持历史行为）
    exchange_rate.sync_billing_rate();

    // 初始化用户分组存储
    let user_group_store = Arc::new(UserGroupStore::new(store.clone()));

    // 初始化日志与审计存储（功能 1）
    let log_store = Arc::new(LogStore::new(store.clone()));
    // 客户端识别规则（KV 持久化 + 进程级快照；数据面逐请求只读快照）
    crate::api::client_id::install(store.clone());
    // 特殊路由（压缩/标题）：启动时装载配置快照；数据面 chat 入口逐请求只读
    crate::route_special::install(store.clone());
    // 供应商模型目录的落盘底座：读取面按需从 KV 复活老库里的申报数据。
    crate::model::catalog::install(store.clone());
    // 定时任务排期存储（含 wasm 任务循环与云同步的 claim/finish）：不装时
    // 那些循环整轮「存储不可用」跳过。此前靠 `scheduled_tasks::spawn` 内部
    // 装填，顺序依赖只写在注释里。
    crate::scheduled_tasks::task_state::install(store.clone());
    // 在途请求登记表（进程内）：配合日志页「查看并终止正在进行的请求」
    let inflight = Arc::new(crate::log::inflight::InflightRegistry::new());

    // 初始化兑换码存储（功能 2）
    let redemption_store = Arc::new(RedemptionStore::new(store.clone()));

    // 初始化套餐模板存储（按量套餐：模板 → 发 key 交付）
    let plan_store = Arc::new(plan::PlanStore::new(store.clone()));

    // 初始化订阅存储（时长订阅：余额购买 → 独立配额池 + 分组升降级，#85）
    let subscription_store = Arc::new(plan::subscription::SubscriptionStore::new(store.clone()));

    // 初始化工单存储（用户提交问题 / 管理员回复）
    let ticket_store = Arc::new(TicketStore::new(store.clone()));
    let chat_sessions = crate::chat_session::ChatSessionStore::new(store.clone());
    let dreamland_store = crate::dreamland::DreamlandStore::new(store.clone());

    // 初始化限流器（功能 3，带持久化配置）
    let rate_limiter = Arc::new(RateLimiter::with_store(store.clone()));

    // 初始化通知服务（Telegram + SMTP + Slack + Webhook）
    // 启动时先从 FileStore 恢复管理界面保存过的配置（无记录则用 config.toml 值）
    let notify_service = Arc::new(NotifyService::new(config.notify.clone()));
    notify_service.restore_config(&store).await;
    // 任务插件 `ctx.notify` 的真实投递：交给通知中心里已就绪的渠道
    // （Telegram / Slack / Webhook / Bark）；没有就绪渠道时如实返回 sent=false。
    {
        let service = notify_service.clone();
        let delivery: crate::plugin_runtime::TaskNotifyDelivery = Arc::new(
            move |title: String,
                  body: String|
                  -> std::pin::Pin<
                Box<
                    dyn std::future::Future<
                            Output = Result<serde_json::Value, crate::plugin_runtime::HostFailure>,
                        > + Send,
                >,
            > {
                let service = service.clone();
                Box::pin(async move {
                    let channels = service.deliver_task_notification(&title, &body).await;
                    if channels.is_empty() {
                        Ok(serde_json::json!({
                            "sent": false,
                            "reason": "no_notify_channel_ready",
                        }))
                    } else {
                        Ok(serde_json::json!({ "sent": true, "channels": channels }))
                    }
                })
            },
        );
        let _ = crate::plugin_runtime::install_task_notify_delivery(delivery);
    }

    // 初始化告警规则评估器（持久化：FileStore 加载规则集与历史）
    let alert_evaluator = notify::alert_patrol::shared_evaluator_persistent(&store);

    // 共享 HTTP 客户端（性能热点 H5/H6）。
    // 全应用复用同一个 reqwest::Client，避免每次请求新建客户端（连接池/TLS 握手开销）。
    // 超时 300s 覆盖大多数上游推理时长；连接池由 reqwest 内部管理。
    // **不设 read_timeout**：reqwest 的 read_timeout 是单一计时器，从请求发出
    // 就开始计时——它会把「等响应头」也压到 stream_idle（默认 30s），令
    // headers_timeout（默认 60s）永远无法生效，大请求首字节慢于 30s 即被掐断
    // （线上 Gemini 流式 502 即此形态）。响应头等待与流空闲分别由
    // `bridge::send_stream_request` / `bridge::idle_timeout_stream` 显式约束；
    // 非流式请求由请求级总超时兜底。
    // 强制 HTTP/1.1（参照 rust-tunnel upstream 客户端策略）：部分上游网关对
    // h2 连接有激进空闲超时，连接被静默关闭后复用会批量失败；HTTP/1.1 无此风险。
    let http_client = Arc::new(
        reqwest::Client::builder()
            .http1_only()
            .timeout(Duration::from_secs(config.usage.api_timeout_secs.max(1)))
            .connect_timeout(Duration::from_secs(
                config.usage.connect_timeout_secs.max(1),
            ))
            // 连接池/TCP 调优：空闲连接 30s 回收，单 host 保留至多 16 条复用连接；
            // TCP keepalive 60s 探活挂连接，nodelay 关闭 Nagle 合并降低小包时延。
            .tcp_keepalive(Duration::from_secs(60))
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(30))
            .tcp_nodelay(true)
            .build()
            .expect("failed to build shared reqwest::Client"),
    );
    // SSE 首事件守卫上限随「响应头等待」配置生效（保存设置时也会实时更新）
    crate::bridge::set_sse_first_event_deadline(Duration::from_secs(
        config.usage.headers_timeout_secs.max(1),
    ));
    // 流式响应体空闲上限随「流空闲超时」配置生效（保存设置时也会实时更新）
    crate::bridge::set_stream_idle_deadline(Duration::from_secs(
        config.usage.stream_idle_secs.max(1),
    ));
    // Gemini/Vertex 首事件/响应头窗口（0 = 继承全局；保存设置时也会实时更新）
    crate::bridge::set_gemini_first_event_deadline(Duration::from_secs(
        config.usage.gemini_first_event_timeout_secs,
    ));

    // 初始化公开注册速率限制器（per-IP，60s 窗口，最多 10000 个 IP 条目）
    // 使用基于 dashmap 的 AsyncCache 替代 moka（离线环境 moka 不可得，行为等效）
    let register_limiter = Arc::new(
        crate::cache::AsyncCache::<String, u32>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(60))
            .build(),
    );

    // 初始化登录限流器（per-IP，60s 窗口，最多 10000 个 IP 条目）
    let login_limiter = Arc::new(
        crate::cache::AsyncCache::<String, u32>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(60))
            .build(),
    );

    // 登录失败锁定状态：<ip> → 连续失败次数。
    //
    // TTL = 锁定时长（配置 `security.lock_minutes`，默认 5 分钟）；三个门槛里
    // 只有它建缓存时固定，改后需重启服务生效 —— 与网关监听地址/端口同口径，
    // 页面会给出同样的提示。其余两项（阈值 / 每分钟上限）走原子快照，保存即生效。
    let security = config_manager.get().await.security.normalized();
    let login_failures = Arc::new(
        crate::cache::AsyncCache::<String, u32>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(security.lock_minutes * 60))
            .build(),
    );

    // 安全策略的进程级快照（登录 handler 同步读取，保存即生效）
    crate::config::set_security_policy(
        security.lockout_enabled,
        security.fail_threshold,
        security.rate_limit_per_minute,
    );
    // 机器人校验开关快照（登录 / 注册 handler 同步读取）
    config::set_security_captcha(security.captcha_enabled);
    // 机器人校验提供方快照（altcha | turnstile + Turnstile site key）
    config::set_security_captcha_provider(&security.captcha_provider, &security.turnstile_site_key);

    // 邮箱验证码登录：<email> → 6 位验证码（TTL=5 分钟）
    let login_code_cache = Arc::new(
        crate::cache::AsyncCache::<String, String>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(300))
            .build(),
    );

    // 2FA/TOTP 待验证缓存：<tmp_token> → email（TTL=5 分钟）
    // 密码验证成功且用户开启 TOTP 时，先生成 tmp_token 挂起，
    // 客户端二次提交 TOTP 码后才签发 session。
    let totp_pending_cache = Arc::new(
        crate::cache::AsyncCache::<String, String>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(300))
            .build(),
    );

    // 2FA/TOTP 启用暂存缓存：<user_id> → base32 secret（TTL=5 分钟）
    // setup 生成的新 secret 先暂存，enable 验证一次后落库；
    // 未在窗口内启用则作废，不产生残留。
    let totp_setup_cache = Arc::new(
        crate::cache::AsyncCache::<String, String>::builder()
            .max_capacity(10_000)
            .time_to_live(Duration::from_secs(300))
            .build(),
    );

    // 会话注册表（P1：会话撤销）——无状态 HMAC token 的服务端撤销层
    let session_registry = Arc::new(api::auth::SessionRegistry::new());

    // 初始化 SeaORM 数据库连接（可选后端）
    //
    // 渐进式迁移策略：
    // - config.database.url 为空 → 使用默认 FileStore，db_conn = None
    // - config.database.url 有值 → 启用 SeaORM，db_conn = Some(conn)
    //
    // 仅当启用 sea-orm feature 时编译此段；否则 db_conn 字段不存在。
    #[cfg(feature = "sea-orm")]
    let db_conn: Option<sea_orm::DatabaseConnection> = {
        if config.database.is_enabled() {
            match db::DatabaseManager::connect(&config.database.url).await {
                Ok(manager) => {
                    tracing::info!(
                        "SeaORM backend enabled: {} (backend={})",
                        crate::config::redact_url_credentials(&config.database.url),
                        manager.backend().as_str()
                    );
                    Some(manager.connection().clone())
                }
                Err(e) => {
                    tracing::error!(
                        "Failed to connect SeaORM backend ({}), falling back to FileStore: {}",
                        crate::config::redact_url_credentials(&config.database.url),
                        e
                    );
                    None
                }
            }
        } else {
            tracing::info!("Database URL not configured, using default FileStore backend");
            None
        }
    };

    // 注册 OpenAI 适配器族 bridge（预留）
    // hub.register_family(Adapter::Openai, cf_openai_bridge);

    // 构建应用状态

    let response_cache = crate::cache::AsyncCache::<String, serde_json::Value>::builder()
        .max_capacity(1000)
        .time_to_live(std::time::Duration::from_secs(300))
        .build();
    let response_cache = std::sync::Arc::new(response_cache);

    let oauth_state_cache = std::sync::Arc::new(
        crate::cache::AsyncCache::<String, crate::oauth::OAuthLoginState>::builder()
            .max_capacity(10_000)
            .time_to_live(std::time::Duration::from_secs(600))
            .build(),
    );

    // OAuth 绑定 state → 目标 email（个人中心发起绑定；TTL 10 分钟）
    let oauth_bind_state = std::sync::Arc::new(
        crate::cache::AsyncCache::<String, String>::builder()
            .max_capacity(10_000)
            .time_to_live(std::time::Duration::from_secs(600))
            .build(),
    );
    // OAuth 登录一次性票据 ticket → 会话 token（token 不进 URL，SPA 用 ticket 换回；TTL 2 分钟）
    let oauth_ticket = std::sync::Arc::new(
        crate::cache::AsyncCache::<String, String>::builder()
            .max_capacity(10_000)
            .time_to_live(std::time::Duration::from_secs(120))
            .build(),
    );

    // 服务器自动更新管理器（Release 检测 / 原地替换 / exec 自重启）
    let update = crate::update::UpdateManager::new(store.clone(), data_dir.clone());

    // 网络代理池（网络代理页）：代理条目的解析与连通性测试共用一个出口缓存。
    crate::proxy_pool::install(store.clone());
    // 全进程共享的出口 Client 缓存（代理条目编辑后按 URL 精确踢掉旧 Client）。
    let egress = Arc::new(crate::egress::EgressCache::with_timeouts(
        Duration::from_secs(config.usage.api_timeout_secs.max(1)),
        Duration::from_secs(config.usage.connect_timeout_secs.max(1)),
        Duration::from_secs(config.usage.stream_idle_secs.max(1)),
    ));
    crate::proxy_pool::install_egress(egress.clone());

    // 已批准插件制品与启动运行器装配：SQLite/PostgreSQL 插件元数据后端均启用；
    // 单插件失败只告警，不阻塞网关启动，且不会伪造可用运行器。
    #[cfg(feature = "sqlite-kv")]
    if store.supports_plugin_metadata() {
        let startup =
            crate::plugin_package::runner_install::install_enabled_installs(&store, &data_dir);
        if let Err(error) = startup {
            tracing::warn!("plugin runner startup sync failed: {error}");
        }
    }

    let state = AppState {
        data_dir: data_dir.clone(),
        api_client,
        model_mapper,
        model_metadata,
        model_rules,
        usage_tracker,
        api_key_store,
        config_manager: config_manager.clone(),
        hub,
        user_store,
        order_store,
        subscription_order_store,
        checkin_store,
        epay_client,
        stripe_client,
        health_tracker: health_tracker.clone(),
        livez_state: livez_state.clone(),
        channel_store,
        routing_policy,
        gateway_prompt,
        purge,
        egress,
        pricing_store,
        user_group_store,
        log_store,
        inflight,
        redemption_store,
        plan_store,
        subscription_store,
        ticket_store,
        chat_sessions,
        dreamland_store,
        rate_limiter,
        notify_service,
        alert_evaluator,
        alert_store: store.clone(),
        plugin_account_registry_local,
        #[cfg(feature = "sqlite-kv")]
        plugin_transport: {
            let transport: std::sync::Arc<dyn crate::bridge::plugin::PluginTransport> =
                match std::env::var("AIGX_PLUGIN_ROUTE_UPSTREAM") {
                    Ok(url) if !url.trim().is_empty() => {
                        std::sync::Arc::new(crate::bridge::plugin::HttpPluginTransport::new(
                            url,
                            http_client.as_ref().clone(),
                            store.clone(),
                        ))
                    }
                    _ => {
                        // Local single-instance plugin metadata always wires
                        // the runtime transport: readiness is evaluated
                        // dynamically from the pinned runner registry on every
                        // call, so enabling the first provider after startup
                        // takes effect without a restart. Both SQLite and
                        // PostgreSQL metadata backends are supported.
                        if store.supports_plugin_metadata() {
                            let accounts = std::sync::Arc::new(
                                crate::plugin_runtime::transport::StoredRouteAccounts::new(
                                    store.clone(),
                                    data_dir.clone(),
                                ),
                            );
                            std::sync::Arc::new(
                                crate::plugin_runtime::transport::RuntimePluginTransport::new(
                                    crate::plugin_runtime::global_registry().clone(),
                                    accounts,
                                ),
                            )
                        } else {
                            std::sync::Arc::new(crate::bridge::plugin::UnavailablePluginTransport)
                        }
                    }
                };
            transport
        },
        ip_filter,
        ip_ban_store,
        price_sync,
        exchange_rate,
        register_limiter,
        login_limiter,
        login_failures,
        login_code_cache,
        totp_pending_cache,
        totp_setup_cache,
        session_registry,
        http_client,
        response_cache,
        oauth_state_cache,
        oauth_bind_state,
        oauth_ticket,
        #[cfg(feature = "sea-orm")]
        db_conn,
        // Agent 运行时恒存在；enabled 由运行期配置驱动（设置页保存后立即生效）
        agent_state: Some(std::sync::Arc::new(crate::agent::AgentState::new(
            store.clone(),
            config.agent.clone(),
        ))),
        prompt_source_cache: std::sync::Arc::new(
            crate::api::admin::prompts::PromptSourceCache::new(),
        ),
        update,
        scheduled_task_store: store.clone(),
        // 工具服务 / 维护运行时（对齐 A2A core::tool_services / core::maintenance；
        // 配置存储 + 排期记录 + 执行入口均已接线，管理面见 api::admin::{tools,maintenance}）
        tool_services: std::sync::Arc::new(crate::tool_services::ToolServices::new(store.clone())),
        maintenance: std::sync::Arc::new(crate::maintenance::Maintenance::new(store.clone())),
    };

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if bridge_gateway_tests::custody_browser::ACTIVE
        .swap(false, std::sync::atomic::Ordering::AcqRel)
    {
        return bridge_gateway_tests::custody_browser::exercise(state, &config).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if bridge_gateway_tests::MAGPIE_BRIDGE_ACTIVE.swap(false, std::sync::atomic::Ordering::AcqRel) {
        return bridge_gateway_tests::exercise_magpie_bridge(state, &config).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    #[cfg(feature = "experimental-plugin-trial")]
    if bridge_gateway_tests::WORKER_BRIDGE_ACTIVE.swap(false, std::sync::atomic::Ordering::AcqRel) {
        return bridge_gateway_tests::exercise_worker_bridge(state, &config).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if let width @ (256 | 512) =
        bridge_gateway_tests::paced::PLANNED.swap(0, std::sync::atomic::Ordering::AcqRel)
    {
        return bridge_gateway_tests::paced::exercise(state, &config, width).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if bridge_gateway_tests::OVERLOAD_ACTIVE.swap(false, std::sync::atomic::Ordering::AcqRel) {
        return bridge_gateway_tests::overload::exercise(state, &config).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if bridge_gateway_tests::LOOPBACK_ACTIVE.swap(false, std::sync::atomic::Ordering::AcqRel) {
        return bridge_gateway_tests::exercise_loopback(state, &config).await;
    }

    #[cfg(all(test, target_os = "linux", feature = "sqlite-kv"))]
    if bridge_gateway_tests::ACTIVE.swap(false, std::sync::atomic::Ordering::AcqRel) {
        return bridge_gateway_tests::exercise(state, &config).await;
    }

    // 工具服务 / 维护启动期初始化（装载已存配置；未配置时用内置默认）
    crate::tool_services::init(state.alert_store.clone());
    crate::maintenance::init(state.alert_store.clone());

    tracing::info!(
        "Configuration loaded: {}:{} | Channels: {} | API Keys: {} | Users: {} | EpayReady: {} | SeaORM: {}",
        config.server.host,
        config.server.port,
        state.channel_store.list().len(),
        state.api_key_store.len(),
        state.user_store.list().len(),
        state.epay_client.config().ready(),
        if state.has_sea_orm_backend() { "enabled" } else { "disabled (FileStore)" },
    );

    // Prometheus 指标快照：渠道数量 + 模型健康等级（/metrics 查询用）。
    // 构建期先填一次，避免首个采集窗口空窗；随后由后台任务每 30s 刷新
    // （渠道增删 / 健康变化不经由 metrics 模块调用点，故不能只写一次）。
    refresh_metrics_snapshot(&state.channel_store, &state.health_tracker);
    spawn_metrics_refresh_task(state.channel_store.clone(), state.health_tracker.clone());

    #[cfg(feature = "sqlite-kv")]
    crate::api::admin::plugin_catalog::provider_accounts::usage_jobs::spawn_schedule(state.clone());
    #[cfg(feature = "sqlite-kv")]
    crate::api::admin::plugin_catalog::provider_accounts::spawn_warmup(state.clone());

    // 构建路由

    // 启动告警巡检后台任务（批次5：渠道健康/内存 → 规则评估 → 多渠道分发）
    notify::alert_patrol::spawn_alert_patrol(
        state.channel_store.clone(),
        state.notify_service.clone(),
        state.alert_evaluator.clone(),
        store.clone(),
    );

    // 启动渠道探活后台任务（批次7c：周期 1-token 探测 → 断路器/健康追踪）
    // 默认关闭：[channel] probe_interval_secs 缺省 0，不对上游发探测请求。
    {
        let probe_interval_secs = state.config_manager.get().await.channel.probe_interval_secs;
        channel::prober::spawn_channel_prober(
            state.channel_store.clone(),
            state.http_client.as_ref().clone(),
            probe_interval_secs,
        );
    }

    // P1-17 定时任务框架：注册会话撤销表清扫（第一个接入的任务）。
    // 撤销记录与会话 TTL 对齐：会话自然过期后撤销记录无意义，
    // 周期清扫避免注册表无限膨胀。清扫门槛 = now - session_ttl，
    // 保证在有效期内被撤销的会话仍被拦截。
    {
        let session_registry = state.session_registry.clone();
        let config_manager = state.config_manager.clone();
        let scheduler = cron::Scheduler::new();
        {
            let tickets = state.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "ticket-ai-recovery",
                interval: Duration::from_secs(10),
                first_run_delay: Duration::from_secs(5),
                run: Box::new(move || {
                    let state = tickets.clone();
                    Box::pin(async move { crate::ticket::automation::recover(&state).await })
                }),
            });
        }
        scheduler.spawn(cron::TaskSpec {
            name: "session-registry-sweep",
            interval: Duration::from_secs(3600),
            first_run_delay: Duration::from_secs(600),
            run: Box::new(move || {
                let reg = session_registry.clone();
                let cfg = config_manager.clone();
                Box::pin(async move {
                    let ttl_hours = cfg.get().await.admin.session_ttl_hours.max(1);
                    let cutoff = chrono::Utc::now().timestamp() - ttl_hours * 3600;
                    reg.sweep_expired_revocations(cutoff) as u64
                })
            }),
        });
        {
            let orders = state.order_store.clone();
            let users = state.user_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "referral-cashback-retry",
                interval: Duration::from_secs(60),
                first_run_delay: Duration::from_secs(5),
                run: Box::new(move || {
                    let orders = orders.clone();
                    let users = users.clone();
                    Box::pin(async move {
                        match tokio::task::spawn_blocking(move || {
                            let recovered = orders.recover_credited_topups(&users);
                            if recovered > 0 {
                                tracing::info!(
                                    recovered,
                                    "Finished already-credited top-up orders"
                                );
                            }
                            recovered + orders.retry_cashback(&users)
                        })
                        .await
                        {
                            Ok(completed) => completed,
                            Err(error) => {
                                tracing::warn!(%error, "Top-up maintenance worker failed");
                                0
                            }
                        }
                    })
                }),
            });
        }
        // G2 预留 TTL 解冻：进程崩溃/请求挂死留下的冻结额度定期归还。
        // TTL 30 分钟，远超单请求上限（max_tokens 请求通常在数分钟内完成）。
        {
            let user_store = state.user_store.clone();
            let api_key_store = state.api_key_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "reservation-sweep",
                interval: Duration::from_secs(600),
                first_run_delay: Duration::from_secs(300),
                run: Box::new(move || {
                    let us = user_store.clone();
                    let ks = api_key_store.clone();
                    Box::pin(async move {
                        tokio::task::spawn_blocking(move || {
                            let ttl = 30 * 60;
                            us.release_stale_reservations(ttl) + ks.release_stale_reservations(ttl)
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        // C1 渠道健康档案落盘 + 30 天滚动清理：内存累加器每 5 分钟 flush，
        // 进程重启/崩溃最多丢一个采样周期的数据（运营趋势可接受）。
        {
            let channel_store = state.channel_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "health-archive-flush",
                interval: Duration::from_secs(300),
                first_run_delay: Duration::from_secs(120),
                run: Box::new(move || {
                    let cs = channel_store.clone();
                    Box::pin(async move {
                        tokio::task::spawn_blocking(move || {
                            let a = cs.health_archive();
                            a.flush() + a.prune()
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        // 破甲统计「上次运行」快照的周期落盘：优雅关机已写一次，但崩溃/kill
        // 会丢；每 10 分钟写一次（幂等覆盖同一 key，写量可忽略），
        // 崩溃后重启仍能看到「崩溃前那次运行」的统计。
        {
            let snapshot_store = store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "purge-last-run-snapshot",
                interval: Duration::from_secs(600),
                first_run_delay: Duration::from_secs(300),
                run: Box::new(move || {
                    let store = snapshot_store.clone();
                    Box::pin(async move {
                        crate::purge::save_last_run(&store);
                        0
                    })
                }),
            });
        }
        // 渠道余额周期刷新：按渠道独立间隔（balance_query_interval_secs）到期
        // 即查，写回 balance/balance_unit 快照供界面展示。未配间隔的渠道一律
        // 跳过（opt-in）；手动 GET /api/channels/:id/balance 不受影响。
        // 回滚口径：删掉本块即关停，存量渠道字段保留无害。
        {
            let channel_store = state.channel_store.clone();
            let http = state.http_client.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "channel-balance-refresh",
                interval: Duration::from_secs(60),
                first_run_delay: Duration::from_secs(120),
                run: Box::new(move || {
                    let cs = channel_store.clone();
                    let http = http.clone();
                    Box::pin(async move {
                        crate::channel::balance_refresh::sweep(&cs, &http).await;
                        0
                    })
                }),
            });
        }
        // models.dev 元数据目录刷新 / 服务器自动更新检查：已迁入 scheduled_tasks
        // 间隔型定时任务循环（见 `scheduled_tasks::spawn`），开关与间隔在「定时任务」页可配。
        // 服务器自动更新检查：已迁入 scheduled_tasks 间隔型定时任务循环
        // （`scheduled_tasks::spawn` 内的「软件版本检查」任务）。
        // 日志保留清理：按运维设置的「保留天数」每日扫一次 reqlog/auditlog
        // 前缀，删除早于截止时间的日志（参照 new-api DeleteOldLogBatch）。
        // 天数未配置时不清理（容量上限 purge_overflow 仍然兜底）。
        {
            let log_store = state.log_store.clone();
            let kv_store = state.scheduled_task_store.clone();
            let cfg_manager = state.config_manager.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "log-retention-sweep",
                interval: Duration::from_secs(86400),
                first_run_delay: Duration::from_secs(600),
                run: Box::new(move || {
                    let ls = log_store.clone();
                    let kv = kv_store.clone();
                    let cm = cfg_manager.clone();
                    Box::pin(async move {
                        let cfg = cm.get().await;
                        tokio::task::spawn_blocking(move || {
                            let (days, _capacity, audit_days, daily_days) =
                                ls.requests.retention_full();
                            let mut removed: u64 = 0;
                            let req_cutoff =
                                days.map(|d| chrono::Utc::now().timestamp() - (d as i64) * 86400);
                            if let Some(cutoff) = req_cutoff {
                                match ls.requests.delete_older_than(cutoff) {
                                    Ok(n) => removed += n as u64,
                                    Err(e) => tracing::warn!("请求日志保留清理失败: {e}"),
                                }
                                match crate::key_usage::purge_before(cutoff.saturating_mul(1000)) {
                                    Ok(n) => removed += n as u64,
                                    Err(e) => tracing::warn!("用量台账保留清理失败: {e}"),
                                }
                            }
                            let audit_cutoff = audit_days
                                .map(|d| chrono::Utc::now().timestamp() - (d as i64) * 86400)
                                .or(req_cutoff);
                            if let Some(cutoff) = audit_cutoff {
                                match ls.audits.delete_older_than(cutoff) {
                                    Ok(m) => removed += m as u64,
                                    Err(e) => tracing::warn!("审计日志保留清理失败: {e}"),
                                }
                            }
                            if let Some(n) = daily_days {
                                let cutoff = crate::log::daily_agg::cutoff_date_key(n);
                                match ls.daily.prune_before(&cutoff) {
                                    Ok(k) => removed += k as u64,
                                    Err(e) => tracing::warn!("日聚合保留清理失败: {e}"),
                                }
                            }
                            removed += legacy_kv_sweep(&kv);
                            let assets_dir = crate::config::expand_path(&cfg.server.data_dir)
                                .join("generated_images");
                            removed += crate::api::openai::sweep_generated_assets(
                                &assets_dir,
                                cfg.server.generated_images_max_bytes,
                            )
                            .removed;
                            removed += crate::agent::approval::sweep_terminal_approvals(
                                &kv,
                                crate::agent::approval::TRACE_TTL_DAYS,
                            );
                            removed
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        // 日聚合历史回填：聚合表上线前已有明细，启动后一次性折进按天主档
        // （只动 date<今天 的日子，今天归运行期记账）。回填标记存在即跳过
        // ——marker 同时是报表读路径的聚合闸门（阶段 2 的 agg_available）。
        // 24h 周期只为兜住「首次启动失败/期间明细增长」的补跑。
        {
            let log_store = state.log_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "daily-agg-backfill",
                interval: Duration::from_secs(86400),
                first_run_delay: Duration::from_secs(60),
                run: Box::new(move || {
                    let ls = log_store.clone();
                    Box::pin(async move {
                        tokio::task::spawn_blocking(move || {
                            if ls.daily.agg_available() {
                                return 0;
                            }
                            match ls.backfill_history(5000) {
                                Ok(r) => {
                                    tracing::info!(
                                        "日聚合回填完成: 扫描 {} 条明细, 主档 {} 天, 用户行 {}, shrink 守卫跳过 {}",
                                        r.scanned,
                                        r.days_written,
                                        r.user_rows_written,
                                        r.skipped_shrink
                                    );
                                    r.days_written as u64
                                }
                                Err(e) => {
                                    tracing::warn!("日聚合回填失败（下一周期重试）: {e}");
                                    0
                                }
                            }
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        // 用户日志索引一次性回填：`list_by_user`（用户积分流水 / 管理面用户
        // 日志）原先全表扫，加 `reqlogu:` 索引后要先把历史日志补齐再开快路径
        // （`RequestLogStore::USER_INDEX_MARKER` 闸门）。幂等：标记在即空转，
        // 24h 周期只为兜住「首次失败」的补跑。
        {
            let log_store = state.log_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "reqlog-user-index-backfill",
                interval: Duration::from_secs(86400),
                first_run_delay: Duration::from_secs(90),
                run: Box::new(move || {
                    let ls = log_store.clone();
                    Box::pin(async move {
                        tokio::task::spawn_blocking(move || {
                            match ls.requests.backfill_user_index() {
                                Ok(0) => 0,
                                Ok(n) => {
                                    tracing::info!("用户日志索引回填完成: 补写 {n} 条");
                                    n as u64
                                }
                                Err(e) => {
                                    tracing::warn!("用户日志索引回填失败（下一周期重试）: {e}");
                                    0
                                }
                            }
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        // 请求日志 id 索引一次性回填：`get_by_request_id` / `delete_by_id` 原先
        // 在索引缺失时退回全表扫（十万级日志会卡住管理页）。这里在启动期把历史
        // 行补齐，并落 `reqlogid:backfill_done` 闸门；幂等，24h 周期只为兜住
        // 「首次失败」的补跑。请求路径仍保留惰性兜底，失败时不静默漏数据。
        {
            let log_store = state.log_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "reqlog-id-index-backfill",
                interval: Duration::from_secs(86400),
                first_run_delay: Duration::from_secs(120),
                run: Box::new(move || {
                    let ls = log_store.clone();
                    Box::pin(async move {
                        tokio::task::spawn_blocking(move || match ls.requests.backfill_id_index() {
                            Ok(0) => 0,
                            Ok(n) => {
                                tracing::info!("请求日志 id 索引回填完成: 补写 {n} 条");
                                n as u64
                            }
                            Err(e) => {
                                tracing::warn!("请求日志 id 索引回填失败（下一周期重试）: {e}");
                                0
                            }
                        })
                        .await
                        .unwrap_or(0)
                    })
                }),
            });
        }
        {
            let redemptions = state.redemption_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "redemption-archive",
                interval: Duration::from_secs(86400),
                first_run_delay: Duration::from_secs(180),
                run: Box::new(move || {
                    let store = redemptions.clone();
                    Box::pin(async move {
                        match tokio::task::spawn_blocking(move || store.auto_archive()).await {
                            Ok(Ok((count, failed))) => {
                                if failed > 0 {
                                    tracing::warn!(failed, "redemption archive incomplete");
                                }
                                count as u64
                            }
                            result => {
                                tracing::warn!(?result, "redemption archive failed");
                                0
                            }
                        }
                    })
                }),
            });
        }
        // 读侧（find_active/try_charge）已做动态过期判断，此处落库保证
        // 用户订阅列表与分组权益最终一致。
        {
            let sub_store = state.subscription_store.clone();
            let user_store = state.user_store.clone();
            let plan_store = state.plan_store.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "subscription-expire-reset",
                interval: Duration::from_secs(60),
                first_run_delay: Duration::from_secs(30),
                run: Box::new(move || {
                    let ss = sub_store.clone();
                    let us = user_store.clone();
                    let ps = plan_store.clone();
                    Box::pin(async move {
                        let now = chrono::Utc::now().timestamp();
                        // 1) 到期扫描：status 落库 + 分组回退
                        let expired = ss.expire_due(now);
                        let mut actions = expired.len() as u64;
                        for sub in expired.iter().filter(|sub| {
                            // New tracked packs are synchronized by ownership
                            // below; legacy packs still need the legacy
                            // downgrade path so their group is not left stuck.
                            sub.usage_pack_tier().is_none() || sub.pack_group_revision.is_none()
                        }) {
                            let _guard =
                                crate::api::admin::subscriptions::purchase_lock(&sub.user_id)
                                    .lock()
                                    .await;
                            if let Err(e) = crate::plan::subscription::downgrade_user_group(
                                &us,
                                &ss,
                                sub,
                                chrono::Utc::now().timestamp(),
                            ) {
                                tracing::error!(
                                    "subscription group downgrade failed for {}: {e}",
                                    sub.id
                                );
                            }
                        }
                        // Ownership survives restarts and a failed group write after expiry.
                        for user_id in us.usage_pack_group_users() {
                            let _guard = crate::api::admin::subscriptions::purchase_lock(&user_id)
                                .lock()
                                .await;
                            if let Err(error) = ss.sync_usage_pack_group(
                                &us,
                                &user_id,
                                None,
                                chrono::Utc::now().timestamp(),
                            ) {
                                tracing::error!(%user_id, %error, "Usage pack group update failed");
                            }
                        }
                        // 2) 周期重置：到点的活跃订阅清零已用配额并推进锚点
                        for sub in ss.list_reset_due(now) {
                            let Some(plan) = ps.get(&sub.plan_id) else {
                                continue;
                            };
                            // 基准点：上次重置时间或购买时间
                            let mut base = if sub.last_reset_time > 0 {
                                sub.last_reset_time
                            } else {
                                sub.start_time
                            };
                            let mut next = crate::plan::subscription::calc_next_reset(
                                base,
                                &plan,
                                sub.end_time,
                            );
                            let mut advanced = false;
                            while next > 0 && next <= now {
                                advanced = true;
                                base = next;
                                next = crate::plan::subscription::calc_next_reset(
                                    base,
                                    &plan,
                                    sub.end_time,
                                );
                            }
                            if !advanced {
                                continue;
                            }
                            if let Err(e) = ss.apply_reset(&sub.id, base, next) {
                                tracing::error!(
                                    "subscription quota reset failed for {}: {e}",
                                    sub.id
                                );
                            } else {
                                actions += 1;
                            }
                        }
                        actions
                    })
                }),
            });
        }
        {
            let state = state.clone();
            scheduler.spawn(cron::TaskSpec {
                name: "subscription-wallet-renewal",
                interval: Duration::from_secs(60),
                first_run_delay: Duration::from_secs(30),
                run: Box::new(move || {
                    let state = state.clone();
                    Box::pin(async move { crate::api::admin::run_wallet_renewals(&state).await })
                }),
            });
        }
        tracing::info!(
            "cron scheduler started: {} task(s) (session-registry-sweep, reservation-sweep, health-archive-flush, channel-balance-refresh, log-retention-sweep, daily-agg-backfill, reqlog-user-index-backfill, subscription-expire-reset, subscription-wallet-renewal)",
            scheduler.task_count()
        );
    }

    // 间隔型定时任务调度循环：模型刷新 / 版本检查两条后端任务按各自
    // 配置的开关与间隔执行，排期跨重启保留。前端三条自动刷新任务只存配置，由界面读。
    crate::scheduled_tasks::spawn(state.clone());
    tracing::info!("scheduled task loop started (model refresh / update check)");

    // 上游插件签到计划循环：只处理已显式开启自动签到且能力已确认的
    // 管理员上游账号；宿主接到隔离运行器的 pinned lease/凭据上下文，
    // 未安装可用 provider runner 时仍返回不可用且不占用当日去重槽位。
    crate::plugin_package::checkin_runtime::install_runtime_host();
    // 插件供应账号登录/续期运行时驱动：无条件安装；无可用 pinned provider
    // runner 时各入口 fail-closed（not_ready/forbidden），不伪造授权成功。
    #[cfg(feature = "sqlite-kv")]
    crate::plugin_package::login_runtime::install_runtime_login_driver();
    crate::plugin_package::checkin::spawn_worker(state.clone());
    tracing::info!("plugin check-in scheduler loop started (auto check-in default off)");

    // QuickJS 定时任务插件循环：5 秒扫描到期任务，单任务互斥、执行前推进
    // next_run、超时/取消/崩溃记为不确定且不自动重试；未启用或审批失效的
    // 插件跳过。独立于客户钱包签到与管理员上游签到。
    #[cfg(feature = "sqlite-kv")]
    crate::plugin_package::task_plugins::spawn_scheduler(state.clone());
    #[cfg(feature = "sqlite-kv")]
    tracing::info!("plugin QuickJS task scheduler loop started (5s tick)");

    // 云同步调度循环（WebDAV / S3）：开关与间隔在 SyncConfig（KV）里，排期状态
    // 复用 scheduled_tasks::task_state（键 cloudSync），失败退避跨重启保留。
    crate::sync::spawn(state.clone());
    tracing::info!("cloud sync loop started (WebDAV / S3)");

    // 启动装配自检：进程级单例类底座必须已在启动段装好，漏一处就是一类
    // 「功能第一次被触发才初始化」的历史复发 bug（route_special 的模块头
    // 记录过同类事故：管理面 500、数据面不生效，且不报错）。
    // `debug_assert` 而非 `assert`：release 不 panic，但 debug/CIS 构建会
    // 立刻暴露漏装。
    debug_assert!(
        crate::api::client_id::installed(),
        "client_id 未在启动段装填"
    );
    debug_assert!(
        crate::route_special::installed(),
        "route_special 未在启动段装填"
    );
    debug_assert!(
        crate::model::catalog::installed(),
        "model::catalog 未在启动段装填"
    );
    debug_assert!(
        crate::scheduled_tasks::task_state::installed(),
        "scheduled_tasks::task_state 未在启动段装填"
    );
    // 关停时要 flush 日志队列，故先取出 Arc（state 随后被 build_router 消费）。
    let log_store = state.log_store.clone();
    let app = build_router(state, &config);

    // 启动服务器
    let addr = format!("{}:{}", config.server.host, config.server.port);
    tracing::info!("Starting server at {}", addr);

    // 管理面独立监听（可选，对标 Agent2API 2.7.0）：配置了 admin_bind 时
    // 主端口只承载数据面 + 探针 + 第三方回调，管理 API / SPA 走独立端口。
    // 未配置时以下整块逻辑与既往单端口行为逐字一致（零迁移）。
    if let Some(admin_bind) = config.server.admin_bind.clone() {
        const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
        server_planes::serve_split(
            &config.server,
            &admin_bind,
            app,
            livez_state.clone(),
            shutdown_signal(),
            DRAIN_TIMEOUT,
        )
        .await?;
        // 破甲统计的「上次运行」快照：进程内累计重启即丢，关机时落一次盘
        crate::purge::save_last_run(&store);
        log_store.flush().await;
        tracing::info!("Graceful shutdown complete");
        return Ok(());
    }

    let listener = crate::server_planes::bind_data_listener(&addr).await?;
    tracing::info!("Server listening on {}", addr);

    // 优雅关闭：收到 SIGTERM/SIGINT 后
    //   1) 标记 draining（/readyz 立刻返回 503，摘流量）
    //   2) axum 停止接受新连接并等待在途请求
    //   3) 等待有上限（20s），超时则强制退出，绝不无限挂起
    //   4) 关闭前 flush 日志异步队列，避免最后一批日志丢失
    // `into_make_service_with_connect_info` 让 handler 能拿到真实对端 IP
    // （ConnectInfo<SocketAddr>）：反向代理未开 trust_proxy_headers 时，
    // 登录/注册限流按真实来源 IP 计数；两者都读不到就是空（不再共用一个
    // "unknown" 占位键，客户端名/IP 一律「没读到就是空」）。
    let livez = livez_state.clone();
    // oneshot 只用于「信号已收到」这一事件，让 drain 超时从信号时刻起算，
    // 而不是从进程启动起算（否则正常运行 20s 后也会被误杀）。
    let (drain_started_tx, drain_started_rx) = tokio::sync::oneshot::channel::<()>();
    // D10（A2A v3.6.6 listener.rs）：自建 accept 循环——按「连接抖动 / 资源
    // 不足 / 监听已死」分类处置，fd/内存瞬时不足时指数退避重试而不是让网关
    // 退出。可观察行为与 `axum::serve(...).with_graceful_shutdown(...)` 一致
    // （ConnectInfo、HTTP/1+2、升级、优雅关停）。
    let serve = server_planes::serve_recovering(listener, app, async move {
        shutdown_signal().await;
        tracing::info!("Shutdown signal received, marking draining...");
        livez.mark_shutting_down();
        let _ = drain_started_tx.send(());
    });

    const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
    let mut serve = Box::pin(serve);
    let serve_result = tokio::select! {
        // 正常路径：所有在途请求完成（或 serve 出错）后返回
        r = &mut serve => Some(r),
        // 兜底路径：信号已到，但在途请求在 20s 内没排空 → 放弃等待强制退出
        _ = async {
            // 信号未到前不启用超时；`Err` 表示启动前 serve 已结束，此时分支永不触发
            if drain_started_rx.await.is_err() {
                std::future::pending::<()>().await;
            }
            tokio::time::sleep(DRAIN_TIMEOUT).await;
        } => None,
    };
    match serve_result {
        Some(result) => result?,
        None => tracing::warn!(
            "Graceful shutdown timed out after {}s of draining; forcing exit with in-flight requests pending",
            DRAIN_TIMEOUT.as_secs()
        ),
    }

    // 关闭序列最后一步：先持久化破甲统计快照，再把日志异步写队列刷干净。
    crate::purge::save_last_run(&store);
    log_store.flush().await;
    tracing::info!("Graceful shutdown complete");

    Ok(())
}
