//! 批2 并行单元 U-B（#33：scheduled_tasks + network）的工具声明文件 —— **文件独占**：仅本单元 owner 编辑。
//!
//! 两条写侧工具（执行体只调用 `src/api/admin/` 下已 `pub` 的 handler，不改他人文件）：
//! - `aigx_scheduled_task_manage`：间隔型定时任务改配置 / 立即执行（`scheduled_tasks.rs`）；
//! - `aigx_network_manage`：网络层重启（`network.rs`；账号池增删已随账号池删除）。
//!
//! risk 口径（57 §8.3）：本仓 `ToolDef.risk` 是**单值**、无 per-action 机制；一条工具内含
//! 高危 action ⇒ 整条取最高级（同 U-E/U-F 先例）。scheduled `run` 会真的发起任务动作、
//! network `restart` 会复位全部渠道断路器与健康状态 ⇒ 两条整条判 `HighRisk`（自动进审批）。
//!
//! **不含** proxy-pool / tickets（U-E 的 `w_pool_tickets.rs`）、不含 notify 台账（U-G 已定案）。
//! `aigx_network_manage` 只覆盖写路由；只读的 `/api/network/status` 归
//! `aigx_network_status`（observe.rs）。本工具不重复 owns 探活/只读路由（同一路由两工具
//! owns 会让模型选错面）。
//!
//! 执行体复用 `super::*`；assembler 在 [`super::build_tools`]，本文件 owner 不回改 `mod.rs`。

use super::*;
use axum::body::Bytes;
use RiskLevel::HighRisk;

/// `aigx_scheduled_task_manage` 的 action 白名单。
const SCHEDULED_TASK_MANAGE_ACTIONS: [&str; 2] = ["configure", "run"];

/// `aigx_network_manage` 的 action 白名单。
const NETWORK_MANAGE_ACTIONS: [&str; 1] = ["restart"];

pub(super) fn tools() -> Vec<ToolDef> {
    vec![
        td(
            "aigx_scheduled_task_manage",
            "定时任务管理",
            "高危写：改一条间隔型定时任务的开关/间隔（configure），或立即执行一条后端任务（run，会真的发起该任务的动作：模型目录刷新/版本检查）。run 会落地真实动作，需审批",
            HighRisk,
            "id",
            &["/api/scheduled-tasks/{id}", "/api/scheduled-tasks/{id}/run"],
            scheduled_task_manage_schema,
            |s, h, a| {
                Box::pin(async move {
                    let action = require_arg(a, "action")?;
                    let id = require_arg(a, "id")?;
                    match action.as_str() {
                        "configure" => {
                            // 只转发显式给出的字段（缺省字段不动）；空 patch 由 handler 判 400
                            // （「没有需要更新的字段」），不在工具侧重造一套校验。
                            let mut patch = serde_json::Map::new();
                            if let Some(v) = a.get("enabled") {
                                patch.insert("enabled".to_string(), v.clone());
                            }
                            if let Some(v) = a.get("interval") {
                                patch.insert("interval".to_string(), v.clone());
                            }
                            let body = Bytes::from(Value::Object(patch).to_string().into_bytes());
                            scheduled_result(
                                admin::scheduled_tasks::configure_handler(
                                    State(s.clone()),
                                    Path(id),
                                    h.clone(),
                                    body,
                                )
                                .await,
                            )
                            .await
                        }
                        "run" => {
                            scheduled_result(
                                admin::scheduled_tasks::run_handler(
                                    State(s.clone()),
                                    Path(id),
                                    h.clone(),
                                )
                                .await,
                            )
                            .await
                        }
                        other => Err((
                            -32602,
                            format!(
                                "Invalid action for aigx_scheduled_task_manage: {other} \
                                 (expect configure/run)"
                            ),
                        )),
                    }
                })
            },
        ),
        td(
            "aigx_network_manage",
            "网络层运维",
            "高危写：重启网络层（restart，复位全部渠道断路器与健康状态）。需审批",
            HighRisk,
            "",
            &["/api/network/restart"],
            network_manage_schema,
            |s, h, a| {
                Box::pin(async move {
                    let action = require_arg(a, "action")?;
                    match action.as_str() {
                        "restart" => out(admin::restart_network(State(s.clone()), h.clone()).await),
                        other => Err((
                            -32602,
                            format!(
                                "Invalid action for aigx_network_manage: {other} \
                                 (expect restart)"
                            ),
                        )),
                    }
                })
            },
        ),
    ]
}

// ── 执行体辅助 ──────────────────────────────────────────────────────

/// `configure_handler` / `run_handler` 返回 `Result<Response, …>`（成功分支已
/// `into_response`，进不了 [`out`] 的 `HandlerResult` 口径）：成功分支走
/// [`response_to_outcome`]，失败分支复用 [`handler_to_outcome`]（同一套脱敏）。
async fn scheduled_result(
    result: Result<axum::response::Response, (axum::http::StatusCode, Json<Value>)>,
) -> ExecResult {
    match result {
        Ok(resp) => Ok(response_to_outcome(resp).await),
        Err(e) => Ok(handler_to_outcome(Err(e))),
    }
}

/// 读完整响应体转成工具结果（同 `w_models.rs::response_to_outcome` 口径：2xx 原样
/// 16K 截断；非 2xx 过 `sanitize_error_message`，不把上游/后端错误原文回灌模型）。
async fn response_to_outcome(resp: axum::response::Response) -> ToolOutcome {
    let status = resp.status();
    let bytes = match axum::body::to_bytes(resp.into_body(), 256 * 1024).await {
        Ok(b) => b,
        Err(e) => {
            return ToolOutcome {
                text: format!("读取响应失败：{e}"),
                ok: false,
            }
        }
    };
    let text = String::from_utf8_lossy(&bytes).to_string();
    if status.is_success() {
        ToolOutcome {
            text: crate::api::admin::common::truncate_tool_text(text),
            ok: true,
        }
    } else {
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string))
            .unwrap_or(text);
        ToolOutcome {
            text: crate::error_translate::sanitize_error_message(&msg),
            ok: false,
        }
    }
}

// ── schema ──────────────────────────────────────────────────────────

fn scheduled_task_manage_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": SCHEDULED_TASK_MANAGE_ACTIONS,
                "description": "configure=改开关/间隔；run=立即执行一条后端任务（真的发起该任务动作）"
            },
            "id": {
                "type": "string",
                "description": "任务 id：modelRefresh/updateCheck/pluginCatalogCheck/magpiePluginCheck/installedScriptCheck（后端，可 run；三类插件检查只检查/刷新，不自动升级）；logsAutoRefresh/requestsAutoRefresh/reportAutoRefresh（前端，run 无效）"
            },
            "enabled": { "type": "boolean", "description": "configure：是否启用（缺省=不改）" },
            "interval": { "type": "integer", "description": "configure：间隔（后端任务单位=分钟 1..1440；前端任务单位=秒 1..600；缺省=不改）" }
        },
        "required": ["action", "id"]
    })
}

fn network_manage_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": NETWORK_MANAGE_ACTIONS,
                "description": "restart=复位全部渠道断路器与健康状态"
            }
        },
        "required": ["action"]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCHEDULED_COVERS: &[&str] =
        &["/api/scheduled-tasks/{id}", "/api/scheduled-tasks/{id}/run"];
    const NETWORK_COVERS: &[&str] = &["/api/network/restart"];

    fn action_enum(schema: Value) -> Vec<String> {
        schema["properties"]["action"]["enum"]
            .as_array()
            .expect("action.enum 为数组")
            .iter()
            .map(|v| v.as_str().unwrap_or_default().to_string())
            .collect()
    }

    fn as_strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    /// 「列」侧：两条工具声明台账——名称/risk/target_key/covers 逐条钉死，
    /// 高危不得进 MCP 面（三面共用同一 risk 口径）。
    #[test]
    fn ub_tools_declared_with_expected_risk_and_covers() {
        for (name, target_key, covers) in [
            ("aigx_scheduled_task_manage", "id", SCHEDULED_COVERS),
            ("aigx_network_manage", "", NETWORK_COVERS),
        ] {
            let tool = find_tool(name).unwrap_or_else(|| panic!("工具未注册: {name}"));
            assert_eq!(
                tool.risk,
                RiskLevel::HighRisk,
                "{name} 含不可逆/真动作 ⇒ 整条 HighRisk（进审批）"
            );
            assert_eq!(tool.target_key, target_key, "{name} target_key");
            assert_eq!(tool.covers.len(), covers.len(), "{name} covers 条数");
            for c in covers {
                assert!(tool.covers.contains(c), "{name} 缺 covers {c}");
            }
            assert!(
                mcp_tools().all(|m| m.name != name),
                "{name} 高危不得进 MCP 面"
            );
        }
    }

    /// 「调」侧：schema enum 与分派常量同源（「列了却调不到」/「调了却没列」双向锁死），
    /// 执行体逐条路由到 handler，且未知 action 兜底拒绝。
    ///
    /// 单测不构造 `AppState`（无内存态构造器；同 `ue_exec_routes_every_declared_action`
    /// 手法），用源码锚定。needle 运行时拼接：本测试自身就在被扫文件里，写字面量会自匹配。
    #[test]
    fn ub_exec_routes_every_declared_action_and_rejects_unknown() {
        assert_eq!(
            action_enum(scheduled_task_manage_schema()),
            as_strings(&SCHEDULED_TASK_MANAGE_ACTIONS),
            "scheduled schema enum 与分派常量不一致"
        );
        assert_eq!(
            action_enum(network_manage_schema()),
            as_strings(&NETWORK_MANAGE_ACTIONS),
            "network schema enum 与分派常量不一致"
        );

        let src = include_str!("w_resources.rs");
        for needle in [
            ["admin::scheduled_tasks::configure_", "handler("].concat(),
            ["admin::scheduled_tasks::run_", "handler("].concat(),
            ["admin::restart_network", "("].concat(),
        ] {
            assert!(src.contains(&needle), "执行体缺路由: {needle}");
        }
        // 未知 action 兜底（两条工具各一个 default 臂）。
        for needle in [
            ["Invalid action for aigx_scheduled_task_", "manage"].concat(),
            ["Invalid action for aigx_network_", "manage"].concat(),
        ] {
            assert!(src.contains(&needle), "缺未知 action 兜底拒绝: {needle}");
        }
    }

    /// 路由边界：network 写工具只 owns 写路由；只读的 `/api/network/status`
    /// 归 `aigx_network_status`（observe.rs），本工具不重复 owns。
    /// 双工具 owns 同一路由 = 模型选错面，本测把这条边界钉死。
    #[test]
    fn ub_network_manage_does_not_own_read_routes() {
        let t = find_tool("aigx_network_manage").expect("未注册");
        assert!(
            !t.covers.contains(&"/api/network/status"),
            "只读 /api/network/status 应归 aigx_network_status"
        );
    }
}
