//! 轻量 OpenAPI 自描述端点（AI 可运维第①步）。
//!
//! `GET /api/openapi.json` 返回管理面全部真实路由的 OpenAPI 3.1 文档，
//! 让运维 AI 自发现全部管理 API，无需翻源码。
//!
//! 技术决策（已定）：零依赖静态构造——serde_json::json! 手写，不引入
//! utoipa（新增依赖须 Ask first）。按域分函数组织 paths，保持可维护。
//!
//! 硬规矩：**每个 path 必须在 main.rs 真实路由表中存在，不许虚构**；
//! 单测 `covers_all_real_admin_routes` 硬编码 main.rs 路由表对照清单，
//! 路由增删后该测试红——这是文档与实现同步的机器化契约。
//!
//! 范围：管理面（/api/* + /api-docs + /swagger-ui）。数据面 /v1/* 不在
//! 本版（OpenAI/Anthropic 兼容协议自描述，见 info.description 说明）。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde_json::{json, Map, Value};

use super::super::openai::AppState;
use super::common::verify_admin;

/// GET /api/openapi.json — 管理面 API 自描述文档。
///
/// API 文档本身不泄数据，但暴露 API 面形状——跟随管理面默认鉴权
/// （与 legacy 的无鉴权 `/api-docs/openapi.json` 相比收紧了暴露面）。
pub async fn handle_openapi_v31(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    Ok(Json(build_openapi_document()))
}

/// 构造 OpenAPI 3.1 文档（纯函数，供端点与单测共用）。
pub fn build_openapi_document() -> Value {
    let mut paths = Map::new();
    for part in [
        paths_auth(),
        paths_users(),
        paths_dreamland(),
        paths_channels(),
        paths_tokens(),
        paths_pricing(),
        paths_model_manage(),
        paths_report(),
        paths_payment(),
        paths_logs(),
        paths_dashboard_usage(),
        paths_settings_ops(),
        paths_monitor_security(),
        paths_playground(),
        paths_accounts_network(),
        paths_docs(),
        paths_diagnostics(),
        paths_sync(),
        paths_client_id(),
        paths_guardrail(),
        paths_branding_image_compat(),
        paths_mcp(),
        paths_tools_maintenance(),
    ] {
        if let Value::Object(m) = part {
            for (k, v) in m {
                paths.insert(k, v);
            }
        }
    }
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "AIGX Admin API",
            "version": env!("CARGO_PKG_VERSION"),
            "description": "AIGX 管理面 API 自描述文档（AI 原生可运维）。 \
                全部端点随管理面会话鉴权（Bearer），写操作另需对应权限。 \
                数据面协议不在本文档：OpenAI 兼容见 GET /v1/models、 \
                Anthropic 兼容见 POST /v1/messages（sk-xxx 密钥）。 \
                路径参数以 {id} 形式表示，实际注册路由为 axum 的 :id 语法。"
        },
        "servers": [{ "url": "/", "description": "当前服务器" }],
        "security": [{ "bearerAuth": [] }],
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "description": "管理面会话 token（Authorization: Bearer {token}，登录 /api/auth/login 获取）"
                }
            }
        },
        "paths": Value::Object(paths),
    })
}

// ── 操作构造 helper（压缩重复，保持各域函数一行一端点） ────────────

/// 管理面标准操作（带 Bearer 鉴权标注 + 统一响应码示意）。
fn op(tag: &str, summary: &str) -> Value {
    json!({
        "tags": [tag],
        "summary": summary,
        "security": [{ "bearerAuth": [] }],
        "responses": {
            "200": { "description": "操作成功" },
            "401": { "description": "未认证/会话失效" },
            "403": { "description": "权限不足" }
        }
    })
}

/// 公开端点（登录/注册/回调等；`security: []` 覆盖全局默认，表示无鉴权）。
fn op_pub(tag: &str, summary: &str) -> Value {
    json!({
        "tags": [tag],
        "summary": summary,
        "security": [],
        "responses": { "200": { "description": "操作成功" } }
    })
}

/// 管理面操作 + query/path 参数。
fn op_params(tag: &str, summary: &str, params: &[Value]) -> Value {
    let mut v = op(tag, summary);
    v["parameters"] = json!(params);
    v
}

/// 管理面写操作（请求体结构从简：字段名 + 类型一句话说明）。
fn op_body(tag: &str, summary: &str, body: &str) -> Value {
    let mut v = op(tag, summary);
    v["requestBody"] = json!({
        "required": true,
        "content": { "application/json": { "schema": { "type": "object" } } },
        "description": body
    });
    v
}

fn plugin_account_catalog_stage_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "按账号及草稿版本替换精确模型标识，不执行发现、不发布",
        "expected_account_revision, expected_catalog_revision, model_ids: exact string[] (max 32, 128 bytes each, 2048 total; [] clears; <= 256 revisions)",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_account_catalog_change_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "审核、发布、下架或撤销指定账号的模型审核",
        "action: approve|publish|unpublish|revoke, expected_account_revision, expected_catalog_revision; approve requires model_ids, aliases ([{alias, model_id}]) and account_id matching the path",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint["responses"]["409"] = json!({
        "description": "代次或状态冲突；发布前置条件未满足时返回 publication_blockers 且不修改状态"
    });
    endpoint
}

fn plugin_account_catalog_refresh_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "A2A v3.7.3：调用 models.refresh，以同次远端快照和明确刷新结果更新私有草稿",
        "expected_account_revision, expected_catalog_revision",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_account_catalog_inspect_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "显式调用账号的 models.list，仅查看模型列表，不修改草稿或发布状态",
        "expected_account_revision, expected_catalog_revision",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_account_catalog_sync_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "AIGX v1 兼容：调用该账号的 models.list，仅接受标记为远端快照的私有目录",
        "expected_account_revision, expected_catalog_revision",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint["responses"]["409"] = json!({
        "description": "账号、原包版本或草稿版本已变化，或账号不在预登记状态"
    });
    endpoint
}

fn plugin_account_catalog_validate_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "调用隔离插件传输校验当前已审核目录并记录路线验证结果（未配置运行器时拒绝）",
        "expected_account_revision, expected_catalog_revision",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_route_rollback_op(apply: bool) -> Value {
    let mut endpoint = op_body(
        "插件",
        if apply {
            "恢复已预演的渠道历史配置为新修订；不恢复任何资格或凭据"
        } else {
            "按当前账号、目录与批准记录预演历史渠道配置，不写入"
        },
        if apply {
            "target_revision, expected_revision, expected_route_version, expected_impact_token"
        } else {
            "target_revision, expected_revision, expected_route_version"
        },
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_route_channel_op(preview: bool) -> Value {
    let mut endpoint = op_body(
        "插件",
        if preview {
            "只读预演渠道草稿，返回变更模型、备用、排除原因及 impact_token；不是调用证明"
        } else {
            "按账号配置插件路由渠道及主备、优先级、权重与可用状态"
        },
        if preview {
            "expected_revision, expected_route_version, name, mode, accounts (same format as PUT)"
        } else {
            "expected_revision, expected_route_version?, expected_impact_token? (from the same draft preview), name, mode: ordinary|single_key|upstream_managed, accounts: [{account_id, role: primary|backup, priority, weight, available}]"
        },
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint["responses"]["409"] =
        json!({"description": "渠道、路由版本或草稿预演依据已变化，需重新预演"});
    endpoint
}

fn plugin_account_revoke_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "按当前版本撤销未启用的供应账号",
        "expected_revision: integer",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_provider_account_action_op(summary: &str) -> Value {
    let mut endpoint = op_body("插件", summary, "expected_revision: integer");
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_provider_account_rpm_policy_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "按账号与策略双版本修改本地插件会话尝试次数上限；启用时拒绝外部执行器，不排队",
        "0 disables; enabling requires SQLite. Accepted native attempts consume a sliding 60-second window.",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint["requestBody"]["content"]["application/json"]["schema"] = json!({
        "type": "object", "additionalProperties": false,
        "required": ["expected_account_revision","expected_policy_revision","max_rpm"],
        "properties": {
            "expected_account_revision": {"type":"integer","minimum":0},
            "expected_policy_revision": {"type":"integer","minimum":0},
            "max_rpm": {"type":"integer","minimum":0,"maximum":600}
        }
    });
    endpoint
}

fn plugin_provider_account_update_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "原子更新上游账号设置并持久化生效：label/group、enabled（映射 active/disabled）、proxy（null/direct/pool/rotate/custom，接数据面 http.open 出口）、maxConcurrent、maxRpm、rpmWaitSeconds、userAgent（接 http.open 请求头）、allowRouteSkip、priority、usageQuery（含 timeoutSeconds/retries 作用于余额查询）、balanceQuery（密钥加密存储不回显）、limiterGroups/lowBalance（计算 limiterStates 并参与跳过判定）；一次 PATCH revision 只 +1，返回最新 account",
        "expected_revision: integer, label?, group?, enabled?: bool, proxy?: object|string|null, maxConcurrent?: 0..=999, maxRpm?: 0..=100000, rpmWaitSeconds?: 0..=300, userAgent?: string, allowRouteSkip?: bool, priority?: 0..=1000, usageQuery?: {enabled,interval,retries,timeoutSeconds,scheduleMode}, balanceQuery?: object, limiterGroups?: array, lowBalance?: object（camelCase 与 snake_case 均可）",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_provider_account_session_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "取消服务端待处理的登录或续期会话",
        "expected_revision: integer",
    );
    endpoint["parameters"] = json!([path_param("id"), path_param("session_id")]);
    endpoint
}

fn plugin_provider_account_step_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "按服务端登录会话提交手动表单值、轮询插件授权状态、提交回调 URL/code 或提交短信发送/验证码（失败不覆盖撤销）",
        "expected_revision: integer, action: submit|poll|callback|sms_send|sms_verify, form_values?: object, callback_url?: string",
    );
    endpoint["parameters"] = json!([path_param("id"), path_param("session_id")]);
    endpoint
}

fn plugin_provider_account_login_methods_op() -> Value {
    let mut endpoint = op(
        "插件",
        "读取插件声明的登录方式（auth.methods 安全投影；不含凭据与原始插件内容）",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_provider_account_import_op() -> Value {
    let mut endpoint = op_body(
        "插件",
        "通过插件 account.normalize 导入凭据 JSON 或固定本机凭据来源并保存到服务端",
        "expected_revision: integer, source?: manual|desktop, method_index?: integer, inputs?: object",
    );
    endpoint["parameters"] = json!([path_param("id")]);
    endpoint
}

fn plugin_package_receipt_op() -> Value {
    let mut v = plugin_package_inspection_op(false);
    v["summary"] = json!("显式保存检查回执（不安装、不运行）");
    for (code, desc) in [
        ("409", "同版本摘要冲突"),
        ("422", "不接受检查结果"),
        ("501", "存储不支持事务"),
        ("507", "回执已满"),
    ] {
        v["responses"][code] = json!({"description": desc});
    }
    v
}

fn plugin_package_inspection_op(allow_task_script: bool) -> Value {
    let mut v = op(
        "插件",
        "离线检查提供商 WASM 或定时任务 ZIP（不安装、不执行）",
    );
    v["parameters"] = json!([{
        "name": "X-Plugin-Sha256",
        "in": "header",
        "schema": { "type": "string", "pattern": "^[0-9a-fA-F]{64}$" },
        "description": "可选：要与上传文件原始字节核对的 SHA-256"
    }, {
        "name": "X-Plugin-Package-Kind",
        "in": "header",
        "schema": { "type": "string", "enum": ["provider_wasm", "scheduled_task", "local_collector"], "default": "provider_wasm" },
        "description": "可选：显式选择 ZIP 检查格式，默认提供商 WASM；不自动识别或运行脚本"
    }]);
    v["requestBody"] = json!({
        "required": true,
        "content": {
            "application/zip": { "schema": { "type": "string", "format": "binary" } },
            "application/octet-stream": { "schema": { "type": "string", "format": "binary" } }
        }
    });
    if allow_task_script {
        v["summary"] = json!("离线检查插件 ZIP 或单文件定时任务 JS（不安装、不执行）");
        v["parameters"][1]["schema"]["enum"] = json!([
            "provider_wasm",
            "scheduled_task",
            "local_collector",
            "scheduled_task_script"
        ]);
        v["parameters"][1]["description"] =
            json!("单文件 JS 须显式指定 scheduled_task_script，仅检查前置声明，不写回执");
        for media_type in ["text/javascript", "application/javascript"] {
            v["requestBody"]["content"][media_type] =
                json!({"schema": {"type": "string", "format": "binary"}});
        }
    }
    v
}

/// 路径参数条目。
fn path_param(name: &str) -> Value {
    json!({ "name": name, "in": "path", "required": true, "schema": { "type": "string" } })
}

/// query 参数条目。
fn query_param(name: &str, ty: &str, desc: &str) -> Value {
    json!({ "name": name, "in": "query", "schema": { "type": ty }, "description": desc })
}

// ── 按域构造 paths（每个 path 都对应 main.rs 真实注册路由） ──────────

fn paths_auth() -> Value {
    json!({
        "/api/auth/login": { "post": op_pub("认证", "用户登录（返回管理会话 token）") },
        "/api/auth/captcha": { "get": op_pub("认证", "领取机器人校验题（ALTCHA challenge；开关关闭时 400，前端据此隐藏校验组件）") },
        "/api/auth/login/send-code": { "post": op_pub("认证", "发送邮箱验证码（验证码登录前置）") },
        "/api/auth/login/code": { "post": op_pub("认证", "邮箱验证码登录") },
        "/api/auth/login/totp": { "post": op_pub("认证", "TOTP 两步验证登录（密码通过后携码换会话）") },
        "/api/auth/totp/setup": { "post": op_body("认证", "开通 TOTP 两步验证", "无请求体，返回待确认的 secret") },
        "/api/auth/totp/enable": { "post": op_body("认证", "确认启用 TOTP", "code: string（6 位验证码）") },
        "/api/auth/totp/disable": { "post": op_body("认证", "关闭 TOTP 两步验证", "password: string") },
        "/api/auth/register": { "post": op_pub("认证", "用户注册（邮箱+密码）") },
        "/api/auth/register/options": { "get": op_pub("认证", "注册页公共选项（注册开关/邮箱白名单后缀/机器人校验开关；无需鉴权）") },
        "/api/auth/forgot-password": { "post": op_pub("认证", "忘记密码（生成重置 token）") },
        "/api/auth/reset-password": { "post": op_pub("认证", "凭重置 token 重置密码") },
        "/api/auth/change-password": { "post": op_body("认证", "修改本人密码", "old_password/new_password: string") },
        "/api/auth/logout": { "post": op("认证", "登出（撤销会话）") },
        "/api/session": { "get": op_pub("认证", "首屏登录态概况（configured/authenticated/expiresAt；未登录不报错，email 仅在已认证时返回）") },
        "/api/session/refresh": { "post": op("认证", "刷新当前登录态（同 email 续签新 token，撤销旧 session_id）") },
        "/api/auth/github": { "get": op_pub("认证", "GitHub OAuth 授权跳转") },
        "/api/auth/github/callback": { "get": op_pub("认证", "GitHub OAuth 回调") },
        "/api/auth/google": { "get": op_pub("认证", "Google OAuth 授权跳转") },
        "/api/auth/google/callback": { "get": op_pub("认证", "Google OAuth 回调") },
        "/api/auth/linuxdo": { "get": op_pub("认证", "LinuxDO OAuth 授权跳转") },
        "/api/auth/linuxdo/callback": { "get": op_pub("认证", "LinuxDO OAuth 回调") },
        // OAuth 短回调别名（与上面三条长路径同一 handler；GitHub/Google 的 OAuth App
        // 里登记的回调常见形态是 `https://<host>/oauth/<provider>`）
        "/oauth/github": { "get": op_pub("认证", "GitHub OAuth 回调（短别名）") },
        "/oauth/google": { "get": op_pub("认证", "Google OAuth 回调（短别名）") },
        "/oauth/linuxdo": { "get": op_pub("认证", "LinuxDO OAuth 回调（短别名）") },
        "/api/auth/github/bind/start": {
            "post": op_body("认证", "发起绑定 GitHub（登录态）", "无请求体，返回授权 URL")
        },
        "/api/auth/google/bind/start": {
            "post": op_body("认证", "发起绑定 Google（登录态）", "无请求体，返回授权 URL")
        },
        "/api/auth/linuxdo/bind/start": {
            "post": op_body("认证", "发起绑定 LinuxDO（登录态）", "无请求体，返回授权 URL")
        },
        "/api/auth/oauth/unbind": {
            "post": op_body("认证", "解绑第三方账号（登录态）", "provider: 'github' | 'google' | 'linuxdo'")
        },
        "/api/auth/oauth/consume": {
            "post": op_pub("认证", "OAuth 一次性 ticket 换会话数据")
        },
        "/api/auth/oauth/providers": {
            "get": op_pub("认证", "公开读取第三方登录可用性（google/github/linuxdo 的 enabled；登录页隐藏未配置按钮）")
        }
    })
}

fn paths_dreamland() -> Value {
    json!({
        "/api/dreamland/characters": {
            "get": op("用户", "列出我的角色卡（按用户隔离）"),
            "post": op_body("用户", "新建/整份覆盖角色卡", "整份 DreamCharacter JSON（id 可缺省）")
        },
        "/api/dreamland/characters/{id}": {
            "delete": op_params("用户", "删除角色卡", &[path_param("id")])
        },
        "/api/dreamland/characters/{id}/default": {
            "put": op_params("用户", "设为默认开场角色", &[path_param("id")])
        }
    })
}

fn paths_users() -> Value {
    json!({
        "/api/users": {
            "get": op_params("用户", "列出用户（分页）", &[query_param("page", "integer", "页码（默认 1）"), query_param("size", "integer", "每页条数（默认 20）")]),
            "post": op_body("用户", "创建用户", "email/username/password: string, quota: integer, role: string")
        },
        "/api/users/check": {
            "get": op_params("用户", "检查用户名/邮箱是否可用", &[query_param("username", "string", "待检查的用户名或邮箱")])
        },
        "/api/users/me": { "get": op("用户", "当前登录用户信息") },
        "/api/users/self": {
            "put": op_body("用户", "更新本人资料", "可改字段: username/password 等")
        },
        "/api/users/manage": {
            "post": op_body("用户", "管理操作（封禁/解封/调整配额）", "user_id: string, action: string, value 可选")
        },
        "/api/users/{id}": {
            "put": op_params("用户", "更新指定用户", &[path_param("id")]),
            "delete": op_params("用户", "删除指定用户", &[path_param("id")])
        },
        "/api/users/{id}/quota-adjustments": {
            "post": op_body("用户", "独立调整用户可用额度（管理员；同操作编号幂等）", "delta: integer, operation_id: string, reason: string (扣减时必填)")
        },
        "/api/users/{id}/2fa": {
            "delete": op_params("用户", "管理员强制禁用用户 2FA", &[path_param("id")])
        },
        "/api/aff": { "get": op("用户", "获取本人邀请返利码") },
        "/api/aff_transfer": {
            "post": op_body("用户", "划转返利余额到主配额", "amount: integer")
        },
        "/api/chat/sessions": {
            "get": op("用户", "列出我的聊天会话（按用户隔离的对话记录）"),
            "post": op_body("用户", "新建聊天会话", "title/model 可选")
        },
        "/api/chat/sessions/{id}": {
            "get": op_params("用户", "会话详情 + 全部消息", &[path_param("id")]),
            "delete": op_params("用户", "删除会话及其消息", &[path_param("id")])
        },
        "/api/chat/sessions/{id}/rename": {
            "post": op_body("用户", "重命名会话", "title: string")
        },
        "/api/chat/sessions/{id}/messages": {
            "post": op_body("用户", "追加一条消息", "role/content/extra"),
            "put": op_body("用户", "整表替换消息（编辑/重发后 debounce 保存）", "messages: [{role, content, extra}]")
        },
        "/api/chat/sessions/{id}/fork": {
            "post": op_params("用户", "从指定消息处分叉出新会话（保留前序上下文）", &[path_param("id")])
        },
        "/api/user/referral-cashback": {
            "get": op("支付", "查看本人充值返现汇总和最近已到账记录")
        },
        "/api/user/wallet/ledger": {
            "get": op_params("用户", "仅本人钱包台账（历史未回填；额度数字以精确十进制字符串返回）", &[
                query_param("limit", "integer", "每页条数（默认 25，上限 100）"),
                query_param("cursor", "string", "上一页返回的 next_cursor")
            ])
        },
        "/api/users/{id}/quota-ledger": {
            "get": op_params("用户", "管理员核对指定用户钱包台账（只读，每次仅一个用户）", &[
                path_param("id"),
                query_param("limit", "integer", "每页条数（默认 25，上限 100）"),
                query_param("cursor", "string", "上一页返回的 next_cursor")
            ])
        },
        "/api/user/records": {
            "get": op_params("用户", "本人积分流水（签到获得 + API 消耗合并时间线）", &[
                query_param("days", "integer", "最近天数（默认 30，上限 365）"),
                query_param("type", "string", "all（默认）/ earned / consumed"),
                query_param("offset", "integer", "偏移量（默认 0）"),
                query_param("limit", "integer", "每页条数（默认 20，上限 100）"),
                query_param("page", "integer", "页码别名（offset 缺省时生效）"),
                query_param("size", "integer", "每页条数别名（limit 缺省时生效）")
            ])
        },
        "/api/checkin": {
            "get": op("用户", "查询今日签到状态"),
            "post": op("用户", "执行每日签到（送配额）")
        }
    })
}

fn paths_channels() -> Value {
    json!({
        "/api/channels": {
            "get": op_params(
                "渠道",
                "列出渠道（含脱敏密钥）",
                &[
                    query_param("exact_id", "string", "完整渠道 ID：单行快照，不应用筛选及分页"),
                    query_param("view", "string", "page：查询有限分页；selection：查询精确目标 ID，缺省保持旧版"),
                    query_param("scope", "string", "view=selection：filtered/testable"),
                    query_param("page", "integer", "页码，从 1 开始"),
                    query_param("page_size", "integer", "view=page 时每页 1 到 100 条，缺省 20"),
                    query_param("search", "string", "名称、类型、地址或模型名"),
                    query_param("state", "string", "view=page 状态筛选：all/on/off"),
                    query_param("kind", "string", "view=page 形态筛选：all/key/account"),
                    query_param("channel_type", "string", "渠道的规范类型名"),
                    query_param("sort", "string", "view=page 排序：default/priority/response/balance/name"),
                ],
            ),
            "post": op_body("渠道", "新增渠道", "name/channel_type/base_url/api_key/models 等渠道字段")
        },
        "/api/channels/{id}": {
            "put": op_params("渠道", "更新渠道", &[path_param("id")]),
            "patch": op_params("渠道", "部分更新渠道字段，或单独提交 set_model_scope 原子切换；旧 remove_allowlist_model 保持兼容", &[path_param("id")]),
            "delete": op_params("渠道", "删除渠道", &[path_param("id")])
        },
        "/api/channels/{id}/patch": {
            "patch": op_params("渠道", "部分更新渠道（别名路径）", &[path_param("id")])
        },
        "/api/channels/{id}/test": {
            "post": op_params("渠道", "单渠道连通性测试（结果落库并联动启停）", &[path_param("id")])
        },
        "/api/channels/{id}/balance": {
            "get": op_params("渠道", "查询上游真实余额（仅 OpenAI 兼容渠道）", &[path_param("id")])
        },
        "/api/channels/{id}/health-archive": {
            "get": op_params("渠道", "渠道 30 天健康档案（成功率/P95/熔断次数）", &[path_param("id")])
        },
        "/api/channels/{id}/reset-circuit": {
            "post": op_params("渠道", "手动重置渠道断路器（写操作）", &[path_param("id")])
        },
        "/api/channels/{id}/keys/{key_id}/reveal": {
            "post": op_params(
                "渠道",
                "查看某把 API Key 的完整明文（管理员 + 审计；明文只回本次响应体，不进列表/日志）",
                &[path_param("id"), path_param("key_id")]
            )
        },
        "/api/channels/fetch_models": {
            "post": op_body("渠道", "拉取上游模型列表（自动发现）", "channel_id/channel_type/base_url/api_key: string")
        },
        "/api/custom-providers/fetch-models": {
            "post": op_body(
                "渠道",
                "拉取上游模型列表（A2A v3.7.6 契约，纯预览零落库）：providerId 按渠道拉，或 baseUrl/apiKey/channelType|type/protocol/headers 草稿预览",
                "providerId/baseUrl/apiKey/channelType/type/protocol/headers/noAuth"
            )
        },
        "/api/channels/chat_test": {
            "post": op_body("渠道", "渠道对话测试（真实上游调用）", "channel_id/model/prompt: string")
        },
        "/api/models/available": {
            "get": op(
                "渠道",
                "用户侧可用模型聚合（启用渠道 models 并集；含定价 price_input/price_output/price_cache/price_type 与换算口径 price_unit=cny_per_million + fx_usd_cny）"
            )
        },
        "/api/models/meta": { "get": op("渠道", "模型元信息覆盖列表") },
        "/api/models/meta/{model}": {
            "put": op_params("渠道", "设置模型元信息覆盖", &[path_param("model")]),
            "delete": op_params("渠道", "删除模型元信息覆盖", &[path_param("model")])
        }
    })
}

fn paths_tokens() -> Value {
    json!({
        "/api/tokens": {
            "get": op_params("令牌", "列出令牌（本人；管理员可携 all/user 过滤）。响应附 providers/modelsByProvider 候选表（白名单选择器数据源）；令牌对象含 allowed_models 与 allowed_providers（provider 白名单，None/空=不限）",
                &[query_param("all", "string", "管理员查看全部（任意非空值生效）"), query_param("user", "string", "按邮箱/UUID 筛选（仅管理员）")]),
            "post": op_body("令牌", "创建令牌", "name: string, allowed_models/allowed_providers/expired_time/remain_quota 等可选字段")
        },
        "/api/tokens/{id}": {
            "put": op_params("令牌", "更新令牌（含 allowed_providers 白名单；空数组=不限）", &[path_param("id")]),
            "patch": op_params("令牌", "更新令牌（PATCH 兼容 A2A camelCase 字段与 expiresAt 毫秒）", &[path_param("id")]),
            "delete": op_params("令牌", "删除令牌", &[path_param("id")])
        },
        "/api/tokens/{id}/key": {
            "get": op_params("令牌", "取回令牌明文密钥", &[path_param("id")])
        },
        "/api/tokens/{id}/rotate": {
            "post": op_params("令牌", "轮换令牌密钥", &[path_param("id")])
        },
        "/api/tokens/{id}/reset_used": {
            "post": op_params("令牌", "清零令牌已用额度", &[path_param("id")])
        },
        "/api/tokens/{id}/reset_usage": {
            "post": op_params("令牌", "重置令牌用量限额台账（只清独立台账 api_key_usage_events，不动已用额度；回最新用量快照）", &[path_param("id")])
        },
        "/api/tokens/{id}/clone": {
            "post": op_params("令牌", "克隆令牌（继承分组/四维名单与名单模式/过期/额度/IP/最大并发/用量限额，新 id 新密钥，不继承已用额度与用量台账）", &[path_param("id")])
        },
        "/api/tokens/today": { "get": op("令牌", "今日用量摘要（token 维度）") }
        // legacy /api/keys 系列已删除：前端全量收敛到 /api/tokens（处理函数
        // 保留，运维 Agent 工具面仍以库函数复用）
    })
}

fn paths_pricing() -> Value {
    let mut estimate = op_body(
        "定价",
        "费用试算",
        "model/input_tokens/output_tokens 等估算字段",
    );
    estimate["responses"]["200"]["description"] = json!(concat!(
        "data.account_quote 是当前账户一次普通请求的试算，不预留或扣费。",
        "amount_cny 为预计额度折合人民币，quota 为取整后的预计额度，currency 固定为 CNY；",
        "billing_mode 是套餐计费方式，basis 标识 token / per_call / fixed_quota / free。",
        "假设无缓存命中、无工具调用，不含额外费用；管理员试算其他组或无法可靠报价时为 null。",
        "data.cost_cny、data.cost_quoted 保留旧的模型用量试算；",
        "已弃用的 data.cost_usd 仍为人民币，并非美元。"
    ));
    json!({
        "/api/pricing": {
            "get": op("定价", "列出模型定价目录"),
            "post": op_body("定价", "新增/更新模型定价", "model: string, input_price/output_price: number")
        },
        "/api/pricing/{id}": {
            "delete": op_params("定价", "删除定价条目", &[path_param("id")])
        },
        "/api/pricing/conflicts": {
            "get": op("定价", "列出大小写同名重复定价冲突组（classification/diff_fields/snapshot_sha256 与完整原始行，只读不猜价）")
        },
        "/api/pricing/conflicts/resolve": {
            "post": op_body("定价", "按快照 SHA 与精确 keep_model_name 解析冲突，只精确删除同组其余物理记录并写审计（审计失败不删除）", "model: string, keep_model_name: string, expected_snapshot_sha256: string, reason?: string")
        },
        "/api/pricing/conflicts/rollback": {
            "post": op_body("定价", "按解析审计 audit_id 与当前快照 SHA 恢复被删记录并写回退审计（不匹配 409 不写）", "audit_id: string, expected_snapshot_sha256: string, reason?: string")
        },
        "/api/pricing/estimate": { "post": estimate },
        "/api/pricing/exchange-rates": {
            "get": op("定价", "查询多币种汇率（顶层 configured 区分显式配置与兜底值）"),
            "put": op_body("定价", "更新汇率", "rates: object（币种代码 → 汇率）")
        },
        "/api/pricing/missing-models": {
            "get": op("定价", "启用渠道模型 vs 定价目录差集（缺失定价检测）")
        },
        "/api/pricing/model-square": {
            "get": op("定价", "模型广场排序设置与真实用量预览（管理员：setting + order + usage）"),
            "put": op_body("定价", "更新模型广场排序设置（manual/usage/mixed、requests/tokens、1/7/30 天、置顶名单；非法值 400 不落盘）", "sort_mode?: string, sort_metric?: string, sort_days?: number, sort_models?: string[]")
        },
        "/api/pricing/perf-metrics": {
            "get": op("定价", "模型真实性能详情（登录可见：从真实请求日志聚合 avg_latency_ms/avg_ttft_ms/success_rate/avg_tps 与小时桶；样本不足 summary 为 null）")
        },
        "/api/pricing/perf-metrics/summary": {
            "get": op("定价", "客户可见模型的真实性能汇总（登录可见：仅含样本数 ≥ 5 的模型，按请求数降序）")
        },
        "/api/pricing/public": {
            "get": op("定价", "客户视角公开定价目录（登录可见：可见模型价格 + 元信息 + 汇率 + currencies_configured + 每行 model_ratio + 分组/计费模式 + 模型广场 vendor/tags/endpoints/square_state 与 model_order）")
        },
        "/api/pricing/sync": {
            "post": op("定价", "触发多源定价同步")
        },
        "/api/pricing/sync-config": {
            "get": op("定价", "查询定价同步配置"),
            "put": op_body("定价", "更新定价同步配置", "同步源/开关等配置字段")
        },
        "/api/prices": {
            "get": op("定价", "列出模型价格（legacy 别名，deprecated —— 新接口走 /api/models/manage 与 /api/models/price）"),
            "post": op_body("定价", "写入模型价格（legacy 别名，deprecated）", "model: string, price 字段组")
        },
        "/api/prices/{model}": {
            "put": op_params("定价", "按模型写入价格", &[path_param("model")]),
            "delete": op_params("定价", "按模型删除价格", &[path_param("model")])
        },
        "/api/groups": {
            "get": op("定价", "列出用户分组"),
            "post": op_body("定价", "新建分组", "name: string（唯一分组标识）, ratio 等属性；重复返回 409")
        },
        "/api/groups/{name}": {
            "put": op_params("定价", "按名更新分组", &[path_param("name")]),
            "delete": op_params("定价", "按名删除分组", &[path_param("name")])
        },
        "/api/ratios": {
            "get": op("定价", "查询模型倍率"),
            "put": op_body("定价", "全量替换倍率", "model_ratio / group_ratio"),
            "patch": op_body("定价", "按键更新倍率，原值冲突时拒绝整次写入", "model_ratio / group_ratio: { key: { expected, value } }；null = 无配置")
        },
        "/api/ratelimit/config": {
            "get": op("定价", "查询限流配置"),
            "put": op_body("定价", "更新限流配置", "多维度 RPM/TPM 配置字段")
        }
    })
}

fn paths_model_manage() -> Value {
    json!({
        "/api/models/manage": {
            "get": op("模型管理", "统一模型管理视图（渠道模型 + 账号池模型聚合，含启停/来源/定价/别名；逐模型 source=manual/remote/builtin/modelsdev）")
        },
        "/api/models/state": {
            "post": op_body("模型管理", "按 (provider, model) 启停模型", "provider: string, id: string, enabled: bool")
        },
        "/api/models/state/batch": {
            "post": op_body("模型管理", "批量启停某 provider 下多个模型（单次落盘，返回完整视图）", "provider: string, items: [{id, enabled}]")
        },
        "/api/models/auto-enable": {
            "post": op_body("模型管理", "设置刷新目录发现新模型是否自动启用；关闭后仅新发现模型默认停用，存量不变", "enabled: bool")
        },
        "/api/models/test": {
            "post": op_body("模型管理", "模型测试：钉 provider+model（可选 account_id/channel_id）走真实链路发最小对话，返回用时/首字/用量/回复/错误；protocol 选 chat_completions/responses/anthropic，proxy/node 临时指定出口，timeout_secs 10..=600 缺省 180；非对话协议返回可识别 400", "provider/model: string, account_id?/channel_id?/prompt?/system_prompt?/reasoning_effort?/stream?/protocol?/proxy?/node?/timeout_secs?")
        },
        "/api/models/test/batch": {
            "post": op_body("模型管理", "按选中插件账号批量连通性测试（≤64 项，逐项独立走真实插件链路；每项报告 http_status/error_code/aborted，失败不自动禁用模型）", "items: [{account_id, model_id?, model?, public_model?, provider?}], prompt?, system_prompt?, stream?, timeout_secs?")
        },
        "/api/models/test-jobs": {
            "get": op("模型管理", "读取当前管理员创建的持久模型连通性测试任务及逐项回执（仅支持事务存储；不会自动执行）"),
            "post": op_body("模型管理", "显式创建连通性批测任务（仅唯一可用原生渠道，候选无/多条或配置发生变化时跳过；全局单任务、≤12 项、24h 保留≤16 任务、停止后不再派发排队项、无自动重试或重启续发）", "{request_id: canonical UUID, items:[{provider,model}], stream?:bool, timeout_secs?:10..60}")
        },
        "/api/models/test-jobs/{id}/cancel": {
            "post": op_params("模型管理", "请求取消本管理员创建的批测任务；已发请求可能完成", &[path_param("id")])
        },
        "/api/models/fingerprint/status": {
            "get": op("模型管理", "模型行为指纹：查询本地参考库状态、基准模型列表与示例探针")
        },
        "/api/models/fingerprint/refresh": {
            "post": op("模型管理", "模型行为指纹：检查并下载/更新本地参考库（官方源 + 国内镜像，SHA-256 校验）")
        },
        "/api/models/fingerprint/challenges": {
            "post": op_body("模型管理", "模型行为指纹：生成 1..=3 条跨语言随机整数探针", "count?: 1..=3（默认 3）, used_lengths?: number[]")
        },
        "/api/models/fingerprint/analyze": {
            "post": op_body("模型管理", "模型行为指纹：本地比对 1..=6 条探针回答并输出候选排序/闭集概率/verdict；参考库不可用时明确报错", "outputs: [{text, expected_count}], reference_model?: string|null")
        },
        "/api/models/fingerprint/records": {
            "get": op("模型管理", "模型行为指纹：读取全部已固化的指纹标记（按更新时间倒序）"),
            "post": op_body("模型管理", "模型行为指纹：固化或覆盖单条指纹标记（拒绝 error 等失败态 verdict）", "provider/model/verdict/top_model?/probability?/summary?/reference_model?/bank_built_at?/updated_at_ms?")
        },
        "/api/models/fingerprint/records/delete": {
            "post": op_body("模型管理", "模型行为指纹：删除单条已固化的指纹标记", "provider: string, model: string")
        },
        "/api/models/price": {
            "post": op_body("模型管理", "写入模型定价与倍率", "model: string, input_price/output_price/cache_price/price_type/model_ratio")
        },
        "/api/models/price/remove": {
            "post": op_body("模型管理", "删除模型定价", "model: string")
        },
        "/api/models/alias": {
            "post": op_body("模型管理", "设置全局模型别名", "alias/target: string")
        },
        "/api/models/alias/state": {
            "post": op_body("模型管理", "启停全局模型别名（不改映射，只切是否生效）", "alias: string, enabled: bool")
        },
        "/api/models/capabilities": {
            "post": op_body("模型管理", "设置模型能力标签（vision/tools/reasoning 等）", "provider?: string, model: string, capabilities: object")
        },
        "/api/models/refresh": {
            "post": op("模型管理", "触发上游模型发现刷新（写操作）")
        },
        "/api/models/metadata": {
            "get": op("模型管理", "读取 models.dev 元数据同步开关与最近同步状态"),
            "put": op_body("模型管理", "更新 models.dev 元数据同步开关（写操作）", "enabled: bool")
        },
        "/api/models/metadata/refresh": {
            "post": op("模型管理", "立即拉取 models.dev 元数据（写操作）")
        },
        "/api/models/alias/remove": {
            "post": op_body("模型管理", "删除全局模型别名", "alias: string")
        },
        "/api/models/alias/reasoning": {
            "post": op_body("模型管理", "批量设置映射级思考等级", "aliases: string[], effort: string")
        },
        "/api/models/alias/prefix": {
            "post": op_body("模型管理", "批量新增别名前缀映射（prefix+sep+target，整批先校验后写）", "prefix: string, sep?: string, merge?: bool, targets: string[]")
        },
        // 映射逐条读写（A2A `GET/POST /api/models/mappings`；映射弹窗只拉这一小块）
        "/api/models/mappings": {
            "get": op("模型管理", "逐条映射清单（mappings[]/dangling[]/reasoningLevels 三项，供映射弹窗直接渲染）"),
            "post": op_body("模型管理", "新增/更新一条映射（create=true 只新增，已存在 409；create=false 只编辑，不存在 404；缺省=有则改无则建）", "alias/target: string, provider?: string, reasoning?: string, enabled?: bool, create?: bool")
        },
        "/api/models/mappings/remove": {
            "post": op_body("模型管理", "删除一条映射（三元组精确定位；自映射仅在模型行已不存在时可删）", "alias/target: string, provider?: string")
        },
        "/api/models/custom": {
            "post": op_body("模型管理", "添加自定义模型登记", "provider: string, id: string")
        },
        "/api/models/custom/remove": {
            "post": op_body("模型管理", "删除自定义模型登记", "provider: string, id: string")
        },
        // 特殊路由（压缩/标题，对照 Agent2API v3.5.0-beta.1 /api/models/*-routes）
        "/api/models/compact-routes": {
            "get": op("特殊路由", "读取压缩路由配置（config/revision/clients/models/maxRules；存储非法时 config:null + error，revision 供 CAS 覆盖修复）"),
            "put": op_body("特殊路由", "整份写入压缩路由配置（revision 不符 409；同 client+source 唯一，保存即热生效）", "{config, revision}")
        },
        "/api/models/title-routes": {
            "get": op("特殊路由", "读取标题路由配置（config/revision/clients/models/maxRules；存储非法时 config:null + error，revision 供 CAS 覆盖修复）"),
            "put": op_body("特殊路由", "整份写入标题路由配置（revision 不符 409；target 模型存在性校验，保存即热生效）", "{config, revision}")
        },
    })
}

/// 工具服务 + 维护任务（对齐 Agent2API v3.5.0-beta.1）。
///
/// 单独成函数而非并入 `paths_settings_ops`：那个函数已接近 `json!` 宏展开
/// 深度上限，本波新增端点较多，独立成函数避免递归深度风险。
///
/// `/api/web-search*` 三条**不在**这里：它们是面向客户端 Skill/MCP 的运行时
/// 端点（网关 Key 鉴权、不面向管理面板），走 `EXEMPT` 放行，理由见该表。
fn paths_tools_maintenance() -> Value {
    json!({
        // ── 工具服务：服务清单与协议开关 ───────────────────────────
        "/api/tools/servers": {
            "get": op("工具服务", "服务清单（可按 protocol=skill|mcp 过滤）：开关/能力数/超时/入口")
        },
        "/api/tools/servers/{id}": {
            "patch": op_body("工具服务", "改单个服务的启用状态与执行超时",
                "{ protocol: string, enabled?: bool, timeout_seconds?: number }")
        },
        // ── 工具服务：搜索提供商与选择 ─────────────────────────────
        "/api/tools/providers": {
            "get": op("工具服务", "搜索/抓取提供商清单：configured / key_hint / 能力位（不返回明文 Key）")
        },
        "/api/tools/provider-selection": {
            "get": op("工具服务", "当前选中的搜索引擎集合与抓取提供商"),
            "put": op_body("工具服务", "保存搜索提供商多选与抓取提供商",
                "{ search_providers: string[], fetch_provider: string }")
        },
        "/api/tools/providers/{provider}": {
            "put": op_body("工具服务", "写单个提供商的 Key / 账号 / 启用位（Key 只写不回显）",
                "{ api_key?: string, account_id?: string, enabled?: bool }")
        },
        "/api/tools/providers/{provider}/key": {
            "delete": op("工具服务", "清除该提供商已保存的 Key")
        },
        "/api/tools/providers/{provider}/test": {
            "post": op("工具服务", "用已保存的配置试跑一次（返回 code/result_count/duration_ms）")
        },
        // ── 工具服务：视觉分析 ─────────────────────────────────────
        "/api/tools/vision/config": {
            "get": op("工具服务", "视觉分析绑定：provider / upstream_model / 思考等级 / 内部 Key"),
            "put": op_body("工具服务", "保存视觉分析绑定",
                "{ provider: string, upstream_model: string, reasoning_effort?: string, api_key_id: string }"),
            "delete": op("工具服务", "清除视觉分析绑定")
        },
        "/api/tools/vision/config/test": {
            "post": op("工具服务", "按当前绑定试跑一次视觉分析")
        },
        // ── 工具服务：安装目标 / Skill / MCP ───────────────────────
        "/api/tools/api-keys": {
            "get": op("工具服务", "可选的内部调用 Key 清单（掩码展示）")
        },
        "/api/tools/install-targets": {
            "get": op_params("工具服务", "本机可安装目标（客户端探测结果）", &[
                query_param("service", "string", "服务 id"),
                query_param("protocol", "string", "skill | mcp"),
            ])
        },
        "/api/tools/install-info": {
            "get": op_params("工具服务", "安装信息：网关基址 / MCP 端点 / 桥接脚本 / 工具清单",
                &[query_param("service", "string", "服务 id")])
        },
        "/api/tools/install-skill": {
            "post": op_body("工具服务", "把服务打包成 Agent Skill 装到选定客户端",
                "{ service: string, clients: string[], variant?: string, gateway_key?: string, output_dir?: string }")
        },
        "/api/tools/install-mcp": {
            "post": op_body("工具服务", "把服务注册为客户端 MCP server",
                "{ service: string, clients: string[], mode?: string, gateway_key?: string }")
        },
        "/api/tools/uninstall-skill": {
            "post": op_body("工具服务", "卸载已装的 Skill", "{ service: string, clients: string[] }")
        },
        "/api/tools/uninstall-mcp": {
            "post": op_body("工具服务", "卸载已注册的 MCP server", "{ service: string, clients: string[] }")
        },
        "/api/tools/mcp-bridge/vision.js": {
            "get": op("工具服务", "视觉桥接脚本（供客户端 MCP 配置引用；纯文本 JS）")
        },
        // ── 工具服务：自定义 MCP 与自定义 Skill ──────────────────
        "/api/tools/custom-mcps": {
            "post": op_body("工具服务", "新增自定义 MCP（headers/env 值 AES 加密落盘，只回掩码）",
                "{ server_name: string, name?: string, transport: string, url?: string, command?: string, args?: string[], headers?: object[], env?: object[] }")
        },
        "/api/tools/custom-mcps/{id}": {
            "get": op("工具服务", "自定义 MCP 详情（headers/env 只回 masked_value 与脱敏配置示例）"),
            "put": op_body("工具服务", "更新自定义 MCP（keep=true 保留原密文）",
                "{ name?: string, transport: string, url?: string, command?: string, args?: string[], headers?: object[], env?: object[] }"),
            "delete": op_params("工具服务", "删除自定义 MCP（可选同时从已接入客户端移除）", &[
                query_param("uninstall_clients", "string", "1 时同时卸载客户端条目"),
            ])
        },
        "/api/tools/custom-skills/inspect": {
            "post": op_body("工具服务", "预解析上传的 Skill 包（ZIP ≤10MB 或 SKILL.md ≤1MB，返回文件清单与 frontmatter）",
                "{ format: string, filename?: string, content_base64?: string, content_text?: string }")
        },
        "/api/tools/custom-skills": {
            "post": op_body("工具服务", "上传并保存自定义 Skill 包",
                "{ slug: string, name?: string, description?: string, version?: string, format: string, filename?: string, content_base64?: string, content_text?: string }")
        },
        "/api/tools/custom-skills/{id}": {
            "get": op("工具服务", "自定义 Skill 详情（含包内文件清单与 SKILL.md 内容）"),
            "put": op_body("工具服务", "更新自定义 Skill 元数据 / SKILL.md / 替换包",
                "{ name?: string, description?: string, version?: string, skill_md?: string, replace_package?: object }"),
            "delete": op_params("工具服务", "删除自定义 Skill（可选同时从已接入客户端移除）", &[
                query_param("uninstall_clients", "string", "1 时同时卸载客户端目录"),
            ])
        },
        // ── 工具服务：图片生成配置 ─────────────────────────────────
        "/api/tools/image-generation/config": {
            "get": op("工具服务", "图片生成服务配置（provider/模型目录/账号池校验视图）"),
            "put": op_body("工具服务", "保存图片生成配置", "{ provider?: string, upstream_model?: string, enabled?: bool }"),
            "delete": op("工具服务", "清除图片生成配置")
        },
        "/api/tools/image-generation/jobs": {
            "get": op("工具服务", "图片生成任务清单（按 owner 隔离；含运行中/过期状态）")
        },
        "/api/tools/image-generation/jobs/{id}": {
            "delete": op("工具服务", "删除一条图片生成任务（业务数据，不可逆）")
        },
        "/api/tools/image-generation/files/{id}": {
            "get": op("工具服务", "下载图片生成结果文件（网关 Key + owner + provider/model 鉴权）")
        },
        "/api/tools/mcp-bridge/image-generation.cjs": {
            "get": op("工具服务", "图片生成 MCP 桥接脚本（供客户端 MCP 配置引用；纯文本 JS）")
        },
        // ── 维护任务：凭证维护 / 模型目录刷新 / 软件版本检查 / 原生目录检查 / 喜鹊清单刷新 / 已安装脚本更新检查 ──
        "/api/maintenance": {
            "get": op_params("维护", "维护任务总览 + 执行记录（可按任务/来源/状态/关键词筛选、分页）", &[
                query_param("taskId", "string", "credentialMaintenance | accountWarmup | modelRefresh | updateCheck | pluginCatalogCheck | magpiePluginCheck | installedScriptCheck"),
                query_param("source", "string", "manual | automatic"),
                query_param("status", "string", "执行状态过滤"),
                query_param("keyword", "string", "关键词"),
                query_param("offset", "integer", "分页偏移"),
                query_param("limit", "integer", "每页条数"),
            ])
        },
        "/api/maintenance/warmup/config": {
            "get": op("维护", "账号预热排期、已发布路由的账号与模型快照。仅读取，不调用上游"),
            "put": op_body("维护", "确认保存或关闭预热排期。默认关闭，满额触发需有近期用量快照并再次核实", "{ confirm: true, expectedRevision, enabled, plan?: { targets, windowTarget, onlyFullWindow, prompt, scheduleMode: weekly | daily | hourly | on_reset, weeklyDays, runTime, everyDays, everyHours, cooldownHours } }")
        },
        "/api/maintenance/warmup/manual": {
            "post": op_body("维护", "管理员确认后逐账号启动限量预热。指定账号与路由，不切换或自动重试", "{ confirm: true, requestId, targets: [预热候选快照], onlyFullWindow, windowTarget: weekly | 5h | either, prompt }")
        },
        "/api/maintenance/records/{id}": {
            "get": op("维护", "单次执行明细：逐账号/逐项结果 + 耗时 + 错误")
        },
        "/api/maintenance/run/{task}": {
            "post": op("维护", "立即执行一次维护任务（credentialMaintenance | modelRefresh | updateCheck | pluginCatalogCheck | magpiePluginCheck | installedScriptCheck；插件检查只检查/刷新，不自动升级）")
        },
        "/api/maintenance/records/{id}/retry": {
            "post": op_body("维护", "重试一次执行（凭证维护按失败账号、模型目录按失败渠道点名重跑）", "{ itemId?: string }")
        },
    })
}

/// 报表扩展（移植 Agent2API report 页视角）。
fn paths_report() -> Value {
    json!({
        "/api/dashboard/report/cache_rates": {
            "get": op_params("看板", "缓存命中率多窗口（10m/1h/24h/7d）", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/report/cache_trend_24h": {
            "get": op("看板", "近 24 小时小时粒度缓存命中趋势")
        },
        "/api/dashboard/report/daily_trend": {
            "get": op_params("看板", "按天请求/Token 趋势", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/report/heatmap": {
            "get": op_params("看板", "365 天日粒度消费热力图", &[query_param("days", "integer", "回溯天数（1-365）")])
        },
        "/api/dashboard/report/models": {
            "get": op_params("看板", "按模型聚合的用量占比", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/report/overview": {
            "get": op_params("看板", "报表总览卡（请求/成功率/Token/活跃天数/Top 模型）", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/report/token_trend": {
            "get": op_params("看板", "按天 Token 趋势（prompt/completion 分列）", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/report/top_sources": {
            "get": op_params("看板", "Top 账号 / Top 提供商", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/scheduler_status": {
            "get": op("看板", "渠道调度器状态")
        },
    })
}

fn paths_payment() -> Value {
    json!({
        "/api/epay/config": {
            "get": op("支付", "查询易支付配置"),
            "put": op_body("支付", "更新易支付配置", "商户号/网关地址等配置字段")
        },
        "/api/epay/info": { "get": op("支付", "用户侧充值页信息") },
        "/api/user/epay/notify": {
            "get": op_pub("支付", "易支付异步通知（回调验签）"),
            "post": op_pub("支付", "易支付异步通知（回调验签）")
        },
        "/api/user/epay/return": {
            "get": op_pub("支付", "易支付同步跳转"),
            "post": op_pub("支付", "易支付同步跳转")
        },
        "/api/stripe/topup": {
            "post": op_body("支付", "创建 Stripe 充值意图", "amount: number")
        },
        "/api/user/stripe/webhook": {
            "post": op_pub("支付", "Stripe Webhook 回调（签名校验）")
        },
        "/api/topup": {
            "post": op_body("支付", "发起充值订单（易支付）", "amount: number")
        },
        "/api/topup/amount": {
            "post": op_body("支付", "充值试算（金额→配额）", "amount: number")
        },
        "/api/orders": {
            "get": op_params("支付", "列出订单（管理员）", &[
                query_param("keyword", "string", "订单号、备注、支付方式、邮箱或用户名"),
                query_param("account", "string", "单独按邮箱或用户名筛选"),
                query_param("status", "string", "订单状态（pending / paid / expired；archived 为已归档视图）"),
                query_param("page", "integer", "页码"),
                query_param("page_size", "integer", "每页条数")
            ]),
            "post": op_body("支付", "创建待确认的人工充值订单（不入账）", "user_id: string, amount: integer, request_id: UUID, remark?: string")
        },
        "/api/orders/me": {
            "get": op_params("支付", "列出本人订单（不传分页参数时返回完整列表）", &[
                query_param("page", "integer", "页码，默认 1"),
                query_param("page_size", "integer", "每页条数 1–200，默认 20")
            ])
        },
        "/api/orders/{id}": {
            "get": op_params("支付", "订单详情", &[path_param("id")]),
            "delete": op_params("支付", "删除订单", &[path_param("id")])
        },
        "/api/orders/{id}/complete": {
            "post": op_params("支付", "手动补单（人工确认到账）", &[path_param("id")])
        },
        "/api/redemptions": {
            "get": op_params("支付", "列出兑换码（管理员）", &[
                query_param("archived", "boolean", "查看已归档记录"),
                query_param("status", "string", "unused / expired / pending / used / disabled"),
                query_param("batch_id", "string", "批次编号"),
                query_param("page", "integer", "页码"),
                query_param("size", "integer", "每页条数（page_size 别名）")
            ])
        },
        "/api/redemptions/archive-used": {
            "post": op_params("支付", "归档兑换码或设置保留天数，保留核销及额度流水", &[
                query_param("scope", "string", "used（默认）/ expired / both"),
                query_param("retention_days", "integer", "仅设置自动归档，0 关闭或 7 / 30 / 90 天")
            ])
        },
        "/api/redemptions/export": {
            "get": op_params("支付", "导出当前或已归档兑换码 CSV（管理员，不含兑换明码）", &[
                query_param("archived", "boolean", "导出已归档视图"),
                query_param("status", "string", "状态"),
                query_param("batch_id", "string", "批次编号")
            ])
        },
        "/api/redemptions/batch": {
            "post": op_body("支付", "批量生成兑换码", "count: integer, quota: integer, operation_id?: uuid, recipient_id?: string, plan_id?: string (quota=0)")
        },
        "/api/redemptions/{id}": {
            "delete": op_params("支付", "删除兑换码", &[path_param("id")])
        },
        "/api/redemptions/redeem": {
            "post": op_body("支付", "兑换码核销", "code: string")
        },
        "/api/plans": {
            "get": op("套餐", "列出按量套餐模板"),
            "post": op_body("套餐", "新增/更新套餐模板", "name/models/quota 等套餐字段")
        },
        "/api/plans/{id}": {
            "delete": op_params("套餐", "删除套餐模板", &[path_param("id")])
        },
        "/api/plans/{id}/issue": {
            "post": op_params("套餐", "按套餐发放 API Key", &[path_param("id")])
        },
        "/api/subscription/plans": {
            "get": op("订阅", "列出可购时长订阅套餐")
        },
        "/api/subscription/self": {
            "get": op("订阅", "本人订阅状态和当前可用会员档位；amount_reserved（如提供）是 amount_used 中本周期尚未结算的预占额度")
        },
        "/api/subscription/auto-renew": {
            "get": op("订阅", "查看本人余额续费状态和准确报价"),
            "put": op_body("订阅", "开启或关闭本人余额续费（默认关闭）", "enabled / subscription_id / amount_quota / amount_cny / terms_revision；替换已开启的其他订阅时还需 replaces: {subscription_id, consent_revision}，否则返回 409")
        },
        "/api/subscription/balance/pay": {
            "post": op_body("订阅", "余额购买订阅（使用相同操作编号恢复）", "plan_id / operation_id")
        },
        "/api/subscription/admin/bind": {
            "post": op_body("订阅", "管理端为用户绑定订阅（写操作）", "user_id/plan_id: string, operation_id?: uuid")
        },
        "/api/subscription/admin/users/{id}/subscriptions": {
            "get": op_params("订阅", "管理端查询用户订阅列表", &[path_param("id")])
        },
        "/api/subscription/admin/subscriptions/{id}/cancel": {
            "post": op_params("订阅", "管理端取消订阅（写操作）", &[path_param("id")])
        },
        "/api/admin/subscription-orders": {
            "get": op_params("支付", "列出订阅订单（管理员，分页+筛选）", &[
                query_param("keyword", "string", "订单号、计划、邮箱或用户名"),
                query_param("account", "string", "单独按邮箱或用户名筛选"),
                query_param("order_type", "string", "订单类型（new / renew）"),
                query_param("status", "string", "订单状态"),
                query_param("page", "integer", "页码"),
                query_param("page_size", "integer", "每页条数")
            ])
        },
        "/api/admin/subscription-orders/{order_no}": {
            "get": op_params("支付", "订阅订单详情", &[path_param("order_no")])
        },
        "/api/subscription-orders/me": {
            "get": op_params("支付", "列出本人订阅订单（不传分页参数时返回完整列表）", &[
                query_param("page", "integer", "页码，默认 1"),
                query_param("page_size", "integer", "每页条数 1–200，默认 20")
            ])
        }
    })
}

fn paths_logs() -> Value {
    json!({
        "/api/logs/requests": {
            "get": op_params("日志", "查询请求日志（分页+多维过滤）", &[
                query_param("user", "string", "按用户（UUID 或邮箱）"),
                query_param("model", "string", "按模型名"),
                query_param("channel", "string", "按渠道 ID"),
                query_param("start", "integer", "起始 unix 时间戳"),
                query_param("end", "integer", "截止 unix 时间戳"),
                query_param("status", "string", "状态（ok 或 error）"),
                query_param("keyword", "string", "关键词"),
                query_param("client", "string", "客户端名称或版本"),
                query_param("key_suffix", "string", "网关 Key ID 尾号（仅管理员）"),
                query_param("key_id", "string", "普通用户按自己现有的网关 Key ID 精确筛选（非密钥；未知或已删除 ID 无匹配）"),
                query_param("page", "integer", "页码（默认 1）"),
                query_param("size", "integer", "每页条数（默认 20）")
            ]),
            "delete": op_params("日志", "按条件删除请求日志", &[
                query_param("start", "integer", "起始 unix 时间戳"),
                query_param("end", "integer", "截止 unix 时间戳")
            ])
        },
        "/api/logs/requests/exact": {
            "get": op_params("日志", "按请求编号查询授权可见的单条记录", &[
                query_param("request", "string", "站点生成的请求编号")
            ])
        },
        "/api/logs/gateway-verification": {
            "get": op_params("日志", "管理员核对指定 Key 和模型的已留存真实请求，非实时测试", &[
                query_param("key_id", "string", "指定网关 Key 的 ID，不是明文 Key"),
                query_param("model", "string", "指定模型名"),
                query_param("request_id", "string", "可选的精确请求编号")
            ])
        },
        "/api/logs/requests/export": {
            "get": op_params("日志", "导出请求日志", &[
                query_param("format", "string", "导出格式"),
                query_param("user", "string", "按用户过滤"),
                query_param("model", "string", "按模型过滤"),
                query_param("channel", "string", "按渠道过滤"),
                query_param("status", "string", "状态（ok 或 error）"),
                query_param("keyword", "string", "关键词"),
                query_param("client", "string", "客户端名称或版本"),
                query_param("key_suffix", "string", "网关 Key ID 尾号（仅管理员）"),
                query_param("key_id", "string", "普通用户按自己现有的网关 Key ID 精确筛选（非密钥；未知或已删除 ID 无匹配）"),
                query_param("start", "integer", "起始时间戳"),
                query_param("end", "integer", "截止时间戳")
            ])
        },
        "/api/logs/requests/clear": {
            "delete": op("日志", "清空全部请求日志（写操作）")
        },
        "/api/logs/requests/clear-preview": {
            "get": op_params("日志", "删除前预览：告诉管理员会清掉多少条请求日志", &[
                query_param("days", "integer", "回溯天数（0/缺省=全部）")
            ])
        },
        "/api/logs/inflight": {
            "get": op("日志", "在途请求快照（谁在跑、跑了多久；RequestLog 只在结束后落库）")
        },
        "/api/logs/inflight/{id}/terminate": {
            "post": op_params("日志", "终止指定在途请求（写操作）", &[path_param("id")])
        },
        "/api/logs/runtime": {
            "get": op_params("日志", "运行日志环形缓冲（level/category 字典 + 500 条 + sinceId 水位）", &[
                query_param("level", "string", "按级别过滤"),
                query_param("category", "string", "按类别过滤"),
                query_param("since_id", "integer", "水位（只取更新的条目）"),
                query_param("limit", "integer", "返回条数上限")
            ])
        },
        "/api/logs/runtime/export": {
            "get": op_params("日志", "按筛选导出运行日志 JSONL（Content-Disposition 附件）", &[
                query_param("view", "string", "视图档位 important / all / debug"),
                query_param("level", "string", "级别档位 error / warn / info"),
                query_param("category", "string", "分类子串（不区分大小写）"),
                query_param("keyword", "string", "关键词子串（不区分大小写）"),
                query_param("until_id", "integer", "快照水位（只导出 id <= until_id 的条目；别名 untilId）")
            ])
        },
        "/api/logs/runtime/clear": {
            "post": op_params("日志", "按筛选清空运行日志环形缓冲（无收窄筛选须显式 all=1 否则 400；只清内存不触碰请求/审计日志）", &[
                query_param("view", "string", "视图档位 important / all / debug"),
                query_param("level", "string", "级别档位 error / warn / info"),
                query_param("category", "string", "分类子串（不区分大小写）"),
                query_param("keyword", "string", "关键词子串（不区分大小写）"),
                query_param("until_id", "integer", "快照水位（只清 id <= until_id 的条目；别名 untilId）"),
                query_param("all", "string", "无筛选时显式全清凭据（1 或 true）")
            ])
        },
        "/api/logs/agg/rebuild": {
            "post": op("日志", "手动重建日聚合（逃生门：聚合数字可疑时重算历史，写操作）")
        },
        "/api/logs/agg/tz-migrate": {
            "post": op_body("日志", "报表时区迁移（逃生门：改了 [report] timezone_offset 后重算存量聚合行，写操作）。响应附 tzEffectiveFrom + notices，含「窗口内旧口径聚合行先删除再回填、绕开回填的 shrink 守卫」与「不覆盖今天、切换当日偏低次日自愈」两条坑", "offset_from?/offset_to?（snake_case，另有 camelCase 别名；缺省：旧口径 0 → 新口径取当前生效值）")
        },
        "/api/logs/audits": {
            "get": op_params("日志", "查询审计日志（分页）", &[
                query_param("page", "integer", "页码（默认 1）"),
                query_param("size", "integer", "每页条数（默认 20）")
            ]),
            "delete": op("日志", "按条件删除审计日志（写操作）")
        },
        "/api/logs/audits/clear": {
            "delete": op("日志", "清空全部审计日志（写操作）")
        },
        "/api/logs/retention": {
            "get": op("日志", "查询日志保留策略"),
            "put": op_body("日志", "更新日志保留策略（写操作）", "保留天数/容量上限字段")
        },
        "/api/logs/cleanup": {
            "post": op("日志", "手动触发过期日志清理（写操作）")
        }
    })
}

fn paths_dashboard_usage() -> Value {
    json!({
        "/api/dashboard/consumption_trend": {
            "get": op_params("看板", "消费趋势（按日聚合）", &[query_param("days", "integer", "回溯天数（1-90，默认 30）")])
        },
        "/api/dashboard/model_distribution": {
            "get": op_params("看板", "模型调用分布", &[query_param("days", "integer", "回溯天数（1-90，默认 30）")])
        },
        "/api/dashboard/user_ranking": {
            "get": op_params("看板", "用户用量排行", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/channel_health": {
            "get": op_params("看板", "渠道健康看板（含断路器状态）", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/dashboard/channel-stats": {
            "get": op("看板", "渠道概览统计（总数/启用/冷却；与渠道健康看板数据源不同）")
        },
        "/api/dashboard/realtime": {
            "get": op("看板", "近 5 分钟实时指标（QPS/错误率/延迟）")
        },
        "/api/dashboard/cache_savings": {
            "get": op_params("看板", "缓存命中节省看板", &[query_param("days", "integer", "回溯天数（1-90，默认 30）")])
        },
        "/api/usage/trend": {
            "get": op_params("看板", "用量趋势（token/请求）", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/usage/models": {
            "get": op_params("看板", "按模型聚合用量", &[query_param("days", "integer", "回溯天数")])
        },
        "/api/usage/summary": {
            "get": op("看板", "用量总摘要"),
            "post": op("看板", "强制刷新用量统计缓存（写操作）")
        },
        "/api/dashboard/report/top_clients": {
            "get": op_params("看板", "客户端用量排行", &[query_param("days", "integer", "回溯天数")])
        }
    })
}

fn paths_settings_ops() -> Value {
    json!({
        "/api/settings": {
            "get": op("设置", "查询系统设置"),
            "put": op_body("设置", "更新系统设置（写操作）", "设置键值对象")
        },
        "/api/oauth/config": {
            "get": op("设置", "查询 OAuth 提供商配置"),
            "put": op_body("设置", "更新 OAuth 配置（写操作）", "github/google/linuxdo 配置组")
        },
        "/api/limits": {
            "get": op("设置", "查询系统限额"),
            "put": op_body("设置", "更新系统限额（写操作）", "限额键值对象")
        },
        "/api/system-info": {
            "get": op_params("设置", "系统信息读数（版本/环境/开关/计数/uptime；管理员）", &[query_param("hideUsername", "string", "可选脱敏：1/true/yes/on 时隐藏路径中的用户名")])
        },
        "/api/agent/settings": {
            "get": op("AI 助手", "查询 AI 助手设置（模型/提示词/工具开关/轮数）"),
            "put": op_body("AI 助手", "更新 AI 助手设置（写操作）", "model/systemPrompt/disabledTools/maxTurns/approvalTimeout/ticket_auto_reply")
        },
        "/api/chat/settings": {
            "get": op("设置", "查询聊天设置（LLM 自动标题开关/模型/渠道/提示字符数），响应 camelCase"),
            "put": op_body("设置", "更新聊天设置（写操作，热生效）", "auto_title/title_model/title_channel/title_prompt_chars（snake_case，缺省保持原值）")
        },
        "/api/report/settings": {
            "get": op("设置", "查询报表设置（日界时区偏移），响应 camelCase：timezoneOffset（配置值）/effectiveOffset（进程生效值）/storedOffset（存量聚合行口径，null=老库无标记）/needsMigration（存量需重算）/minOffset/maxOffset"),
            "put": op_body("设置", "更新报表设置（写操作，保存即热生效；存量聚合行不自动重算，需另调 /api/logs/agg/tz-migrate）", "timezone_offset（整数小时 UTC 偏移，-12~14，另有 camelCase 别名 timezoneOffset；缺省保持原值）")
        },
        // Agent 工作台（src/agent/api.rs 的独立 router，main.rs 里 merge 进来）
        "/api/agent/config": {
            "get": op("AI 助手", "Agent 配置只读视图（与 /api/agent/settings 同源同形状，附 effectiveModel 生效模型）")
        },
        "/api/agent/sessions": {
            "get": op("AI 助手", "列出 Agent 会话"),
            "post": op_body("AI 助手", "新建 Agent 会话", "title?: string, role?: 'observer' | 'operator'")
        },
        "/api/agent/sessions/{id}": {
            "get": op_params("AI 助手", "会话详情 + 全部消息", &[path_param("id")]),
            "delete": op_params("AI 助手", "删除会话及其消息（顺带清免审集）", &[path_param("id")])
        },
        "/api/agent/sessions/{id}/chat": {
            "post": op_params("AI 助手", "对话（SSE 流式推 AgentEvent；body: message/model?/reasoning_effort?/role?）", &[path_param("id")])
        },
        "/api/agent/approvals/{request_id}": {
            "post": op_params("AI 助手", "审批响应（写操作；body: action = allow | deny | remember）", &[path_param("request_id")])
        },
        "/api/gateway/settings": {
            "get": op("网关", "查询网关设置（监听地址/CORS/反代信任）"),
            "put": op_body("网关", "更新网关设置（重启后生效）", "host/port/corsOrigins/trustProxyHeaders")
        },
        "/api/routing": {
            "get": op("路由", "查询路由策略（策略/粘性/断路器/调度权重）与运行时状态"),
            "put": op_body("路由", "更新路由策略（热生效）", "strategy/sticky/breaker/scheduler_weights")
        },
        "/api/routing/defaults": {
            "get": op("路由", "查询路由策略默认值（恢复默认用）")
        },
        "/api/routing/parallel": {
            "get": op("路由", "查询并发请求配置（当前设置 + 默认值 + 版本摘要 + 候选目标；executionWired=true 表示流式 chat 已按此调度）"),
            "put": op_body("路由", "更新并发请求配置（CAS revision；流式 chat completions 数据面已接入并发多路发车）", "settings/revision")
        },
        // #38 粘滞会话管理面（对照 Agent2API routing_workspace 的 get_sticky/clear_sticky）
        "/api/routing/sticky": {
            "get": op_params("路由", "当前粘滞条目快照（session+model 亲和；条目含渠道名映射与双 TTL 剩余秒；total/truncated 有界 500）", &[query_param("query", "string", "可选：对 session_id/model/channel_id/渠道名的小写包含过滤")])
        },
        "/api/routing/sticky/clear": {
            "post": op_body("路由", "解除粘滞（只删内存亲和记录，不写策略快照；下次该会话选路自然重走 HRW）", "id（单条，GET 返回的 id）| model（按模型清）| all:true（全清）；单条可带 expectedVersion 做 CAS（版本已变 409）")
        },
        "/api/routing/sticky/candidates": {
            "get": op_params("路由", "会话粘滞可改绑候选（按原请求租户/模型/渠道资格判定，含插件账号来源；返回当前绑定版本）", &[query_param("id", "string", "会话粘滞列表返回的完整 id（session␟model）")])
        },
        "/api/routing/sticky/rebind": {
            "post": op_body("路由", "强制改绑会话粘滞（校验原请求租户、模型权限、目标渠道/插件账号资格与当前绑定版本 CAS；不符 409/400）", "id/candidateId/expectedVersion/expectedTenant?")
        },
        // #40 多规则档案 + 候选队列 + 判定预演（契约 §5）
        "/api/routing/queue": {
            "get": op_params("路由", "候选队列预演（只读，不推进 round_robin 游标；round_robin 下实际首挑由游标决定）", &[
                query_param("provider", "string", "按上游过滤"),
                query_param("model", "string", "按模型过滤"),
                query_param("session_id", "string", "按会话算粘滞命中")
            ])
        },
        "/api/routing/groups": {
            "get": op("路由", "路由组全量列表（组内容指纹 + 成员候选 provider×model 清单，对照 A2A 3.6.1）")
        },
        // 自定义提供商五条只在 paths_account（A2A 3.6.1 口径）定义一处。
        // P2-8：此前这里还有一份旧口径副本，合并时被后写块覆盖，测试比较的
        // 是去重后的 Map 所以恒绿；重复定义已删除。
        "/api/routing/profiles": {
            "get": op("路由", "读取多规则档案全量（组列表 + 规则）"),
            "put": op_body("路由", "整份写入多规则档案（写操作）", "profiles / expected_revision（过期返回 409）")
        },
        "/api/routing/profiles/history": {
            "get": op("路由", "读取当前版本与上一份可恢复的路由档案")
        },
        "/api/routing/profiles/restore": {
            "post": op_body("路由", "恢复上一份路由档案，不改基础策略（过期返回 409）", "expected_revision / target_revision")
        },
        "/api/routing/profiles/group/{id}": {
            "get": op_params("路由", "读取单个规则组", &[path_param("id")]),
            "put": op_params("路由", "写入/更新单个规则组（写操作）", &[path_param("id")]),
            "delete": op_params("路由", "删除单个规则组（写操作）", &[path_param("id")])
        },
        "/api/routing/preview": {
            "post": op_body("路由", "判定预演（与队列共用同一判定序列，可指定 group_id 预演某组）", "provider/model/session_id/group_id 等")
        },
        "/api/assistant/tools": {
            "get": op("助手", "聊天助手工具目录（管理员+开关开启→非 HighRisk 全集；否则空清单）")
        },
        "/api/assistant/tools/{name}/execute": {
            "post": op_params("助手", "助手聊天页单工具执行（确认卡确认后调用；管理员走注册表 exec、普通用户走 user_exec；被禁用/高危拦截留审计）", &[path_param("name")])
        },
        "/api/assistant/chat": {
            "post": op_body("助手", "工具回路聊天（多轮 tool-call 循环，12 轮上限；计费走订阅池+钱包；一条请求日志归集全程）", "model/messages[{role,content}]/channel_id?/max_rounds?")
        },
        "/api/assistant/sessions": {
            "get": op("助手", "助手历史会话列表（摘要，按更新时间倒序，不含消息体；最多 500 条，截断带标注）"),
            "post": op_body("助手", "保存助手会话（新建/覆盖同 id；标题自动生成后不被回存覆盖，消息体 ≤8MB）", "id/title?/messages[]/model?/reasoning?"),
            "delete": op("助手", "清空本人全部助手会话（批量删除，按用户隔离）")
        },
        "/api/assistant/sessions/{id}": {
            "get": op_params("助手", "读取单条助手会话（摘要+消息体，按用户隔离）", &[path_param("id")]),
            "delete": op_params("助手", "删除单条助手会话（不存在 404，按用户隔离）", &[path_param("id")])
        },
        "/api/update/cleanup-artifacts": {
            "post": op("更新", "一键清理更新产物（保留当前与上一版各一代回滚候选；返回 removed/bytes）")
        },
        "/api/routing/replay/{request_id}": {
            "get": op_params("路由", "路由回放快照（Phase1-B/#26/#32 只读投影：候选序/过滤原因/选中/策略快照/account_skips 按渠道分组且有界/attempt_details 逐次上游尝试明细（index/channel/provider/model/stickyHit/startedAt/finishedAt/status/error/notice；有界 64+截断计数）/route_truncated 与 attempt_details_truncated 截断计数；route_replay 开关开启的请求才有完整数据）", &[path_param("request_id")])
        },
        // 路由工作台（对照 Agent2API v3.5.0-beta.1 routing_workspace/flow/trace）
        "/api/routing/workspace": {
            "get": op_params("路由", "路由工作台：模型覆盖对比（profile vs inheritedProfile + provenance）+ 今日指标 + provider 行 + 候选队列；?model=", &[query_param("model", "string", "模型请求名（可选；空=全局视图）")])
        },
        "/api/routing/flow": {
            "get": op_params("路由", "请求流向（window/running 两 scope；detail=paths/requests/sessions/models 四档；分钟窗仅 5/10/30/60）", &[
                query_param("minutes", "integer", "5/10/30/60（缺省 10）"),
                query_param("scope", "string", "window | running（缺省 window）"),
                query_param("detail", "string", "paths | requests | sessions | models（缺省 paths）"),
                query_param("model", "string", "模型过滤"),
                query_param("client", "string", "客户端名过滤（__unknown = 没读到客户端/空名）"),
                query_param("provider", "string", "provider 过滤"),
                query_param("account", "string", "账号过滤（AIGX 无数据源，恒空并列入 unsupportedFilters）"),
                query_param("offset", "integer", "分页偏移"),
                query_param("limit", "integer", "页大小 1-100（缺省 30）")
            ])
        },
        "/api/routing/trace": {
            "get": op_params("路由", "请求跟踪列表（终态日志倒序分页；status=ok/error/switched/sticky；扫描有界 5000，scanTruncated 标注）", &[
                query_param("model", "string", "模型过滤"),
                query_param("search", "string", "模糊匹配 model/origin_model/id/request_id/channel_name"),
                query_param("status", "string", "ok | error | switched | sticky（running 请走 flow）"),
                query_param("start", "integer", "unix 秒下界"),
                query_param("end", "integer", "unix 秒上界"),
                query_param("minutes", "integer", "可选时间窗 1-1440（start 优先）"),
                query_param("offset", "integer", "分页偏移"),
                query_param("limit", "integer", "页大小 1-100（缺省 30）")
            ])
        },
        "/api/routing/trace/request": {
            "get": op_params("路由", "单条请求详情（含 routeConfig/filteredChannels/accountSkips/attemptDetails/stickyHits/对话与调试标志）", &[
                query_param("id", "string", "日志 id 或 request_id"),
                query_param("ts", "integer", "可选 unix 秒（同 id 多条时定位）"),
                query_param("view", "string", "plugin 仅返回历史插件账号、路由修订、状态和白名单排除码（无正文）")
            ])
        },
        "/api/routing/replays": {
            "get": op_params("路由", "可回放请求列表（仅 route_replay 有捕获的终态日志；status=error/sticky；单条详情仍走 /replay/{request_id}）", &[
                query_param("model", "string", "模型过滤"),
                query_param("status", "string", "error | sticky"),
                query_param("offset", "integer", "分页偏移"),
                query_param("limit", "integer", "页大小 1-100（缺省 30）")
            ])
        },
        "/api/gateway/prompt": {
            "get": op("网关", "查询系统提示词注入配置（模式/文本/模型·提供商覆盖，以及 conditions 规则表 rules）"),
            "put": op_body("网关", "更新系统提示词注入（热生效；可选 rules: 整表替换并校验，非法 400，未携带保持原值）", "mode(passthrough/custom/append/prepend/strip)/text/replace_reminders/rules")
        },
        "/api/sanitize": {
            "get": op("网关", "查询额外脱敏请求头名单（指纹脱敏）"),
            "put": op_body("网关", "更新额外脱敏请求头名单（热生效）", "headers: string[]")
        },
        "/api/purge": {
            "get": op("网关", "查询破甲控制台配置 / 进程统计 / 运行信息"),
            "put": op_body("网关", "全量更新破甲控制台配置（热生效）", "enabled/system_normalize/dead_zone_rewrite/reduce_reasoning/cross_source_fallback/skill_inject/structured_prompt 等")
        },
        "/api/purge/defaults": {
            "get": op("破甲", "读取破甲默认值（新建规则时的初值）")
        },
        "/api/purge/stats/reset": {
            "post": op("破甲", "清零统计并建立新的观察基线（写操作）")
        },
        "/api/purge/stats.csv": {
            "get": op("破甲", "导出破甲统计 CSV（四档宽表）")
        },
        "/api/purge/models/coverage": {
            "get": op("破甲", "模型套甲总览：逐模型返回预设匹配档位（pinned/exact/family/universal/none）、套的是哪条预设、是否在异源递进列表、是否图片模型（image_model，仅作展示；图片与文本同口径，通用兜底同样生效）；判定与数据面同一处实现")
        },
        "/api/purge/skills/import": {
            "post": op("网关", "导入技能包（ZIP/TAR/TGZ）到破甲技能目录（multipart 表单：file / name / overwrite）")
        },
        "/api/purge/skills/skeleton": {
            "get": op_params("破甲", "生成 SKILL.md 骨架（含 keywords 行；前端不拼 frontmatter，格式由后端解析器保证）", &[
                query_param("name", "string", "技能名（必填）；同时是默认关键词与目录名来源"),
                query_param("description", "string", "一句话说明；其 ≥2 字符的词会派生成关键词"),
                query_param("keywords", "string", "显式关键词，逗号分隔"),
                query_param("body", "string", "正文占位（可选）"),
            ])
        },
        "/api/purge/skills": {
            "post": op("破甲", "写入一份纯文本 SKILL.md（新建/粘贴/上传 .md）；先校验后落盘，解析器读不出正文即拒")
        },
        "/api/purge/fallback/suggest": {
            "get": op_params("破甲", "按主模型推荐「真异源」候选（按 owned_by 判厂商，不是 provider）；带逐条排除原因", &[
                query_param("model", "string", "主模型名（可选；缺省用配置里的 main_model）"),
                query_param("fresh", "string", "传 1 强制重算模型视图（默认走 30s 缓存）"),
            ])
        },
        "/api/purge/presets": {
            "get": op_params("网关", "检索内置破甲预设库（不带正文，只带预览）", &[
                query_param("q", "string", "关键词：匹配 id / vendor / model / title / tags"),
                query_param("vendor", "string", "厂商精确匹配（忽略大小写）"),
                query_param("limit", "integer", "返回条数，默认 50，上限 500"),
            ])
        },
        "/api/purge/presets/{id}": {
            "get": op_params("网关", "读取单条预设详情（含完整正文）", &[path_param("id")])
        },
        "/api/purge/presets/{id}/apply": {
            "post": op_params("网关", "把预设应用到结构化模板（落库热生效）或技能目录（只写盘）", &[
                path_param("id"),
                json!({
                    "name": "body",
                    "in": "body",
                    "required": true,
                    "schema": { "type": "object" },
                    "description": "target: structured_template | skill_file；activate: bool（仅结构化模板生效）",
                }),
            ])
        },
        "/api/security/policy": {
            "get": op("安全", "查询安全策略（登录失败锁定 / 登录限流阈值）"),
            "put": op_body("安全", "更新安全策略（保存即生效）", "登录失败次数/锁定时长/限流阈值")
        },
        "/api/usage-schedule": {
            "get": op("账号", "查询全局额度调度策略与 workerAvailable。仅在本地账号调度器开启时可写"),
            "put": op_body(
                "账号",
                "部分更新已授权账号的全局额度调度策略。固定间隔不跟随，已禁用账号仅允许 skip",
                "activeRecheckEnabled/activeWindowMinutes/activeRecheckSeconds/activeSettleSeconds/\
                 idleThrottleEnabled/idleMinIntervalMinutes/sharedEgressIdleMinMinutes/disabledMode/\
                 sharedEgressStaggerEnabled/sharedEgressStaggerSeconds"
            )
        },
        "/api/queue": {
            "get": op("网关", "查询排队设置（并发满时等待上限）"),
            "put": op_body("网关", "更新排队设置（热生效）", "queueMaxWaits: integer, queueWaitSeconds: integer")
        },
        "/api/scheduled-tasks": {
            "get": op("定时任务", "列出间隔型定时任务（状态/间隔/上次运行）")
        },
        "/api/scheduled-tasks/{id}": {
            "patch": op_params("定时任务", "配置任务开关/间隔（写操作）", &[path_param("id")]),
            "post": op_params("定时任务", "配置任务开关/间隔（POST 别名，与 PATCH 同 handler）", &[path_param("id")])
        },
        "/api/scheduled-tasks/{id}/run": {
            "post": op_params("定时任务", "立即执行一次（写操作）", &[path_param("id")])
        },
        "/api/upgrade": {
            "get": op("更新", "查询数据升级状态（AIGX 原生 SQLite 无旧数据，端点保留对齐 API 面）")
        },
        "/api/upgrade/run": {
            "post": op("更新", "执行数据升级（写操作）")
        },
        "/api/storage": {
            "get": op("数据", "存储概览（KV 总键数/分组统计/库文件大小）")
        },
        "/api/backup/export-encrypted": {
            "post": op_body("数据管理", "生成口令加密备份（AIGXBAK1：Argon2id+AES-256-GCM 流式包；口令只经请求体，不落盘不进日志）", "password（≥8 字符）+ include_logs?")
        },
        "/api/backup/download": {
            "get": op_params("数据管理", "下载加密备份包（?file=export-*.aigxbak，文件名只认本模块产出形态，防路径穿越）", &[query_param("file", "string", "加密包文件名")])
        },
        "/api/backup/import-encrypted": {
            "post": op_body("数据管理", "上传加密包并恢复（multipart：file+password；解密全量校验先行，恢复前自动备份当前全量）", "multipart file+password")
        },
        // 明文导出 /api/backup/export 已移除（#33 安全缺口本体）：
        // 改用 export-encrypted 三件套；明文导入保留（存量旧包迁移）。
        "/api/backup/import": {
            "post": op_body("数据", "导入备份恢复（先自动快照当前全量到 backups/ 再写回）", "BackupDocument{version,exported_at,include_logs,kv}")
        },
        "/api/notify/config": {
            "get": op("通知", "查询通知配置（脱敏）"),
            "put": op_body("通知", "更新通知配置（写操作）", "telegram/email/slack/webhook 配置组")
        },
        "/api/notify/test-telegram": {
            "post": op("通知", "发送 Telegram 测试消息")
        },
        "/api/notify/test-email": {
            "post": op("通知", "发送测试邮件")
        },
        "/api/notify/test-slack": {
            "post": op("通知", "发送 Slack 测试消息")
        },
        "/api/notify/test-webhook": {
            "post": op("通知", "发送 Webhook 测试请求")
        },
        // Bark 与上面四个 test-* 同类：一个按钮触发一条站外推送，故同样文档化，
        // 而不是塞进 EXEMPT（EXEMPT 只留给「不该被面板/AI 发现」的面）。
        "/api/notify/test-bark": {
            "post": op("通知", "发送 Bark 测试推送（站外即时推送，无持久化副作用）")
        },
        "/api/alerts/rules": {
            "get": op("告警", "列出告警规则"),
            "put": op_body("告警", "更新告警规则（写操作）", "规则数组")
        },
        "/api/alerts/active": {
            "get": op("告警", "当前活跃告警")
        },
        "/api/alerts/resolve": {
            "post": op_body("告警", "标记活跃告警已处理（写操作）", "告警 id")
        },
        "/api/alerts/history": {
            "get": op_params("告警", "告警历史", &[query_param("limit", "integer", "返回条数上限")])
        },
        "/api/alerts/test": {
            "post": op("告警", "触发测试告警")
        },
        "/api/cache/stats": {
            "get": op("缓存", "响应缓存统计")
        },
        "/api/cache/clear": {
            "post": op("缓存", "清空响应缓存（写操作）")
        },
        "/api/ip/filter": {
            "get": op("安全", "查询 IP 黑白名单"),
            "put": op_body("安全", "更新 IP 过滤配置（写操作）", "whitelist/blacklist: string[]")
        },
        "/api/ip/whitelist": {
            "post": op_body("安全", "新增 IP 白名单条目（写操作）", "pattern: string")
        },
        "/api/ip/blacklist": {
            "post": op_body("安全", "新增 IP 黑名单条目（写操作）", "pattern: string")
        },
        "/api/ip/whitelist/{pattern}": {
            "delete": op_params("安全", "删除 IP 白名单条目（写操作）", &[path_param("pattern")])
        },
        "/api/ip/blacklist/{pattern}": {
            "delete": op_params("安全", "删除 IP 黑名单条目（写操作）", &[path_param("pattern")])
        },
        "/api/panel/change-username": {
            "post": op_body("安全", "修改当前用户账号名（需当前密码，撤销其他会话保留本会话）", "currentPassword/newUsername")
        },
        "/api/panel/ip-blacklist": {
            "get": op("安全", "查询 IP 黑名单防爆破配置与当前封禁列表")
        },
        "/api/panel/ip-blacklist/settings": {
            "put": op_body("安全", "更新 IP 防爆破设置（写操作）", "enabled/maxFailures/banMinutes/progressive/scope/exemptLoopback")
        },
        "/api/panel/ip-blacklist/ban": {
            "post": op_body("安全", "手动封禁指定 IP（写操作）", "ip: string, durationMinutes?: number|null（null/0=永久）, reason?: string")
        },
        "/api/panel/ip-blacklist/unban": {
            "post": op_body("安全", "解封指定 IP（写操作）", "ip: string")
        },
        "/api/panel/ip-blacklist/clear": {
            "post": op("安全", "清空全部 IP 封禁记录（写操作）")
        },
        "/api/quota": {
            "get": op("安全", "查询额度快照只读接口开关"),
            "put": op_body("安全", "更新额度快照只读接口开关（写操作）", "quotaApiEnabled: boolean")
        },
        "/api/safeguards": {
            "get": op("安全", "查询 Claude Code Auto mode 安全检查配置（enabled/classifierModel/timeoutSecs）"),
            "put": op_body("安全", "更新 Claude Code Auto mode 安全检查配置（写操作）", "enabled?: boolean, classifierModel?: string, timeoutSecs?: 5~120")
        },
        // ── beta.2 配置面新增（对照 real_admin_routes 同步登记）──────────
        "/api/routing/errors": {
            "get": op("路由", "查询统一错误处理策略（重试/换号判定）"),
            "put": op_body("路由", "更新错误处理策略（热生效）", "retry/fallback/switch 策略字段")
        },
        "/api/plugins/catalog/preview": {
            "post": op_body("插件", "预览目录声明（不联网、不执行）", "schemaVersion/schema: 1|2, plugins: array")
        },
        "/api/plugins/magpie/catalog": {
            "get": op("插件", "读取 Magpie 社区目录只读快照；无快照时返回空快照并触发一次后台刷新（AIGX 暂无脚本宿主）")
        },
        "/api/plugins/magpie/catalog/refresh": {
            "post": op("插件", "同步拉取并保存 Magpie 社区目录快照（固定 HTTPS 源，失败保留旧快照）")
        },
        "/api/plugins/collectors": {
            "get": op("插件", "列出已安装的本地用量采集插件、运行器附着状态与最近扫描汇总")
        },
        "/api/plugins/collectors/{plugin_id}/info": {
            "post": op_params("插件", "调用已就绪的本地采集插件 `collector.info` 并缓存元信息", &[path_param("plugin_id")])
        },
        "/api/plugins/collectors/{plugin_id}/preview": {
            "post": op_params("插件", "调用已就绪的本地采集插件 `collector.preview` 预览采样记录（不推进游标）", &[path_param("plugin_id")])
        },
        "/api/plugins/collectors/{plugin_id}/scan": {
            "post": op_params("插件", "调用已就绪的本地采集插件 `collector.scan` 执行一次手动扫描并记录游标与汇总", &[path_param("plugin_id")])
        },
        "/api/plugins/tasks/calendar/preview": {
            "post": op_body("插件", "预览任务日历（最多 14 天，不注册、不执行）", "cron: 5 fields, after_utc_ms, timezone?, horizon_hours?, limit?")
        },
        "/api/plugins/tasks": {
            "get": op("插件", "列出已启用且声明 tasks.v1 的 WASM 插件通过 tasks.list 声明的任务（运行环境操作与后台维护任务）；失败项进入 errors，不伪造任务"),
            "patch": op_body("插件", "保存某个插件任务的设置（对象 ≤4 KiB），下次 tasks.run 随 settings 下发；返回刷新后的任务列表", "{provider, task, settings}")
        },
        "/api/plugins/tasks/run": {
            "post": op_body("插件", "同步执行一个已声明任务（调用插件 tasks.run，超时 60 秒）；AIGX 不支持 account 或 background=true，明确拒绝", "{provider, task, account?, background?}")
        },
        "/api/plugins/accounts/pre-enrollments": {
            "get": op("插件", "列出本地未启用的供应账号及撤销记录（默认禁用）"),
            "post": op_body("插件", "按准确原包记录预登记供应账号，不接受凭据或授权运行", "id, version, target, catalog_sha256, archive_sha256, archive_bytes")
        },
        "/api/plugins/accounts/pre-enrollments/{id}/catalog": {
            "get": op_params("插件", "读取预登记账号的精确模型标识、同步状态、审核状态及逐模型路由预演（不会派发）", &[path_param("id")]),
            "put": plugin_account_catalog_stage_op(),
            "post": plugin_account_catalog_change_op()
        },
        "/api/plugins/accounts/pre-enrollments/{id}/catalog/refresh": {
            "post": plugin_account_catalog_refresh_op()
        },
        "/api/plugins/accounts/pre-enrollments/{id}/catalog/inspect": {
            "post": plugin_account_catalog_inspect_op()
        },
        "/api/plugins/accounts/pre-enrollments/{id}/catalog/sync": {
            "post": plugin_account_catalog_sync_op()
        },
        "/api/plugins/accounts/pre-enrollments/{id}/catalog/validate": {
            "post": plugin_account_catalog_validate_op()
        },
        "/api/plugins/accounts/pre-enrollments/{id}/revoke": {
            "post": plugin_account_revoke_op()
        },
        "/api/plugins/provider-accounts": {
            "get": op("插件", "列出管理员绑定的上游供应账号、派发资格与登录会话（不含凭据）；account_profiles 仅投影已保存公开账号名称、昵称和邮箱且绑定该账号修订及代次，不请求上游；可选 latest_auth_session_failure 仅标记本代最近已记录的登录或续期会话失败，不表示凭据无效"),
            "post": op_body("插件", "把管理员管理的上游账号绑定到已安装的 provider 插件（或旧版插件供应渠道），仅保存来源证据和加密凭据引用；直接绑定路径的证据须与安装记录派生锁或本地 KV 锁逐字段相等", "provider (installed plugin id) or legacy channel_id, source_lock, optional tenant_id; optional pre_enroll_account_id with expected_pre_enroll_revision")
        },
        "/api/plugins/provider-accounts/create-options": {
            "get": op("插件", "列出已安装的 provider 插件（来源固定证据由安装记录派生并与本地 KV 锁去重合并、同源预登记与现有账号数），供添加账号向导选择")
        },
        "/api/plugins/provider-accounts/{id}/usage-schedule": {
            "get": op("插件", "查询账号额度定时查询策略"),
            "put": op_body("插件", "设置版本锁定的账号额度定时查询；默认关闭，失败不重试", "expected_revision, expected_generation, expected_policy_revision, enabled, interval_minutes")
        },
        "/api/plugins/provider-accounts/usage-jobs": {
            "post": op_body("插件", "仅对选定的同租户账号执行用量查询；最多 32 个、同幂等键不重复执行", "idempotency_key: UUID, accounts: [{id, revision, generation}]")
        },
        "/api/plugins/provider-accounts/usage-jobs/{id}": {
            "get": op_params("插件", "读取管理员自己的查询进度与有界回执；不查询上游", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/usage-jobs/{id}/cancel": {
            "post": op_params("插件", "停止后续查询；进行中的请求不保证已取消", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/usage": {
            "get": op("插件", "查询全部上游账号的余额/用量；通过已就绪的 provider 运行时调用 `usage.query`，未支持或无运行器时明确返回 supported=false（不返回假 0）")
        },
        "/api/plugins/provider-accounts/usage/snapshot": {
            "get": op_params("插件", "读取最近一轮用量查询落盘的每账号读数（at 为该轮开始时间；无快照时 at=null、results=[]），只读缓存不重复调上游", &[query_param("account_id", "string", "可选：只返回该账号的读数（规范 v4 UUID）")])
        },
        "/api/plugins/provider-accounts/connections": {
            "get": op("插件", "按上游账号统计网关数据面当前在途请求数（只列 active>0 的账号；无账号归属的渠道型在途请求不计入任何账号）")
        },
        "/api/plugins/provider-accounts/import-batch": {
            "post": op_body("插件", "批量导入账号文件（兼容 aigx-provider-accounts/v1 导出 accounts 数组、A2A agent2api-account JSON 与 .info/token 文本），逐条独立 create+import+初始设置落库，返回逐条 ok/error 结果；runner 不可用整体返回 409", "items?: [{provider?, credential?, inputs?, label?, settings?}], files?: [{name?, content? 或 authFileB64}], accounts?: [...] 或直接 JSON 数组；可选 default_provider/provider、source_lock、method_index、source")
        },
        "/api/plugins/provider-accounts/metrics": {
            "get": op("插件", "一次拉取列表动态列（不查上游）：connections 连接数、rate_limits（含网关熔断窗口）、daily_burn（无采样时 dailyBurn=null 附原因）、usage_snapshots")
        },
        "/api/plugins/provider-accounts/credit-report": {
            "get": op_params("插件", "积分消耗「使用 vs 过期」按日拆分报表：基于真实余额差值采样 + 积分包到期/过期流水 + 无请求活跃度归因（used+expired 守恒），区间 7d/14d，无采样账号不列 0", &[query_param("range", "string", "可选：7d（默认）或 14d")])
        },
        "/api/plugins/provider-accounts/{id}/rate-limits/clear": {
            "post": op_body("插件", "清除账号模型限流记录（model 省略/空串=全部；includeProvider=true 同时清网关冷却与熔断限流窗口），返回 cleared 数与最新 account", "model?: string|null, includeProvider?: boolean, expected_revision?: number")
        },
        "/api/plugins/provider-accounts/groups": {
            "get": op("插件", "列出自定义分组（按 order 升序，附成员数），不补登、不查上游"),
            "post": op_body("插件", "新建自定义分组；重名返回 409、名字非法返回 400", "name: string（trim 后非空、无控制字符、≤64 字符）")
        },
        "/api/plugins/provider-accounts/groups/{name}": {
            "patch": op_body("插件", "分组改名（同步改写成员账号的 group）或改显示顺序；改名为版本栅栏操作，expected_revision 必填", "name?: 新名, order?: 新顺序, expected_revision?: 分组列表返回的 revision 字符串（改名时必填；兼容旧数字成员版本）"),
            "delete": op_params("插件", "删除分组并把成员账号的 group 清空；账号本身不删除", &[path_param("name")])
        },
        "/api/plugins/provider-accounts/selection": {
            "post": op_body("插件", "按筛选条件（provider/status/q）返回命中的全部账号 id 与总数，供跨页多选；不返回账号记录", "provider?, status?, q?")
        },
        "/api/plugins/provider-accounts/refresh-expiring": {
            "post": op_body("插件", "批量续期所有已过期/临期且无待处理登录会话的 ACTIVE 账号；逐账号返回结果，缺少登录运行时返回 runner_unavailable", "window_ms?（默认 24h，1min~30d）")
        },
        "/api/plugins/provider-accounts/export-files": {
            "post": op_body("插件", "按 confirm=true 导出单个账号或某提供商全部账号的明文凭据（格式 aigx-provider-accounts/v1）；只导出服务端已持有的凭据，非 active 账号凭据为 null", "confirm: true, id? 或 provider?（二选一）")
        },
        "/api/plugins/provider-accounts/login-method-schema": {
            "get": op("插件", "返回登录方式/动态 prompt 的稳定字段契约（与 /:id/login-methods 的 methods 形状一致），供添加账号向导预渲染表单")
        },
        "/api/plugins/provider-accounts/{id}": {
            "get": op_params("插件", "读取上游供应账号状态、凭据引用状态与派发资格", &[path_param("id")]),
            "patch": plugin_provider_account_update_op(),
            "delete": plugin_provider_account_action_op("物理删除上游供应账号、销毁当前代次凭据并清理其会话与排序槽位，记录 removed 审计事件")
        },
        "/api/plugins/provider-accounts/{id}/refresh": {
            "post": op_params("插件", "续期单个账号的授权（与 renew 同一流程，A2A 命名别名）", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/{id}/reveal-credentials": {
            "post": op_body("插件", "按需查看单账号的明文凭据；需 confirm=true（probe=true 仅返回契约）。凭据仅在响应体返回、绝不进列表/详情", "confirm?: boolean, probe?: boolean")
        },
        "/api/plugins/provider-accounts/{id}/rpm-policy": {
            "get": op_params("插件", "读取关联账号的 RPM 策略和原生尝试窗口快照；window_observation=null 表示不可观测，并非零；不调用上游", &[path_param("id")]),
            "put": plugin_provider_account_rpm_policy_op()
        },
        "/api/plugins/provider-accounts/reorder": {
            "post": op_body("插件", "按完整账号 id 排列整队显示顺序（queue 必须是当前全部账号 id 的排列）", "queue: [account_id, ...]")
        },
        "/api/plugins/provider-accounts/sorting": {
            "get": op("插件", "按提供商分组返回当前管理员显示顺序（provider_order / account_order / provider_rank）与已保存的自动排序规则"),
            "put": op_body("插件", "按 expected_revision 栅栏保存某提供商的自动排序规则；balance/credit 无实时用量运行器，保存即拒绝（400），传 rules=null 恢复手动顺序", "expected_revision, provider, rules: [{key: manual|priority|expiry, direction: asc|desc, enabled}?] | null")
        },
        "/api/plugins/provider-accounts/sorting/apply": {
            "post": op("插件", "把已保存且启用的自动排序规则落库为管理员显示顺序（仅同一提供商分组内重排，applied/skipped 逐提供商报告）；无规则时保持原顺序")
        },
        "/api/plugins/provider-accounts/sorting/apply-provider": {
            "post": op_body("插件", "按已保存规则重排一个提供商的账号显示顺序；在同一事务检查规则版本和组内完整顺序，其他提供商槽位不变", "provider, expected_revision, expected_members: [account_id, ...]")
        },
        "/api/plugins/provider-accounts/provider-groups": {
            "get": op("插件", "读取管理员自定义的提供商分组与分组映射（仅展示设置，不影响路由）"),
            "put": op_body("插件", "保存提供商分组与映射（最多 64 组、512 条映射；未知分组映射自动清理；颜色限定 blue/emerald/amber/violet/rose/slate）", "兼容旧格式 {groups: [{id, name, color?}], assignments: {provider: group_id}}；新客户端传 {expected: 原快照, value: 新快照}，并发修改返回 409")
        },
        "/api/plugins/provider-accounts/{id}/move": {
            "post": op_params("插件", "在同一提供商分组内与上方/下方相邻账号交换显示顺序（已到边界时返回原顺序）", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/batch": {
            "post": op_body("插件", "批量启用/停用/撤销/删除上游账号；逐项以 expected_revision 栅栏并逐项返回成功或错误码（删除项忽略栅栏，缺失 id 返回 not_found）", "action: enable|disable|revoke|remove, items: [{id, expected_revision}]")
        },
        "/api/plugins/provider-accounts/{id}/login": {
            "post": plugin_provider_account_action_op("开始授权登录（可选 method_index/inputs/mode/locale）；运行器未就绪时返回 plugin_login_failed/plugin_error_code=not_ready（缺少登录驱动时为 runner_unavailable）")
        },
        "/api/plugins/provider-accounts/{id}/catalog/link": {
            "post": plugin_provider_account_action_op("为尚未关联的供应账号创建新的私有模型目录，不改变凭据、启用状态或路由")
        },
        "/api/plugins/provider-accounts/{id}/login-methods": {
            "get": plugin_provider_account_login_methods_op()
        },
        "/api/plugins/provider-accounts/{id}/shared-connection": {
            "get": op_params("插件", "只读账号绑定的共享连接摘要与同租户在册账号数；不含连接凭证、不探测上游", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/{id}/usage/history": {
            "get": op_params("插件", "只读已保存的每日用量观测，单账号查询最近 14 个 UTC 观测日期，本人成功后台任务回执自创建起 24 小时；每日最多一条，新到旧；不触发查询、不推算账单", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/{id}/usage": {
            "get": op_params("插件", "查询单个上游账号的余额/用量；通过已就绪的 provider 运行时调用 `usage.query`，未支持或无运行器时明确返回 supported=false（不返回假 0）", &[path_param("id")])
        },
        "/api/plugins/provider-accounts/{id}/import": {
            "post": plugin_provider_account_import_op()
        },
        "/api/plugins/provider-accounts/{id}/renew": {
            "post": plugin_provider_account_action_op("续期账号授权；运行器未就绪时返回 plugin_login_failed/plugin_error_code=not_ready（缺少登录驱动时为 runner_unavailable）")
        },
        "/api/plugins/provider-accounts/{id}/revoke": {
            "post": plugin_provider_account_action_op("撤销上游账号并销毁服务端凭据，旧登录/续期结果不能复活")
        },
        "/api/plugins/provider-accounts/{id}/disable": {
            "post": plugin_provider_account_action_op("停用上游账号，立即取消新派发资格并中止待处理会话")
        },
        "/api/plugins/provider-accounts/{id}/enable": {
            "post": plugin_provider_account_action_op("重新启用已停用且仍持有服务端凭据的上游账号")
        },
        "/api/plugins/provider-accounts/{id}/sessions/{session_id}/cancel": {
            "post": plugin_provider_account_session_op()
        },
        "/api/plugins/provider-accounts/login-methods": {
            "get": op("插件", "按提供商预查询插件声明的全部登录方式（无需先建空账号）")
        },
        "/api/plugins/provider-accounts/login-prompts": {
            "post": op_body("插件", "按用户输入动态刷新插件声明的登录提示字段", "{provider, methodIndex, inputs?, locale?}")
        },
        "/api/plugins/provider-accounts/batch-import": {
            "post": op_body("插件", "批量导入多账号 JSON 或 .zsb 加密导出包", "{provider, content, bundlePassword?, labelPrefix?, group?}")
        },
        "/api/import/zcode-switch": {
            "get": op("插件", "扫描本机 zcode-switch 目录中的可导入账号（脱敏，不返密钥）"),
            "post": op_body("插件", "按勾选 ID 批量导入 zcode-switch 账号", "{provider, ids, labelPrefix?, group?}")
        },
        "/api/import/cc-switch": {
            "get": op("渠道", "只读扫描本机 cc-switch SQLite 数据库中的 Claude/Codex 供应商配置")
        },
        "/api/plugins/provider-accounts/{id}/sessions/{session_id}/step": {
            "post": plugin_provider_account_step_op()
        },
        "/api/plugins/checkins": {
            "get": op("插件", "列出管理员管理上游账号的签到状态与能力，以及只读插件账号登记簿和已核实的预登记关联；account_profiles 为同修订/代次公开身份摘要（与客户钱包签到分离；不触发签到）")
        },
        "/api/plugins/checkins/schedules": {
            "get": op("插件", "列出平台级（按 provider 插件）签到计划及其账号结果摘要（与客户钱包签到分离）"),
            "post": op_body("插件", "为某个 provider 插件创建平台级签到计划并把 cron/时区/启停应用到其账号（默认关闭；账号级时区/能力/版本校验保留，逐账号返回结果）", "{plugin_id, cron, timezone, enabled?: boolean}")
        },
        "/api/plugins/checkins/schedules/{id}": {
            "put": op_body("插件", "修改/启停平台级签到计划（按 expected_revision 栅栏），并把新计划应用到该插件的账号（逐账号返回结果）", "{expected_revision, cron, timezone, enabled}"),
            "delete": op_params("插件", "删除平台级签到计划（按 expected_revision 栅栏），先关闭该插件全部已启用账号级计划后再删除；账号记录与历史保留", &[path_param("id")])
        },
        "/api/plugins/checkins/schedules/{id}/results": {
            "get": op_params("插件", "读取平台级签到计划下各账号的最近签到结果与历史计数", &[path_param("id")])
        },
        "/api/plugins/checkins/schedule-plan-overview": {
            "get": op("插件", "读取已保存帐号签到配置的分组总览和平台计划覆盖；不创建、启用或执行签到")
        },
        "/api/plugins/checkins/settings": {
            "get": op("插件", "读取定时签到总开关（全局 settings；默认开启）"),
            "put": op_body("插件", "设置定时签到总开关（关闭后 worker 不再自动签到；手动单签仍可用）", "{auto_enabled: boolean}")
        },
        "/api/plugins/checkins/records/clear": {
            "post": op_body("插件", "清空历史签到台账（保留 occurrences 与计划）；需显式 confirm", "{confirm: true}")
        },
        "/api/plugins/checkins/accounts/{id}/participation": {
            "put": op_body("插件", "设置账号是否参与定时/批量签到（revision 栅栏）；关闭时 worker 与批量跳过该账号，手动单签仍可用", "{expected_account_revision, enabled: boolean}")
        },
        "/api/plugins/checkins/batch/preview": {
            "post": op_body("插件", "预检明确选择的上游账号；不签到、不修改计划，不写入历史。每批 1 至 16 个不重复账号", "{accounts:[{account_id,excluded}]}")
        },
        "/api/plugins/checkins/batch/run": {
            "post": op_body("插件", "仅按预检版本和当地日期手动派发；未排除的账号须提交自己的 fence；逐项返回结果", "{accounts:[{account_id,excluded,fence?}]}")
        },
        "/api/plugins/checkins/batch/start": {
            "post": op_body("插件", "启动异步批量签到作业并立即返回 receipt（同 batch/run 的已审核 selection+fence，每批 1 至 16 个；已有活动作业返回 409）", "{accounts:[{account_id,excluded,fence?}]}")
        },
        "/api/plugins/checkins/batch/status": {
            "get": op("插件", "读取当前/最近一次异步批量签到作业 receipt（无作业时 receipt=null）")
        },
        "/api/plugins/checkins/batch/status/{id}": {
            "get": op_params("插件", "按 id 读取异步批量签到作业 receipt（revision 单调递增；未知 id 404）", &[path_param("id")])
        },
        "/api/plugins/checkins/batch/stop": {
            "post": op_body("插件", "请求停止运行中的异步批量签到作业（不匹配 expected_revision 或非 running 返回 409；停止后不再派发新账号）", "{id, expected_revision}")
        },
        "/api/plugins/checkins/vouchers/active": {
            "get": op("插件", "读取官网当前有效签到福利活动及本实例已领取兑换码（缓存 300s/失败 60s；离线回 active=false；Cache-Control: no-store）")
        },
        "/api/plugins/checkins/vouchers/claim": {
            "post": op_body("插件", "向官网实时领取 1 个兑换码并扣减库存，成功后持久化到本地 KV 供回看（失败返回 400/502，绝不伪造兑换码）", "{campaignId}")
        },
        "/api/plugins/checkins/accounts/{id}": {
            "get": op_params("插件", "读取上游账号签到能力、计划、最近状态与历史（不会派发）", &[path_param("id")])
        },
        "/api/plugins/checkins/accounts/{id}/run": {
            "post": op_body("插件", "手动触发一次上游账号签到；与定时计划共用当日去重与租约", "{expected_account_revision}")
        },
        "/api/plugins/checkins/accounts/{id}/schedule": {
            "put": op_body("插件", "保存上游账号签到计划；自动签到默认关闭，仅支持签到的账号可开启", "{expected_account_revision, expected_plan_revision, cron, timezone, auto_enabled}")
        },
        "/api/plugins/checkins/accounts/{id}/calendar-window": {
            "get": op_params("插件", "读取此账号实际保存的日历窗口与下次执行时间；不是 Cron 预测", &[path_param("id")]),
            "put": op_body("插件", "明确启用/关闭日历签到窗口；按账号本地日期分散执行，错过不补签；不处理滚动奖励", "{expected_account_revision,expected_plan_revision,timezone,enabled,window:{start_minute,end_minute}}")
        },
        "/api/plugins/checkins/accounts/{id}/activity-capability": {
            "get": op_params("插件", "只读返回账号日签预检与排程配置，以及已核对原包的独立活动参考；不联网、不领福利、不调度", &[path_param("id")])
        },
        "/api/plugins/checkins/accounts/{id}/capability": {
            "put": op_body("插件", "记录观察到的 provider.info 签到能力声明（不是运行授权）", "{expected_account_revision, declared_checkin, declared_claims, declared_tasks?}")
        },
        "/api/plugins/checkins/accounts/{id}/verify": {
            "post": op_body("插件", "对未确认结果只查询上游状态并记录核对，不重派、不计为签到成功", "{expected_account_revision, occurrence_day?}")
        },
        "/api/plugins/checkins/history": {
            "get": op_params("插件", "只读分页查询上游账号保留的签到历史，新到旧；传回完整三元游标以继续", &[
                query_param("account_id", "string", "精确账号 ID"), query_param("plugin_id", "string", "账号当前的插件 ID"),
                query_param("source", "string", "manual / scheduled / configuration"), query_param("outcome", "string", "事件结果"),
                query_param("keyword", "string", "按结果或说明模糊搜索（大小写不敏感，≤128 字）"),
                query_param("from_utc_ms", "integer", "起始时间，包含"), query_param("through_utc_ms", "integer", "截止时间，包含"),
                query_param("before_utc_ms", "integer", "游标时间"), query_param("before_account_id", "string", "游标账号"), query_param("before_seq", "integer", "游标序号"),
                query_param("limit", "integer", "页大小，默认 25，最多 100")])
        },
        "/api/plugins/checkins/accounts/{id}/history": {
            "get": op_params("插件", "读取上游账号签到历史（最新在前，最多 200 条）", &[path_param("id"), query_param("limit", "integer", "返回条数上限")])
        },
        "/api/task-plugins": {
            "get": op("插件", "列出已安装的定时任务插件（含启用/停用 enabled 字段）、停用草稿与安装状态（草稿永不可运行）"),
            "post": op_body("插件", "导入单文件任务脚本为停用草稿（仅 rawScript；不安装、不审批、不执行，不接受任务参数或密钥）", "{rawScript}")
        },
        "/api/task-plugins/parse": {
            "post": op_body("插件", "解析单文件 QuickJS 任务脚本头部声明并归一化；只读，不安装、不执行", "{rawScript}")
        },
        "/api/task-plugins/import": {
            "post": op_body("插件", "导入单文件任务脚本为停用草稿（与 POST /api/task-plugins 等价；仅 rawScript，不泄密钥）", "{rawScript}")
        },
        "/api/task-plugins/preview": {
            "post": op_body("插件", "沙箱试跑未保存的任务脚本草稿（单并发；不安装、不批准、不落盘；禁网、禁通知与验证码，存储仅驻内存）", "{rawScript, actionId?, values?, storage?}")
        },
        "/api/plugin-captcha/pending": {
            "get": op("插件", "列出任务插件正在等待管理台作答的人机验证请求（选项与创建时间，最多 32 条）")
        },
        "/api/plugin-captcha/complete": {
            "post": op_body("插件", "提交人机验证答案给等待中的任务（纯文本或 JSON；未知或已结束的请求返回 completed=false）", "{id, solution}")
        },
        "/api/task-plugins/{id}": {
            "put": op_body("插件", "编辑停用草稿（rawScript 头部 id 必须一致；expectedRevision 过期返回 409；已审批安装插件不可直接编辑）", "{rawScript, expectedRevision?}"),
            "patch": op_body("插件", "部分更新已安装任务插件（enabled 启停经插件中心审批/生命周期持久化；notifyAllowed 由脚本声明与通知渠道决定、captchaAllowed 由脚本声明决定，均不能经 PATCH 开启；草稿拒绝）", "{enabled?, notifyAllowed?, captchaAllowed?}"),
            "post": op_body("插件", "PATCH 同义别名：部分更新已安装任务插件（与 A2A POST /{id} 同 handler）", "{enabled?, notifyAllowed?, captchaAllowed?}"),
            "delete": op_params("插件", "删除停用草稿；已安装任务插件请走插件中心停用/卸载", &[path_param("id")])
        },
        "/api/task-plugins/{id}/permissions": {
            "post": op_body("插件", "与 PATCH /api/task-plugins/{id} 同一 handler（A2A 权限/启停别名）", "{enabled?, notifyAllowed?, captchaAllowed?}")
        },
        "/api/task-plugins/{id}/draft": {
            "get": op_params("插件", "读取停用草稿详情（含当前活动版本 rawScript 与版本列表；不含任务参数/密钥）", &[path_param("id")])
        },
        "/api/task-plugins/{id}/export": {
            "get": op_params("插件", "导出单文件任务脚本（仅头部声明与脚本体，不含任务参数、密钥、运行结果）", &[path_param("id"), query_param("version", "string", "指定导出版本，省略时使用活动版本"), query_param("draft", "boolean", "true 仅导出草稿，false 仅导出已安装插件，省略时优先草稿")])
        },
        "/api/task-plugins/{id}/export-zip": {
            "get": op_params("插件", "导出可重新导入的任务插件 ZIP 包（pack.json + script.js + 可选图标，不含任务参数、密钥与运行记录）", &[path_param("id"), query_param("version", "string", "指定导出版本，省略时使用活动版本"), query_param("draft", "boolean", "true 仅导出草稿，false 仅导出已安装插件，省略时优先草稿")])
        },
        "/api/task-plugins/{id}/versions/{version}/activate": {
            "post": op_params("插件", "把草稿的指定版本设为当前版本（草稿仍不可运行）", &[path_param("id"), path_param("version")])
        },
        "/api/task-plugins/{id}/versions/{version}": {
            "delete": op_params("插件", "删除草稿的指定版本（最后一个版本返回 409，请删除整个草稿）", &[path_param("id"), path_param("version")])
        },
        "/api/task-jobs": {
            "get": op("插件", "列出定时任务实例与运行状态（不含加密凭据）"),
            "post": op_body("插件", "新建定时任务实例；secret/password 字段加密保存，自动排程按 5 段 Cron 与时区计算", "{pluginId, name, cronExpression, timezone?, timeoutSeconds?, enabled?, values?, clearSecrets?}")
        },
        "/api/task-jobs/validate-cron": {
            "post": op_body("插件", "校验 5 段 Cron 与 IANA 时区并返回后续 3 次执行时间（不注册任务）", "{cronExpression, timezone?}")
        },
        "/api/task-jobs/cron-preview": {
            "post": op_body("插件", "校验 5 段 Cron 与 IANA 时区并预览后续最多 5 次执行时间（无效时返回 valid=false，不注册任务）", "{cronExpression, timezone?, count?}")
        },
        "/api/task-jobs/{id}": {
            "put": op_body("插件", "整体更新任务实例（仅 enabled 时作为内联启停）；不能更换所属插件", "{pluginId, name, cronExpression, timezone?, timeoutSeconds?, enabled?, values?, clearSecrets?}"),
            "patch": op_body("插件", "内联启用/停用任务实例并重算下次执行时间", "{enabled}"),
            "post": op_body("插件", "内联启用/停用任务实例（与 PATCH 等价，兼容 A2A 客户端）", "{enabled}"),
            "delete": op_params("插件", "停止并删除任务实例及其运行记录", &[path_param("id")])
        },
        "/api/task-jobs/{id}/run": {
            "post": op_params("插件", "立即执行一次定时任务；与排程共用单任务互斥，超时/取消/崩溃记为 uncertain 且不自动重试", &[path_param("id")])
        },
        "/api/task-jobs/{id}/stop": {
            "post": op_params("插件", "取消正在执行的任务（结果记 uncertain）", &[path_param("id")])
        },
        "/api/task-jobs/{id}/action": {
            "post": op_body("插件", "触发插件声明的交互动作 {actionId, values?}；草稿覆盖值不落库，不更新任务最近执行状态", "{actionId, values?}")
        },
        "/api/task-jobs/{id}/duplicate": {
            "post": op_params("插件", "复制任务实例为停用副本；不复制加密凭据、存储快照与历史", &[path_param("id")])
        },
        "/api/task-jobs/{id}/runs": {
            "get": op_params("插件", "按新到旧读取任务运行记录（每个任务最多保留 50 条）", &[path_param("id"), query_param("limit", "integer", "返回条数上限，默认 30，最多 100")]),
            "delete": op_params("插件", "清空任务运行记录", &[path_param("id")])
        },
        "/api/plugins/account-catalog": {
            "get": op_params("插件", "统一账号级模型目录与发布/路由状态投影；registry_accounts 独立列出已登记的插件账号，registry_profiles 为同修订/代次公开身份摘要。仅预登记账号及完整来源锁匹配时关联目录；未关联账号不产生模型或路由。可选 key_id/group 计算客户可用性", &[
                query_param("key_id", "string", "API Key 内部 id；给出时计算该 Key 的 customer_available / customer_reason_code"),
                query_param("group", "string", "分组名；缺省用 Key 的 group（无 Key 时为 default）"),
            ])
        },
        "/api/task-jobs/template/validate": {
            "post": op_body("插件", "校验导入的调度模板并返回停用草稿预填与插件可用性（未安装/已停用/运行器未就绪）；模板仅含 cron/时区/超时/插件身份", "{schema?, kind?, pluginId, pluginVersion?, cronExpression, timezone?, timeoutSeconds?}")
        },
        "/api/task-jobs/{id}/template": {
            "get": op_params("插件", "导出调度模板（仅 Cron、时区、超时与插件身份；不含任务参数、密钥、运行结果）", &[path_param("id")])
        },
        "/api/plugins/route-network": {
            "get": op("插件", "读取插件路由渠道配置、账号主备/优先级/权重/可用状态与逐模型排除原因")
        },
        "/api/plugins/route-preview": {
            "get": op_params("插件", "按模型预览插件路由候选资格与排除原因（可选 model 参数）", &[
                query_param("model", "string", "对外模型别名（省略返回全部已审核模型）"),
            ])
        },
        "/api/plugins/route-channels/{id}/history": {
            "get": op_params("插件", "按新到旧读取最近八个已替换渠道修订；仅配置，不含凭据和授权", &[path_param("id")])
        },
        "/api/plugins/route-channels/{id}/rollback/preview": {
            "post": plugin_route_rollback_op(false)
        },
        "/api/plugins/route-channels/{id}/rollback": {
            "post": plugin_route_rollback_op(true)
        },
        "/api/plugins/route-channels/{id}/preview": {
            "post": plugin_route_channel_op(true)
        },
        "/api/plugins/route-channels/{id}": {
            "put": plugin_route_channel_op(false)
        },
        "/api/plugins/script/manifest/preview": {
            "post": op_body("插件", "预览 Magpie / OpenCode 清单声明（不读取脚本）", "package.json: name, version, main, exports")
        },
        "/api/plugins/package/inspect": {
            "post": plugin_package_inspection_op(true)
        },
        "/api/plugins/package/receipts": {
            "get": op("插件", "列出本地检查回执（不是安装列表）"),
            "post": plugin_package_receipt_op()
        },
        "/api/plugins/package/source-match": {
            "post": op_body("插件", "离线核对固定目录与提供商 ZIP，不安装或验证发布者", "multipart catalog / package; X-Plugin-Catalog-Sha256, X-Plugin-Id, X-Plugin-Version")
        },
        "/api/plugins/package/source-locks": {
            "get": op("插件", "列出离线目录与原包固定记录，不是安装列表"),
            "post": op_body("插件", "重新核对并显式保存首份固定记录，不授予安装或运行权限", "multipart catalog / package; X-Plugin-Catalog-Sha256, X-Plugin-Id, X-Plugin-Version")
        },
        "/api/plugins/previews/codearts/evidence": {
            "get": op("插件", "检查固定 CodeArts 版本的离线来源和回执；不签发授权或运行")
        },
        "/api/plugins/trials/builtin": {
            "post": op("插件", "管理员内置 worker 试跑，空请求与一次性 X-AIGX-Trial-Grant；默认禁用")
        },
        "/api/plugins/trials/builtin/grant": {
            "post": op("插件", "显式允许同一管理员会话执行一次内置试跑，最长 30 秒"),
            "delete": op("插件", "撤销尚未开始的一次性内置试跑，不终止已开始的试跑")
        },
        "/api/plugins/sources": {
            "get": op("插件", "列出管理员配置的 HTTPS 插件源、可信公钥与目录快照（不批准安装）")
        },
        "/api/plugins/sources/{id}": {
            "put": op_body("插件", "创建或修订 HTTPS 插件源配置（签名模式仅创建时选择，需 expected_revision）", "url, trusted_keys[], signature_format?, expected_revision"),
            "patch": op_body("插件", "更新插件源展示名称与启停标记", "displayName?, enabled?"),
            "delete": op_body("插件", "移除 HTTPS 插件源及其快照与待审批预览；仍有已批准/启用安装引用该源时拒绝（需 expected_revision）", "expected_revision")
        },
        "/api/plugins/sources/{id}/refresh": {
            "post": op_body("插件", "服务端拉取并保存源目录快照（单进程配额、大小上限与超时）", "expected_revision")
        },
        "/api/plugins/sources/refresh": {
            "post": op("插件", "逐个刷新全部已配置插件源目录快照；逐源返回成功/失败与真实状态码，不批准或安装任何插件")
        },
        "/api/plugins/update": {
            "get": op("插件", "基于当前安装账本与目录快照汇总可更新插件（只读，不联网刷新、不批准、不安装；逐项附 update_status）")
        },
        "/api/plugins/sources/{id}/verify": {
            "post": op_body("插件", "下载并校验指定版本的包/模块摘要与签名状态，仅预览不安装", "plugin_id, version, expected_source_revision, expected_snapshot_revision")
        },
        "/api/plugins/sources/{id}/upstream-task/verify": {
            "post": op_body("插件", "只读校验固定官方目录任务原包和发布者签名；不保存审批预览、不安装、不执行", "plugin_id, version, release_ref, archive_sha256, expected_source_revision, expected_snapshot_revision, expected_catalog_sha256")
        },
        "/api/plugins/sources/{id}/upstream-task/stage": {
            "post": op_body("插件", "保存已验证的官方任务原包与证据到独立保管表；不创建审批预览、不启用", "plugin_id, version, release_ref, archive_sha256, expected_source_revision, expected_snapshot_revision, expected_catalog_sha256")
        },
        "/api/plugins/sources/{id}/upstream-task/approval-review": {
            "post": op_body("插件", "读取本地官方任务暂存证据和权限，不联网、不审批", "plugin_id, version, release_ref, archive_sha256, expected_source_revision, expected_snapshot_revision, expected_catalog_sha256")
        },
        "/api/plugins/sources/{id}/upstream-task/approve": {
            "post": op_body("插件", "仅批准已核验的官方任务保管记录，生成不可变回执，不批准安装或执行", "candidate, expected_stage_sha256, expected_permissions_sha256, expected_approval_revision, confirm_permissions")
        },
        "/api/plugins/sources/{id}/upstream-task/revocation-review": {
            "post": op_body("插件", "只读确认官方任务保管批准回执，不联网或撤销", "plugin_id, version")
        },
        "/api/plugins/sources/{id}/upstream-task/revoke": {
            "post": op_body("插件", "明确撤销指定保管批准回执，不安装、启用或执行", "receipt, expected_receipt_sha256, expected_approval_revision, expected_revocation_revision, confirm_revocation, reason")
        },
        "/api/plugins/sources/{id}/upstream-task/install-review": {
            "post": op_body("插件", "复核同源官方任务回执及原包，功能默认关闭", "plugin_id, version, release_ref, archive_sha256, expected_source_revision, expected_snapshot_revision, expected_catalog_sha256")
        },
        "/api/plugins/sources/{id}/upstream-task/install": {
            "post": op_body("插件", "明确记录禁用的私有安装，不写正式注册表、不运行，功能默认关闭", "candidate, expected_receipt_sha256, expected_stage_sha256, expected_permissions_sha256, expected_approval_revision, expected_install_revision, confirm_install")
        },
        "/api/plugins/installs": {
            "get": op("插件", "列出插件已批准版本、启用状态与修订号，以及基于同源已核验候选计算的 updatable/update 判定（不表示运行器已接入）")
        },
        "/api/plugins/installs/audit": {
            "get": op("插件", "列出插件中心最近的操作审计记录")
        },
        "/api/plugins/installs/{plugin_id}/approve": {
            "post": op_body("插件", "按已校验预览明确批准某个版本安装（权限变更需重新批准）", "source_id, version, expected_install_revision, expected_preview_revision, acknowledge_unsigned?, confirm_permission_change?")
        },
        "/api/plugins/installs/{plugin_id}/enable": {
            "post": op_body("插件", "启用已批准版本（需 expected_revision）", "version, expected_revision")
        },
        "/api/plugins/installs/{plugin_id}/disable": {
            "post": op_body("插件", "禁用插件但保留已批准版本（不影响原生请求）", "expected_revision")
        },
        "/api/plugins/installs/{plugin_id}/upgrade": {
            "post": op_body("插件", "切换到已批准的新版本（保留原版本用于回滚）", "version, expected_revision")
        },
        "/api/plugins/installs/{plugin_id}/rollback": {
            "post": op_body("插件", "回滚到此前已安装的版本（需 expected_revision）", "version, expected_revision")
        },
        "/api/plugins/installs/{plugin_id}/uninstall": {
            "post": op_body("插件", "卸载插件并清除其已批准版本（不影响其他插件与原生请求）", "expected_revision")
        },
        "/api/plugins/installs/{plugin_id}/impact": {
            "get": op_params("插件", "只读预览停用/卸载该插件的影响：绑定账号、公开别名与引用其路由候选的路线；不修改任何状态", &[path_param("plugin_id")])
        },
        "/api/plugins/scripts/installed": {
            "get": op("插件", "列出已安装的 QuickJS 任务脚本（真实安装清单；无脚本返回空表）")
        },
        "/api/plugins/scripts/update-check": {
            "post": op("插件", "对已安装脚本做一次更新评估（按目录快照；未决状态写入逐项 error）")
        },
        "/api/plugins/scripts/runtime": {
            "get": op("插件", "查询脚本宿主运行环境状态：真实探测系统 PATH 或已保存自定义路径的 Bun 版本；AIGX 未接入脚本 provider 执行宿主，supported 恒为 false 并说明原因"),
            "post": op_body("插件", "保存 Bun 运行环境偏好（system 或 custom 绝对路径；managed 明确拒绝：AIGX 不下载托管 Bun）", "{mode, customPath}")
        },
        "/api/plugins/scripts/runtime/test": {
            "post": op_body("插件", "探测 Bun 候选（系统 PATH 或提供的绝对路径）并执行 bun --version；只读不保存", "{mode, customPath}")
        },
        "/api/plugins/settings": {
            "get": op("插件", "读取插件全局设置（检查计划、更新通道、自动更新与出网代理）"),
            "patch": op_body("插件", "更新插件全局设置", "checkMode?, autoCheck?, interval?, channelMode?, stable?, beta?, autoUpdate?, proxyMode?, proxyId?")
        },
        "/api/plugins/diagnostics": {
            "get": op("插件", "读取插件宿主诊断信息（插件目录、平台、协议版本、运行器计数与错误）")
        },
        "/api/plugins/startup": {
            "get": op("插件", "读取已注册插件运行器的启动与健康状态列表")
        },
        "/api/plugins/reload": {
            "post": op_body("插件", "重载指定插件运行器（卸载旧实例并按已批准账本重新装配）", "id")
        },
        "/api/plugins/providers-state": {
            "get": op("插件", "读取多提供商插件包内的单提供商启停状态表")
        },
        "/api/plugins/provider": {
            "post": op_body("插件", "切换多提供商插件包内单个提供商的启用状态", "id, provider, enabled")
        },
        "/api/plugins/sources/meta": {
            "get": op("插件", "读取插件源的展示名称与启停标记元数据")
        },
        "/api/plugins/missing": {
            "get": op("插件", "汇总引用了未安装或已停用插件的活动账号")
        },
        "/api/plugins/missing/remove-accounts": {
            "post": op_body("插件", "移除指定缺失插件对应的不可用账号（需 confirm=true）", "pluginId, confirm")
        },
        "/api/plugins/{id}/export": {
            "get": op_params("插件", "导出已安装插件当前归档 ZIP（Base64）", &[path_param("id")])
        },
        "/api/cline/headers": {
            "get": op("插件", "读取 Cline 伪装头覆盖表"),
            "put": op_body("插件", "整体替换 Cline 伪装头覆盖表（热生效）", "overrides")
        },
        "/api/zcode/captcha-pool": {
            "get": op("插件", "读取 ZCode 验证码令牌池节奏配置"),
            "put": op_body("插件", "更新 ZCode 验证码令牌池节奏配置", "zcodeCaptchaPoolTarget?, zcodeCaptchaPoolPollMs?, zcodeCaptchaPoolMaxPerRound?")
        },
        "/api/plugins/local-packages/preview": {
            "post": op_body("插件", "预览本地 ZIP 插件包（权限/布局/运行时策略校验并暂存，需确认后批准）", "ZIP 二进制体（application/zip）+ 可选 X-Plugin-Sha256")
        },
        "/api/plugins/local-packages/preview-url": {
            "post": op_body("插件", "从 HTTPS ZIP URL、GitHub 仓库或 release 地址下载并预览插件包", "url, sha256?")
        },
        "/api/plugins/local-packages/approve": {
            "post": op_body("插件", "批准已预览的本地/远程包安装（可选立即启用并同步运行器）", "pluginId, version, expectedPreviewRevision, expectedInstallRevision, acknowledgeUnsigned?, confirmPermissionChange?, enable?")
        },
        "/api/plugins/compatibility": {
            "get": op("插件", "按当前网关沙箱策略、制品库与运行器状态实时评估已安装插件兼容性")
        },
        "/api/plugins/capacity": {
            "get": op("插件", "查询运行容量设置（数据面准入并发限制）"),
            "patch": op_body("插件", "更新运行容量设置（热生效）", "capacity 配置字段")
        },
        "/api/web-tool-emulation": {
            "get": op("网关", "查询网页工具调用模拟开关"),
            "put": op_body("网关", "更新网页工具调用模拟开关（热生效）", "emulation: boolean")
        },
        "/api/prompt/rules": {
            "get": op("提示词", "查询系统提示词规则引擎配置"),
            "put": op_body("提示词", "更新提示词规则引擎配置（热生效）", "rules 规则数组")
        },
        "/api/prompt/rules/preview": {
            "post": op_body("提示词", "预览提示词规则应用效果", "messages/model 等")
        },
        "/api/plugin-task-grants": {
            "get": op("插件", "查询插件受控任务授权表"),
            "put": op_body("插件", "更新插件受控任务授权表（写操作）", "grants 授权配置")
        },
        "/api/model-key-source": {
            "get": op("模型", "查询模型 Key 进程内权威状态（撤销闸 + 重建代）")
        },
        "/api/model-key-source/refresh": {
            "post": op("模型", "刷新模型 Key 权威代（运营改 Key 后重建撤销闸）")
        },
        // ── 第三轮合并新增管理面（对照 real_admin_routes 同步登记）──────────
        "/api/sidebar-layout": {
            "get": op("界面", "查询服务端权威侧边栏布局（未存/空对象回 null）"),
            "put": op_body("界面", "整份替换侧边栏布局（null = 恢复默认，写后触发云同步）", "layout: object | null")
        },
        "/api/image-compress": {
            "get": op("界面", "查询发送前图片压缩设置"),
            "put": op_body("界面", "更新图片压缩设置（热生效）", "启用开关/阈值/尺寸/质量字段")
        },
        "/api/assistant/config": {
            "get": op("助手", "查询服务端助手配置"),
            "put": op_body("助手", "更新服务端助手配置（热生效）", "config: object")
        }
    })
}

fn paths_monitor_security() -> Value {
    json!({
        "/api/monitor/system": {
            "get": op("监控", "系统资源快照（CPU/内存/负载，非 Linux 降级）")
        },
        "/api/monitor/health": {
            "get": op("监控", "健康检查（真实 uptime/内存快照）")
        },
        "/api/monitor/healthz": {
            "get": op("监控", "健康检查（无鉴权）")
        },
        "/api/monitor/security": {
            "get": op("监控", "安全汇总（评分与概览）")
        },
        "/api/monitor/security/events": {
            "get": op_params("监控", "安全事件列表（分页）", &[
                query_param("range", "string", "时间范围"),
                query_param("page", "integer", "页码"),
                query_param("page_size", "integer", "每页条数")
            ])
        }
    })
}

fn paths_playground() -> Value {
    json!({
        "/api/playground/tts": {
            "post": op_body("游乐场", "语音合成测试", "model/input 等 OpenAI 兼容请求体")
        },
        "/api/playground/transcriptions": {
            "post": op_body("游乐场", "语音转写测试", "multipart 音频文件 + model")
        }
    })
}

fn paths_accounts_network() -> Value {
    json!({
        // ── 代理池（对齐 A2A proxies）────────────────────────────────
        "/api/proxies": {
            "get": op("代理池", "账号代理总览（脱敏；含 Clash 出口选项）")
        },
        "/api/proxies/system": {
            "get": op("代理池", "系统代理快照（读 OS 配置，不探活）")
        },
        "/api/proxies/test": {
            "post": op_body("代理池", "出口连通性测试", "url?/proxy?")
        },
        "/api/proxies/settings": {
            "get": op("代理池", "连通性测试设置"),
            "post": op_body("代理池", "保存测试目标（空 = 恢复默认）", "{testUrl}")
        },
        "/api/proxies/pool": {
            "get": op("代理池", "代理池条目列表"),
            "post": op_body("代理池", "新增代理池条目", "name/url/...")
        },
        "/api/proxies/pool/update": {
            "post": op_body("代理池", "更新代理池条目", "id + 字段")
        },
        "/api/proxies/pool/enable": {
            "post": op_body("代理池", "启用/停用代理池条目", "{id, enabled}")
        },
        "/api/proxies/pool/remove": {
            "post": op_body("代理池", "删除代理池条目", "{id}")
        },
        "/api/proxies/pool/test": {
            "post": op_body("代理池", "测试代理池条目连通性", "{id}")
        },
        "/api/proxies/pool/sync-clash": {
            "post": op("代理池", "从 Clash 端点同步代理池")
        },
        "/api/proxies/pool/import": {
            "post": op_body("代理池", "批量导入代理（逐条校验、重复去重、失败不阻塞）", "{ items:[{name,protocol,host,port,username,password,enabled}] }")
        },
        "/api/admin/tickets": {
            "get": op_params("工单", "管理面工单列表", &[query_param("queue", "string", "manual / requested / processing / confirmation")])
        },
        "/api/admin/tickets/{ticket_id}/order-evidence/{trade_no}": {
            "get": op_params("工单", "仅管理员核对工单所属用户的站内充值入账，不修改订单或额度", &[path_param("ticket_id"), path_param("trade_no")])
        },
        "/api/admin/tickets/triage-summary": {
            "get": op("工单", "管理员查看工单队列、自动回复配置及跟进统计，不返回正文或用户信息")
        },
        "/api/admin/tickets/archive": {
            "post": op_body("工单", "从当前角色列表移除已关闭工单，保留消息与记录", "{id}")
        },
        "/api/admin/tickets/close": {
            "post": op_body("工单", "管理员关闭工单", "")
        },
        "/api/admin/tickets/reply": {
            "post": op_body("工单", "管理员回复工单", "")
        },
        "/api/prompts/fetch": {
            "post": op_body("提示词", "抓取远端提示词", "")
        },
        "/api/prompts/sources": {
            "get": op("提示词", "提示词来源列表")
        },
        "/api/prompts/translate": {
            "post": op_body("提示词", "翻译提示词", "")
        },
        "/api/proxy-pool": {
            "get": op("网络代理", "代理池列表（含账号引用统计）"),
            "post": op_body("网络代理", "新建代理池条目（http/https/socks5/socks5h）", "")
        },
        "/api/proxy-pool/enable": {
            "post": op_body("网络代理", "启用/禁用代理池条目", "{ id, enabled }")
        },
        "/api/proxy-pool/remove": {
            "post": op_body("网络代理", "删除代理池条目（有账号引用时拒绝）", "{ id }")
        },
        "/api/proxy-pool/test": {
            "post": op_body("网络代理", "测试代理池条目连通性（结果记入 lastTest）", "{ id }")
        },
        "/api/proxy-pool/sync-clash": {
            "post": op_body("网络代理", "同步 Clash Verge 出口到代理池（镜像监听器）", "")
        },
        "/api/proxy-pool/import": {
            "post": op_body("网络代理", "批量导入代理（逐条校验、重复去重、失败不阻塞，回 added/duplicates/errors 报告）", "{ items:[{name,protocol,host,port,username,password,enabled}] }")
        },
        "/api/proxy-pool/update": {
            "post": op_body("网络代理", "编辑代理池条目（密码留空=保留旧值）", "")
        },
        "/api/public/geo-lang": {
            "get": op("公开", "按 IP 推断语言")
        },
        "/api/public/quota-rate": {
            "get": op("公开", "兑换倍率（1 元 = ? 额度，前端展示口径）")
        },
        "/api/tickets": {
            "get": op("工单", "工单列表"),
            "post": op_body("工单", "提交工单", "")
        },
        "/api/tickets/request-human": {
            "post": op_body("工单", "为本人未关闭工单请求人工客服，重复请求保留原时间", "{id}")
        },
        "/api/tickets/archive": {
            "post": op_body("工单", "从当前角色列表移除已关闭工单，保留消息与记录", "{id}")
        },
        "/api/tickets/close": {
            "post": op_body("工单", "关闭工单", "")
        },
        "/api/tickets/reply": {
            "post": op_body("工单", "回复工单", "")
        },
        "/api/update/status": {
            "get": op("更新", "服务器更新状态（版本/下载进度/待重启/可原地更新）")
        },
        "/api/update/check": {
            "post": op("更新", "立即检查 GitHub Release（只读网络请求，受限流冷却约束）")
        },
        "/api/update/apply": {
            "post": op("更新", "下载并应用最新版本（sha256 校验 → 替换二进制/static → 自动重启）")
        },
        "/api/update/restart": {
            "post": op("更新", "重启 AIGX 服务（exec 自重启，约 2 秒后生效）")
        },
        "/api/update/rollback": {
            "post": op("更新", "回滚到上一版本（使用 aigx.bak / static.bak）")
        },
        "/api/update/settings": {
            "get": op("更新", "查询自动更新配置（令牌脱敏）"),
            "put": op_body("更新", "保存自动更新配置", "enabled/auto_check/auto_apply/interval_hours/repo/api_base/proxy/token")
        },
        "/api/network/status": {
            "get": op("网络层", "网络层健康状态")
        },
        "/api/network/config/{config_id}": {
            "put": op_params("网络层", "更新网络层配置（写操作）", &[path_param("config_id")])
        },
        "/api/network/restart": {
            "post": op("网络层", "重启网络层（写操作）")
        }
    })
}

fn paths_docs() -> Value {
    json!({
        "/api-docs/openapi.json": {
            "get": op_pub("文档", "legacy OpenAPI 3.0 文档（部分端点，无鉴权）")
        },
        "/swagger-ui": {
            "get": op_pub("文档", "Swagger UI 页面（渲染 /api-docs/openapi.json）")
        }
    })
}

fn paths_diagnostics() -> Value {
    json!({
        "/api/diagnostics/summary": {
            "get": op("诊断", "系统体检摘要（渠道统计/今日用量/24h 错误 top/运行信息/待核对订阅预留）")
        },
        "/api/diagnostics/channels": {
            "get": op("诊断", "启用渠道批量测活（并发探测，只探测不落状态）")
        },
        "/api/diagnostics/breakers": {
            "get": op("诊断", "熔断器状态快照（三态/失败计数/冷却剩余/租约）")
        },
        "/api/diagnostics/subscription-hold-evidence/{request_id}": {
            "get": op_params("诊断", "按网关请求 ID 只读查询订阅预留证据（待核对/有已提交分配凭据/未知）", &[path_param("request_id")])
        },
        "/api/openapi.json": {
            "get": op("文档", "本文档：管理面 API 自描述（OpenAPI 3.1）")
        }
    })
}

fn paths_sync() -> Value {
    json!({
        "/api/admin/sync/config": {
            "get": op("云同步", "查询云同步配置（WebDAV/S3）"),
            "put": op_body("云同步", "更新云同步配置", "enabled: bool, backend: webdav|s3, url/credentials/interval 等")
        },
        "/api/admin/sync/test": {
            "post": op("云同步", "测试云同步连通性（不执行同步）")
        },
        "/api/admin/sync/now": {
            "post": op("云同步", "立即执行一次同步（增量哈希判断）")
        },
        "/api/admin/sync/pull": {
            "post": op_body("云同步", "从云端拉取并合并恢复（危险操作）", "strategy: remote_wins|remote_force|local_force")
        },
        "/api/admin/sync/status": {
            "get": op("云同步", "查询同步状态（上次成功/错误/连续失败）")
        }
    })
}

fn paths_client_id() -> Value {
    json!({
        "/api/client-id": {
            "get": op("客户端识别", "列出客户端识别规则")
        },
        "/api/client-id/rules": {
            "post": op_body("客户端识别", "新增客户端识别规则", "name: string, match_type: ua|header, match_mode: prefix|contains|regex, client: 客户端名, priority: int, enabled: bool")
        },
        "/api/client-id/rules/{id}": {
            "put": op_body("客户端识别", "更新客户端识别规则", "与新增同结构"),
            "delete": op_params("客户端识别", "删除客户端识别规则", &[path_param("id")])
        },
        "/api/client-id/preview": {
            "post": op_body("客户端识别", "预览某请求头/UA 的识别结果", "ua/headers 输入 → 识别出的客户端名")
        }
    })
}

fn paths_guardrail() -> Value {
    json!({
        "/api/guardrail": {
            "get": op("内容护栏", "查询护栏配置（关键词/正则/降级策略）"),
            "put": op_body("内容护栏", "更新护栏配置", "input/output: {enabled, patterns[], mode: reject|degrade}, fake_reply: {enabled, patterns[]}")
        },
        "/api/guardrail/degrade/clear": {
            "post": op("内容护栏", "手动解除降级状态（降级期到次日 00:00 UTC+8 前可手动解除）")
        }
    })
}

/// 面板品牌（#4 管理面小项包）与图片压缩兼容设置（#7）。
/// GET /api/public/branding 免鉴权（登录页/浏览器页签取 logo 与面板名）。
fn paths_branding_image_compat() -> Value {
    json!({
        "/api/branding": {
            "get": op("面板品牌", "查询当前品牌（面板名/logo/favicon/标题）与管理员可改字段"),
            "put": op_body("面板品牌", "更新品牌（panel_name/logo_url/favicon_url，留空字段保持不变）", "{panel_name?, logo_url?, favicon_url?}")
        },
        "/api/public/branding": {
            "get": op("面板品牌", "公开读取品牌（免鉴权；登录页与页签图标数据源）")
        },
        "/api/legal-settings": {
            "get": op("使用条款与隐私政策", "查询管理员草稿和文件展示开关"),
            "put": op_body("使用条款与隐私政策", "保存可选公开文档配置；正文是纯文本，留空使用内建文档", "{terms_enabled, privacy_enabled, terms_text, privacy_text, operator_location?}")
        },
        "/api/public/legal": {
            "get": op_pub("使用条款与隐私政策", "公开读取展示开关及已启用正文；不返回隐藏的自定义正文")
        },
        "/api/public/branding/logo": {
            "get": op_pub("面板品牌", "公开读取品牌 Logo（PNG 字节；带 ETag/If-None-Match→304，换图立即生效）")
        },
        "/api/image-compat/settings": {
            "get": op("图片压缩与兼容", "查询图片压缩与视觉兼容配置"),
            "put": op_body("图片压缩与兼容", "更新图片压缩与视觉兼容配置", "{...设置项（camelCase，见 GET 响应）}")
        },
        // 视觉兼容规则集（对照 Agent2API /api/vision-compatibility；规则集权威 + revision CAS）
        "/api/vision-compatibility": {
            "get": op("图片压缩与兼容", "读取视觉兼容规则集（config/revision/models/sharedTarget/maxTargets/maxModels/legacyExpanded）"),
            "put": op_body("图片压缩与兼容", "写入视觉兼容规则集（revision 提供时校验，不符 409；保存即热生效）", "{config, revision?, consent?}")
        }
    })
}

fn paths_mcp() -> Value {
    json!({
        "/api/mcp": {
            "post": op_body(
                "MCP",
                "MCP server（Streamable HTTP，JSON-RPC 2.0：initialize/tools/list/tools/call）",
                "JSON-RPC 2.0 envelope（jsonrpc/id/method/params）；需 Bearer 管理会话鉴权，响应为 application/json 单响应"
            )
        }
    })
}

// ── 能力自发现（供 Agent 工具 aigx_openapi_search 检索）────────────

static OPENAPI_DOC: std::sync::OnceLock<Value> = std::sync::OnceLock::new();

/// 文档缓存（纯函数产物，进程内不变；路由对照测试不受影响）。
pub fn openapi_document_cached() -> &'static Value {
    OPENAPI_DOC.get_or_init(build_openapi_document)
}

/// 按关键词搜索管理面 API（路径/摘要/标签子串匹配，path 命中优先）。
///
/// 只返回 API 形状（method/path/summary/tags），不含任何数据；
/// 新端点落进本文档即可被 Agent 发现（不依赖工具表同步）。
pub fn search_openapi(query: &str, tag: Option<&str>, limit: usize) -> Vec<Value> {
    let doc = openapi_document_cached();
    let q = query.trim().to_lowercase();
    let mut hits: Vec<(u8, String, Value)> = Vec::new();
    if let Some(paths) = doc.get("paths").and_then(|p| p.as_object()) {
        for (path, methods) in paths {
            let Some(ops) = methods.as_object() else {
                continue;
            };
            for (method, op) in ops {
                if !matches!(method.as_str(), "get" | "post" | "put" | "patch" | "delete") {
                    continue;
                }
                let summary = op.get("summary").and_then(|s| s.as_str()).unwrap_or("");
                let tags: Vec<&str> = op
                    .get("tags")
                    .and_then(|t| t.as_array())
                    .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
                    .unwrap_or_default();
                if let Some(want) = tag {
                    if !tags.iter().any(|x| x.eq_ignore_ascii_case(want)) {
                        continue;
                    }
                }
                let rank = if q.is_empty() {
                    3u8
                } else if path.to_lowercase().contains(&q) {
                    0
                } else if summary.to_lowercase().contains(&q) {
                    1
                } else if tags.iter().any(|x| x.to_lowercase().contains(&q)) {
                    2
                } else {
                    continue;
                };
                hits.push((
                    rank,
                    path.clone(),
                    json!({
                        "method": method.to_uppercase(),
                        "path": path,
                        "summary": summary,
                        "tags": tags,
                    }),
                ));
            }
        }
    }
    hits.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    hits.into_iter()
        .take(limit.clamp(1, 50))
        .map(|(_, _, v)| v)
        .collect()
}

// ── 测试 ───────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// main.rs 真实管理面路由表（path + method 集合）。
    ///
    /// 来源：对 `build_router` 的 admin_routes 逐条 grep（2026-09 快照）。
    /// 路由增删后此表须同步更新，`covers_all_real_admin_routes` 会红——
    /// 这是"文档不许虚构/不许遗漏"的机器化契约。
    fn real_admin_routes() -> BTreeMap<&'static str, Vec<&'static str>> {
        let mut m = BTreeMap::new();
        let mut add = |p: &'static str, methods: &[&'static str]| {
            m.insert(p, methods.to_vec());
        };
        add("/api-docs/openapi.json", &["get"]);
        // ── beta.2 配置面新增（路由按参考树路径，方法集与 handler 一致）──────────
        add("/api/routing/errors", &["get", "put"]);
        add("/api/plugins/capacity", &["get", "patch"]);
        add("/api/plugins/catalog/preview", &["post"]);
        add("/api/plugins/tasks/calendar/preview", &["post"]);
        add("/api/plugins/tasks", &["get", "patch"]);
        add("/api/plugins/tasks/run", &["post"]);
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/catalog",
            &["get", "post", "put"],
        );
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/catalog/refresh",
            &["post"],
        );
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/catalog/inspect",
            &["post"],
        );
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/catalog/sync",
            &["post"],
        );
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/catalog/validate",
            &["post"],
        );
        add("/api/plugins/accounts/pre-enrollments", &["get", "post"]);
        add(
            "/api/plugins/accounts/pre-enrollments/{id}/revoke",
            &["post"],
        );
        add("/api/plugins/provider-accounts", &["get", "post"]);
        add("/api/plugins/provider-accounts/create-options", &["get"]);
        add(
            "/api/plugins/provider-accounts/{id}/usage-schedule",
            &["get", "put"],
        );
        add("/api/plugins/provider-accounts/usage-jobs", &["post"]);
        add("/api/plugins/provider-accounts/usage-jobs/{id}", &["get"]);
        add(
            "/api/plugins/provider-accounts/usage-jobs/{id}/cancel",
            &["post"],
        );
        add("/api/plugins/provider-accounts/usage", &["get"]);
        add("/api/plugins/provider-accounts/usage/snapshot", &["get"]);
        add("/api/plugins/provider-accounts/selection", &["post"]);
        add("/api/plugins/provider-accounts/refresh-expiring", &["post"]);
        add("/api/plugins/provider-accounts/export-files", &["post"]);
        add(
            "/api/plugins/provider-accounts/login-method-schema",
            &["get"],
        );
        add("/api/plugins/provider-accounts/connections", &["get"]);
        add("/api/plugins/provider-accounts/import-batch", &["post"]);
        add("/api/plugins/provider-accounts/metrics", &["get"]);
        add("/api/plugins/provider-accounts/credit-report", &["get"]);
        add(
            "/api/plugins/provider-accounts/{id}/rate-limits/clear",
            &["post"],
        );
        add("/api/plugins/provider-accounts/groups", &["get", "post"]);
        add(
            "/api/plugins/provider-accounts/groups/{name}",
            &["patch", "delete"],
        );
        add(
            "/api/plugins/provider-accounts/{id}",
            &["get", "patch", "delete"],
        );
        add("/api/plugins/provider-accounts/{id}/refresh", &["post"]);
        add(
            "/api/plugins/provider-accounts/{id}/reveal-credentials",
            &["post"],
        );
        add(
            "/api/plugins/provider-accounts/{id}/rpm-policy",
            &["get", "put"],
        );
        add("/api/plugins/provider-accounts/reorder", &["post"]);
        add("/api/plugins/provider-accounts/sorting", &["get", "put"]);
        add("/api/plugins/provider-accounts/sorting/apply", &["post"]);
        add(
            "/api/plugins/provider-accounts/sorting/apply-provider",
            &["post"],
        );
        add(
            "/api/plugins/provider-accounts/provider-groups",
            &["get", "put"],
        );
        add("/api/plugins/provider-accounts/{id}/move", &["post"]);
        add("/api/plugins/provider-accounts/batch", &["post"]);
        add("/api/plugins/provider-accounts/batch-import", &["post"]);
        add("/api/plugins/provider-accounts/login-methods", &["get"]);
        add("/api/plugins/provider-accounts/login-prompts", &["post"]);
        add("/api/import/zcode-switch", &["get", "post"]);
        add("/api/import/cc-switch", &["get"]);
        add("/api/plugins/provider-accounts/{id}/login", &["post"]);
        add(
            "/api/plugins/provider-accounts/{id}/catalog/link",
            &["post"],
        );
        add(
            "/api/plugins/provider-accounts/{id}/login-methods",
            &["get"],
        );
        add(
            "/api/plugins/provider-accounts/{id}/shared-connection",
            &["get"],
        );
        add(
            "/api/plugins/provider-accounts/{id}/usage/history",
            &["get"],
        );
        add("/api/plugins/provider-accounts/{id}/usage", &["get"]);
        add("/api/plugins/provider-accounts/{id}/import", &["post"]);
        add("/api/plugins/provider-accounts/{id}/renew", &["post"]);
        add("/api/plugins/provider-accounts/{id}/revoke", &["post"]);
        add("/api/plugins/provider-accounts/{id}/disable", &["post"]);
        add("/api/plugins/provider-accounts/{id}/enable", &["post"]);
        add(
            "/api/plugins/provider-accounts/{id}/sessions/{session_id}/cancel",
            &["post"],
        );
        add(
            "/api/plugins/provider-accounts/{id}/sessions/{session_id}/step",
            &["post"],
        );
        add("/api/plugins/checkins", &["get"]);
        add("/api/plugins/checkins/schedules", &["get", "post"]);
        add("/api/plugins/checkins/schedules/{id}", &["put", "delete"]);
        add("/api/plugins/checkins/schedules/{id}/results", &["get"]);
        add("/api/plugins/checkins/schedule-plan-overview", &["get"]);
        add("/api/plugins/checkins/settings", &["get", "put"]);
        add("/api/plugins/checkins/records/clear", &["post"]);
        add("/api/plugins/checkins/batch/preview", &["post"]);
        add("/api/plugins/checkins/batch/run", &["post"]);
        add("/api/plugins/checkins/batch/start", &["post"]);
        add("/api/plugins/checkins/batch/status", &["get"]);
        add("/api/plugins/checkins/batch/status/{id}", &["get"]);
        add("/api/plugins/checkins/batch/stop", &["post"]);
        add("/api/plugins/checkins/vouchers/active", &["get"]);
        add("/api/plugins/checkins/vouchers/claim", &["post"]);
        add("/api/plugins/checkins/accounts/{id}", &["get"]);
        add("/api/plugins/checkins/accounts/{id}/run", &["post"]);
        add("/api/plugins/checkins/accounts/{id}/schedule", &["put"]);
        add("/api/plugins/checkins/accounts/{id}/capability", &["put"]);
        add(
            "/api/plugins/checkins/accounts/{id}/participation",
            &["put"],
        );
        add(
            "/api/plugins/checkins/accounts/{id}/activity-capability",
            &["get"],
        );
        add(
            "/api/plugins/checkins/accounts/{id}/calendar-window",
            &["get", "put"],
        );
        add("/api/plugins/checkins/accounts/{id}/verify", &["post"]);
        add("/api/plugins/checkins/accounts/{id}/history", &["get"]);
        add("/api/plugins/checkins/history", &["get"]);
        add("/api/task-plugins", &["get", "post"]);
        add("/api/task-plugins/parse", &["post"]);
        add("/api/task-plugins/import", &["post"]);
        add("/api/task-plugins/preview", &["post"]);
        add("/api/plugin-captcha/pending", &["get"]);
        add("/api/plugin-captcha/complete", &["post"]);
        add(
            "/api/task-plugins/{id}",
            &["put", "patch", "post", "delete"],
        );
        add("/api/task-plugins/{id}/permissions", &["post"]);
        add("/api/task-plugins/{id}/draft", &["get"]);
        add("/api/task-plugins/{id}/export", &["get"]);
        add("/api/task-plugins/{id}/export-zip", &["get"]);
        add(
            "/api/task-plugins/{id}/versions/{version}/activate",
            &["post"],
        );
        add("/api/task-plugins/{id}/versions/{version}", &["delete"]);
        add("/api/task-jobs", &["get", "post"]);
        add("/api/task-jobs/validate-cron", &["post"]);
        add("/api/task-jobs/cron-preview", &["post"]);
        add("/api/task-jobs/{id}", &["put", "patch", "post", "delete"]);
        add("/api/task-jobs/{id}/run", &["post"]);
        add("/api/task-jobs/{id}/stop", &["post"]);
        add("/api/task-jobs/{id}/action", &["post"]);
        add("/api/task-jobs/{id}/duplicate", &["post"]);
        add("/api/task-jobs/{id}/runs", &["get", "delete"]);
        add("/api/plugins/account-catalog", &["get"]);
        add("/api/task-jobs/template/validate", &["post"]);
        add("/api/task-jobs/{id}/template", &["get"]);
        add("/api/plugins/route-network", &["get"]);
        add("/api/plugins/route-preview", &["get"]);
        add("/api/plugins/route-channels/{id}", &["put"]);
        add("/api/plugins/route-channels/{id}/preview", &["post"]);
        add("/api/plugins/route-channels/{id}/history", &["get"]);
        add(
            "/api/plugins/route-channels/{id}/rollback/preview",
            &["post"],
        );
        add("/api/plugins/route-channels/{id}/rollback", &["post"]);
        add("/api/plugins/script/manifest/preview", &["post"]);
        add("/api/plugins/magpie/catalog", &["get"]);
        add("/api/plugins/magpie/catalog/refresh", &["post"]);
        add("/api/plugins/collectors", &["get"]);
        add("/api/plugins/collectors/{plugin_id}/info", &["post"]);
        add("/api/plugins/collectors/{plugin_id}/preview", &["post"]);
        add("/api/plugins/collectors/{plugin_id}/scan", &["post"]);
        add("/api/plugins/package/inspect", &["post"]);
        add("/api/plugins/package/receipts", &["get", "post"]);
        add("/api/plugins/package/source-match", &["post"]);
        add("/api/plugins/package/source-locks", &["get", "post"]);
        add("/api/plugins/previews/codearts/evidence", &["get"]);
        add("/api/plugins/trials/builtin", &["post"]);
        add("/api/plugins/trials/builtin/grant", &["delete", "post"]);
        add("/api/plugins/sources", &["get"]);
        add("/api/plugins/sources/{id}", &["put", "patch", "delete"]);
        add("/api/plugins/sources/{id}/refresh", &["post"]);
        add("/api/plugins/sources/refresh", &["post"]);
        add("/api/plugins/update", &["get"]);
        add("/api/plugins/sources/{id}/verify", &["post"]);
        add("/api/plugins/sources/{id}/upstream-task/verify", &["post"]);
        add("/api/plugins/sources/{id}/upstream-task/stage", &["post"]);
        add(
            "/api/plugins/sources/{id}/upstream-task/approval-review",
            &["post"],
        );
        add("/api/plugins/sources/{id}/upstream-task/approve", &["post"]);
        add(
            "/api/plugins/sources/{id}/upstream-task/revocation-review",
            &["post"],
        );
        add("/api/plugins/sources/{id}/upstream-task/revoke", &["post"]);
        add(
            "/api/plugins/sources/{id}/upstream-task/install-review",
            &["post"],
        );
        add("/api/plugins/sources/{id}/upstream-task/install", &["post"]);
        add("/api/plugins/installs", &["get"]);
        add("/api/plugins/installs/audit", &["get"]);
        add("/api/plugins/installs/{plugin_id}/approve", &["post"]);
        add("/api/plugins/installs/{plugin_id}/enable", &["post"]);
        add("/api/plugins/installs/{plugin_id}/disable", &["post"]);
        add("/api/plugins/installs/{plugin_id}/upgrade", &["post"]);
        add("/api/plugins/installs/{plugin_id}/rollback", &["post"]);
        add("/api/plugins/installs/{plugin_id}/uninstall", &["post"]);
        add("/api/plugins/installs/{plugin_id}/impact", &["get"]);
        add("/api/plugins/scripts/installed", &["get"]);
        add("/api/plugins/scripts/update-check", &["post"]);
        add("/api/plugins/scripts/runtime", &["get", "post"]);
        add("/api/plugins/scripts/runtime/test", &["post"]);
        add("/api/plugins/settings", &["get", "patch"]);
        add("/api/plugins/diagnostics", &["get"]);
        add("/api/plugins/startup", &["get"]);
        add("/api/plugins/reload", &["post"]);
        add("/api/plugins/providers-state", &["get"]);
        add("/api/plugins/provider", &["post"]);
        add("/api/plugins/sources/meta", &["get"]);
        add("/api/plugins/missing", &["get"]);
        add("/api/plugins/missing/remove-accounts", &["post"]);
        add("/api/plugins/{id}/export", &["get"]);
        add("/api/cline/headers", &["get", "put"]);
        add("/api/zcode/captcha-pool", &["get", "put"]);
        add("/api/plugins/local-packages/preview", &["post"]);
        add("/api/plugins/local-packages/preview-url", &["post"]);
        add("/api/plugins/local-packages/approve", &["post"]);
        add("/api/plugins/compatibility", &["get"]);
        add("/api/web-tool-emulation", &["get", "put"]);
        add("/api/prompt/rules", &["get", "put"]);
        add("/api/prompt/rules/preview", &["post"]);
        add("/api/model-key-source", &["get"]);
        add("/api/model-key-source/refresh", &["post"]);
        add("/api/plugin-task-grants", &["get", "put"]);
        // ── 第三轮合并新增管理面（侧栏布局 / 图片压缩 / 助手配置）──
        add("/api/sidebar-layout", &["get", "put"]);
        add("/api/image-compress", &["get", "put"]);
        add("/api/assistant/config", &["get", "put"]);
        // ── 工具服务（T7）──────────────────────────────────────────
        add("/api/tools/servers", &["get"]);
        add("/api/tools/servers/{id}", &["patch"]);
        add("/api/tools/providers", &["get"]);
        add("/api/tools/provider-selection", &["get", "put"]);
        add("/api/tools/providers/{provider}", &["put"]);
        add("/api/tools/providers/{provider}/key", &["delete"]);
        add("/api/tools/providers/{provider}/test", &["post"]);
        add("/api/tools/vision/config", &["delete", "get", "put"]);
        add("/api/tools/vision/config/test", &["post"]);
        add("/api/tools/api-keys", &["get"]);
        add("/api/tools/install-targets", &["get"]);
        add("/api/tools/install-info", &["get"]);
        add("/api/tools/install-skill", &["post"]);
        add("/api/tools/install-mcp", &["post"]);
        add("/api/tools/uninstall-skill", &["post"]);
        add("/api/tools/uninstall-mcp", &["post"]);
        add("/api/tools/mcp-bridge/vision.js", &["get"]);
        add("/api/tools/custom-mcps", &["post"]);
        add("/api/tools/custom-mcps/{id}", &["delete", "get", "put"]);
        add("/api/tools/custom-skills", &["post"]);
        add("/api/tools/custom-skills/inspect", &["post"]);
        add("/api/tools/custom-skills/{id}", &["delete", "get", "put"]);
        add(
            "/api/tools/image-generation/config",
            &["delete", "get", "put"],
        );
        add("/api/tools/image-generation/jobs", &["get"]);
        add("/api/tools/image-generation/jobs/{id}", &["delete"]);
        add("/api/tools/image-generation/files/{id}", &["get"]);
        add("/api/tools/mcp-bridge/image-generation.cjs", &["get"]);
        // ── 维护任务（T7）──────────────────────────────────────────
        add("/api/maintenance", &["get"]);
        add("/api/maintenance/warmup/config", &["get", "put"]);
        add("/api/maintenance/warmup/manual", &["post"]);
        add("/api/maintenance/records/{id}", &["get"]);
        add("/api/maintenance/run/{task}", &["post"]);
        add("/api/maintenance/records/{id}/retry", &["post"]);
        add("/api/admin/tickets", &["get"]);
        add("/api/admin/tickets/triage-summary", &["get"]);
        add(
            "/api/admin/tickets/{ticket_id}/order-evidence/{trade_no}",
            &["get"],
        );
        add("/api/tickets/request-human", &["post"]);
        add("/api/admin/tickets/archive", &["post"]);
        add("/api/admin/tickets/close", &["post"]);
        add("/api/admin/tickets/reply", &["post"]);
        add("/api/prompts/fetch", &["post"]);
        add("/api/prompts/sources", &["get"]);
        add("/api/prompts/translate", &["post"]);
        add("/api/proxy-pool", &["get", "post"]);
        add("/api/proxy-pool/enable", &["post"]);
        add("/api/proxy-pool/remove", &["post"]);
        add("/api/proxy-pool/test", &["post"]);
        add("/api/proxy-pool/sync-clash", &["post"]);
        add("/api/proxy-pool/import", &["post"]);
        add("/api/proxy-pool/update", &["post"]);
        add("/api/tokens/{id}/reset_usage", &["post"]);
        add("/api/tokens/{id}/clone", &["post"]);
        add("/api/public/geo-lang", &["get"]);
        add("/api/public/quota-rate", &["get"]);
        add("/api/tickets", &["get", "post"]);
        add("/api/tickets/archive", &["post"]);
        add("/api/tickets/close", &["post"]);
        add("/api/tickets/reply", &["post"]);
        add("/api/update/apply", &["post"]);
        add("/api/update/check", &["post"]);
        add("/api/update/restart", &["post"]);
        add("/api/update/rollback", &["post"]);
        add("/api/update/settings", &["get", "put"]);
        add("/api/update/status", &["get"]);
        // 代理池（对齐 A2A proxies）
        add("/api/proxies", &["get"]);
        add("/api/proxies/system", &["get"]);
        add("/api/proxies/test", &["post"]);
        add("/api/proxies/settings", &["get", "post"]);
        add("/api/proxies/pool", &["get", "post"]);
        add("/api/proxies/pool/update", &["post"]);
        add("/api/proxies/pool/enable", &["post"]);
        add("/api/proxies/pool/remove", &["post"]);
        add("/api/proxies/pool/test", &["post"]);
        add("/api/proxies/pool/sync-clash", &["post"]);
        add("/api/proxies/pool/import", &["post"]);
        add("/api/aff", &["get"]);
        add("/api/aff_transfer", &["post"]);
        add("/api/alerts/active", &["get"]);
        add("/api/alerts/resolve", &["post"]);
        add("/api/alerts/history", &["get"]);
        add("/api/alerts/rules", &["get", "put"]);
        add("/api/alerts/test", &["post"]);
        add("/api/auth/captcha", &["get"]);
        add("/api/auth/change-password", &["post"]);
        add("/api/auth/forgot-password", &["post"]);
        add("/api/auth/github", &["get"]);
        add("/api/auth/github/callback", &["get"]);
        add("/api/auth/github/bind/start", &["post"]);
        add("/api/auth/google", &["get"]);
        add("/api/auth/google/callback", &["get"]);
        add("/api/auth/google/bind/start", &["post"]);
        add("/api/auth/linuxdo", &["get"]);
        add("/api/auth/linuxdo/callback", &["get"]);
        add("/oauth/github", &["get"]);
        add("/oauth/google", &["get"]);
        add("/oauth/linuxdo", &["get"]);
        add("/api/auth/linuxdo/bind/start", &["post"]);
        add("/api/auth/oauth/unbind", &["post"]);
        add("/api/auth/oauth/consume", &["post"]);
        add("/api/auth/oauth/providers", &["get"]);
        add("/api/auth/login", &["post"]);
        add("/api/auth/login/code", &["post"]);
        add("/api/auth/login/send-code", &["post"]);
        add("/api/auth/login/totp", &["post"]);
        add("/api/auth/logout", &["post"]);
        add("/api/auth/register", &["post"]);
        add("/api/auth/register/options", &["get"]);
        add("/api/auth/reset-password", &["post"]);
        add("/api/auth/totp/disable", &["post"]);
        add("/api/auth/totp/enable", &["post"]);
        add("/api/auth/totp/setup", &["post"]);
        add("/api/cache/clear", &["post"]);
        add("/api/cache/stats", &["get"]);
        add("/api/channels", &["get", "post"]);
        add("/api/channels/chat_test", &["post"]);
        add("/api/channels/fetch_models", &["post"]);
        add("/api/custom-providers/fetch-models", &["post"]);
        add("/api/channels/{id}", &["delete", "patch", "put"]);
        add("/api/channels/{id}/balance", &["get"]);
        add("/api/channels/{id}/health-archive", &["get"]);
        add("/api/channels/{id}/patch", &["patch"]);
        add("/api/channels/{id}/reset-circuit", &["post"]);
        add("/api/channels/{id}/keys/{key_id}/reveal", &["post"]);
        add("/api/channels/{id}/test", &["post"]);
        add("/api/chat/settings", &["get", "put"]);
        add("/api/chat/sessions", &["get", "post"]);
        add("/api/chat/sessions/{id}", &["delete", "get"]);
        add("/api/chat/sessions/{id}/fork", &["post"]);
        add("/api/chat/sessions/{id}/messages", &["post", "put"]);
        add("/api/chat/sessions/{id}/rename", &["post"]);
        add("/api/dreamland/characters", &["get", "post"]);
        add("/api/dreamland/characters/{id}", &["delete"]);
        add("/api/dreamland/characters/{id}/default", &["put"]);
        add("/api/checkin", &["get", "post"]);
        add("/api/dashboard/cache_savings", &["get"]);
        add("/api/dashboard/channel_health", &["get"]);
        add("/api/dashboard/channel-stats", &["get"]);
        add("/api/dashboard/consumption_trend", &["get"]);
        add("/api/dashboard/model_distribution", &["get"]);
        add("/api/dashboard/realtime", &["get"]);
        add("/api/dashboard/report/cache_rates", &["get"]);
        add("/api/dashboard/report/cache_trend_24h", &["get"]);
        add("/api/dashboard/report/daily_trend", &["get"]);
        add("/api/dashboard/report/heatmap", &["get"]);
        add("/api/dashboard/report/models", &["get"]);
        add("/api/dashboard/report/overview", &["get"]);
        add("/api/dashboard/report/token_trend", &["get"]);
        add("/api/dashboard/report/top_sources", &["get"]);
        add("/api/dashboard/report/top_clients", &["get"]);
        add("/api/dashboard/scheduler_status", &["get"]);
        add("/api/dashboard/user_ranking", &["get"]);
        add("/api/diagnostics/breakers", &["get"]);
        add("/api/diagnostics/channels", &["get"]);
        add("/api/diagnostics/summary", &["get"]);
        add(
            "/api/diagnostics/subscription-hold-evidence/{request_id}",
            &["get"],
        );
        add("/api/epay/config", &["get", "put"]);
        add("/api/epay/info", &["get"]);
        add("/api/groups", &["get", "post"]);
        add("/api/groups/{name}", &["delete", "put"]);
        // guardrail 接线 + 降级（对齐 Agent2API v2.6.0 non-plugin 段）
        add("/api/guardrail", &["get", "put"]);
        add("/api/guardrail/degrade/clear", &["post"]);
        // 面板品牌（#4）+ 图片压缩与兼容设置（#7）
        add("/api/branding", &["get", "put"]);
        add("/api/public/branding", &["get"]);
        add("/api/public/branding/logo", &["get"]);
        add("/api/legal-settings", &["get", "put"]);
        add("/api/public/legal", &["get"]);
        add("/api/image-compat/settings", &["get", "put"]);
        // 视觉兼容规则集（对照 Agent2API /api/vision-compatibility）
        add("/api/vision-compatibility", &["get", "put"]);
        add("/api/ip/blacklist", &["post"]);
        add("/api/ip/blacklist/{pattern}", &["delete"]);
        add("/api/panel/change-username", &["post"]);
        add("/api/panel/ip-blacklist", &["get"]);
        add("/api/panel/ip-blacklist/settings", &["put"]);
        add("/api/panel/ip-blacklist/ban", &["post"]);
        add("/api/panel/ip-blacklist/unban", &["post"]);
        add("/api/panel/ip-blacklist/clear", &["post"]);
        add("/api/quota", &["get", "put"]);
        add("/api/safeguards", &["get", "put"]);
        add("/api/ip/filter", &["get", "put"]);
        add("/api/ip/whitelist", &["post"]);
        add("/api/ip/whitelist/{pattern}", &["delete"]);
        // legacy /api/keys 两条已删（路由与文档表同步移除，见 paths_tokens 注释）
        add("/api/limits", &["get", "put"]);
        add("/api/system-info", &["get"]);
        add("/api/agent/settings", &["get", "put"]);
        // Agent 工作台（src/agent/api.rs 独立 router）
        add("/api/agent/config", &["get"]);
        add("/api/agent/sessions", &["get", "post"]);
        add("/api/agent/sessions/{id}", &["delete", "get"]);
        add("/api/agent/sessions/{id}/chat", &["post"]);
        add("/api/agent/approvals/{request_id}", &["post"]);
        add("/api/gateway/settings", &["get", "put"]);
        add("/api/report/settings", &["get", "put"]);
        add("/api/routing", &["get", "put"]);
        add("/api/routing/defaults", &["get"]);
        add("/api/routing/parallel", &["get", "put"]);
        // #46 补登：#40 多规则档案 / 候选队列 / 判定预演四条
        add("/api/routing/queue", &["get"]);
        // 路由组全量列表（对照 A2A 3.6.1 GET /api/routing/groups）
        add("/api/routing/groups", &["get"]);
        add("/api/routing/profiles", &["get", "put"]);
        add("/api/routing/profiles/history", &["get"]);
        add("/api/routing/profiles/restore", &["post"]);
        add(
            "/api/routing/profiles/group/{id}",
            &["delete", "get", "put"],
        );
        add("/api/routing/preview", &["post"]);
        // #38 粘滞会话管理面两条。此前漏登且测试不红 —— 本清单与 main.rs
        // 之间是**人工对照**（`covers_all_real_admin_routes` 只保证
        // 文档 ↔ 本清单相等，管不到本清单 ↔ 真实路由），漏 add 时两边
        // 一起少、断言仍绿。#46 已落地机器化对照：CI 闸门
        // `tools/extract_routes.py` 静态提取 main.rs 真实路由，双向断言
        // 「真实 ⊆ 文档∪豁免」+「文档 ⊆ 真实」，越界即红（见 tests::EXEMPT）。
        add("/api/routing/sticky", &["get"]);
        add("/api/routing/sticky/clear", &["post"]);
        add("/api/routing/sticky/candidates", &["get"]);
        add("/api/routing/sticky/rebind", &["post"]);
        add("/api/routing/replay/{request_id}", &["get"]);
        // 路由工作台（对照 Agent2API v3.5.0-beta.1 workspace/flow/trace/replays）
        add("/api/routing/workspace", &["get"]);
        add("/api/routing/flow", &["get"]);
        add("/api/routing/trace", &["get"]);
        add("/api/routing/trace/request", &["get"]);
        add("/api/routing/replays", &["get"]);
        add("/api/update/cleanup-artifacts", &["post"]);
        add("/api/assistant/tools", &["get"]);
        add("/api/assistant/tools/{name}/execute", &["post"]);
        add("/api/assistant/chat", &["post"]);
        // 助手历史会话（A2A 3.6.1 对齐；集合三条 + 单条两条，按用户隔离）
        add("/api/assistant/sessions", &["get", "post", "delete"]);
        add("/api/assistant/sessions/{id}", &["get", "delete"]);
        add("/api/gateway/prompt", &["get", "put"]);
        // #46 补登：网关指纹/排队 + 安全策略 + 定时任务 + 数据升级
        add("/api/sanitize", &["get", "put"]);
        add("/api/purge", &["get", "put"]);
        add("/api/purge/models/coverage", &["get"]);
        add("/api/purge/presets", &["get"]);
        add("/api/purge/presets/{id}", &["get"]);
        add("/api/purge/presets/{id}/apply", &["post"]);
        add("/api/purge/skills/import", &["post"]);
        add("/api/purge/skills/skeleton", &["get"]);
        add("/api/purge/skills", &["post"]);
        add("/api/purge/fallback/suggest", &["get"]);
        add("/api/purge/defaults", &["get"]);
        add("/api/purge/stats.csv", &["get"]);
        add("/api/purge/stats/reset", &["post"]);
        add("/api/queue", &["get", "put"]);
        add("/api/security/policy", &["get", "put"]);
        add("/api/usage-schedule", &["get", "put"]);
        add("/api/scheduled-tasks", &["get"]);
        add("/api/scheduled-tasks/{id}", &["patch", "post"]);
        add("/api/scheduled-tasks/{id}/run", &["post"]);
        add("/api/upgrade", &["get"]);
        add("/api/upgrade/run", &["post"]);
        add("/api/storage", &["get"]);
        add("/api/backup/export-encrypted", &["post"]);
        add("/api/backup/download", &["get"]);
        add("/api/backup/import-encrypted", &["post"]);
        add("/api/backup/import", &["post"]);
        add("/api/logs/audits", &["delete", "get"]);
        add("/api/logs/audits/clear", &["delete"]);
        add("/api/logs/cleanup", &["post"]);
        add("/api/logs/requests", &["delete", "get"]);
        add("/api/logs/gateway-verification", &["get"]);
        add("/api/logs/requests/exact", &["get"]);
        add("/api/logs/requests/clear", &["delete"]);
        add("/api/logs/requests/export", &["get"]);
        add("/api/logs/retention", &["get", "put"]);
        add("/api/logs/runtime", &["get"]);
        add("/api/logs/runtime/export", &["get"]);
        add("/api/logs/runtime/clear", &["post"]);
        add("/api/logs/inflight", &["get"]);
        add("/api/logs/inflight/{id}/terminate", &["post"]);
        add("/api/logs/requests/clear-preview", &["get"]);
        add("/api/logs/agg/rebuild", &["post"]);
        add("/api/logs/agg/tz-migrate", &["post"]);
        add("/api/mcp", &["post"]);
        add("/api/models/alias", &["post"]);
        add("/api/models/alias/remove", &["post"]);
        add("/api/models/alias/reasoning", &["post"]);
        add("/api/models/alias/prefix", &["post"]);
        add("/api/models/alias/state", &["post"]);
        add("/api/models/mappings", &["get", "post"]);
        add("/api/models/mappings/remove", &["post"]);
        add("/api/models/capabilities", &["post"]);
        add("/api/models/available", &["get"]);
        add("/api/models/custom", &["post"]);
        add("/api/models/custom/remove", &["post"]);
        // 特殊路由（压缩/标题，对照 Agent2API v3.5.0-beta.1 /api/models/*-routes）
        add("/api/models/compact-routes", &["get", "put"]);
        add("/api/models/title-routes", &["get", "put"]);
        add("/api/models/manage", &["get"]);
        add("/api/models/metadata", &["get", "put"]);
        add("/api/models/metadata/refresh", &["post"]);
        add("/api/models/refresh", &["post"]);
        add("/api/models/meta", &["get"]);
        add("/api/models/meta/{model}", &["delete", "put"]);
        add("/api/models/price", &["post"]);
        add("/api/models/price/remove", &["post"]);
        add("/api/models/state", &["post"]);
        add("/api/models/state/batch", &["post"]);
        add("/api/models/auto-enable", &["post"]);
        add("/api/models/test", &["post"]);
        add("/api/models/test/batch", &["post"]);
        add("/api/models/test-jobs", &["get", "post"]);
        add("/api/models/test-jobs/{id}/cancel", &["post"]);
        add("/api/models/fingerprint/status", &["get"]);
        add("/api/models/fingerprint/refresh", &["post"]);
        add("/api/models/fingerprint/challenges", &["post"]);
        add("/api/models/fingerprint/analyze", &["post"]);
        add("/api/models/fingerprint/records", &["get", "post"]);
        add("/api/models/fingerprint/records/delete", &["post"]);
        add("/api/monitor/security", &["get"]);
        add("/api/monitor/security/events", &["get"]);
        add("/api/monitor/system", &["get"]);
        add("/api/monitor/health", &["get"]);
        add("/api/monitor/healthz", &["get"]);
        add("/api/network/config/{config_id}", &["put"]);
        add("/api/network/restart", &["post"]);
        add("/api/network/status", &["get"]);
        add("/api/notify/config", &["get", "put"]);
        add("/api/notify/test-email", &["post"]);
        add("/api/notify/test-slack", &["post"]);
        add("/api/notify/test-telegram", &["post"]);
        add("/api/notify/test-webhook", &["post"]);
        add("/api/notify/test-bark", &["post"]);
        add("/api/oauth/config", &["get", "put"]);
        add("/api/openapi.json", &["get"]);
        add("/api/orders", &["get", "post"]);
        add("/api/orders/me", &["get"]);
        add("/api/orders/{id}", &["delete", "get"]);
        add("/api/orders/{id}/complete", &["post"]);
        add("/api/plans", &["get", "post"]);
        add("/api/plans/{id}", &["delete"]);
        add("/api/plans/{id}/issue", &["post"]);
        add("/api/playground/transcriptions", &["post"]);
        add("/api/playground/tts", &["post"]);
        add("/api/prices", &["get", "post"]);
        add("/api/prices/{model}", &["delete", "put"]);
        add("/api/pricing", &["get", "post"]);
        add("/api/pricing/{id}", &["delete"]);
        add("/api/pricing/conflicts", &["get"]);
        add("/api/pricing/conflicts/resolve", &["post"]);
        add("/api/pricing/conflicts/rollback", &["post"]);
        add("/api/pricing/estimate", &["post"]);
        add("/api/pricing/exchange-rates", &["get", "put"]);
        add("/api/pricing/missing-models", &["get"]);
        add("/api/pricing/model-square", &["get", "put"]);
        add("/api/pricing/perf-metrics", &["get"]);
        add("/api/pricing/perf-metrics/summary", &["get"]);
        add("/api/pricing/public", &["get"]);
        add("/api/pricing/sync", &["post"]);
        add("/api/pricing/sync-config", &["get", "put"]);
        add("/api/ratelimit/config", &["get", "put"]);
        add("/api/ratios", &["get", "patch", "put"]);
        add("/api/redemptions", &["get"]);
        add("/api/redemptions/archive-used", &["post"]);
        add("/api/redemptions/export", &["get"]);
        add("/api/redemptions/batch", &["post"]);
        add("/api/redemptions/redeem", &["post"]);
        add("/api/redemptions/{id}", &["delete"]);
        add("/api/session", &["get"]);
        add("/api/session/refresh", &["post"]);
        add("/api/settings", &["get", "put"]);
        add("/api/stripe/topup", &["post"]);
        add("/api/subscription/admin/bind", &["post"]);
        add(
            "/api/subscription/admin/subscriptions/{id}/cancel",
            &["post"],
        );
        add("/api/subscription/admin/users/{id}/subscriptions", &["get"]);
        add("/api/subscription/auto-renew", &["get", "put"]);
        add("/api/subscription/balance/pay", &["post"]);
        add("/api/subscription/plans", &["get"]);
        add("/api/subscription/self", &["get"]);
        // 订阅订单（管理端列表/详情 + 用户端我的订阅订单）
        add("/api/admin/subscription-orders", &["get"]);
        add("/api/admin/subscription-orders/{order_no}", &["get"]);
        add("/api/subscription-orders/me", &["get"]);
        // 云同步（对齐 Agent2API v3.5.0 non-plugin 段）
        add("/api/admin/sync/config", &["get", "put"]);
        add("/api/admin/sync/now", &["post"]);
        add("/api/admin/sync/pull", &["post"]);
        add("/api/admin/sync/status", &["get"]);
        add("/api/admin/sync/test", &["post"]);
        // 客户端识别（对齐 Agent2API v3.4.2 non-plugin 段）
        add("/api/client-id", &["get"]);
        add("/api/client-id/preview", &["post"]);
        add("/api/client-id/rules", &["post"]);
        add("/api/client-id/rules/{id}", &["delete", "put"]);
        add("/api/tokens", &["get", "post"]);
        add("/api/tokens/today", &["get"]);
        add("/api/tokens/{id}", &["delete", "patch", "put"]);
        add("/api/tokens/{id}/key", &["get"]);
        add("/api/tokens/{id}/reset_used", &["post"]);
        add("/api/tokens/{id}/rotate", &["post"]);
        add("/api/topup", &["post"]);
        add("/api/topup/amount", &["post"]);
        add("/api/usage/models", &["get"]);
        add("/api/usage/summary", &["get", "post"]);
        add("/api/usage/trend", &["get"]);
        add("/api/user/records", &["get"]);
        add("/api/user/wallet/ledger", &["get"]);
        add("/api/user/referral-cashback", &["get"]);
        add("/api/users/{id}/quota-ledger", &["get"]);
        add("/api/user/epay/notify", &["get", "post"]);
        add("/api/user/epay/return", &["get", "post"]);
        add("/api/user/stripe/webhook", &["post"]);
        add("/api/users", &["get", "post"]);
        add("/api/users/check", &["get"]);
        add("/api/users/manage", &["post"]);
        add("/api/users/me", &["get"]);
        add("/api/users/self", &["put"]);
        add("/api/users/{id}", &["delete", "put"]);
        add("/api/users/{id}/quota-adjustments", &["post"]);
        add("/api/users/{id}/2fa", &["delete"]);
        add("/swagger-ui", &["get"]);
        m
    }

    /// 有意**不写进** OpenAPI 自描述文档的管理面路由：(路径, 理由)。
    ///
    /// 这些路由真实存在于 main.rs，但公开自描述会把运维 AI 引到它们上面、
    /// 放大凭据暴露面，故只做豁免、不做文档。豁免表是「真实路由 ⊆ 文档」这条
    /// 硬规矩的**唯一**例外出口，每条必须写明理由。
    ///
    /// 消费方：CI 闸门 `tools/extract_routes.py`（按文本解析本表）——
    /// 正向断言用 `文档 ∪ 豁免` 覆盖真实路由，豁免一侧即取自此处。
    /// 改本表格式时须同步脚本的正则。单测 `exempt_routes_stay_undocumented`
    /// 反向自检：豁免项若哪天被写进文档，说明理由已不成立，会红。
    const EXEMPT: &[(&str, &str)] = &[
        (
            "/api/debug",
            "调试模式开关，与 /api/debug/traffic 成对，仅供本机排障，不自描述",
        ),
        (
            "/api/debug/traffic",
            "返回上游原始报文，含 Authorization / API key 等凭据残留，不自描述",
        ),
        (
            "/api/web-search",
            "面向客户端 Skill/MCP 的运行时端点（网关 Key 鉴权），不面向管理面板，故不进管理面自描述文档",
        ),
        (
            "/api/web-search/search",
            "面向客户端 Skill/MCP 的运行时端点（网关 Key 鉴权），不面向管理面板，故不进管理面自描述文档",
        ),
        (
            "/api/web-search/fetch",
            "面向客户端 Skill/MCP 的运行时端点（网关 Key 鉴权），不面向管理面板，故不进管理面自描述文档",
        ),
        (
            "/api/purge/preview",
            "破甲控制台改写试跑（dry-run：不落库、不计统计、不改数据面；接受 messages 数组旧形态，或图片单字符串 prompt + 可选 model/provider，后者按图片数据面同一治理链返回最终 prompt），属 /api/purge 配置页的保存前预演动作，不自描述",
        ),
        // ── 本机 Agent 接入（src/api/admin/agents.rs，v1.0.63）──────────
        // 为什么整组豁免而不是文档化：这 12 条**以服务器本机的客户端配置文件为
        // 操作对象**（读 Claude Code / Codex / OpenCode 的 settings.json、
        // config.toml，并在用户确认后写回），字段形状跟着各家客户端演进；
        // 更关键的是 apply 的响应里会带上**新签发的网关令牌**，写进公开自描述
        // 等于把「运维 AI 该去点哪个按钮就能把令牌读出来」摆在明面上。
        // 与 /api/debug/traffic、/api/purge/preview 同一取舍：真实存在、按钮可点、
        // 但不给自描述面。它们也不进 AI 工具面（见 registry/tests.rs 的 ROUTE_SOURCES 注释）。
        (
            "/api/agents",
            "本机 Agent 接入向导：探测**服务器本机**已装 CLI/桌面客户端并回读其配置，输出接线建议，随客户端形态演进，不自描述",
        ),
        (
            "/api/agents/gateway-keys",
            "客户端接入方案编辑器的网关 Key 下拉（只回 id/name/masked/allowedModels），属本机向导子资源，不自描述",
        ),
        (
            "/api/agents/catalog",
            "客户端接入方案编辑器用的启用模型目录投影（可按 Key 白名单过滤），随模型目录实时变动，不自描述",
        ),
        (
            "/api/agents/models",
            "向导下拉用的模型清单投影（与上游模型表同步变动），不是独立配置面，不自描述",
        ),
        (
            "/api/agents/preview",
            "向导差异预览（dry-run：只读磁盘、不写盘），属「预览 → 令牌 → 应用」三段的第一段，不自描述",
        ),
        (
            "/api/agents/apply",
            "向导落盘：改写本机客户端真实配置文件并回传新签发令牌，凭据会进响应体，不自描述",
        ),
        (
            "/api/agents/restore",
            "向导回滚：把 apply 前的备份写回本机配置文件，与 /api/agents/apply 成对，不自描述",
        ),
        (
            "/api/agents/profiles",
            "向导方案库写入口（落 KV agent:profiles:*，200 套上限），属本机向导的本地状态，不自描述",
        ),
        (
            "/api/agents/import",
            "从本机已有客户端配置反向导入识别（只读扫描），属向导探测动作，不自描述",
        ),
        (
            "/api/agents/{id}/resources",
            "读本机客户端的 MCP / Skills 资源清单（扫真实文件路径），只读探测，不自描述",
        ),
        (
            "/api/agents/{id}/resources/preview",
            "资源写入的差异预览（dry-run），与 resources/apply 成对，不自描述",
        ),
        (
            "/api/agents/{id}/resources/apply",
            "资源写入落盘：目标路径只取自本机路径表，会改写客户端 MCP 配置，不上自描述面",
        ),
        // ── A2A 兼容别名（src/api/admin/aliases.rs，v1.0.63）────────────
        // 为什么整组豁免：这 18 条是 **A2A 上游路径名 → AIGX 现有 handler 的翻译
        // 层**（同一个 handler、同一个数据源、第二条 path，见该文件 router() 的注释）。
        // canonical 入口全部已文档化：
        //   /api/{timeouts,retry,cors}     → /api/settings 的 failover / retry / cors 字段
        //   /api/stats/*                   → /api/dashboard/report/*
        //   /api/logs/{stats,download}     → /api/logs/runtime{,/export}
        //   /api/cloud-sync/*              → /api/admin/sync/{test,now,pull,status}
        //   /api/backup/{upload,progress}  → /api/backup/{import,download}
        // 若也写进自描述，面板与 AI 会看到两个同义端点、且 A2A 的字段口径与
        // 本网关不同（前者为兼容旧客户端保留），只会引出「该调哪个」的误判。
        (
            "/api/timeouts",
            "A2A 兼容别名 → /api/settings 的 connect/read/write 超时字段（canonical 已文档化），本表只做路径翻译，下同不赘述",
        ),
        (
            "/api/retry",
            "A2A 兼容别名 → /api/settings 的重试次数/间隔/换号状态码字段（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cors",
            "A2A 兼容别名 → /api/settings 的 CORS 允许来源字段（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/stats/summary",
            "A2A 报表别名 → /api/dashboard/report/overview（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/stats/requests",
            "A2A 报表别名 → /api/logs/requests 的分页列表（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/stats/requests/detail",
            "A2A 报表别名 → /api/logs/requests 的单条明细（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/stats/requests/filters",
            "A2A 报表别名 → 报表筛选候选值投影（canonical 见 /api/dashboard/report/*），只做路径翻译",
        ),
        (
            "/api/stats/requests/raw",
            "A2A 报表别名 → 上游原始报文（含 Authorization / API key 残留），与 /api/debug/traffic 同理不上自描述面",
        ),
        (
            "/api/stats/requests/terminate",
            "A2A 中断别名 → /api/logs/inflight/{id}/terminate（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/logs/stats",
            "A2A 日志别名 → /api/logs/runtime 的环形缓冲统计（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/logs/download",
            "A2A 日志别名 → /api/logs/runtime/export（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cloud-sync",
            "A2A 云同步设置别名 → /api/admin/sync/config 的 GET/PUT（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cloud-sync/test",
            "A2A 云同步别名 → /api/admin/sync/test（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cloud-sync/upload",
            "A2A 云同步别名 → /api/admin/sync/now 的上行推送（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cloud-sync/download",
            "A2A 云同步别名 → /api/admin/sync/pull 的下行拉取（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/cloud-sync/remote",
            "A2A 云同步别名 → /api/admin/sync/status 的远端状态（canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/backup/upload",
            "A2A 备份别名 → /api/backup/import（同一 handler handle_backup_import，canonical 已文档化），只做路径翻译",
        ),
        (
            "/api/backup/progress",
            "A2A 备份别名 → /api/backup/* 的进度轮询投影（canonical 已文档化），只做路径翻译",
        ),
    ];

    fn document_paths(doc: &Value) -> BTreeMap<String, Vec<String>> {
        let paths = doc["paths"].as_object().expect("paths is object");
        let mut out = BTreeMap::new();
        for (p, item) in paths {
            let mut methods = Vec::new();
            if let Some(ops) = item.as_object() {
                for (verb, _) in ops {
                    methods.push(verb.clone());
                }
            }
            methods.sort();
            out.insert(p.clone(), methods);
        }
        out
    }

    /// 文档形状冒烟：可构造、版本 3.1、paths 非空、全部以 / 开头、
    /// 每个操作有 responses、GET 无 requestBody。
    #[test]
    fn openapi_document_well_formed() {
        let doc = build_openapi_document();
        assert_eq!(doc["openapi"], "3.1.0");
        assert_eq!(doc["info"]["title"], "AIGX Admin API");
        assert!(doc["info"]["version"].as_str().is_some());
        let paths = doc["paths"].as_object().expect("paths is object");
        assert!(!paths.is_empty(), "paths 不能为空");
        for (p, item) in paths {
            assert!(p.starts_with('/'), "path 须以 / 开头: {p}");
            assert!(!p.contains(":id"), "path 须用 {{id}} 语法: {p}");
            for (verb, operation) in item.as_object().unwrap() {
                assert!(["get", "post", "put", "delete", "patch"].contains(&verb.as_str()));
                assert!(
                    operation
                        .get("responses")
                        .is_some_and(|r| !r.as_object().unwrap().is_empty()),
                    "{p} {verb} 缺 responses"
                );
                assert!(
                    operation
                        .get("summary")
                        .and_then(|s| s.as_str())
                        .is_some_and(|s| !s.is_empty()),
                    "{p} {verb} 缺中文 summary"
                );
                if verb == "get" {
                    assert!(
                        operation.get("requestBody").is_none(),
                        "GET {p} 不应有 requestBody"
                    );
                }
            }
        }
        // 全局 Bearer security scheme 存在
        assert!(doc["components"]["securitySchemes"]["bearerAuth"].is_object());
    }

    /// 硬验收：文档 paths 与 main.rs 真实管理面路由一一对应，不虚构不遗漏。
    /// 差集输出（Assert diff）会完整打印两侧，便于定位增删路由后的不同步。
    #[test]
    fn covers_all_real_admin_routes() {
        let expected: BTreeMap<String, Vec<String>> = real_admin_routes()
            .into_iter()
            .map(|(p, methods)| {
                // 方法顺序无关：document_paths 对文档侧排序，这里也排序，
                // 两侧都按同一口径比较集合而非声明顺序。
                let mut methods: Vec<String> = methods.into_iter().map(|m| m.to_string()).collect();
                methods.sort();
                (p.to_string(), methods)
            })
            .collect();
        let actual = document_paths(&build_openapi_document());
        assert_eq!(
            actual, expected,
            "文档 paths 与 main.rs 真实管理面路由不一致（左侧=文档，右侧=路由表）"
        );
    }

    /// 豁免表自检：每条豁免路径必须「真实存在但不入文档」。
    ///
    /// - 理由非空：豁免的唯一出口必须写明为什么，否则后人无从判断可否解除；
    /// - 不在文档里：若哪天有人把豁免路由写进了文档，说明「不公开自描述」的
    ///   理由已不成立，须重新评估（要么撤豁免、要么撤文档条目）。
    ///
    /// 注意本测只覆盖「豁免 ↔ 文档」这一侧；「豁免 ↔ main.rs 真实路由」由
    /// CI 闸门 `tools/extract_routes.py` 覆盖（单测无法读 main.rs 路由）。
    #[test]
    fn exempt_routes_stay_undocumented() {
        let doc = document_paths(&build_openapi_document());
        for (path, reason) in EXEMPT {
            assert!(!reason.trim().is_empty(), "豁免路由 {path} 缺理由");
            assert!(
                !doc.contains_key(*path),
                "豁免路由 {path} 已被写进文档，豁免理由不再成立，请撤豁免或撤文档条目"
            );
        }
    }

    /// 数量锚点：文档路径数必须等于路由对照表的条目数。
    ///
    /// **不写死数字** —— 路由增删时这个数字必然要跟着改，而改的人往往只改了
    /// 一处（文档或对照表），于是这个断言变成了「每次加路由都要手改的常量」。
    /// 改成从 [`real_admin_routes`] 派生后：
    /// - 文档多了一条没进表 → `covers_all_real_admin_routes` 红（逐条比对）；
    /// - 文档少了一条 → 本断言红（数量不等）；
    ///
    /// 两边同步改了就都绿，不用记着改常量。
    #[test]
    fn path_count_anchor() {
        let doc = build_openapi_document();
        let n = doc["paths"].as_object().unwrap().len();
        let expected = real_admin_routes().len();
        assert_eq!(
            n, expected,
            "文档路径数应等于路由对照表条目数（{expected}），实际 {n}"
        );
    }
}
