//! Host-side protocol conversion for `protocol.request` / `protocol.open` /
//! `protocol.push` / `protocol.close` (`protocol.convert.v1`).
//!
//! The converter never performs network I/O: it converts OpenAI chat request
//! bodies into Anthropic/Responses request bodies and converts upstream
//! Anthropic/Responses/Gemini SSE streams into OpenAI chat-completions SSE
//! frames. `chat` streams pass through unchanged after SSE validation. All
//! limits mirror the A2A host contract (8 converters/call, 64 KiB chunk,
//! 4 MiB output, 64 MiB stream, 1 MiB event) and every stream must terminate
//! with a real terminal event.

#![allow(clippy::collapsible_if)]
use std::collections::HashMap;

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::host::HostFailure;

pub const MAX_CONVERTERS: usize = 8;
pub const MAX_CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STREAM_BYTES: usize = 64 * 1024 * 1024;
const MAX_EVENT_BYTES: usize = 1024 * 1024;

fn bad_params(message: &str) -> HostFailure {
    HostFailure::bad_params(message)
}

fn limited(message: &str) -> HostFailure {
    HostFailure::new("plugin_resource_limit", message)
}

fn protocol_error(message: &str) -> HostFailure {
    HostFailure::new("protocol", message)
}

fn fields(params: &Value, required: &[&str], optional: &[&str]) -> Result<(), HostFailure> {
    let Some(object) = params.as_object() else {
        return Err(bad_params(
            "protocol conversion params must be a JSON object",
        ));
    };
    if required.iter().any(|key| !object.contains_key(*key))
        || object
            .keys()
            .any(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
    {
        return Err(bad_params(
            "protocol conversion params are missing fields or contain unknown fields",
        ));
    }
    Ok(())
}

fn text<'a>(params: &'a Value, key: &str, max: usize) -> Result<&'a str, HostFailure> {
    params[key]
        .as_str()
        .filter(|value| value.len() <= max && !value.chars().any(char::is_control))
        .ok_or_else(|| bad_params("protocol conversion text field is invalid or too long"))
}

fn parse_protocol(params: &Value, streaming: bool) -> Result<String, HostFailure> {
    let value = text(params, "protocol", 32)?;
    if matches!(value, "chat" | "anthropic" | "responses") || (streaming && value == "gemini") {
        Ok(value.to_string())
    } else {
        Err(HostFailure::new(
            "unsupported",
            "unsupported protocol conversion",
        ))
    }
}

fn json_size(value: &Value) -> Result<(), HostFailure> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| bad_params("protocol conversion content is not serializable"))?;
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(limited(
            "protocol conversion request or result exceeds 4 MiB",
        ));
    }
    Ok(())
}

fn content_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(""),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn parse_data_uri(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.split(';').next()?.trim();
    if !meta.contains(";base64") || !mime.starts_with("image/") {
        return None;
    }
    Some((mime.to_string(), data.to_string()))
}

fn convert_anthropic_tools(body: &Value) -> Option<Value> {
    let tools = body.get("tools")?.as_array()?;
    if tools.is_empty() {
        return None;
    }
    let mut converted = Vec::new();
    for tool in tools {
        let Some(function) = tool.get("function") else {
            continue;
        };
        let name = function.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let mut item = Map::new();
        item.insert("name".to_string(), json!(name));
        if let Some(description) = function.get("description").and_then(Value::as_str) {
            item.insert("description".to_string(), json!(description));
        }
        item.insert(
            "input_schema".to_string(),
            function
                .get("parameters")
                .cloned()
                .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
        );
        converted.push(Value::Object(item));
    }
    (!converted.is_empty()).then_some(Value::Array(converted))
}

fn openai_to_anthropic_request(body: &Value, model: &str) -> Result<Value, HostFailure> {
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| bad_params("protocol conversion request requires messages"))?;
    let mut system_parts: Vec<String> = Vec::new();
    let mut converted = Vec::new();
    for message in messages {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");
        let content = message.get("content").unwrap_or(&Value::Null);
        match role {
            "system" | "developer" => {
                let text = content_text(content);
                if !text.is_empty() {
                    system_parts.push(text);
                }
            }
            "tool" => {
                let tool_use_id = message
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                converted.push(json!({
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_use_id,
                        "content": content_text(content),
                    }]
                }));
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if let Some(text) = content.as_str() {
                    if !text.is_empty() {
                        blocks.push(json!({"type": "text", "text": text}));
                    }
                } else if let Some(parts) = content.as_array() {
                    for part in parts {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                blocks.push(json!({"type": "text", "text": text}));
                            }
                        }
                    }
                }
                if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let function = call.get("function").cloned().unwrap_or(Value::Null);
                        let arguments = function
                            .get("arguments")
                            .and_then(Value::as_str)
                            .unwrap_or("{}");
                        let input: Value =
                            serde_json::from_str(arguments).unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": call.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
                            "input": input,
                        }));
                    }
                }
                converted.push(json!({"role": "assistant", "content": blocks}));
            }
            _ => {
                if let Some(text) = content.as_str() {
                    converted.push(json!({"role": "user", "content": text}));
                } else if let Some(parts) = content.as_array() {
                    let mut blocks = Vec::new();
                    for part in parts {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            blocks.push(json!({"type": "text", "text": text}));
                        } else if part.get("type").and_then(Value::as_str) == Some("image_url") {
                            if let Some(url) = part
                                .get("image_url")
                                .and_then(|image| image.get("url"))
                                .and_then(Value::as_str)
                            {
                                if let Some((media_type, data)) = parse_data_uri(url) {
                                    blocks.push(json!({
                                        "type": "image",
                                        "source": {
                                            "type": "base64",
                                            "media_type": media_type,
                                            "data": data,
                                        }
                                    }));
                                }
                            }
                        }
                    }
                    converted.push(json!({"role": "user", "content": blocks}));
                } else {
                    converted.push(json!({"role": "user", "content": content_text(content)}));
                }
            }
        }
    }
    let max_tokens = body
        .get("max_completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| body.get("max_tokens").and_then(Value::as_u64))
        .unwrap_or(4096);
    let mut result = Map::new();
    result.insert("model".to_string(), json!(model));
    result.insert("max_tokens".to_string(), json!(max_tokens));
    result.insert("messages".to_string(), Value::Array(converted));
    if !system_parts.is_empty() {
        result.insert("system".to_string(), json!(system_parts.join("\n\n")));
    }
    if let Some(stream) = body.get("stream").and_then(Value::as_bool) {
        result.insert("stream".to_string(), json!(stream));
    }
    if let Some(tools) = convert_anthropic_tools(body) {
        result.insert("tools".to_string(), tools);
    }
    if let Some(temperature) = body.get("temperature").and_then(Value::as_f64) {
        result.insert("temperature".to_string(), json!(temperature));
    }
    if let Some(top_p) = body.get("top_p").and_then(Value::as_f64) {
        result.insert("top_p".to_string(), json!(top_p));
    }
    Ok(Value::Object(result))
}

fn convert_responses_tools(body: &Value) -> Option<Value> {
    let tools = body.get("tools")?.as_array()?;
    if tools.is_empty() {
        return None;
    }
    let mut converted = Vec::new();
    for tool in tools {
        let Some(function) = tool.get("function") else {
            continue;
        };
        let name = function.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let mut item = Map::new();
        item.insert("type".to_string(), json!("function"));
        item.insert("name".to_string(), json!(name));
        if let Some(description) = function.get("description").and_then(Value::as_str) {
            item.insert("description".to_string(), json!(description));
        }
        item.insert(
            "parameters".to_string(),
            function
                .get("parameters")
                .cloned()
                .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
        );
        converted.push(Value::Object(item));
    }
    (!converted.is_empty()).then_some(Value::Array(converted))
}

fn openai_to_responses_request(body: &Value, model: &str) -> Result<Value, HostFailure> {
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| bad_params("protocol conversion request requires messages"))?;
    let mut instructions: Vec<String> = Vec::new();
    let mut input = Vec::new();
    for message in messages {
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("user");
        let content = message.get("content").unwrap_or(&Value::Null);
        match role {
            "system" | "developer" => {
                let text = content_text(content);
                if !text.is_empty() {
                    instructions.push(text);
                }
            }
            "tool" => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": message.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                    "output": content_text(content),
                }));
            }
            "assistant" => {
                if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let function = call.get("function").cloned().unwrap_or(Value::Null);
                        input.push(json!({
                            "type": "function_call",
                            "call_id": call.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
                            "arguments": function.get("arguments").and_then(Value::as_str).unwrap_or("{}"),
                        }));
                    }
                }
                let text = content_text(content);
                if !text.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": text}],
                    }));
                }
            }
            _ => {
                let text = content_text(content);
                input.push(json!({
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": text}],
                }));
            }
        }
    }
    let max_output_tokens = body
        .get("max_completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| body.get("max_tokens").and_then(Value::as_u64));
    let mut result = Map::new();
    result.insert("model".to_string(), json!(model));
    result.insert("input".to_string(), Value::Array(input));
    if !instructions.is_empty() {
        result.insert("instructions".to_string(), json!(instructions.join("\n\n")));
    }
    if let Some(max_output_tokens) = max_output_tokens {
        result.insert("max_output_tokens".to_string(), json!(max_output_tokens));
    }
    if let Some(stream) = body.get("stream").and_then(Value::as_bool) {
        result.insert("stream".to_string(), json!(stream));
    }
    if let Some(tools) = convert_responses_tools(body) {
        result.insert("tools".to_string(), tools);
    }
    if let Some(temperature) = body.get("temperature").and_then(Value::as_f64) {
        result.insert("temperature".to_string(), json!(temperature));
    }
    Ok(Value::Object(result))
}

/// Convert an OpenAI chat request body for the requested protocol. Returns the
/// converted request body object itself (no wrapper).
pub fn convert_request(params: &Value) -> Result<Value, HostFailure> {
    fields(params, &["protocol", "body", "model"], &[])?;
    let protocol = parse_protocol(params, false)?;
    let model = text(params, "model", 512)?;
    let body = &params["body"];
    let Some(object) = body.as_object() else {
        return Err(bad_params("protocol conversion body must be a JSON object"));
    };
    for key in ["messages", "tools"] {
        if object.get(key).is_some_and(|value| {
            value
                .as_array()
                .is_none_or(|items| items.iter().any(|item| !item.is_object()))
        }) {
            return Err(bad_params(
                "protocol conversion messages and tools must be arrays of objects",
            ));
        }
    }
    json_size(body)?;
    let result = match protocol.as_str() {
        "chat" => {
            let mut cloned = object.clone();
            cloned.insert("model".to_string(), json!(model));
            Value::Object(cloned)
        }
        "anthropic" => openai_to_anthropic_request(body, model)?,
        "responses" => openai_to_responses_request(body, model)?,
        _ => {
            return Err(HostFailure::new(
                "unsupported",
                "unsupported protocol conversion",
            ))
        }
    };
    if !result.is_object() {
        return Err(protocol_error(
            "protocol conversion did not produce an object",
        ));
    }
    json_size(&result)?;
    Ok(result)
}

/// One streaming protocol converter owned by a single invocation.
pub struct ProtocolConverter {
    pub id: String,
    protocol: String,
    model: String,
    line: Vec<u8>,
    event_bytes: usize,
    total_bytes: usize,
    terminal: bool,
    done_sent: bool,
    finish_sent: bool,
    tool_index: u64,
    chat_choices: HashMap<u64, bool>,
}

impl ProtocolConverter {
    pub fn new(id: String, protocol: String, model: String) -> Self {
        Self {
            id,
            protocol,
            model,
            line: Vec::new(),
            event_bytes: 0,
            total_bytes: 0,
            terminal: false,
            done_sent: false,
            finish_sent: false,
            tool_index: 0,
            chat_choices: HashMap::new(),
        }
    }

    fn chunk(&self, delta: Value, finish_reason: Option<&str>, usage: Option<Value>) -> Value {
        let mut chunk = json!({
            "id": self.id.as_str(),
            "object": "chat.completion.chunk",
            "created": crate::clock::now_ms() / 1000,
            "model": self.model.as_str(),
            "choices": [{
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }],
        });
        if let Some(usage) = usage {
            chunk["usage"] = usage;
        }
        chunk
    }

    fn frame(chunk: &Value) -> String {
        format!("data: {}\n\n", chunk)
    }

    fn error_frame(&self, message: &str) -> String {
        format!("data: {}\n\n", json!({"error": {"message": message}}))
    }

    fn map_finish_reason(reason: &str) -> &'static str {
        match reason {
            "end_turn" | "stop" | "STOP" => "stop",
            "max_tokens" | "MAX_TOKENS" | "length" => "length",
            "tool_use" | "tool_calls" | "FUNCTION_CALL" => "tool_calls",
            "content_filter" | "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" => {
                "content_filter"
            }
            _ => "stop",
        }
    }

    fn observe_chat(&mut self, value: &Value) {
        if value.get("error").is_some_and(|error| !error.is_null()) {
            self.terminal = true;
        }
        let Some(choices) = value.get("choices").and_then(Value::as_array) else {
            return;
        };
        for (position, choice) in choices.iter().enumerate() {
            let index = match choice.get("index") {
                None | Some(Value::Null) => position as u64,
                Some(index) => match index.as_u64() {
                    Some(index) => index,
                    None => continue,
                },
            };
            let finished = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .is_some_and(|reason| !reason.trim().is_empty());
            let slot = self.chat_choices.entry(index).or_insert(false);
            *slot |= finished;
        }
    }

    fn process_anthropic_event(&mut self, value: &Value, frames: &mut Vec<String>) {
        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "message_start" => {
                let delta = json!({"role": "assistant"});
                frames.push(Self::frame(&self.chunk(delta, None, None)));
            }
            "content_block_start" => {
                if let Some(block) = value.get("content_block") {
                    match block.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" => {
                            if let Some(text) = block
                                .get("text")
                                .and_then(Value::as_str)
                                .filter(|text| !text.is_empty())
                            {
                                frames.push(Self::frame(&self.chunk(
                                    json!({"content": text}),
                                    None,
                                    None,
                                )));
                            }
                        }
                        "tool_use" => {
                            let index = value
                                .get("index")
                                .and_then(Value::as_u64)
                                .unwrap_or(self.tool_index);
                            self.tool_index = index;
                            frames.push(Self::frame(&self.chunk(
                                json!({"tool_calls": [{
                                    "index": index,
                                    "id": block.get("id").and_then(Value::as_str).unwrap_or(""),
                                    "type": "function",
                                    "function": {
                                        "name": block.get("name").and_then(Value::as_str).unwrap_or(""),
                                        "arguments": "",
                                    }
                                }]}),
                                None,
                                None,
                            )));
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                if let Some(delta) = value.get("delta") {
                    match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text_delta" => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                if !text.is_empty() {
                                    frames.push(Self::frame(&self.chunk(
                                        json!({"content": text}),
                                        None,
                                        None,
                                    )));
                                }
                            }
                        }
                        "input_json_delta" => {
                            if let Some(partial) = delta.get("partial_json").and_then(Value::as_str)
                            {
                                if !partial.is_empty() {
                                    frames.push(Self::frame(&self.chunk(
                                        json!({"tool_calls": [{
                                            "index": self.tool_index,
                                            "function": {"arguments": partial}
                                        }]}),
                                        None,
                                        None,
                                    )));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                let finish = value
                    .get("delta")
                    .and_then(|delta| delta.get("stop_reason"))
                    .and_then(Value::as_str)
                    .map(Self::map_finish_reason);
                let usage = value
                    .get("usage")
                    .and_then(|usage| usage.get("output_tokens"))
                    .and_then(Value::as_u64)
                    .map(|tokens| json!({"completion_tokens": tokens}));
                if finish.is_some() {
                    self.finish_sent = true;
                    frames.push(Self::frame(&self.chunk(json!({}), finish, usage)));
                }
            }
            "message_stop" => {
                if !self.finish_sent {
                    self.finish_sent = true;
                    frames.push(Self::frame(&self.chunk(json!({}), Some("stop"), None)));
                }
                self.terminal = true;
            }
            "error" => {
                frames.push(self.error_frame("upstream anthropic stream error"));
                self.terminal = true;
            }
            _ => {}
        }
    }

    fn process_responses_event(&mut self, value: &Value, frames: &mut Vec<String>) {
        let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "response.created" => {
                frames.push(Self::frame(&self.chunk(
                    json!({"role": "assistant"}),
                    None,
                    None,
                )));
            }
            "response.output_text.delta" => {
                if let Some(text) = value.get("delta").and_then(Value::as_str) {
                    if !text.is_empty() {
                        frames.push(Self::frame(&self.chunk(
                            json!({"content": text}),
                            None,
                            None,
                        )));
                    }
                }
            }
            "response.output_item.added" => {
                if let Some(item) = value.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        let index = value
                            .get("output_index")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        frames.push(Self::frame(&self.chunk(
                            json!({"tool_calls": [{
                                "index": index,
                                "id": item.get("call_id").or_else(|| item.get("id")).and_then(Value::as_str).unwrap_or(""),
                                "type": "function",
                                "function": {
                                    "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                                    "arguments": "",
                                }
                            }]}),
                            None,
                            None,
                        )));
                    }
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(text) = value.get("delta").and_then(Value::as_str) {
                    if !text.is_empty() {
                        let index = value
                            .get("output_index")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        frames.push(Self::frame(&self.chunk(
                            json!({"tool_calls": [{
                                "index": index,
                                "function": {"arguments": text}
                            }]}),
                            None,
                            None,
                        )));
                    }
                }
            }
            "response.completed" => {
                let usage = value
                    .get("response")
                    .and_then(|response| response.get("usage"))
                    .map(|usage| {
                        json!({
                            "prompt_tokens": usage.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
                            "completion_tokens": usage.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
                        })
                    });
                self.finish_sent = true;
                frames.push(Self::frame(&self.chunk(json!({}), Some("stop"), usage)));
                self.terminal = true;
            }
            "response.incomplete" => {
                self.finish_sent = true;
                frames.push(Self::frame(&self.chunk(json!({}), Some("length"), None)));
                self.terminal = true;
            }
            "response.failed" | "error" => {
                frames.push(self.error_frame("upstream responses stream error"));
                self.terminal = true;
            }
            _ => {}
        }
    }

    fn process_gemini_event(&mut self, value: &Value, frames: &mut Vec<String>) {
        let inner = value
            .get("response")
            .filter(|response| response.is_object())
            .unwrap_or(value);
        if inner.get("error").is_some_and(|error| !error.is_null()) {
            frames.push(self.error_frame("upstream gemini stream error"));
            self.terminal = true;
            return;
        }
        if let Some(candidates) = inner.get("candidates").and_then(Value::as_array) {
            for candidate in candidates {
                if let Some(parts) = candidate
                    .get("content")
                    .and_then(|content| content.get("parts"))
                    .and_then(Value::as_array)
                {
                    for part in parts {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                frames.push(Self::frame(&self.chunk(
                                    json!({"content": text}),
                                    None,
                                    None,
                                )));
                            }
                        }
                    }
                }
                if let Some(reason) = candidate
                    .get("finishReason")
                    .and_then(Value::as_str)
                    .filter(|reason| !reason.is_empty())
                {
                    let usage = inner
                        .get("usageMetadata")
                        .map(|usage| {
                            json!({
                                "prompt_tokens": usage.get("promptTokenCount").and_then(Value::as_u64).unwrap_or(0),
                                "completion_tokens": usage.get("candidatesTokenCount").and_then(Value::as_u64).unwrap_or(0),
                            })
                        });
                    self.finish_sent = true;
                    frames.push(Self::frame(&self.chunk(
                        json!({}),
                        Some(Self::map_finish_reason(reason)),
                        usage,
                    )));
                    self.terminal = true;
                }
            }
        }
    }

    fn process_line(&mut self, line: &str, frames: &mut Vec<String>) -> Result<(), HostFailure> {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty()
            || line.starts_with(':')
            || line.starts_with("event:")
            || line.starts_with("id:")
            || line.starts_with("retry:")
        {
            return Ok(());
        }
        let Some(data) = line.strip_prefix("data:") else {
            return Ok(());
        };
        let data = data.trim();
        if data.is_empty() {
            return Ok(());
        }
        if data == "[DONE]" {
            if self.protocol == "chat" {
                self.terminal = true;
                return Ok(());
            }
            if !self.terminal {
                return Err(protocol_error(
                    "upstream returned DONE before the protocol terminal event",
                ));
            }
            return Ok(());
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|_| bad_params("protocol conversion received invalid JSON event"))?;
        if !value.is_object() {
            return Err(bad_params(
                "protocol conversion event must be a JSON object",
            ));
        }
        match self.protocol.as_str() {
            "chat" => self.observe_chat(&value),
            "anthropic" => self.process_anthropic_event(&value, frames),
            "responses" => self.process_responses_event(&value, frames),
            "gemini" => self.process_gemini_event(&value, frames),
            _ => {}
        }
        Ok(())
    }

    fn feed_lines(&mut self, bytes: &[u8], frames: &mut Vec<String>) -> Result<(), HostFailure> {
        for &byte in bytes {
            self.event_bytes = self.event_bytes.saturating_add(1);
            if self.event_bytes > MAX_EVENT_BYTES {
                return Err(limited("protocol conversion event exceeds 1 MiB"));
            }
            if byte == b'\n' {
                let line = std::mem::take(&mut self.line);
                let text = std::str::from_utf8(&line)
                    .map_err(|_| bad_params("protocol conversion input is not valid UTF-8"))?;
                self.process_line(text, frames)?;
                if line.is_empty() || line.as_slice() == b"\r" {
                    self.event_bytes = 0;
                }
                self.line.clear();
            } else {
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn finish_line(&mut self, frames: &mut Vec<String>) -> Result<(), HostFailure> {
        if self.line.is_empty() {
            return Ok(());
        }
        let line = std::mem::take(&mut self.line);
        let text = std::str::from_utf8(&line)
            .map_err(|_| bad_params("protocol conversion input is not valid UTF-8"))?;
        self.process_line(text, frames)?;
        Ok(())
    }

    /// Feed one base64 chunk and return converted OpenAI chat SSE bytes.
    pub fn push(&mut self, data: &str, finish: bool) -> Result<Vec<u8>, HostFailure> {
        if data.len() > MAX_CHUNK_BYTES.div_ceil(3) * 4 {
            return Err(limited("protocol conversion input chunk exceeds 64 KiB"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| bad_params("protocol conversion input is not valid base64"))?;
        if bytes.len() > MAX_CHUNK_BYTES {
            return Err(limited("protocol conversion input chunk exceeds 64 KiB"));
        }
        if finish && !bytes.is_empty() {
            return Err(bad_params(
                "protocol conversion finish must carry empty data",
            ));
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        if self.total_bytes > MAX_STREAM_BYTES {
            return Err(limited("protocol conversion stream exceeds 64 MiB"));
        }
        let mut frames = Vec::new();
        if self.protocol == "chat" {
            self.feed_lines(&bytes, &mut frames)?;
            if finish {
                self.finish_line(&mut frames)?;
                if !self.terminal {
                    return Err(protocol_error(
                        "upstream stream ended without a terminal event",
                    ));
                }
            }
            return Ok(bytes);
        }
        self.feed_lines(&bytes, &mut frames)?;
        if finish {
            self.finish_line(&mut frames)?;
            if !self.terminal {
                return Err(protocol_error(
                    "upstream stream ended without a terminal event",
                ));
            }
            if !self.done_sent {
                frames.push("data: [DONE]\n\n".to_string());
                self.done_sent = true;
            }
        }
        let output: Vec<u8> = frames.into_iter().flat_map(String::into_bytes).collect();
        if output.len() > MAX_OUTPUT_BYTES {
            return Err(limited("protocol conversion output exceeds 4 MiB"));
        }
        Ok(output)
    }
}

/// Validate and open one streaming converter.
pub fn open_converter(
    params: &Value,
    provider: &str,
    account: &str,
    invocation: &str,
    count: usize,
) -> Result<ProtocolConverter, HostFailure> {
    fields(params, &["protocol", "model"], &["session"])?;
    let protocol = parse_protocol(params, true)?;
    let model = text(params, "model", 512)?.to_string();
    if params.get("session").is_some() {
        text(params, "session", 1024)?;
    }
    if count >= MAX_CONVERTERS {
        return Err(limited("protocol converters per call exceed 8"));
    }
    let mut random = [0u8; 16];
    getrandom::getrandom(&mut random)
        .map_err(|_| HostFailure::failed("system randomness unavailable"))?;
    let _ = (provider, account, invocation);
    let id = format!(
        "wasm-{}",
        random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    Ok(ProtocolConverter::new(id, protocol, model))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn convert_request_sets_model_and_anthropic_shape() {
        let chat = convert_request(&json!({
            "protocol": "chat",
            "model": "m-1",
            "body": {"messages": [{"role": "user", "content": "hi"}]}
        }))
        .unwrap();
        assert_eq!(chat["model"], json!("m-1"));
        let anthropic = convert_request(&json!({
            "protocol": "anthropic",
            "model": "m-2",
            "body": {
                "messages": [
                    {"role": "system", "content": "sys"},
                    {"role": "user", "content": "hello"}
                ],
                "max_tokens": 128,
                "stream": true
            }
        }))
        .unwrap();
        assert_eq!(anthropic["model"], json!("m-2"));
        assert_eq!(anthropic["system"], json!("sys"));
        assert_eq!(anthropic["max_tokens"], json!(128));
        assert_eq!(anthropic["stream"], json!(true));
        assert_eq!(anthropic["messages"][0]["content"], json!("hello"));
        let responses = convert_request(&json!({
            "protocol": "responses",
            "model": "m-3",
            "body": {"messages": [{"role": "user", "content": "hello"}]}
        }))
        .unwrap();
        assert_eq!(responses["input"][0]["role"], json!("user"));
        assert!(convert_request(&json!({
            "protocol": "gemini",
            "model": "m",
            "body": {"messages": []}
        }))
        .is_err());
    }

    #[test]
    fn anthropic_stream_converts_text_and_requires_terminal_event() {
        let mut converter = ProtocolConverter::new(
            "wasm-test".to_string(),
            "anthropic".to_string(),
            "m-1".to_string(),
        );
        let first = b"event: message_start\ndata: {\"type\":\"message_start\"}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n";
        let out = converter.push(&b64(first), false).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"content\":\"hi\""));
        // Finish without a terminal event must fail.
        assert!(converter.push("", true).is_err());
    }

    #[test]
    fn chat_stream_passes_through_and_requires_done() {
        let mut converter = ProtocolConverter::new(
            "wasm-test".to_string(),
            "chat".to_string(),
            "m-1".to_string(),
        );
        let chunk = b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":\"stop\"}]}\n\n";
        let out = converter.push(&b64(chunk), false).unwrap();
        assert_eq!(out, chunk);
        assert!(converter.push("", true).is_err());
        let done = b"data: [DONE]\n\n";
        let mut converter2 = ProtocolConverter::new(
            "wasm-test".to_string(),
            "chat".to_string(),
            "m-1".to_string(),
        );
        converter2.push(&b64(done), false).unwrap();
        assert!(converter2.push("", true).is_ok());
    }

    #[test]
    fn gemini_stream_emits_done_on_terminal_event() {
        let mut converter = ProtocolConverter::new(
            "wasm-test".to_string(),
            "gemini".to_string(),
            "m-1".to_string(),
        );
        let event = b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"yo\"}]},\"finishReason\":\"STOP\"}]}\n\n";
        let out = converter.push(&b64(event), false).unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("\"content\":\"yo\""));
        assert!(text.contains("\"finish_reason\":\"stop\""));
        let tail = converter.push("", true).unwrap();
        assert_eq!(String::from_utf8(tail).unwrap(), "data: [DONE]\n\n");
    }
}
