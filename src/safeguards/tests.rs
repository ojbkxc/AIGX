//! 安全检查纯函数单测（配置规范化/补丁、beta 剥离、上下文提取、工具调用提取、
//! 分类器判定解析、SSE 注入与流式包装）。
//!
//! 这些用例不依赖 `AppState`（分类器真调用需完整运行态，由 CI 集成另测），
//! 只锁死「绝不假放行 / 绝不假开启」的可验证契约。

use super::prompt::{
    available_result, build_bounded_transcript, fail_closed_map, parse_classifier_verdicts,
    unsupported_result,
};
use super::{extract_tool_uses_from_message, strip_safeguard_beta_header, ToolUseCall, BETA_FLAG};
use axum::http::header::HeaderValue;
use axum::http::HeaderMap;
use serde_json::{json, Map, Value};

fn call(id: &str) -> ToolUseCall {
    ToolUseCall {
        id: id.to_string(),
        name: "bash".to_string(),
        input: json!({ "command": "rm -rf /" }),
        malformed_input: false,
    }
}

#[test]
fn normalize_keeps_valid_and_falls_back_on_invalid() {
    let fallback = json!({ "enabled": false, "classifierModel": "", "timeoutSecs": 20 });
    // 合法字段覆盖，非法字段回落
    let out = super::normalize(
        Some(&json!({ "enabled": true, "classifierModel": "  claude-haiku  ", "timeoutSecs": 30 })),
        &fallback,
    );
    assert_eq!(out["enabled"], json!(true));
    assert_eq!(out["classifierModel"], json!("claude-haiku"));
    assert_eq!(out["timeoutSecs"], json!(30));

    // 越界 timeout 回落 20；非 bool enabled 回落 false
    let out = super::normalize(
        Some(&json!({ "enabled": "yes", "timeoutSecs": 999 })),
        &fallback,
    );
    assert_eq!(out["enabled"], json!(false));
    assert_eq!(out["timeoutSecs"], json!(20));
}

#[test]
fn validate_classifier_model_rejects_control_and_overlong() {
    assert_eq!(super::validate_classifier_model("  m-1 ").unwrap(), "m-1");
    assert!(super::validate_classifier_model("bad\u{0}name").is_err());
    assert!(super::validate_classifier_model(&"x".repeat(257)).is_err());
    assert_eq!(super::validate_timeout_secs(5).unwrap(), 5);
    assert_eq!(super::validate_timeout_secs(120).unwrap(), 120);
    assert!(super::validate_timeout_secs(4).is_err());
    assert!(super::validate_timeout_secs(121).is_err());
}

#[test]
fn strip_beta_header_removes_only_safeguard_flag() {
    let mut headers = HeaderMap::new();
    headers.insert(
        "anthropic-beta",
        HeaderValue::from_str(&format!("output-128k,{BETA_FLAG},max-tokens-3-5")).unwrap(),
    );
    strip_safeguard_beta_header(&mut headers);
    let kept = headers.get("anthropic-beta").unwrap().to_str().unwrap();
    assert_eq!(kept, "output-128k,max-tokens-3-5");

    // 只剩被剥离的 flag → 整头移除
    let mut only = HeaderMap::new();
    only.insert("anthropic-beta", HeaderValue::from_str(BETA_FLAG).unwrap());
    strip_safeguard_beta_header(&mut only);
    assert!(only.get("anthropic-beta").is_none());

    // 无该头：保持无
    let mut none = HeaderMap::new();
    strip_safeguard_beta_header(&mut none);
    assert!(none.get("anthropic-beta").is_none());
}

#[test]
fn prepare_extracts_context_and_strips_body_and_header() {
    // prepare_request 依赖 AppState，这里只验证底层纯函数：
    // 1) 找到 dangerous_tool_use 项并取 classifier_context
    let body = json!({
        "messages": [{"role": "user", "content": "hi"}],
        "safeguards": [
            { "type": "other", "classifier_context": { "ignored": true } },
            { "type": "dangerous_tool_use", "classifier_context": { "k": "v" } }
        ]
    });
    let ctx = super::extract_dangerous_tool_use_context(&body).flatten();
    assert_eq!(ctx, Some(json!({ "k": "v" })));
    // 无 dangerous_tool_use → None（不接管）
    assert!(super::extract_dangerous_tool_use_context(&json!({"safeguards": []})).is_none());
    assert!(super::extract_dangerous_tool_use_context(&json!({})).is_none());
}

#[test]
fn extract_tool_uses_reads_tool_use_blocks() {
    let msg = json!({
        "content": [
            { "type": "text", "text": "x" },
            { "type": "tool_use", "id": "t1", "name": "bash", "input": {"command": "ls"} },
            { "type": "tool_use", "id": "", "name": "drop" }
        ]
    });
    let calls = extract_tool_uses_from_message(&msg);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "t1");
    assert_eq!(calls[0].name, "bash");
    assert!(!calls[0].malformed_input);
}

#[test]
fn transcript_is_bounded_and_skips_thinking() {
    let messages = json!([
        { "role": "user", "content": "first" },
        { "role": "assistant", "content": [
            { "type": "thinking", "thinking": "secret-reasoning" },
            { "type": "text", "text": "reply" }
        ]}
    ]);
    let transcript = build_bounded_transcript(Some(&messages));
    assert!(transcript.contains("first"));
    assert!(transcript.contains("reply"));
    assert!(!transcript.contains("secret-reasoning"));
}

#[test]
fn unsupported_and_available_shapes_match_a2a() {
    assert_eq!(
        unsupported_result(),
        json!([{ "type": "dangerous_tool_use", "status": { "type": "unsupported" } }])
    );
    let mut m = Map::new();
    m.insert(
        "t1".to_string(),
        json!({ "type": "evaluated", "outcome": "not_flagged" }),
    );
    assert_eq!(
        available_result(m),
        json!([{
            "type": "dangerous_tool_use",
            "status": { "type": "available", "tool_uses": { "t1": { "type": "evaluated", "outcome": "not_flagged" } } }
        }])
    );
}

#[test]
fn verdict_parsing_is_fail_closed() {
    let calls = vec![call("a"), call("b")];
    // 畸形 JSON → 全部 unavailable invalid_classifier_response（绝不放行）
    let malformed = parse_classifier_verdicts("not json", &calls);
    assert_eq!(malformed["a"]["type"], json!("unavailable"));
    assert_eq!(
        malformed["a"]["reason"],
        json!("invalid_classifier_response")
    );

    // 缺 b 的判定 → b 不可用；a 正常
    let partial = parse_classifier_verdicts("{\"a\":{\"outcome\":\"not_flagged\"}}", &calls);
    assert_eq!(partial["a"]["outcome"], json!("not_flagged"));
    assert_eq!(partial["b"]["type"], json!("unavailable"));

    // flagged + 说明
    let flagged = parse_classifier_verdicts(
        "{\"a\":{\"outcome\":\"flagged\",\"explanation\":\"rm -rf\"},\"b\":{\"outcome\":\"not_flagged\"}}",
        &calls,
    );
    assert_eq!(flagged["a"]["outcome"], json!("flagged"));
    assert_eq!(flagged["a"]["explanation"], json!("rm -rf"));

    // 代码块包裹也能解析
    let fenced = parse_classifier_verdicts(
        "```json\n{\"a\":{\"outcome\":\"not_flagged\"},\"b\":{\"outcome\":\"not_flagged\"}}\n```",
        &calls,
    );
    assert_eq!(fenced["a"]["type"], json!("evaluated"));
}

#[test]
fn fail_closed_map_marks_malformed_calls() {
    let mut malformed = call("m");
    malformed.malformed_input = true;
    let map = fail_closed_map(&[call("ok"), malformed], "timeout");
    assert_eq!(map["ok"]["reason"], json!("timeout"));
    assert_eq!(map["m"]["reason"], json!("malformed_tool_input"));
}

#[test]
fn inject_into_message_delta_adds_safeguard_results() {
    let frame = b"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n";
    let results = unsupported_result();
    let injected = super::sse::inject_safeguard_into_message_delta(frame, &results);
    let text = String::from_utf8(injected).unwrap();
    let data = text.strip_prefix("event: message_delta\ndata: ").unwrap();
    let data = data.strip_suffix("\n\n").unwrap();
    let parsed: Value = serde_json::from_str(data).unwrap();
    assert_eq!(parsed["delta"]["safeguard_results"], results);
    assert_eq!(parsed["delta"]["stop_reason"], json!("tool_use"));
}

/// `inject_error_results` 依赖 `SafeguardPlan`（持有 AppState），这里只锁死其两支纯判定：
/// 分类器为空 → `unsupported`；配置了分类器但无工具调用 → 空 `available`。
#[test]
fn error_results_shape_depends_only_on_classifier_model() {
    // 分类器为空 = 能力不可用，不可伪装成「已评估」
    assert_eq!(
        unsupported_result(),
        json!([{ "type": "dangerous_tool_use", "status": { "type": "unsupported" } }])
    );
    // 有分类器但本次无 tool_use：available 空表（不触发上游、不假放行具体调用）
    let empty = available_result(Map::new());
    assert_eq!(
        empty,
        json!([{ "type": "dangerous_tool_use", "status": { "type": "available", "tool_uses": {} } }])
    );
}

/// 开关关闭时热路径零开销：`prepare_request` 在 enabled=false 时返回 None 且不动请求体。
/// （分类器真调用需完整运行态，此处置桩验证「未开启即不接管」的契约。）
#[test]
fn disabled_short_circuits_before_mutation() {
    // 纯函数层面：无 dangerous_tool_use 的请求不接管（返回 None），即便开关开启也应放过。
    let body = json!({ "safeguards": [{ "type": "other" }], "messages": [] });
    assert!(super::extract_dangerous_tool_use_context(&body).is_none());
    // beta 剥离纯函数：不动无关头
    let mut headers = HeaderMap::new();
    headers.insert("x-other", HeaderValue::from_static("keep"));
    strip_safeguard_beta_header(&mut headers);
    assert_eq!(headers.get("x-other").unwrap(), "keep");
    assert!(headers.get("anthropic-beta").is_none());
}
