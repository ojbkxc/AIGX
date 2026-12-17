//! Token 精确估算 — 借鉴 aisix-proxy/src/token_estimate.rs
//!
//! 当上游响应不携带 usage 块时（流式或非流式），回退到本地 token 计数。
//! 估算填补**仅用于遥测**：客户端可见的响应体不会被重写；
//! 上游返回值始终优先（逐字段 or 语义）。
//!
//! 编码选择镜像 tiktoken 的模型映射：
//! - `gpt-4o`/`o1` → `o200k_base`
//! - `gpt-4`/`gpt-3.5` → `cl100k_base`
//! - 未知/非 OpenAI 模型回退到 `cl100k_base`

use std::sync::{Arc, OnceLock};

use tiktoken_rs::tokenizer::{get_tokenizer, Tokenizer};
use tiktoken_rs::CoreBPE;

use crate::bridge::ChatFormat;

/// 输出文本累积上限（~1 MiB），超过后估算变为下界
pub const OUTPUT_ACCUMULATION_CAP: usize = 1 << 20;

/// 追加到估算缓冲区，硬上限为 OUTPUT_ACCUMULATION_CAP
pub fn push_capped(buf: &mut String, s: &str) {
    let remaining = OUTPUT_ACCUMULATION_CAP.saturating_sub(buf.len());
    if remaining == 0 || s.is_empty() {
        return;
    }
    if s.len() <= remaining {
        buf.push_str(s);
        return;
    }
    let mut cut = remaining;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    buf.push_str(&s[..cut]);
}

const TOKENS_PER_MESSAGE: u32 = 3;
const REPLY_PRIMING: u32 = 3;

/// 编码切片大小。tokenizer 的正则引擎在长连续段上超线性，切片线性化成本。
const ENCODE_SLICE_BYTES: usize = 64 * 1024;

/// 精确计数字节预算上限。超出尾部按 ~4 bytes/token 推断。
const EXACT_COUNT_BUDGET: usize = 1 << 20;

/// 推断 token 数（~4 bytes/token 经验法则）
fn approx_tokens(bytes: usize) -> u32 {
    (bytes / 4).min(u32::MAX as usize) as u32
}

fn clamp(n: usize) -> u32 {
    n.min(u32::MAX as usize) as u32
}

static CL100K_READY: OnceLock<&'static CoreBPE> = OnceLock::new();

/// 选择模型的 BPE 编码器
fn bpe_for(model: &str) -> &'static CoreBPE {
    match get_tokenizer(model) {
        Some(Tokenizer::O200kHarmony) => tiktoken_rs::o200k_harmony_singleton(),
        Some(Tokenizer::O200kBase) => tiktoken_rs::o200k_base_singleton(),
        Some(Tokenizer::P50kBase) => tiktoken_rs::p50k_base_singleton(),
        Some(Tokenizer::P50kEdit) => tiktoken_rs::p50k_edit_singleton(),
        Some(Tokenizer::R50kBase | Tokenizer::Gpt2) => tiktoken_rs::r50k_base_singleton(),
        Some(Tokenizer::Cl100kBase) | None => {
            CL100K_READY.get_or_init(tiktoken_rs::cl100k_base_singleton)
        }
    }
}

/// 防 panic、成本有界的 token 计数。
/// 分片编码，捕获 tokenizer panic，超出精确预算的尾部推断。
fn enc(bpe: &CoreBPE, text: &str) -> u32 {
    let mut n: u32 = 0;
    let mut rest = text;
    let mut budget = EXACT_COUNT_BUDGET;
    while !rest.is_empty() {
        if budget == 0 {
            return n.saturating_add(approx_tokens(rest.len()));
        }
        let mut cut = ENCODE_SLICE_BYTES.min(rest.len());
        while !rest.is_char_boundary(cut) {
            cut += 1;
        }
        let (head, tail) = rest.split_at(cut);
        let counted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            bpe.encode_ordinary(head).len()
        }))
        .map(clamp)
        .unwrap_or_else(|_| approx_tokens(head.len()));
        n = n.saturating_add(counted);
        budget = budget.saturating_sub(cut);
        rest = tail;
    }
    n
}

/// 计数文本为纯文本（无消息开销）— 完成侧的规则
pub fn count_text(model: &str, text: &str) -> u32 {
    enc(bpe_for(model), text)
}

/// 估算聊天请求的 prompt token 数
pub fn count_chat_prompt(model: &str, req: &ChatFormat) -> u32 {
    count_chat_prompt_with_bpe(bpe_for(model), req)
}

fn count_chat_prompt_with_bpe(bpe: &CoreBPE, req: &ChatFormat) -> u32 {
    let mut n: u32 = 0;
    for m in &req.messages {
        let role = match m.role {
            crate::bridge::Role::System => "system",
            crate::bridge::Role::User => "user",
            crate::bridge::Role::Assistant => "assistant",
            crate::bridge::Role::Tool => "tool",
        };
        n = n.saturating_add(TOKENS_PER_MESSAGE);
        n = n.saturating_add(enc(bpe, role));
        if let Some(text) = m.content.as_deref() {
            n = n.saturating_add(enc(bpe, text));
        }
    }
    n.saturating_add(REPLY_PRIMING)
}

// Deliberately only short, plain printable ASCII messages for this experiment.
fn eligible_for_inline(req: &ChatFormat) -> bool {
    if req.messages.is_empty() || req.messages.len() > 4 || req.tools.is_some() {
        return false;
    }
    let mut remaining = 256;
    for message in &req.messages {
        let Some(text) = message.content.as_deref() else {
            return false;
        };
        if text.len() > remaining
            || !text.bytes().all(|byte| (b' '..=b'~').contains(&byte))
            || message.role == crate::bridge::Role::Tool
            || message.content_blocks.is_some()
            || message.name.is_some()
            || message.tool_call_id.is_some()
            || message.tool_calls.is_some()
            || message.reasoning.is_some()
        {
            return false;
        }
        remaining -= text.len();
    }
    true
}

pub(crate) fn try_inline_short_chat_prompt(model: &str, req: &ChatFormat) -> Option<u32> {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    if !*ENABLED
        .get_or_init(|| std::env::var("AIGX_INLINE_SHORT_PROMPT_ESTIMATE").as_deref() == Ok("1"))
    {
        return None;
    }
    // Never initialize or wait for the tokenizer on the request worker.
    // This slot is published only after the existing cl100k singleton loaded.
    let bpe = *CL100K_READY.get()?;
    if model.len() > 128
        || !eligible_for_inline(req)
        || !matches!(get_tokenizer(model), Some(Tokenizer::Cl100kBase) | None)
    {
        return None;
    }
    let _inline =
        crate::metrics::sample_gateway_phase(crate::metrics::GatewayPhase::PromptEstimateInline);
    Some(count_chat_prompt_with_bpe(bpe, req))
}

/// 在阻塞线程池执行聊天 prompt 估算，避免 BPE 编码占用 tokio worker。
///
/// `count_chat_prompt` 是纯 CPU（每 64KB 切片一次正则编码，1MiB 提示
/// ≈ 16 切片）：在 async 上下文同步调用会阻塞当前 worker 数毫秒到数十
/// 毫秒。输入用请求快照 `Arc<ChatFormat>`：spawn_blocking 只 clone Arc，
/// 不深拷贝消息树（此前还有一个按值传 `ChatFormat` 的重载，除自测外无
/// 消费方，已删）。join 失败（运行时关闭边缘）回退 0，与 `enc` 内部
/// catch_unwind 的防御口径一致。
pub async fn count_chat_prompt_blocking_arc(model: String, req: Arc<ChatFormat>) -> u32 {
    tokio::task::spawn_blocking(move || count_chat_prompt(&model, &req))
        .await
        .unwrap_or_default()
}

/// Same count and join fallback as the normal path; only used for the existing
/// prompt-estimate sample cohort. Queue includes blocking-worker scheduling.
pub(crate) async fn count_chat_prompt_blocking_arc_sampled(
    model: String,
    req: Arc<ChatFormat>,
) -> u32 {
    let queued_at = std::time::Instant::now();
    match tokio::task::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let count = count_chat_prompt(&model, &req);
        (count, started, std::time::Instant::now())
    })
    .await
    {
        Ok((count, started, finished)) => {
            let resumed = std::time::Instant::now();
            crate::metrics::record_prompt_estimate_parts(
                started.duration_since(queued_at),
                finished.duration_since(started),
                resumed.duration_since(finished),
            );
            count
        }
        Err(_) => 0,
    }
}

/// 在阻塞线程池执行纯文本估算（同 [`count_chat_prompt_blocking_arc`]）。
pub async fn count_text_blocking(model: String, text: String) -> u32 {
    tokio::task::spawn_blocking(move || count_text(&model, &text))
        .await
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{ChatMessage, Role};

    #[test]
    fn count_text_plain() {
        assert_eq!(count_text("gpt-4", ""), 0);
        // cl100k_base: "Hello" + " world" = 2 tokens
        assert_eq!(count_text("gpt-4", "Hello world"), 2);
        assert_eq!(count_text("some-proxy-model", "Hello world"), 2);
    }

    #[test]
    fn adversarial_whitespace_run_does_not_panic() {
        let evil = " ".repeat(1 << 20) + "x";
        let n = count_text("gpt-4", &evil);
        assert!(n > 0, "a 1 MiB run must still produce a count, got {n}");
    }

    #[test]
    fn push_capped_is_a_hard_cap() {
        let mut buf = String::new();
        push_capped(&mut buf, &"a".repeat(OUTPUT_ACCUMULATION_CAP - 1));
        push_capped(&mut buf, "汉汉汉");
        assert!(buf.len() <= OUTPUT_ACCUMULATION_CAP);
        assert!(buf.is_char_boundary(buf.len()));
    }

    #[test]
    fn chat_prompt_counts_cookbook_overhead() {
        let req = ChatFormat {
            model: "gpt-4".into(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("Hello".into()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        // 3 (per-message) + 1 ("user") + 1 ("Hello") + 3 (reply priming) = 8
        assert_eq!(count_chat_prompt("gpt-4", &req), 8);
    }

    #[test]
    fn encoding_selection_falls_back_to_cl100k() {
        // Unknown / non-OpenAI models fall back to cl100k_base.
        assert_eq!(count_text("claude-sonnet-4-5", "Hello world"), 2);
        assert_eq!(count_text("", "Hello world"), 2);
    }

    /// spawn_blocking 包装与同步计数逐字一致（P1 性能项硬约束：计数结果不变）。
    #[tokio::test]
    async fn blocking_wrappers_match_sync_counts() {
        use crate::bridge::ChatFormat;
        let req = ChatFormat {
            model: "gpt-4".into(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("Hello".into()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let sync_n = count_chat_prompt("gpt-4", &req);
        assert!(eligible_for_inline(&req));
        assert_eq!(
            count_chat_prompt_with_bpe(tiktoken_rs::cl100k_base_singleton(), &req),
            sync_n
        );
        let mut input = req.clone();
        input.messages = vec![ChatMessage::user("a".repeat(64)); 4];
        assert!(eligible_for_inline(&input));
        input.messages[3].content = Some("a".repeat(65));
        assert!(!eligible_for_inline(&input));
        input.messages[3].content = Some("a".repeat(64));
        input.messages.push(ChatMessage::user(""));
        assert!(!eligible_for_inline(&input));
        input.messages = vec![ChatMessage::user("你好")];
        assert!(!eligible_for_inline(&input));
        input.messages[0].content = Some("plain".into());
        input.messages[0].content_blocks = Some(vec![serde_json::json!({"type":"image_url"})]);
        assert!(!eligible_for_inline(&input));
        let req = Arc::new(req);
        let blocking_arc = count_chat_prompt_blocking_arc("gpt-4".into(), Arc::clone(&req)).await;
        assert_eq!(sync_n, blocking_arc, "Arc 变体估算必须逐字一致");
        let sampled = count_chat_prompt_blocking_arc_sampled("gpt-4".into(), req).await;
        assert_eq!(sync_n, sampled, "分段采样不能改变估算");

        // 长文本（跨多个 64KB 切片）也必须一致——切片边界不改变计数
        let long = "hello world 你好 ".repeat(20_000); // ~320KB，跨 5 个切片
        let sync_t = count_text("gpt-4", &long);
        let blocking_t = count_text_blocking("gpt-4".into(), long).await;
        assert_eq!(sync_t, blocking_t, "文本估算必须逐字一致");
    }
}
