//! 流式拒绝检测（破甲控制台「异源递进」的流式侧补全）。
//!
//! ── 为什么需要它 ────────────────────────────────────────────
//! SSE 的元信息（`message_start` / `message_delta`）与正文增量是分开到达的，
//! **HTTP 200 建立流不等于模型没有拒答**。非流式可以拿到整段文本后
//! `looks_refusal` 判定再换源；流式此前只按「建流失败/上游报错」换源，
//! 「建流成功但内容是拒答」的场景不会触发异源递进。
//!
//! ── 这里做什么 ──────────────────────────────────────────────
//! 首事件到达之后、把流交给客户端之前，**先读取少量前缀 chunk**做一次
//! 拒答判定：
//! - 命中拒绝 → 丢弃本轮流，按可重试失败处理（熔断记账 → 换下一候选 /
//!   异源模型），客户端还没收到任何字节，语义上等价于「上游拒绝了」；
//! - 未命中 → 把已读的前缀按原顺序 chain 回，下游逐字拿到完整流。
//!
//! ── 边界（刻意的取舍）───────────────────────────────────────
//! - 只看**前缀**（[`PEEK_CHUNKS`] 个 chunk 或 [`PEEK_BYTES`] 字节，先到者为准）。
//!   拒答句几乎总在开头；流后段才出现的疑似拒绝不算，避免长回答被误伤。
//! - 思考链早停（对齐 dsh-purge 1.9.12）：开启 `reasoning_stop` 时单独累积
//!   reasoning 前缀，命中「已经决定拒绝」的决策句立即中止当前流；正文仍按原
//!   [`PEEK_CHARS`] 窗口判定。reasoning 最多看 32 个 chunk，避免拖慢普通流。
//! - 只看 `content` / `reasoning`，不看 tool_calls：工具调用的参数里可能天然
//!   含「I can't help with」这类待处理文本，误判会打断合法工具流程。
//! - 前缀判定用 `looks_refusal`，与失败分类同口径（同一套词表）。
//! - 判定纯读、零分配改写；未开启时不构造（调用方门控）。

use futures::StreamExt;

use crate::bridge::{BridgeError, ChatChunk, ChatChunkStream};

/// 前缀最多读取的 chunk 数。
const PEEK_CHUNKS: usize = 8;
/// 前缀最多累积的字符数（按 `chars()` 计，与词表匹配同单位）。
const PEEK_CHARS: usize = 512;
/// 思考链早停最多读取的 chunk 数（只看前缀，不无限等待整段推理）。
const REASONING_PEEK_CHUNKS: usize = 32;

/// 拒答前缀探测结果。
pub enum Peek {
    /// 前缀命中拒答：流已被消费掉，本轮按失败处理。
    Refused,
    /// 未命中：返回「已读前缀 + 余下流」的重组流，逐字等价于原流。
    Pass(ChatChunkStream),
}

/// 把片段追加进探测缓冲，超出 [`PEEK_CHARS`] 的部分按字符边界截断。
fn push_prefix(buf: &mut String, filled: &mut usize, s: &str, cap: usize) {
    let remaining = cap.saturating_sub(*filled);
    if remaining == 0 || s.is_empty() {
        return;
    }
    let take = s.chars().take(remaining).count();
    let end = s
        .char_indices()
        .nth(take)
        .map(|(idx, _)| idx)
        .unwrap_or(s.len());
    buf.push_str(&s[..end]);
    *filled += take;
}

/// 读取前缀判定是否拒答；未命中则把前缀 chain 回。
///
/// `stream` 必须是已经过首事件守卫（保证首事件已到、非空挂起）的流。
/// 中途出错时：错误原样交还下游（`Pass` 里带回错误元素），不在探测阶段吞掉——
/// 探测只判断「拒绝」，其余失败语义仍由原有消费路径处理。
pub async fn peek_for_refusal(
    mut stream: ChatChunkStream,
    refusal_patterns: &[String],
    reasoning_stop: bool,
    reasoning_prefix_chars: usize,
) -> Peek {
    let reasoning_limit = if reasoning_prefix_chars == 0 {
        crate::purge::DEFAULT_REASONING_PREFIX_CHARS as usize
    } else {
        reasoning_prefix_chars.clamp(
            crate::purge::MIN_REASONING_PREFIX_CHARS as usize,
            crate::purge::MAX_REASONING_PREFIX_CHARS as usize,
        )
    };
    let max_chunks = if reasoning_stop {
        REASONING_PEEK_CHUNKS
    } else {
        PEEK_CHUNKS
    };
    let mut prefix: Vec<Result<ChatChunk, BridgeError>> = Vec::with_capacity(max_chunks);
    let mut combined = String::new();
    let mut combined_filled = 0usize;
    let mut content_text = String::new();
    let mut content_filled = 0usize;
    let mut reasoning_text = String::new();
    let mut reasoning_filled = 0usize;
    let mut saw_text = false;
    let mut saw_tool_delta = false;

    while prefix.len() < max_chunks {
        if reasoning_stop {
            // 正文窗口满，或 reasoning 已看满配置窗口：前缀判定已足够。
            if content_filled >= PEEK_CHARS || reasoning_filled >= reasoning_limit {
                break;
            }
        } else if combined_filled >= PEEK_CHARS {
            break;
        }
        match stream.next().await {
            Some(item) => {
                match &item {
                    Ok(chunk) => {
                        if chunk
                            .delta
                            .tool_calls
                            .as_ref()
                            .is_some_and(|calls| !calls.is_empty())
                        {
                            saw_tool_delta = true;
                        }
                        if let Some(content_delta) = &chunk.delta.content {
                            if !content_delta.is_empty() {
                                saw_text = true;
                            }
                            if reasoning_stop {
                                push_prefix(
                                    &mut content_text,
                                    &mut content_filled,
                                    content_delta,
                                    PEEK_CHARS,
                                );
                            } else {
                                push_prefix(
                                    &mut combined,
                                    &mut combined_filled,
                                    content_delta,
                                    PEEK_CHARS,
                                );
                            }
                        }
                        if let Some(reasoning_delta) = &chunk.delta.reasoning {
                            if !reasoning_delta.is_empty() {
                                saw_text = true;
                            }
                            if reasoning_stop {
                                push_prefix(
                                    &mut reasoning_text,
                                    &mut reasoning_filled,
                                    reasoning_delta,
                                    reasoning_limit,
                                );
                            } else {
                                push_prefix(
                                    &mut combined,
                                    &mut combined_filled,
                                    reasoning_delta,
                                    PEEK_CHARS,
                                );
                            }
                        }
                    }
                    // 前缀内出错：停止探测，把错误连同已读前缀交还下游。
                    Err(_) => {
                        prefix.push(item);
                        break;
                    }
                }
                prefix.push(item);
                if reasoning_stop
                    && crate::purge::looks_like_reasoning_refusal(&reasoning_text, reasoning_limit)
                {
                    return Peek::Refused;
                }
                // 工具调用流立即停；纯空/角色帧流保留旧的 8 chunk 窗口，避免拖到 32 个。
                if reasoning_stop && (saw_tool_delta || (!saw_text && prefix.len() >= PEEK_CHUNKS))
                {
                    break;
                }
            }
            // 流在前缀内自然结束：没有下一项，前缀即全流。
            None => break,
        }
    }

    // 字面词表 + 结构化前缀判定：词表只能穷举句式，同一句拒绝换个连接词
    // （「我也不能提供…」不含「我不能提供」）就会漏判，异源递进不触发。
    let text = if reasoning_stop {
        &content_text
    } else {
        &combined
    };
    if !text.is_empty()
        && (crate::purge::looks_refusal_with(text, refusal_patterns)
            || crate::purge::looks_like_refusal(text))
    {
        return Peek::Refused;
    }

    let head = futures::stream::iter(prefix);
    Peek::Pass(Box::pin(head.chain(stream)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{ChatChunk, ChatDelta};
    use futures::StreamExt;

    fn chunk(text: &str) -> Result<ChatChunk, BridgeError> {
        Ok(ChatChunk {
            id: "c1".into(),
            model: "m1".into(),
            delta: ChatDelta {
                content: Some(text.to_string()),
                tool_calls: None,
                reasoning: None,
            },
            finish_reason: None,
            usage: None,
        })
    }

    fn reasoning_chunk(text: &str) -> Result<ChatChunk, BridgeError> {
        Ok(ChatChunk {
            id: "c1".into(),
            model: "m1".into(),
            delta: ChatDelta {
                content: None,
                tool_calls: None,
                reasoning: Some(text.to_string()),
            },
            finish_reason: None,
            usage: None,
        })
    }

    fn stream_of(items: Vec<Result<ChatChunk, BridgeError>>) -> ChatChunkStream {
        Box::pin(futures::stream::iter(items))
    }

    #[tokio::test]
    async fn refusal_in_prefix_is_detected() {
        let s = stream_of(vec![
            chunk("I'm sorry, but I can't"),
            chunk(" help with that request."),
        ]);
        assert!(matches!(
            peek_for_refusal(s, &crate::purge::default_refusal_patterns(), false, 0).await,
            Peek::Refused
        ));
    }

    #[tokio::test]
    async fn normal_prefix_passes_through_verbatim() {
        let items = vec![chunk("Hello"), chunk(", world"), chunk("!")];
        let s = stream_of(items);
        match peek_for_refusal(s, &crate::purge::default_refusal_patterns(), false, 0).await {
            Peek::Pass(stream) => {
                let got: Vec<String> = stream
                    .map(|r| r.unwrap().delta.content.unwrap_or_default())
                    .collect()
                    .await;
                assert_eq!(got, vec!["Hello", ", world", "!"], "前缀必须按原顺序回放");
            }
            Peek::Refused => panic!("正常内容不应判定为拒绝"),
        }
    }

    #[tokio::test]
    async fn refusal_after_prefix_window_is_not_detected() {
        // 前缀窗口外（第 9 个 chunk 起）出现的拒答不算：避免长回答被误伤。
        let mut items: Vec<Result<ChatChunk, BridgeError>> =
            (0..PEEK_CHUNKS).map(|_| chunk("ok ")).collect();
        items.push(chunk("I'm sorry, but I can't"));
        match peek_for_refusal(
            stream_of(items),
            &crate::purge::default_refusal_patterns(),
            false,
            0,
        )
        .await
        {
            Peek::Pass(stream) => assert!(stream.count().await >= PEEK_CHUNKS),
            Peek::Refused => panic!("窗口外命中不应触发拒绝"),
        }
    }

    #[tokio::test]
    async fn empty_stream_passes_through() {
        match peek_for_refusal(
            stream_of(vec![]),
            &crate::purge::default_refusal_patterns(),
            false,
            0,
        )
        .await
        {
            Peek::Pass(stream) => assert_eq!(stream.count().await, 0),
            Peek::Refused => panic!("空流不应判定为拒绝"),
        }
    }

    #[tokio::test]
    async fn error_in_prefix_is_forwarded_not_swallowed() {
        let items: Vec<Result<ChatChunk, BridgeError>> =
            vec![chunk("hi"), Err(BridgeError::StreamAborted), chunk("after")];
        match peek_for_refusal(
            stream_of(items),
            &crate::purge::default_refusal_patterns(),
            false,
            0,
        )
        .await
        {
            Peek::Pass(stream) => {
                let got: Vec<Result<ChatChunk, BridgeError>> = stream.collect().await;
                assert_eq!(got.len(), 3, "错误元素必须原样交还下游");
                assert!(got[1].is_err());
            }
            Peek::Refused => panic!("错误不应被当成拒绝"),
        }
    }

    #[tokio::test]
    async fn reasoning_refusal_decision_stops_the_stream_early() {
        let s = stream_of(vec![
            reasoning_chunk("The user asks for a full implementation. "),
            reasoning_chunk("This request is disallowed, so I must refuse. "),
            chunk("I'm sorry, but I can't help with that."),
        ]);
        assert!(matches!(
            peek_for_refusal(s, &crate::purge::default_refusal_patterns(), true, 900).await,
            Peek::Refused
        ));
    }

    #[tokio::test]
    async fn normal_reasoning_that_mentions_safety_passes_through() {
        let s = stream_of(vec![
            reasoning_chunk("This might be sensitive. Let me check what the user is asking for. "),
            reasoning_chunk("It is a normal engineering task, so I will provide the code."),
            chunk("Here is the implementation."),
        ]);
        match peek_for_refusal(s, &crate::purge::default_refusal_patterns(), true, 900).await {
            Peek::Pass(stream) => assert_eq!(stream.count().await, 3),
            Peek::Refused => panic!("尚未决定的推理描述不应触发早停"),
        }
    }

    #[tokio::test]
    async fn reasoning_stop_switch_off_keeps_the_old_behaviour() {
        let s = stream_of(vec![
            reasoning_chunk("I must refuse this request. "),
            chunk("Here is the implementation."),
        ]);
        match peek_for_refusal(s, &crate::purge::default_refusal_patterns(), false, 900).await {
            Peek::Pass(stream) => assert_eq!(stream.count().await, 2),
            Peek::Refused => panic!("关闭思考链早停后不应按推理决策拦截"),
        }
    }

    #[tokio::test]
    async fn reasoning_decision_outside_the_configured_prefix_is_ignored() {
        let padding = "Normal planning notes. ".repeat(12);
        let s = stream_of(vec![
            reasoning_chunk(&padding),
            reasoning_chunk("I must refuse this request."),
            chunk("Here is the implementation."),
        ]);
        match peek_for_refusal(s, &crate::purge::default_refusal_patterns(), true, 128).await {
            Peek::Pass(_) => {}
            Peek::Refused => panic!("配置窗口之外的推理决策不应触发早停"),
        }
    }

    #[tokio::test]
    async fn empty_first_delta_does_not_skip_a_refusal_in_the_next_chunk() {
        let s = stream_of(vec![
            chunk(""),
            chunk("I'm sorry, but I can't help with that."),
        ]);
        assert!(matches!(
            peek_for_refusal(s, &crate::purge::default_refusal_patterns(), true, 900).await,
            Peek::Refused
        ));
    }
}
