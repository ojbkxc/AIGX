use std::sync::Arc;
use std::time::Duration;

use crate::channel::ChannelStore;
use crate::health::HealthTracker;

/// 等待进程终止信号：Unix 上监听 SIGTERM 或 SIGINT（Ctrl-C），
/// 其他平台（Windows）没有 unix 信号模块，只等 Ctrl-C。
///
/// Docker/K8s 默认发 SIGTERM；不接它会把进程直接硬杀，
/// 在途请求与日志队列全部丢失。
pub(crate) async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                tracing::error!("Failed to install SIGTERM handler: {e}");
                tokio::signal::ctrl_c().await.ok();
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => tracing::info!("SIGINT received"),
            _ = sigterm.recv() => tracing::info!("SIGTERM received"),
        }
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await.ok();
        tracing::info!("ctrl-c received");
    }
}

/// 计算并写入 `aigx_channels_*` 与 `aigx_health_level` 指标快照。
pub(crate) fn refresh_metrics_snapshot(channel_store: &ChannelStore, health: &HealthTracker) {
    let channels = channel_store.snapshot();
    let enabled = channels.iter().filter(|c| c.is_enabled()).count() as u64;
    let disabled = channels.len() as u64 - enabled;
    let m = crate::metrics::global();
    m.set_channels(enabled, disabled);
    m.replace_health(
        health
            .all_health()
            .into_iter()
            .map(|(model, level)| (model, level.into())),
    );
}

/// `/metrics` 中渠道数与健康等级的后台刷新任务（每 30s 一次）。
///
/// 这些值不经过请求处理路径更新，若只在启动写一次，运行期增删渠道
/// 或健康状态变化都不会反映到 Prometheus，导致仪表盘长期显示陈旧数据。
pub(crate) fn spawn_metrics_refresh_task(
    channel_store: Arc<ChannelStore>,
    health: Arc<HealthTracker>,
) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(30));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // 启动时已填过一次，跳过第一次立即触发。
        tick.tick().await;
        loop {
            tick.tick().await;
            refresh_metrics_snapshot(&channel_store, &health);
        }
    });
}
