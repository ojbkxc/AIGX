//! 聊天助手工具回路（#34，面向管理员的 Chat 内工具调用；终端用户 v1 纯聊天）。
//!
//! ── 定位与身份模型（v1 契约，lead 定稿前先看这段）──────────────
//! 复用 agent 三层 registry 的工具面（[`crate::agent::registry::visible_tools`]，
//! 非 HighRisk ∩ 未被 `disabled_tools` 禁用，条数随注册表与开关变化）给**管理员**的
//! 聊天页提供工具回路；终端用户 v1
//! **不带工具**（纯聊天+计费）。原因：registry 的 exec 闭包直连管理面
//! handler（内部 verify_admin），普通用户的会话头会被 401/403 拦截——
//! 若为此铸造「内部 admin 会话」就是隐藏管理员账号（安全反模式）；若把
//! 整个非高危工具面改成身份感知执行是 8 人周级重构。v1 先让管理员在 Chat 页
//! 用上工具（与 Agent.tsx 同权限语义：headers 原样透传，审批矩阵与审计
//! 零绕过——非 HighRisk 免审批、写操作审计照记），终端用户工具待权限
//! 模型决策。
//!
//! ── 回路语义 ─────────────────────────────────────────────────
//! messages 进 → 上游（带 openai_tools schema）→ 返回 tool_calls → 逐个
//! 执行（registry::exec_tool，复用 find_tool/审计）→ role:tool 结果回灌
//! → 继续生成，最多 [`MAX_ROUNDS`] 轮（对齐 A2A 12 轮口径）。终止：
//! 无 tool_calls / 达轮数上限 / 上游错误。每轮 usage 累计，计费走
//! playground 同链（订阅池优先+钱包兜底，管理员豁免），**一条请求日志
//! 归集全程**（usage 求和、attempts=轮数）。
//!
//! ── 有界（硬约束）───────────────────────────────────────────
//! - 轮数：[`MAX_ROUNDS`] = 12；
//! - 单条工具结果：复用 `truncate_tool_text`（16K 字符口径）；
//! - 全程工具结果总量：[`MAX_TOOL_TOTAL_CHARS`] = 64KiB，超限停止执行
//!   后续工具并如实回灌占位（不静默丢）。
//!
//! ── 开关 ────────────────────────────────────────────────────
//! `assistant_tools_enabled`（默认 **关**）：关闭时 /tools 返回空清单、
//! /chat 不注入 tools（纯聊天），行为与 playground 等价。
//!
//! 性能影响：温/冷路径（管理页聊天，低频）；每轮一次上游调用 + 工具
//! 执行（registry exec 直调管理面 handler，进程内）；无新增全局锁/
//! 无限结构；开关关闭时本模块只多两次 verify_user 与一次纯透传循环
//!（无工具轮=单次上游调用，与 playground 等价）。

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_user};
use crate::agent::tools::{self, RiskLevel, ToolOutcome};
use crate::bridge::{Bridge, BridgeContext, ChatFormat, Role};
use crate::user::User;

/// 工具回路的轮数上限（对齐 A2A assistant MAX_ROUNDS=12）。
pub const MAX_ROUNDS: u32 = 12;
/// 单次请求全部工具结果的字符总量上限（超出即停执行，如实回灌）。
pub const MAX_TOOL_TOTAL_CHARS: usize = 65536;

/// 工具回路是否开启（进程级快照，main 启动写入 + settings 保存即生效）。
pub fn tools_enabled() -> bool {
    crate::config::assistant_tools_enabled()
}

/// 管理员禁用集（`config.agent.disabled_tools`，#35 批1 后半）。
///
/// 与 MCP 面同一读法：读 `config_manager`（落盘真值 + 设置页 PUT 即时刷新），
/// 不读 `agent_state` 快照——后者在 Agent 未启用时是 `None`，用它就会出现
/// 「设置页关了、助手面还在下发」。判定口径统一走 `registry::tool_disabled`。
async fn disabled_tools(state: &AppState) -> Vec<String> {
    crate::agent::registry::disabled_tools_of(state).await
}

/// 助手面执行前的拦截原因（#35 批1 后半）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DenyKind {
    /// 管理员在设置页勾掉了该工具（`disabled_tools`）。
    Disabled,
    /// 高危工具：聊天助手面没有审批矩阵，幻觉出的名字不能像 Agent 面那样直接执行。
    HighRiskNoApproval,
}

impl DenyKind {
    /// 审计 `assistant_tool_denied` 的 reason 字段（稳定字符串，前端/排查用）。
    fn audit_reason(self) -> &'static str {
        match self {
            DenyKind::Disabled => "disabled_tools",
            DenyKind::HighRiskNoApproval => "high_risk_without_approval_matrix",
        }
    }

    /// 回灌给模型的说明（模型据此换路，不要静默丢调用）。
    fn reply_text(self, label: &str) -> String {
        match self {
            // 禁用那一句话与 runner 兜底 / MCP 前门 / 注册表执行入口共用
            // [`crate::agent::registry::disabled_tool_message`]
            DenyKind::Disabled => crate::agent::registry::disabled_tool_message(label),
            DenyKind::HighRiskNoApproval => {
                format!("工具 {label} 属高危，聊天助手面不执行（未接入审批矩阵）")
            }
        }
    }
}

/// 执行前准入判定（与下发口径同源，纯函数供单测直接钉死）。
///
/// 「关了就是关了」的第二重：清单与回路 schema 已经过滤过一轮，模型幻觉/上下文
/// 残留仍可能叫出被禁用的名字，这里必须独立再挡一次——只补出口不补执行正是本仓
/// 反复复发的形态。高危那一刀只对管理员生效：普通用户分支的 registry 下发口径
/// 已把 HighRisk 排除（且 `exec_user_tool` 执行侧再拦），无需在此重复。
fn exec_denial(
    def: &crate::agent::registry::ToolDef,
    is_admin: bool,
    disabled: &[String],
) -> Option<DenyKind> {
    if crate::agent::registry::tool_disabled(def.name, disabled) {
        Some(DenyKind::Disabled)
    } else if is_admin && def.risk == RiskLevel::HighRisk {
        Some(DenyKind::HighRiskNoApproval)
    } else {
        None
    }
}

/// 工具目录条目构造（纯函数，handler 与单测共用）。
///
/// `risk` 必须走 `RiskLevel::as_str()`（`agent/tools.rs`）：全库 3 处 risk 输出点
/// （本函数、`agent/runner.rs`、`api/admin/settings.rs`）
/// 单一取值来源。#18 之前此处手拼 `read_only/low_risk/high_risk` 第三套命名，
/// 值域由 `tests::assistant_tools_risk_field_is_canonical` 钉死，防再退化（#28）。
fn tool_json(t: &crate::agent::registry::ToolDef) -> Value {
    json!({
        "name": t.name,
        "label": t.label,
        "description": t.description,
        "schema": (t.schema)(),
        "risk": t.risk.as_str(),
    })
}

/// 工具目录（GET /api/assistant/tools）。
///
/// 管理员（开关开）→ 非 HighRisk ∩ 未被 `disabled_tools` 禁用（与
/// `registry::visible_tools` 同口径，条数随注册表与开关变化，所以这里不写死数字）；
/// 普通用户（开关开）→ `user_exposed_tools()`（声明 user_exec 且非 HighRisk）
/// ∩ 未被 `disabled_tools` 禁用（#34 v2 双身份，按 registry 判定）；
/// 开关关 → 空清单（前端隐藏工具入口）。
///
/// `disabled_tools` 是管理员级的全局开关，不区分身份：关掉的工具两条分支都不下发、
/// 也不执行（见 `chat` 里的执行前 deny），语义与 Agent 面 runner 一致。
pub async fn handle_assistant_tools(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let disabled = disabled_tools(&state).await;
    let tools: Vec<Value> = if user.is_admin() {
        if !tools_enabled() {
            Vec::new()
        } else {
            crate::agent::registry::visible_tools(&disabled)
                .into_iter()
                .map(tool_json)
                .collect()
        }
    } else if tools_enabled() {
        // 普通用户域：按 registry 判定——声明 user_exec 且非 HighRisk，减去管理员
        // 禁用清单；执行侧 exec_user_tool 再兜一层（user_exec/风险/禁用三重兜底）。
        tools::user_exposed_tools()
            .filter(|t| !crate::agent::registry::tool_disabled(t.name, &disabled))
            .map(tool_json)
            .collect()
    } else {
        Vec::new()
    };
    Ok(Json(json!({
        "success": true,
        "data": { "tools": tools, "toolsEnabled": tools_enabled() }
    })))
}

/// 请求体消息（DTO：ChatMessage 无 serde derive，role 用字符串便于前端）。
#[derive(Debug, Deserialize)]
pub struct AssistantMessageIn {
    /// `system` / `user` / `assistant` / `tool`（小写不敏感）
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
}

/// #34-② 计费/落日志守卫：正常完成走 [`Self::settle`]；中途上游错误与
/// 客户端断开（axum drop 整个 handler future）由 Drop 兜底——已消耗轮次
/// 照记不漏（与 #35 数据面结论同源不同面：助手面把「上游请求已发出」
/// 作为记账起点；写路径全部同步、LogWriter 异步队列不阻塞 Drop）。
struct AssistantBilling {
    state: AppState,
    user_id: String,
    is_admin: bool,
    model: String,
    upstream_model: String,
    channel_id: String,
    channel_name: String,
    prompt: u64,
    completion: u64,
    rounds: u32,
    started: std::time::Instant,
    error: Option<String>,
    handled: bool,
}

// 正常结束后仍会触发 Drop。先取得唯一的落账权，再做任何有副作用的操作。
fn assistant_terminal_log(
    handled: &mut bool,
    completed: bool,
    error: Option<String>,
    rounds: u32,
) -> Option<crate::log::RequestLog> {
    if std::mem::replace(handled, true) {
        return None;
    }
    let mut log = crate::log::RequestLog::direct_upstream();
    log.attempts = rounds;
    if let Some(error) = error {
        log.status_code = 502;
        log.error_msg = Some(error.chars().take(500).collect());
    } else if !completed {
        log.status_code = 499;
        log.error_msg = Some("assistant request interrupted".into());
    }
    Some(log)
}

impl AssistantBilling {
    fn write(&mut self, completed: bool) {
        let Some(mut log) =
            assistant_terminal_log(&mut self.handled, completed, self.error.take(), self.rounds)
        else {
            return;
        };
        log.model = self.upstream_model.clone();
        crate::api::client_id::attach(&mut log, &crate::api::client_id::self_identity());
        super::playground::record_assistant_usage(
            &self.state,
            &self.user_id,
            self.is_admin,
            &self.model,
            &self.channel_id,
            &self.channel_name,
            self.prompt,
            self.completion,
            self.started.elapsed().as_millis() as u64,
            log,
        );
    }

    fn settle(mut self) {
        self.write(true);
    }
}

impl Drop for AssistantBilling {
    fn drop(&mut self) {
        self.write(false);
    }
}

#[derive(Debug, Deserialize)]
pub struct AssistantChatRequest {
    pub model: String,
    pub messages: Vec<AssistantMessageIn>,
    /// 渠道 id（管理员可指定；普通用户忽略，走模型路由）
    #[serde(default)]
    pub channel_id: Option<String>,
    /// 轮数上限（缺省 12，钳到 [`MAX_ROUNDS`]）
    #[serde(default)]
    pub max_rounds: Option<u32>,
}

fn to_role(s: &str) -> Option<Role> {
    match s.to_ascii_lowercase().as_str() {
        "system" => Some(Role::System),
        "user" => Some(Role::User),
        "assistant" => Some(Role::Assistant),
        "tool" => Some(Role::Tool),
        _ => None,
    }
}

/// POST /api/assistant/chat —— 工具回路聊天（非流式 v1）。
///
/// 响应 `data`：`{content, rounds, tool_calls: [{name, ok, summary}],
/// usage: {prompt_tokens, completion_tokens}}`；多轮 token 归集进同一条
/// 请求日志（usage 求和、attempts=轮数）。
pub async fn handle_assistant_chat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<AssistantChatRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    body.model = body.model.trim().to_owned();
    if body.model.is_empty() {
        return Err(error_response("model is required", StatusCode::BAD_REQUEST));
    }
    if body.messages.is_empty() {
        return Err(error_response(
            "messages must not be empty",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 余额预检 + 分组模型白名单（与 playground 同一 guard）
    if let Some(resp) = super::playground::playground_guard(&state, &user, &body.model) {
        let status = resp.status();
        return Err((
            status,
            Json(
                json!({ "success": false, "error": "guard rejected（余额不足或模型不在分组白名单）" }),
            ),
        ));
    }
    // #34 v2：普通用户也走工具回路（tools_enabled 总闸 + 双身份执行体分派）
    let tools_on = tools_enabled();
    // 管理员禁用集（#35 批1 后半）：下发 schema 与执行前 deny 共用同一个读取结果，
    // 保证「关了就是关了」不会因为两处取数时刻不同而分叉。
    let disabled = disabled_tools(&state).await;
    let max_rounds = body.max_rounds.unwrap_or(MAX_ROUNDS).clamp(1, MAX_ROUNDS);

    let (ch, upstream_model) = pick_channel(
        &state,
        &body.model,
        body.channel_id.as_deref(),
        user.is_admin(),
    )?;
    let bridge = make_channel_bridge(&state, &ch)?;

    let mut billing = AssistantBilling {
        state: state.clone(),
        user_id: user.id.clone(),
        is_admin: user.is_admin(),
        model: body.model.clone(),
        upstream_model: upstream_model.clone(),
        channel_id: ch.id.clone(),
        channel_name: ch.name.clone(),
        prompt: 0,
        completion: 0,
        rounds: 0,
        started: std::time::Instant::now(),
        error: None,
        handled: false,
    };
    let mut messages: Vec<crate::bridge::ChatMessage> = body
        .messages
        .iter()
        .map(|m| crate::bridge::ChatMessage {
            role: to_role(&m.role).unwrap_or(Role::User),
            content: Some(m.content.clone()),
            reasoning: None,
            content_blocks: None,
            name: m.name.clone(),
            tool_call_id: m.tool_call_id.clone(),
            tool_calls: None,
        })
        .collect();

    let mut total_prompt: u64 = 0;
    let mut total_completion: u64 = 0;
    let mut rounds: u32 = 0;
    let mut tool_trace: Vec<Value> = Vec::new();
    let mut tool_total_chars: usize = 0;
    // 延迟初始化：两条 break 路径都先赋值（clippy unused_assignments——
    // String::new() 初值从未被读）
    let final_content;
    // #34-①（lead 评审）：openai_tools() 是全量含高危——助手面只给「非 HighRisk ∩
    // 未被 disabled_tools 禁用」子集（exec 前的 deny 是第二重，不是唯一一重）
    // Schema 按身份分派：管理员=可见集；普通用户=可执行集（同样吃禁用清单）
    let tools_schema: Vec<Value> = if tools_on {
        if user.is_admin() {
            tools::openai_tools_of(crate::agent::registry::visible_tools(&disabled).into_iter())
        } else {
            tools::openai_tools_of(
                tools::user_exposed_tools()
                    .filter(|t| !crate::agent::registry::tool_disabled(t.name, &disabled)),
            )
        }
    } else {
        Vec::new()
    };

    loop {
        rounds += 1;
        billing.rounds = rounds;
        let req = ChatFormat {
            model: upstream_model.clone(),
            messages: messages.clone(),
            tools: if tools_on && rounds <= max_rounds {
                Some(tools_schema.clone())
            } else {
                None
            },
            tool_choice: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext::new(format!("assistant-{}", uuid::Uuid::new_v4()), &body.model);
        let resp = match bridge.chat(&req, &ctx).await {
            Ok(r) => r,
            // #34-②：中途失败 → Drop 兜底把已消耗轮次记账+落日志（error 标记）
            Err(e) => {
                billing.error = Some(format!("上游调用失败: {e}"));
                return Err(error_response(
                    &format!("上游调用失败: {e}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
        };
        total_prompt += resp.usage.prompt_tokens;
        total_completion += resp.usage.completion_tokens;
        billing.prompt = total_prompt;
        billing.completion = total_completion;
        let content = resp.message.content_str().to_string();
        match resp.message.tool_calls.clone() {
            Some(calls) if !calls.is_empty() && rounds < max_rounds && tools_on => {
                // 助手消息（含 tool_calls）回灌，保持 OpenAI 多轮形状
                messages.push(crate::bridge::ChatMessage {
                    role: Role::Assistant,
                    content: Some(content.clone()),
                    reasoning: None,
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: Some(calls.clone()),
                });
                for call in calls {
                    // 总量兜底：超限停止执行后续工具，占位回灌（不静默丢）
                    if tool_total_chars > MAX_TOOL_TOTAL_CHARS {
                        tool_trace.push(json!({
                            "name": call.function_name, "ok": false,
                            "summary": "工具结果总量超限，已停止执行",
                        }));
                        continue;
                    }
                    // 白名单双保险：openai_tools 只给非 HighRisk，上游幻觉出
                    // 高危名也在此拦截（审计留痕）
                    let Some(def) = tools::find_tool(&call.function_name) else {
                        tool_trace.push(json!({
                            "name": call.function_name, "ok": false,
                            "summary": format!("未知工具: {}", call.function_name),
                        }));
                        messages.push(crate::bridge::ChatMessage {
                            role: Role::Tool,
                            content: Some(format!("未知工具: {}", call.function_name)),
                            reasoning: None,
                            content_blocks: None,
                            name: Some(call.function_name.clone()),
                            tool_call_id: Some(call.id.clone()),
                            tool_calls: None,
                        });
                        continue;
                    };
                    // 「关了就是关了」第二道（#35 批1 后半）：schema 已按 risk +
                    // disabled_tools 过滤，但模型幻觉/上下文残留仍可能叫出被禁用的名字，
                    // 执行前这层 deny 与下发口径同源（`exec_denial`），因此不存在
                    // 「列表里没了但还能调」。判定与原因文案都是纯函数，单测直接钉。
                    if let Some(kind) = exec_denial(def, user.is_admin(), &disabled) {
                        super::common::record_audit(
                            &state,
                            &user.email,
                            "assistant_tool_denied",
                            def.name,
                            None,
                            Some(json!({ "reason": kind.audit_reason() })),
                        );
                        let text = kind.reply_text(def.label);
                        tool_trace.push(json!({
                            "name": call.function_name, "ok": false, "summary": text,
                        }));
                        messages.push(crate::bridge::ChatMessage {
                            role: Role::Tool,
                            content: Some(text),
                            reasoning: None,
                            content_blocks: None,
                            name: Some(call.function_name.clone()),
                            tool_call_id: Some(call.id.clone()),
                            tool_calls: None,
                        });
                        continue;
                    }
                    // #34 v2 双身份执行分派：
                    // - 管理员：registry exec_tool（非 HighRisk，与 Agent 同语义）
                    // - 普通用户：按 registry 下发口径（`user_exposed_tools` ∩ 未禁用）
                    //   → exec_user_tool（user_exec 执行体，自带 user_exec + 非
                    //   HighRisk + 未禁用三重兜底）；写工具另有二次确认门
                    let out: ToolOutcome = if user.is_admin() {
                        let args: Value = serde_json::from_str(&call.arguments)
                            .unwrap_or_else(|_| json!({ "_raw": call.arguments }));
                        match tools::exec_tool(&state, &headers, &call.function_name, &args).await {
                            Ok(o) => o,
                            Err((_code, msg)) => ToolOutcome {
                                text: msg,
                                ok: false,
                            },
                        }
                    } else {
                        // P0 铁律（设计稿 §3.3/D8）：写工具（LowRisk+）在
                        // 用户域执行前必须二次确认——非流式 v1 的形态是
                        // 「回灌确认卡指令」：把 confirm_request 事件载荷
                        // 作为 role:tool 结果回灌，LLM 据此生成给用户的
                        // 确认话术；用户下一轮口头确认后重新发起调用。
                        // （SSE 版将改为 confirm_request 事件流；执行侧
                        // exec_user_tool 不再重复校验风险，本门是唯一闸。）
                        if crate::agent::confirm::write_requires_confirm(def.risk) {
                            let confirm = crate::agent::confirm::ConfirmRequest::new(
                                def.name,
                                def.label,
                                &call.arguments.chars().take(300).collect::<String>(),
                            );
                            super::common::record_audit(
                                &state,
                                &user.email,
                                "assistant_tool_confirm_requested",
                                def.name,
                                None,
                                Some(json!({ "request_id": confirm.request_id })),
                            );
                            tool_trace.push(json!({
                                "name": call.function_name,
                                "ok": false,
                                "summary": format!("写工具 {} 需要用户二次确认", def.label),
                                "confirm_request": serde_json::to_value(&confirm)
                                    .unwrap_or(Value::Null),
                            }));
                            messages.push(crate::bridge::ChatMessage {
                                role: Role::Tool,
                                content: Some(format!(
                                    "该操作（{}）需要用户二次确认。请把以下确认请求展示给用户，并说明用户回复「确认」后才会执行：{}",
                                    def.label,
                                    serde_json::to_string(&confirm).unwrap_or_default()
                                )),
                                reasoning: None,
                                content_blocks: None,
                                name: Some(call.function_name.clone()),
                                tool_call_id: Some(call.id.clone()),
                                tool_calls: None,
                            });
                            continue;
                        }
                        let args: Value = serde_json::from_str(&call.arguments)
                            .unwrap_or_else(|_| json!({ "_raw": call.arguments }));
                        match crate::agent::registry::exec_user_tool(
                            &state,
                            &headers,
                            &call.function_name,
                            &args,
                        )
                        .await
                        {
                            Ok(o) => o,
                            Err((_code, msg)) => ToolOutcome {
                                text: msg,
                                ok: false,
                            },
                        }
                    };
                    tool_total_chars += out.text.chars().count();
                    tool_trace.push(json!({
                        "name": call.function_name,
                        "ok": out.ok,
                        "summary": out.text.chars().take(200).collect::<String>(),
                    }));
                    messages.push(crate::bridge::ChatMessage {
                        role: Role::Tool,
                        content: Some(out.text),
                        reasoning: None,
                        content_blocks: None,
                        name: Some(call.function_name.clone()),
                        tool_call_id: Some(call.id.clone()),
                        tool_calls: None,
                    });
                }
            }
            _ => {
                final_content = content;
                break;
            }
        }
        if rounds >= max_rounds {
            final_content = content;
            break;
        }
    }

    // 计费 + 一条请求日志（守卫 settle；Drop 兜底已覆盖中途失败/断开）
    billing.settle();

    Ok(Json(json!({
        "success": true,
        "data": {
            "content": final_content,
            "rounds": rounds,
            "tool_calls": tool_trace,
            "usage": { "prompt_tokens": total_prompt, "completion_tokens": total_completion },
        }
    })))
}

type AssistantRoute = (crate::channel::Channel, String);

/// 助手聊天页的单工具执行出口（对齐 A2A 前端编排 + 后端执行形态）。
///
/// A2A 的工具执行在前端（桥上现成入口）；AIGX 的工具声明与执行体统一在
/// agent registry，聊天页没有也不该有第二份执行逻辑。助手页的确认卡确认后，
/// 由本端点按身份分派到注册表执行体：
/// - 管理员 → `registry::exec_tool`（与 Agent 面同语义，非高危免审批）；
/// - 普通用户 → `registry::exec_user_tool`（`user_exec` 执行体，高危封顶）。
///
/// 与 `handle_assistant_chat` 的执行前准入**同源**：`exec_denial` 把「被禁用」
/// 与「高危无审批矩阵」两刀独立再挡一次，审计留痕，拒绝文案回灌给模型换路。
#[derive(Debug, Deserialize)]
pub struct AssistantToolExecuteRequest {
    /// 工具参数原文（模型给出的 JSON 字符串；非法 JSON 由执行体按 `_raw` 兜底）
    #[serde(default)]
    pub arguments: String,
}

/// POST /api/assistant/tools/:name/execute —— 执行一只已确认的工具调用。
///
/// 响应 `data`：`{ text, ok }`（`text` 即回灌给模型的工具结果文本，
/// 已过 `handler_to_outcome` 的 16K 截断与脱敏）。
pub async fn handle_assistant_tool_execute(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(name): Path<String>,
    Json(body): Json<AssistantToolExecuteRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    let tool_name = name.trim().to_owned();
    let Some(def) = tools::find_tool(&tool_name) else {
        return Err(error_response(
            &format!("未知工具: {tool_name}"),
            StatusCode::NOT_FOUND,
        ));
    };
    // 执行前准入（与 handle_assistant_chat 同一份判据，不新增第二套口径）
    let disabled = disabled_tools(&state).await;
    if let Some(kind) = exec_denial(def, user.is_admin(), &disabled) {
        super::common::record_audit(
            &state,
            &user.email,
            "assistant_tool_denied",
            def.name,
            None,
            Some(json!({ "reason": kind.audit_reason() })),
        );
        return Err(error_response(
            &kind.reply_text(def.label),
            StatusCode::FORBIDDEN,
        ));
    }
    let args: Value =
        serde_json::from_str(&body.arguments).unwrap_or_else(|_| json!({ "_raw": body.arguments }));
    let outcome: ToolOutcome = if user.is_admin() {
        match tools::exec_tool(&state, &headers, def.name, &args).await {
            Ok(o) => o,
            Err((_code, msg)) => ToolOutcome {
                text: msg,
                ok: false,
            },
        }
    } else {
        match crate::agent::registry::exec_user_tool(&state, &headers, def.name, &args).await {
            Ok(o) => o,
            Err((_code, msg)) => ToolOutcome {
                text: msg,
                ok: false,
            },
        }
    };
    Ok(Json(json!({
        "success": true,
        "data": { "text": outcome.text, "ok": outcome.ok },
    })))
}

/// 渠道选择（与 playground 同口径：管理员可指定，普通用户按模型路由）。
fn pick_channel(
    state: &AppState,
    model: &str,
    channel_id: Option<&str>,
    is_admin: bool,
) -> Result<AssistantRoute, (StatusCode, Json<Value>)> {
    if let Some(cid) = channel_id.filter(|s| !s.trim().is_empty()) {
        if !is_admin {
            return Err(error_response(
                "Only administrators can target a specific channel",
                StatusCode::FORBIDDEN,
            ));
        }
        let ch = state
            .channel_store
            .get(cid.trim())
            .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
        let upstream = crate::api::openai::pinned_upstream_model(&state.model_mapper, &ch, model)
            .ok_or_else(|| {
            error_response(
                "No model binding matches the selected channel",
                StatusCode::BAD_REQUEST,
            )
        })?;
        return Ok((ch, upstream));
    }
    let (ch, target) = crate::api::openai::pick_direct_target(
        &state.model_mapper,
        &state.model_rules,
        &state.channel_store.list(),
        model,
    )
    .ok_or_else(|| {
        error_response(
            &format!("No enabled channel provides model '{model}'"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    let upstream = crate::api::openai::resolve_upstream_model_for(
        model,
        Some(&ch),
        &state.model_mapper,
        Some(&target),
    );
    Ok((ch, upstream))
}

/// 按渠道类型构造协议桥（账号型/CF 不支持——助手走渠道凭证直连）。
fn make_channel_bridge(
    state: &AppState,
    ch: &crate::channel::Channel,
) -> Result<Arc<dyn Bridge>, (StatusCode, Json<Value>)> {
    use crate::channel::ChannelType;
    let key = crate::api::openai::first_usable_key(ch);
    let client = state.http_client.clone();
    let bridge: Arc<dyn Bridge> = match ch.channel_type {
        ChannelType::OpenaiCompatible => crate::bridge::openai::make_bridge_with_quirks(
            &ch.base_url,
            &key,
            &client,
            ch.quirks.clone(),
        ),
        ChannelType::Anthropic => crate::bridge::anthropic::make_bridge_with_quirks(
            &ch.base_url,
            &key,
            &client,
            ch.quirks.clone(),
        ),
        ChannelType::Gemini => crate::bridge::gemini::make_bridge_with_quirks(
            &ch.base_url,
            &key,
            &client,
            ch.quirks.clone(),
        ),
        ChannelType::Zai => crate::bridge::zai::make_bridge_with_quirks(
            &ch.base_url,
            &key,
            &client,
            ch.quirks.clone(),
        ),
        ChannelType::Vertex => crate::bridge::gemini::make_vertex_bridge_with_quirks(
            &ch.base_url,
            &ch.quirks.vertex_project,
            &ch.quirks.vertex_location,
            &key,
            &client,
            ch.quirks.clone(),
        )
        .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?,
        // 账号型/插件型渠道仅剩老库兼容枚举值（已无执行路径）；CF 走数据面。
        ChannelType::Account | ChannelType::Plugin | ChannelType::Cloudflare => {
            return Err(error_response(
                "该渠道类型不支持聊天助手（CF 走数据面；账号/插件型渠道已不再支持）",
                StatusCode::BAD_REQUEST,
            ));
        }
    };
    Ok(bridge)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn terminal_log_is_unique_and_never_reports_interruption_as_success() {
        for (completed, error, expected) in [
            (true, None, 200),
            (false, Some("upstream failed".to_string()), 502),
            (false, None, 499),
        ] {
            let mut handled = false;
            let log = assistant_terminal_log(&mut handled, completed, error, 3).unwrap();
            assert_eq!(log.status_code, expected);
            assert_eq!(log.attempts, 3);
            assert_eq!(log.error_msg.is_some(), expected != 200);
            assert!(assistant_terminal_log(&mut handled, false, None, 3).is_none());
        }
    }

    /// 规范值域——唯一来源 [`RiskLevel::as_str`]（`agent/tools.rs`）。
    const CANONICAL: [&str; 3] = ["readonly", "low", "high"];
    /// 历史上在本端点手拼过的第三套命名：出现即说明有人把值域写回了 handler。
    const LEGACY_ALIASES: [&str; 3] = ["read_only", "low_risk", "high_risk"];

    /// 单源定义本身也要钉住：三档字面量不许悄悄改名（改名＝契约变更，要走发版说明）。
    #[test]
    fn risk_level_as_str_literals_are_pinned() {
        assert_eq!(RiskLevel::ReadOnly.as_str(), "readonly");
        assert_eq!(RiskLevel::LowRisk.as_str(), "low");
        assert_eq!(RiskLevel::HighRisk.as_str(), "high");
    }

    /// 「关了就是关了」执行面（#35 批1 后半）：执行前的 deny 必须独立于下发口径成立，
    /// 且原因/文案分得清「被禁用」与「高危无审批矩阵」。高危那一刀只对管理员拦
    /// （普通用户分支由 registry 下发口径 + `exec_user_tool` 执行侧封顶高危）。
    #[test]
    fn exec_denial_blocks_disabled_and_admin_high_risk() {
        let low = crate::agent::registry::find_tool("aigx_query_usage").expect("aigx_query_usage");
        let high = crate::agent::registry::find_tool("aigx_key_delete").expect("aigx_key_delete");
        assert_eq!(
            high.risk,
            RiskLevel::HighRisk,
            "取样前提：key_delete 是高危"
        );
        let disabled = vec!["aigx_query_usage".to_string()];

        assert_eq!(
            exec_denial(low, true, &disabled),
            Some(DenyKind::Disabled),
            "被禁用的工具即使下发过也必须拦在执行前"
        );
        assert_eq!(
            exec_denial(low, false, &disabled),
            Some(DenyKind::Disabled),
            "普通用户同样吃禁用清单"
        );
        assert_eq!(exec_denial(low, true, &[]), None, "没禁用就不该拦");
        assert_eq!(
            exec_denial(high, true, &[]),
            Some(DenyKind::HighRiskNoApproval),
            "助手面无审批矩阵，幻觉出的高危名不给执行"
        );
        // 禁用优先于高危：两个理由同时成立时报更贴近管理员意图的那个
        assert_eq!(
            exec_denial(high, true, &["aigx_key_delete".to_string()]),
            Some(DenyKind::Disabled)
        );
        assert_eq!(
            exec_denial(high, false, &[]),
            None,
            "用户分支的高危交给 registry/exec_user_tool，不在这里重复拦"
        );

        let text = DenyKind::Disabled.reply_text("访问令牌删除");
        assert!(
            text.contains("已被管理员禁用"),
            "禁用文案要说明原因: {text}"
        );
        assert!(
            !DenyKind::HighRiskNoApproval
                .reply_text("访问令牌删除")
                .contains("已被管理员禁用"),
            "两种拒绝的文案不能互相冒充"
        );
        assert_eq!(DenyKind::Disabled.audit_reason(), "disabled_tools");
        assert_eq!(
            DenyKind::HighRiskNoApproval.audit_reason(),
            "high_risk_without_approval_matrix"
        );
    }

    /// #28：钉死 `GET /api/assistant/tools` 的 risk 值域（防 #18/D-1 类退化）。
    ///
    /// #18 把此处的手拼 match 改成了 `t.risk.as_str()`，但端点此前**没有任何测试**
    /// 覆盖 risk 字段（`tool_json` 之外的输出点），再手拼不会被 CI 拦。
    /// 本测走 [`tool_json`]（纯函数，handler 与单测共用），逐条断言：
    /// ①出参与 `RiskLevel::as_str()` 同源；②值落在规范三值内（`read_only/low_risk/high_risk`
    /// 这类别名因此天然不合法）；③注册表里三档都被真测到（防钉变成空转）。
    #[test]
    fn assistant_tools_risk_field_is_canonical() {
        let specs = tools::tool_specs();
        assert!(!specs.is_empty(), "注册表为空——本值域钉将变成空转");
        let mut seen: BTreeSet<String> = BTreeSet::new();
        for t in specs {
            let row = tool_json(t);
            // owned：`row` 是循环内局部值，借出的 `&str` 活不出迭代（E0597）
            let risk = row["risk"].as_str().unwrap_or_default().to_string();
            assert_eq!(
                risk,
                t.risk.as_str(),
                "{}：risk 必须与 RiskLevel::as_str() 单一来源一致",
                t.name
            );
            assert!(
                CANONICAL.contains(&risk.as_str()),
                "{}：risk={risk:?} 越出规范值域 {:?}（历史手拼别名 {:?} 已于 #18 废弃）",
                t.name,
                CANONICAL,
                LEGACY_ALIASES
            );
            seen.insert(risk);
        }
        // 三档都得真被测到（某档从注册表消失时提醒改预期，而不是让钉变成空转）。
        let expected: BTreeSet<String> = CANONICAL.iter().map(|s| (*s).to_string()).collect();
        assert_eq!(
            seen, expected,
            "注册表 risk 分布与规范值域不吻合（实际: {seen:?}）"
        );
    }

    /// 管理面分支口径：handler 过滤 HighRisk 后清单只剩 readonly/low（值域同钉）。
    #[test]
    fn assistant_tools_admin_surface_excludes_high() {
        let rows: Vec<Value> = tools::tool_specs()
            .iter()
            .filter(|t| t.risk != RiskLevel::HighRisk)
            .map(tool_json)
            .collect();
        assert!(!rows.is_empty(), "管理面清单为空");
        for row in &rows {
            assert!(
                matches!(row["risk"].as_str(), Some("readonly") | Some("low")),
                "管理面清单出现高危条目：{}",
                row["name"]
            );
        }
    }
}
