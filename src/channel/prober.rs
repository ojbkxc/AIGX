//! 渠道后台探活巡检（可选）——参照 burncloud channel health check 模式。
//!
//! **默认关闭**：`[channel] probe_interval_secs` 缺省 0，不启动探活，
//! 部署后不会对上游渠道发任何探测请求。需要主动探活时显式配置大于 0
//! 的周期（秒），对每个启用渠道发一次 1-token 轻量探测：
//! - 探测请求：`max_tokens=1` 的单轮 "ping"（成本几乎为 0，但能完整走
//!   通鉴权 → 路由 → 响应链路，比 GET /models 更能反映真实可用性）
//! - 结果写入 health_tracker / health_archive（复用
//!   `record_channel_probe` 统一入口）；**不写断路器状态机**——探活是观测，
//!   不应清在飞试探租约、不增试探成功计数、不清限流窗口（见 `ChannelStore::record_channel_probe`）
//! - 断路器已 Open 的渠道跳过探测（避免无谓消耗上游配额；
//!   冷却期结束的 HalfOpen 状态由 allow_request 放行试探）
//!
//! 与数据面记录的区别：探活请求不经过计费/限流（无 api_key 上下文），
//! 仅更新调度层健康状态。

use std::sync::Arc;
use std::time::Duration;

use crate::bridge::{Bridge, BridgeContext, ChatFormat, ChatMessage, Role};

#[cfg(test)]
use crate::bridge::BridgeError;
use crate::channel::ChannelStore;

/// 探测周期下限（秒）——配置过小时钳制，防止误配打爆上游。
const MIN_PROBE_INTERVAL_SECS: u64 = 60;
/// 单次探测超时（秒）。
const PROBE_TIMEOUT_SECS: u64 = 30;

/// 启动渠道探活协程。
///
/// `interval_secs` 来自 `[channel] probe_interval_secs` 配置：
/// 0（默认）= 不启动探活，部署默认不打扰上游。
pub fn spawn_channel_prober(
    channel_store: Arc<ChannelStore>,
    http: reqwest::Client,
    interval_secs: u64,
) {
    if interval_secs == 0 {
        tracing::info!("channel prober disabled (probe_interval_secs=0)");
        return;
    }
    let interval_secs = interval_secs.max(MIN_PROBE_INTERVAL_SECS);
    tracing::info!(interval_secs, "channel prober started");
    tokio::spawn(async move {
        let interval = Duration::from_secs(interval_secs);
        loop {
            tokio::time::sleep(interval).await;
            probe_once(&channel_store, &http).await;
        }
    });
}

/// 探测一轮全部启用渠道（串行——避免并发探测打满上游连接池）。
async fn probe_once(channel_store: &ChannelStore, http: &reqwest::Client) {
    for ch in channel_store.list() {
        if !ch.is_enabled() {
            continue;
        }
        // 断路器 Open 期间不探测（HalfOpen 试探由 allow_request 放行）
        if !channel_store.circuit_breaker().allows_read_only(&ch.id) {
            tracing::debug!(channel = %ch.id, "prober skip: circuit open");
            continue;
        }
        let Some(model) = pick_probe_model(&ch) else {
            tracing::debug!(channel = %ch.id, "prober skip: no models configured");
            continue;
        };

        let key = crate::api::openai::first_usable_key(&ch);
        if key.is_empty() && ch.channel_type != crate::channel::ChannelType::Cloudflare {
            tracing::debug!(channel = %ch.id, "prober skip: no api key");
            continue;
        }

        let bridge: Arc<dyn Bridge> = match ch.channel_type {
            crate::channel::ChannelType::OpenaiCompatible => {
                crate::bridge::openai::make_bridge_with_quirks(
                    &ch.base_url,
                    &key,
                    http,
                    ch.quirks.clone(),
                )
            }
            crate::channel::ChannelType::Anthropic => {
                crate::bridge::anthropic::make_bridge_with_quirks(
                    &ch.base_url,
                    &key,
                    http,
                    ch.quirks.clone(),
                )
            }
            crate::channel::ChannelType::Gemini => crate::bridge::gemini::make_bridge_with_quirks(
                &ch.base_url,
                &key,
                http,
                ch.quirks.clone(),
            ),
            crate::channel::ChannelType::Zai => crate::bridge::zai::make_bridge_with_quirks(
                &ch.base_url,
                &key,
                http,
                ch.quirks.clone(),
            ),
            crate::channel::ChannelType::Vertex => {
                match crate::bridge::gemini::make_vertex_bridge_with_quirks(
                    &ch.base_url,
                    &ch.quirks.vertex_project,
                    &ch.quirks.vertex_location,
                    &key,
                    http,
                    ch.quirks.clone(),
                ) {
                    Ok(bridge) => bridge,
                    Err(e) => {
                        tracing::warn!(channel = %ch.id, "prober skip vertex: {e}");
                        continue;
                    }
                }
            }
            // 账号型渠道没有渠道级凭证，探活由账号池逐号探测
            crate::channel::ChannelType::Account => continue,
            crate::channel::ChannelType::Cloudflare => continue, // CF 走 quota_monitor
            // 插件渠道的上游由插件进程持有，渠道级探活无意义（跳过）
            crate::channel::ChannelType::Plugin => continue,
        };

        // 渠道级模型映射：探测用的上游模型名 = 该渠道映射后的真实模型名
        // （否则 mapping 渠道会被当作不支持该上游探测模型而误判失败）
        let probe_model = ch
            .resolve_channel_mapping(&model)
            .unwrap_or_else(|| model.clone());
        let probe_req = ChatFormat {
            model: probe_model.clone(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("ping".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: Some(1),
            temperature: Some(0.0),
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext {
            request_id: format!("probe-{}", uuid::Uuid::new_v4()),
            model: model.clone(),
            account_id: None,
            api_token: None,
            deadline: Some(Duration::from_secs(PROBE_TIMEOUT_SECS)),
            client_headers: None,
            request_start_ms: Arc::new(std::sync::Mutex::new(Some(
                chrono::Utc::now().timestamp_millis() as u64,
            ))),
            first_response_ms: Arc::new(std::sync::Mutex::new(None)),
            upstream_request_id: Arc::new(std::sync::Mutex::new(None)),
        };

        let start = std::time::Instant::now();
        match bridge.chat(&probe_req, &ctx).await {
            Ok(_) => {
                channel_store.record_channel_probe(
                    &ch.id,
                    Some(&probe_model),
                    start.elapsed().as_millis() as u64,
                    None,
                    None,
                );
                tracing::debug!(channel = %ch.id, "probe ok");
            }
            Err(e) => {
                let ft = ChannelStore::classify_bridge_error(&e);
                tracing::warn!(channel = %ch.id, "probe failed: {e}");
                channel_store.record_channel_probe(
                    &ch.id,
                    Some(&probe_model),
                    0,
                    Some(ft),
                    Some(&e.to_string()),
                );
            }
        }
    }
}

/// 挑探测用的模型：优先显式配置的第一个，其次发现的第一个。
/// （与 effective_models 同口径：models 非空 = 白名单，空 = 用发现快照）
fn pick_probe_model(ch: &crate::channel::Channel) -> Option<String> {
    ch.effective_models()
        .iter()
        .find(|m| !m.trim().is_empty())
        .cloned()
}

// ── 测试 ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn test_channel() -> crate::channel::Channel {
        serde_json::from_value(serde_json::json!({
            "id": "ch-test",
            "name": "test",
            "status": "enabled",
        }))
        .expect("channel from json")
    }

    #[test]
    fn pick_model_prefers_configured() {
        let mut ch = test_channel();
        ch.models = vec!["model-a".into(), "model-b".into()];
        ch.discovered_models = vec!["discovered-x".into()];
        assert_eq!(pick_probe_model(&ch).as_deref(), Some("model-a"));
    }

    #[test]
    fn pick_model_falls_back_to_discovered() {
        let mut ch = test_channel();
        ch.discovered_models = vec!["discovered-x".into()];
        assert_eq!(pick_probe_model(&ch).as_deref(), Some("discovered-x"));
    }

    #[test]
    fn pick_model_ignores_discovered_when_configured() {
        // models 非空 = 白名单：发现快照不扩大探测范围
        let mut ch = test_channel();
        ch.models = vec!["model-a".into()];
        ch.discovered_models = vec!["discovered-x".into()];
        assert_eq!(pick_probe_model(&ch).as_deref(), Some("model-a"));
    }

    #[test]
    fn pick_model_none_when_empty() {
        let ch = test_channel();
        assert!(pick_probe_model(&ch).is_none());
    }

    #[test]
    fn probe_request_is_minimal() {
        // 构造探测请求的形状验证：max_tokens=1 非流式
        let req = ChatFormat {
            model: "m".into(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("ping".into()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: Some(1),
            temperature: Some(0.0),
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        assert_eq!(req.max_tokens, Some(1));
        assert!(!req.stream);
        assert_eq!(req.messages.len(), 1);
    }

    /// classify_bridge_error 代理检查（确保 prober 引用的分类器可用）
    #[test]
    fn classify_helper_exists() {
        let e = BridgeError::Timeout {
            elapsed_ms: 1000,
            cause: "test".into(),
        };
        assert!(matches!(
            ChannelStore::classify_bridge_error(&e),
            crate::channel::circuit_breaker::FailureType::Timeout
        ));
    }
}
