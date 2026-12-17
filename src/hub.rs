//! Hub — 分发器模块
//!
//! 参考 aisix 项目的 Hub 架构，将请求分发到合适的 Bridge 实现。
//! 提供两级分发机制：专用提供商 bridge → 通用适配器 family bridge。
//! 使用 Adapter 枚举（替代 String 键）来标识适配器族。
//!
//! 两级分发（dispatch_two_tier）：
//! 1. 先查 specialized_bridges（专用提供商，如 cloudflare）
//! 2. 再查 family_bridges（适配器族，如 openai、anthropic、bedrock、vertex）

use dashmap::DashMap;
use std::sync::Arc;

use crate::bridge::Bridge;

/// 适配器族枚举，参考 aisix Adapter 设计
///
/// 表示上游传输协议族（wire-shape），用于 family_bridges 的查找。
#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub enum Adapter {
    /// OpenAI 兼容协议
    Openai,
    /// Anthropic 协议
    Anthropic,
    /// Azure OpenAI 协议
    AzureOpenai,
    /// AWS Bedrock 协议
    Bedrock,
    /// Vertex AI 协议
    Vertex,
}

impl std::str::FromStr for Adapter {
    type Err = String;

    fn from_str(s: &str) -> std::result::Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "openai" => Ok(Self::Openai),
            "anthropic" => Ok(Self::Anthropic),
            "azure" | "azure-openai" | "azure_openai" => Ok(Self::AzureOpenai),
            "bedrock" => Ok(Self::Bedrock),
            "vertex" | "vertex-ai" | "vertex_ai" => Ok(Self::Vertex),
            _ => Err(format!("unknown adapter: {}", s)),
        }
    }
}

/// Hub 分发器
///
/// 持有所有已注册的 Bridge 实现，通过提供商名称或适配器族进行分发。
/// 参考 aisix Hub 的两级分发设计：
/// 1. specialized_bridges — 专用提供商 bridge（如 cloudflare）
/// 2. family_bridges — 适配器族 bridge（如 openai、anthropic）
///
/// DashMap 允许在构造后注册 bridge（用于测试和未来动态重载场景），
/// 无需在查找路径上持有锁。
pub struct Hub {
    /// 专用提供商 bridge
    specialized_bridges: DashMap<String, Arc<dyn Bridge>>,
}

impl Hub {
    pub fn new() -> Self {
        Self {
            specialized_bridges: DashMap::new(),
        }
    }

    /// 注册专用提供商 bridge
    pub fn register_specialized(&self, provider: impl Into<String>, bridge: Arc<dyn Bridge>) {
        self.specialized_bridges.insert(provider.into(), bridge);
    }

    /// 获取专用提供商 bridge
    pub fn get_specialized(&self, provider: &str) -> Option<Arc<dyn Bridge>> {
        self.specialized_bridges.get(provider).map(|r| r.clone())
    }
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::{
        BridgeContext, BridgeError, ChatChunk, ChatChunkStream, ChatDelta, ChatFormat,
        ChatResponse, FinishReason, UsageStats,
    };
    use futures::{stream, StreamExt};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    pub(crate) struct Fixture(AtomicUsize);

    impl Fixture {
        pub(crate) fn calls(&self) -> usize {
            self.0.load(Ordering::Relaxed)
        }
    }

    #[async_trait::async_trait]
    impl Bridge for Fixture {
        fn name(&self) -> &'static str {
            "synthetic-hub-test"
        }

        async fn chat(
            &self,
            _req: &ChatFormat,
            _ctx: &BridgeContext,
        ) -> Result<ChatResponse, BridgeError> {
            Err(BridgeError::Unsupported(
                "fixture only implements streaming".into(),
            ))
        }

        async fn chat_stream(
            &self,
            req: &ChatFormat,
            ctx: &BridgeContext,
        ) -> Result<ChatChunkStream, BridgeError> {
            assert!(req.stream);
            assert!(ctx.api_token.is_none() && ctx.account_id.is_none());
            self.0.fetch_add(1, Ordering::Relaxed);
            let content = ChatChunk {
                id: ctx.request_id.clone(),
                model: req.model.clone(),
                delta: ChatDelta {
                    content: Some("fixture reply".into()),
                    ..Default::default()
                },
                finish_reason: None,
                usage: None,
            };
            let terminal = ChatChunk {
                id: content.id.clone(),
                model: content.model.clone(),
                delta: ChatDelta::default(),
                finish_reason: Some(FinishReason::Stop),
                usage: Some(UsageStats::new(3, 2)),
            };
            Ok(stream::iter([Ok(content), Ok(terminal)]).boxed())
        }
    }

    // Typed stream contract only. This does not exercise routing, SSE encoding, or billing.
    #[tokio::test]
    async fn specialized_hub_dispatches_typed_stream_with_single_stop_and_usage() {
        let hub = Hub::new();
        let fixture = Arc::new(Fixture::default());
        assert!(hub.get_specialized("fixture-provider").is_none());
        hub.register_specialized("fixture-provider", fixture.clone());

        let ctx = BridgeContext::new("fixture-request", "fixture-model");
        let request = ChatFormat {
            model: "fixture-model".into(),
            messages: Vec::new(),
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };

        let result: Vec<_> = hub
            .get_specialized("fixture-provider")
            .expect("fixture registered")
            .chat_stream_with_model(&request, "fixture-upstream-model", &ctx)
            .await
            .unwrap()
            .collect()
            .await;
        assert_eq!(request.model, "fixture-model");
        assert_eq!(result.len(), 2);
        let content = result[0].as_ref().unwrap();
        assert_eq!(content.id, "fixture-request");
        assert_eq!(content.model, "fixture-upstream-model");
        assert_eq!(content.delta.content.as_deref(), Some("fixture reply"));
        assert!(content.finish_reason.is_none() && content.usage.is_none());

        let terminal = result[1].as_ref().unwrap();
        assert_eq!(terminal.id, content.id);
        assert_eq!(terminal.model, content.model);
        assert!(matches!(terminal.finish_reason, Some(FinishReason::Stop)));
        assert_eq!(terminal.delta, ChatDelta::default());
        let usage = terminal.usage.as_ref().unwrap();
        assert_eq!(
            (
                usage.prompt_tokens,
                usage.completion_tokens,
                usage.total_tokens
            ),
            (3, 2, 5)
        );
        assert_eq!(fixture.calls(), 1);
    }
}
