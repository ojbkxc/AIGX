// 单一 target（原 lib+bin 双编译已于 P1 收口时删除 src/lib.rs）：
// 全部 61 个模块在这里以私有 mod 声明，测试也跑在 bin target 上
// （`cargo test --bin aigx`）。编译单元减半 —— 此前同一批模块要分别编进
// lib 与 bin 两个 crate，两个 crate root 还各复制了一份 rustls provider
// 安装逻辑。
//
// ── lint 遮罩状态（双 target 时代的两条 crate 级 allow 均已拆除）──────
// 1. `#![allow(unused_imports)]`：清理波次 1 删除（同时清掉 19 处真实未用
//    import 与 6 个无人消费的 re-export）。
// 2. `#![allow(dead_code)]`：清理波次 1/2/3 与「六块零消费方子系统删除」
//    （rate_budget / video_billing / response_quality / aimd_limiter /
//    semantic 整块、hub 只留专用桥）把 never-used 从 377 压到 274 后，
//    剩余项**全部落到项级或模块级**显式登记，crate 级遮罩已删除。
//    两类剩余，逐项都带注释说明：
//    ① 存量线表/日志字段（账号池与插件宿主删除后无写入方，但日志/管理面
//       消费方仍按 schema 读取，如 `account_skips`）；
//    ② 已注明「未接入」或「预留」的移植件 / 未接线的调度与 CF 代理解析
//       （chatglm_stream / scheduler / proxy 等整块模块级；
//       其余零散项级）。
//
// 纪律：**不得再加 crate 级 lint 遮罩**。新增代码需要预留符号时，必须在
// `#[allow(dead_code)]` 后写一行注释注明「为什么未接线 + 计划消费方」，
// 并同步本清单；`cargo check --all-targets` 与
// `cargo clippy --workspace --all-targets -- -D warnings` 必须保持 0 warning。
// OpenAPI 的 `paths_settings_ops()` 是一个大 `json!({...})` 字面量；任务插件/任务实例
// 路径（/api/task-plugins*、/api/task-jobs*）登记后展开深度超过 512，故提到 1024。
#![recursion_limit = "1024"]

// ── reqwest 0.13 测试侧 provider 安装（波次2）──────────────────────
// 单 target 后本函数是全进程唯一一份（原 lib.rs 的同名副本已随 lib 删除）；
// 各模块的 `#[cfg(test)]` 测试统一走 `crate::test_http_client`。

/// 单元测试内构建 reqwest Client 的统一入口：先装 provider 再建客户端。
#[cfg(test)]
pub(crate) fn test_http_client() -> reqwest::Client {
    install_rustls_provider_for_tests();
    reqwest::Client::new()
}

/// 在 bin 测试进程内安装一次 rustls ring provider（全局操作，Once 防重入）。
#[cfg(test)]
pub(crate) fn install_rustls_provider_for_tests() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        rustls::crypto::ring::default_provider()
            .install_default()
            .expect("install rustls ring provider");
    });
}

mod agent;
mod altcha;
mod api;
mod app;
mod auth;
mod bridge;
mod cache;
mod channel;
mod chat_session;
mod clock;
mod config;
mod continuation;
mod credential_version;
mod cron;
mod crypto;
mod debug_traffic;
mod dreamland;
mod egress;
mod error_policy;
mod error_translate;
mod guardrail;
mod health;
mod hub;
mod image_compat;
mod ip;
mod key_usage;
mod log;
mod maintenance;
mod metrics;
mod model;
mod model_key_source;
mod monitor;
mod net_guard;
mod notify;
mod oauth;
mod parallel_policy;
mod payment;
mod plan;
mod plugin_catalog;
mod plugin_package;
mod plugin_runtime;
#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
mod plugin_trial;
mod pricing;
mod prompt;
mod proxy;
mod proxy_pool;
mod purge;
mod ratelimit;
mod redemption;
mod route_special;
mod runtime_capacity;
mod runtime_log;
mod safeguards;
mod sanitize;
mod scheduled_tasks;
mod server_planes;
mod sse;
mod storage;
mod sync;
mod ticket;
mod token_estimate;
mod tool_services;
mod update;
mod usage;
mod user;
mod user_group;
mod web;

// SeaORM 多数据库后端模块（仅当启用 sea-orm feature 时编译）
#[cfg(feature = "sea-orm")]
mod db;

use app::logging::JsonLogFormat;
use tracing_subscriber::prelude::*;

fn parse_tokio_global_queue_interval(raw: Option<&str>) -> Option<u32> {
    raw?.parse::<u32>()
        .ok()
        .filter(|interval| (1..=256).contains(interval))
}

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    if mode.as_deref()
        == Some(std::ffi::OsStr::new(
            "--offline-init-private-official-task-authority",
        ))
    {
        #[cfg(all(target_os = "linux", feature = "sqlite-kv"))]
        return plugin_package::center::official_task::private_install_offline::run(args);
        #[cfg(not(all(target_os = "linux", feature = "sqlite-kv")))]
        anyhow::bail!("offline private task authority is unavailable in this build");
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--offline-import-plugin-original")) {
        #[cfg(all(target_os = "linux", feature = "sqlite-kv"))]
        return plugin_package::source_match::offline_import::run(args);
        #[cfg(not(all(target_os = "linux", feature = "sqlite-kv")))]
        anyhow::bail!("offline plugin original import is unavailable in this build");
    }
    if mode.as_deref() == Some(std::ffi::OsStr::new("--offline-check-plugin-original")) {
        #[cfg(all(target_os = "linux", feature = "sqlite-kv"))]
        return plugin_package::source_match::offline_import::check::run(args);
        #[cfg(not(all(target_os = "linux", feature = "sqlite-kv")))]
        anyhow::bail!("offline plugin original check is unavailable in this build");
    }
    if plugin_runtime::worker_mode() {
        return plugin_runtime::run_worker();
    }
    #[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
    if plugin_trial::worker_mode() {
        return plugin_trial::run_worker();
    }
    let raw = std::env::var("AIGX_TOKIO_GLOBAL_QUEUE_INTERVAL").ok();
    let Some(interval) = parse_tokio_global_queue_interval(raw.as_deref()) else {
        return main_default_runtime();
    };
    tokio::runtime::Builder::new_multi_thread()
        .global_queue_interval(interval)
        .enable_all()
        .build()
        .expect("Failed building the Runtime")
        .block_on(run_gateway())
}

#[tokio::main]
async fn main_default_runtime() -> anyhow::Result<()> {
    run_gateway().await
}

async fn run_gateway() -> anyhow::Result<()> {
    plan::usage_pack::initialize()?;
    // reqwest 0.13 选了 `rustls-no-provider`（不捆绑 crypto provider），
    // 构建任何 reqwest::Client 前必须安装一次全局默认 provider；
    // 缺失会在 Client 构建时 panic。此处放 main 入口最早期，只调用一次。
    // 与 tokio-rustls 0.26（SMTP STARTTLS）统一用 ring，单一 crypto provider。
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("install rustls ring provider");

    // 初始化日志：默认保持文本格式（不改变现有运维习惯）；
    // 设置 AIGX_LOG_FORMAT=json 时切换为结构化 JSON（每行一个对象）。
    let log_filter =
        tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    let json_logs = std::env::var("AIGX_LOG_FORMAT")
        .map(|v| v.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    // 运行日志捕获层：每个 tracing 事件推入环形缓冲（P1-1 运行日志页）
    let runtime_log_layer = crate::runtime_log::RuntimeLogLayer;
    if json_logs {
        tracing_subscriber::registry()
            .with(log_filter)
            .with(tracing_subscriber::fmt::layer().event_format(JsonLogFormat))
            .with(runtime_log_layer)
            .init();
    } else {
        tracing_subscriber::registry()
            .with(log_filter)
            .with(tracing_subscriber::fmt::layer())
            .with(runtime_log_layer)
            .init();
    }
    app::bootstrap::run().await
}

#[cfg(test)]
mod startup_tests {
    use super::parse_tokio_global_queue_interval;

    #[test]
    fn parses_only_bounded_scheduler_ticks() {
        assert_eq!(parse_tokio_global_queue_interval(None), None);
        for input in ["", "bad", "-1", "0", "257", "4294967296", " 31"] {
            assert_eq!(parse_tokio_global_queue_interval(Some(input)), None);
        }
        for (input, ticks) in [("1", 1), ("31", 31), ("256", 256)] {
            assert_eq!(parse_tokio_global_queue_interval(Some(input)), Some(ticks));
        }
    }
}
