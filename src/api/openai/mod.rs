//! `api/openai` — 由单文件 openai.rs（5203 行）按功能域拆分，纯移动无逻辑改动。
//!
//! handler re-export 一律 `pub use`：main.rs（bin target）的路由要用它们。
//! lib target 里没有调用方，glob 告警用 `#[allow(unused_imports)]` 压掉
//! （对 bin 而言这些是真实使用的）。
//!
//! 同理，handler 与它们内部的辅助函数都是 `pub(crate)`（不是对外 API），
//! 而 lib target 不挂任何 `/v1/*` 路由 —— 从 lib 视角看这一整棵子树没有入口，
//! dead_code 会逐个报「never used」。bin 通过 main.rs 的私有 `mod api` 另行
//! 编译同一批文件，那里它们全部被路由引用，因此这里整模块豁免即可。
#![allow(dead_code)]

mod audio;
mod billing;
pub(crate) mod chat;
mod completions;
mod embeddings;
mod image_quote;
mod images;
mod messages;
mod models;
mod parallel_exec; // #28 并发多路发车执行器（plan + race_first_ok）
                   // #40 §1：请求体 → 能力需求的推导层（唯一标签映射链见该模块头注释）
mod needs;
mod provider_prefix;
pub(crate) use needs::from_chat_body;
mod rerank;
// 私有：跨模块用 RouteCapture 的调用方（api::anthropic）走下面 `pub use resolve::*`
// 的再导出，不用 `resolve::` 模块路径 —— 那要求 mod 至少 pub(crate)。
// fd61d337 后 anthropic.rs 直接 `use super::openai::resolve::attempt_provider`，
// 该路径要求 resolve 可见，故升为 pub(crate)（再导出保持不变，双入口同一符号）。
pub(crate) mod resolve;
mod responses;
// SPEC-1.0.49 §3（流 B）：Responses ↔ Chat 纯转换层。只在 `responses_passthrough`
// 返回 `Err(Config)`（该上游不支持 Responses）时被 responses.rs 用作降级路径。
mod responses_convert;
// Responses 助手消息的 `phase` 阶段标记（Codex 桌面端「回答完折叠过程」）。
// 开关：`[usage] third_party_reasoning_collapse`，只对识别为 Codex 的客户端生效。
mod responses_phase;
mod state;
// 流式拒答前缀探测（破甲「异源递进」的流式侧补全；chat / anthropic 共用）
mod stream_refusal;

#[allow(unused_imports)]
pub use audio::*;
#[allow(unused_imports)]
pub use billing::*;
#[allow(unused_imports)]
pub use chat::*;
#[allow(unused_imports)]
pub use completions::*;
#[allow(unused_imports)]
pub use embeddings::*;
pub(crate) use image_quote::handle_image_quote;
#[allow(unused_imports)]
pub use images::*;

/// Separate sales name: regular Astra chat retains its existing token price.
pub(crate) const ASTRA_IMAGE_MODEL: &str = "gpt-6.3-astra-image";
#[allow(unused_imports)]
pub use messages::*;
#[allow(unused_imports)]
pub use models::*;
#[allow(unused_imports)]
pub use needs::*;
#[allow(unused_imports)]
pub use rerank::*;
#[allow(unused_imports)]
pub use resolve::*;
#[allow(unused_imports)]
pub use responses::*;
#[allow(unused_imports)]
pub use state::*;
#[allow(unused_imports)]
pub use stream_refusal::*;

/// 流式 chunk 是否携带**有效产出信号**（正文/推理/工具调用/finish/usage）。
///
/// chat 与 responses（Responses→Chat 降级流）共用同一判据：流 EOF 时一个
/// 信号都没有 = 上游 200 后静默收尾（或错误帧被旧解析吞掉），不得发
/// `[DONE]` 当成功完成、不得按 200 落账。合法空完成（有 finish_reason 或
/// usage）不算零信号。
pub(crate) fn chat_chunk_has_output(chunk: &crate::bridge::ChatChunk) -> bool {
    chunk
        .delta
        .content
        .as_deref()
        .is_some_and(|s| !s.is_empty())
        || chunk
            .delta
            .reasoning
            .as_deref()
            .is_some_and(|s| !s.is_empty())
        || chunk
            .delta
            .tool_calls
            .as_ref()
            .is_some_and(|t| !t.is_empty())
        || chunk.finish_reason.is_some()
        || chunk.usage.is_some()
}

#[cfg(test)]
mod tests {
    use super::chat_chunk_has_output;
    use crate::bridge::{ChatChunk, ChatDelta, FinishReason, ToolCallDelta, UsageStats};

    fn chunk(delta: ChatDelta, finish: Option<FinishReason>) -> ChatChunk {
        ChatChunk {
            id: "c1".into(),
            model: "m".into(),
            delta,
            finish_reason: finish,
            usage: None,
        }
    }

    /// 零信号守卫判据（chat 与 responses 共用）：只有空 delta、无 finish、
    /// 无 usage 的帧不算产出；任一有效信号都算（反向对照覆盖每一类）。
    #[test]
    fn chat_chunk_has_output_requires_a_real_signal() {
        // 零信号：空 delta（上游 `{"error":...}` 帧被解析成空 chunk 的形态）
        assert!(!chat_chunk_has_output(&chunk(ChatDelta::default(), None)));
        assert!(!chat_chunk_has_output(&chunk(
            ChatDelta {
                content: Some(String::new()),
                ..Default::default()
            },
            None
        )));
        // 正文 / 推理 / 工具调用 / finish / usage 各自都是一次有效信号
        assert!(chat_chunk_has_output(&chunk(
            ChatDelta {
                content: Some("hi".into()),
                ..Default::default()
            },
            None
        )));
        assert!(chat_chunk_has_output(&chunk(
            ChatDelta {
                reasoning: Some("think".into()),
                ..Default::default()
            },
            None
        )));
        assert!(chat_chunk_has_output(&chunk(
            ChatDelta {
                tool_calls: Some(vec![ToolCallDelta {
                    index: 0,
                    id: Some("call-1".into()),
                    function_name: Some("f".into()),
                    arguments: None,
                    signature: None,
                }]),
                ..Default::default()
            },
            None
        )));
        assert!(chat_chunk_has_output(&chunk(
            ChatDelta::default(),
            Some(FinishReason::Stop)
        )));
        // 合法空完成：只有 usage 终帧也算产出（不能误判成静默空流）
        let mut usage_chunk = chunk(ChatDelta::default(), None);
        usage_chunk.usage = Some(UsageStats {
            prompt_tokens: 1,
            completion_tokens: 0,
            total_tokens: 1,
            cached_prompt_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
        });
        assert!(chat_chunk_has_output(&usage_chunk));
        // 空工具调用数组不算信号（与旧内联判据同口径）
        assert!(!chat_chunk_has_output(&chunk(
            ChatDelta {
                tool_calls: Some(Vec::new()),
                ..Default::default()
            },
            None
        )));
    }
}
