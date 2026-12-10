#![allow(dead_code)] // CF 代理解析辅助（预留，未接线）
use futures::stream::BoxStream;
use futures::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

use crate::account::{AccountPool, CfAccount};
use crate::model::ModelMapper;

/// CF Workers AI API 客户端（AI Binding 桥接方式）。
///
/// ## 架构说明：Binding 方式（不使用 REST API）
///
/// AIGX 不再直接调用 Cloudflare REST API（`api.cloudflare.com/client/v4/accounts/...`）。
/// 而是通过 HTTP 调用 **cf-ai-gw Worker**（Cloudflare Workers 上部署的网关），
/// Worker 内部使用 **AI Binding**（`env.AI.run(model, input)`）直接调用 Workers AI。
///
/// 链路：
/// ```text
/// AIGX (Rust) --HTTP--> cf-ai-gw Worker --AI Binding--> Cloudflare Workers AI
/// ```
///
/// 好处：
/// - AI Binding 是 Worker 内部 RPC，零额外网络跳转，无需 API Token 鉴权
/// - 自动享受 Cloudflare 免费额度（`@cf/` 开头的模型）
/// - 风控规避最佳（cf-ai-gw 的模式 A），无需暴露 API Token
///
/// 每个 cf-ai-gw Worker 对应一个「账号」（账号 = Worker 部署），账号的
/// `account_id` / `api_token` 字段语义变为：`account_id` = Worker 地址，
/// `api_token` = 调用该 Worker 时使用的 API Key（cf-ai-gw 管理面板中创建）。
/// **空 `api_token` 自 P2-11 起不再默认匿名**：同样受全局
/// `cf_binding_allow_anonymous` 门禁约束（默认 false → 未配置凭证的账号直接
/// 拒绝、不发网络请求；升级后需显式开启匿名或补齐账号 token）。多账号负载
/// 均衡与故障切换仍在 AIGX 层面按账号池实现。
pub struct CfApiClient {
    http: Client,
    account_pool: Arc<AccountPool>,
    model_mapper: Arc<ModelMapper>,
    /// 兜底 cf-ai-gw Worker 地址（无账号时使用，取自配置 `cf_binding_url`）
    fallback_url: String,
    /// 兜底调用凭证（空且未显式允许匿名时，**不再**发起匿名调用）
    fallback_key: String,
    /// 是否允许无凭证调用 Worker（`cf_binding_allow_anonymous`，默认关）。
    ///
    /// 空 key 的匿名调用在生产把 Hub 401 掩盖成了客户端 `invalid_api_key`；
    /// 本地 wrangler dev 这类无需鉴权的 Worker 需要显式 opt-in。
    fallback_allow_anonymous: bool,
}

/// 解析账号 → (worker_url, api_key) 的桥接目标，含 SSRF 出站校验。
///
/// `account_id` 即 cf-ai-gw Worker 部署地址（含 scheme 的 URL 或裸域名）。
/// 兼容 wrangler dev 本地调试地址：127.0.0.1 / localhost 视为 http://，
/// 其余裸域名默认补 https://。
///
/// 返回 `None` 表示 URL 被 [`crate::net_guard`] 拒绝（内网/环回/元数据
/// 地址）。账号 `account_id` 虽在保存时经管理端校验过，但保存与发请求
/// 之间 DNS 仍可能变化（rebinding）——发送前再校验一次是纵深防御；
/// 被拒账号跳过，不影响其余账号故障转移。
fn resolve_target_checked(account: &CfAccount, allow_internal: bool) -> Option<(String, String)> {
    let mut url = account.account_id.trim().trim_end_matches('/').to_string();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        let is_localhost =
            url.starts_with("127.0.0.1") || url.starts_with("localhost") || url.starts_with("::1");
        url = if is_localhost {
            format!("http://{url}")
        } else {
            format!("https://{url}")
        };
    }
    crate::net_guard::validate_outbound_url(&url, allow_internal).ok()?;
    Some((url, account.api_token.trim().to_string()))
}

impl CfApiClient {
    pub fn new(account_pool: Arc<AccountPool>, model_mapper: Arc<ModelMapper>) -> Self {
        let http = Client::builder()
            // 强制 HTTP/1.1：防 h2 PING 帧掩蔽读超时检测（同共享 client，见 main.rs）
            .http1_only()
            .timeout(Duration::from_secs(120))
            .user_agent(concat!("aigx/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("Failed to create HTTP client");
        Self {
            http,
            account_pool,
            model_mapper,
            fallback_url: String::new(),
            fallback_key: String::new(),
            fallback_allow_anonymous: false,
        }
    }

    /// 配置兜底 cf-ai-gw Worker 地址与凭证（启动时由 `AppState` 调用）。
    pub fn with_fallback(&mut self, url: String, key: String) {
        self.fallback_url = url.trim().trim_end_matches('/').to_string();
        self.fallback_key = key;
    }

    /// 是否允许无凭证的 Worker 调用（本地匿名调试部署的显式 opt-in）。
    pub fn with_fallback_anonymous(mut self, allow: bool) -> Self {
        self.fallback_allow_anonymous = allow;
        self
    }

    /// 兜底 URL 是否配置了可用凭证（或显式允许匿名）。
    ///
    /// 数据面 Hub 兜底门禁据此判断「追加 hub 候选有没有意义」：空凭证的
    /// 兜底只会换来一个上游 401，并掩盖真实错误（生产事故根因）。
    pub fn fallback_available(&self) -> bool {
        !self.fallback_url.is_empty() && (self.has_fallback_key() || self.fallback_allow_anonymous)
    }

    /// 兜底调用是否配了非空凭证（供测试/诊断读取）。
    pub fn has_fallback_key(&self) -> bool {
        !self.fallback_key.trim().is_empty()
    }

    /// 空凭证调用闸：不允许匿名时拒绝发请求（不产生任何网络调用）。
    ///
    /// P2-11：对**所有** Worker 出口生效 —— 兜底调用与账号池里 `api_token`
    /// 为空的账号一视同仁；错误文案指向全局匿名开关，避免被误读成「只影响
    /// 兜底」。
    fn ensure_worker_credential(&self, api_key: &str) -> std::result::Result<(), CfError> {
        if api_key.trim().is_empty() && !self.fallback_allow_anonymous {
            return Err(CfError::AuthError(
                "cf-ai-gw Worker credential is empty (fallback AIGX_CF_BINDING_KEY or account api_token); \
                 fill the credential, or explicitly allow anonymous Worker calls (cf_binding_allow_anonymous)"
                    .into(),
            ));
        }
        Ok(())
    }

    /// 解析账号 → (worker_url, api_key) 的桥接目标。
    ///
    /// 返回 `None` 表示 URL 被 SSRF 校验拒绝（内网/环回/云元数据地址等）——
    /// 调用方必须跳过该账号，不得用被拒 URL 发请求。
    fn resolve_target(&self, account: &CfAccount) -> Option<(String, String)> {
        resolve_target_checked(account, self.account_pool.allow_internal_upstream())
    }

    /// 发送前的 SSRF 校验（兜底地址用）：拒绝内网/环回/元数据地址，
    /// 逃生阀随账号池快照（`config.usage.allow_internal_upstream`）。
    fn guard_url(&self, url: &str) -> std::result::Result<(), CfError> {
        crate::net_guard::validate_outbound_url(url, self.account_pool.allow_internal_upstream())
            .map_err(|rej| CfError::NetworkError(format!("SSRF guard: {}", rej.message())))
    }

    /// 调用 cf-ai-gw Worker（AI Binding），带多账号故障转移。
    ///
    /// - 优先遍历账号池中的活跃账号，把请求转发到对应的 cf-ai-gw Worker
    /// - 无账号时回退到配置的兜底 `cf_binding_url`
    pub async fn call_ai(
        &self,
        model: &str,
        body: Value,
        endpoint: &str,
    ) -> std::result::Result<CfResponse, CfError> {
        let cf_model = self.model_mapper.resolve(model);
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验（配置来源同为管理员）
            self.guard_url(&self.fallback_url)?;
            return self
                .call_worker(
                    &self.fallback_url,
                    &self.fallback_key,
                    &cf_model,
                    body,
                    endpoint,
                )
                .await;
        }

        let mut last_error = CfError::AllAccountsFailed("All cf-ai-gw Workers exhausted".into());

        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒（内网/环回/元数据地址）→ 跳过该账号，
            // 不影响其余账号故障转移（解析在重试循环外做，避免每次重试重复校验）
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            for attempt in 0..2 {
                if attempt > 0 {
                    tracing::warn!(
                        "cf-ai-gw call retry {}/2 for worker {} (model {}): backoff 1s",
                        attempt + 1,
                        account.name,
                        cf_model
                    );
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }

                let result = self
                    .call_worker(&url, &key, &cf_model, body.clone(), endpoint)
                    .await;

                match result {
                    Ok(cf_resp) => {
                        self.account_pool.mark_used(&account.id);
                        return Ok(cf_resp);
                    }
                    Err(e) => match &e {
                        // 认证失败只代表该 Worker 的 API Key 失效，跳过本账号剩余重试、继续下一账号
                        CfError::AuthError(_) | CfError::Forbidden(_) => {
                            tracing::warn!(
                                "cf-ai-gw worker {} auth failed for model {}: {e}; skipping",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                            break;
                        }
                        // 限流时跳过当前账号剩余重试
                        CfError::RateLimited { .. } => {
                            tracing::warn!(
                                "cf-ai-gw worker {} rate limited for model {}: {e}; skipping",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                            break;
                        }
                        // 模型不存在，不可重试
                        CfError::ModelNotFound(_) => return Err(e),
                        _ => {
                            tracing::warn!(
                                "cf-ai-gw worker {} failed for model {}: {e}",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                        }
                    },
                }
            }
        }

        tracing::warn!("All cf-ai-gw workers exhausted for model {cf_model}: {last_error}");
        Err(last_error)
    }

    /// 向单个 cf-ai-gw Worker 发起一次调用（内部 HTTP POST）。
    ///
    /// 目标端点固定为 `/v1/chat/completions`（cf-ai-gw 的 OpenAI 兼容代理入口，
    /// 内部经 AI Binding 转发到 Workers AI）。注意：`/v1/chat/completions`
    /// 的 `/v1/completions`、`/v1/embeddings`、`/v1/images/generations`、
    /// `/v1/audio/transcriptions` 路由在 cf-ai-gw 中均存在；统一走
    /// `/v1/chat/completions` 会在 chat 模型上误用文本补全请求，因此
    /// 各调用方需要按语义选择正确端点。
    ///
    /// 当前实现将 `body` 直接透传给 Worker，Worker 侧的模型名解析
    /// （自定义映射 / `@cf/` 直通 / 兜底）与用量统计都由 Worker 处理。
    async fn call_worker(
        &self,
        worker_url: &str,
        api_key: &str,
        cf_model: &str,
        body: Value,
        endpoint: &str,
    ) -> std::result::Result<CfResponse, CfError> {
        let url = format!("{worker_url}{endpoint}");
        self.ensure_worker_credential(api_key)?;
        let mut req = self.http.post(&url).json(&body);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                return Err(CfError::NetworkError(format!("Connection error: {e}")));
            }
        };

        let status = resp.status();
        if status.is_success() {
            let v: Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    return Err(CfError::NetworkError(format!(
                        "Failed to parse response: {e}"
                    )));
                }
            };
            // cf-ai-gw 返回 OpenAI 兼容结构 { choices: [...], usage: {...} }
            Ok(CfResponse {
                success: true,
                result: Some(v),
                errors: Vec::new(),
            })
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if is_forbidden(status.as_u16()) {
            // B3：403 = 无权限（模型未授权/账号受限/策略拒绝），不是凭证失效
            Err(CfError::Forbidden(format!("Forbidden: {status}")))
        } else if status.as_u16() == 429 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok());
            Err(CfError::RateLimited { retry_after })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("cf-ai-gw status {status}: {body_text}"),
            })
        }
    }

    /// 调用 cf-ai-gw Worker 的 `/v1/models`（AI Binding 方式）。
    ///
    /// 返回 Worker 内置模型映射（`@cf/...`）。AIGX 的模型列表主要来自
    /// `ModelMapper`（默认映射 + 自定义映射），此方法作为动态发现补充。
    pub async fn list_models(&self) -> std::result::Result<Vec<CfModelInfo>, CfError> {
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验
            self.guard_url(&self.fallback_url)?;
            return self
                .list_models_from_worker(&self.fallback_url, &self.fallback_key)
                .await;
        }

        let mut last_error =
            CfError::AllAccountsFailed("Failed to list models from all workers".into());

        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒 → 跳过该账号
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            match self.list_models_from_worker(&url, &key).await {
                Ok(models) => return Ok(models),
                Err(e) => {
                    tracing::warn!("Failed to list models from worker {}: {e}", account.name);
                    last_error = e;
                }
            }
        }

        Err(last_error)
    }

    async fn list_models_from_worker(
        &self,
        worker_url: &str,
        api_key: &str,
    ) -> std::result::Result<Vec<CfModelInfo>, CfError> {
        let url = format!("{worker_url}/v1/models");
        self.ensure_worker_credential(api_key)?;
        let mut req = self.http.get(&url);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => return Err(CfError::NetworkError(format!("Connection error: {e}"))),
        };

        if !resp.status().is_success() {
            let status = resp.status();
            return Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("list models status {status}"),
            });
        }

        let v: Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => {
                return Err(CfError::NetworkError(format!(
                    "Failed to parse models response: {e}"
                )))
            }
        };

        let models: Vec<CfModelInfo> = v
            .get("data")
            .and_then(|d| d.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| {
                        let name = m.get("id").and_then(|i| i.as_str())?.to_string();
                        Some(CfModelInfo { name, task: None })
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(models)
    }

    /// 调用 CF 文本生成 API
    pub async fn run_text(&self, model: &str, body: Value) -> std::result::Result<Value, CfError> {
        let resp = self.call_ai(model, body, "/v1/chat/completions").await?;
        Ok(resp.result.unwrap_or_default())
    }

    /// 调用 CF 嵌入 API
    pub async fn run_embedding(
        &self,
        model: &str,
        body: Value,
    ) -> std::result::Result<Value, CfError> {
        let resp = self.call_ai(model, body, "/v1/embeddings").await?;
        Ok(resp.result.unwrap_or_default())
    }

    /// 调用 CF 图片生成 API
    pub async fn run_image(&self, model: &str, body: Value) -> std::result::Result<Value, CfError> {
        let resp = self.call_ai(model, body, "/v1/images/generations").await?;
        Ok(resp.result.unwrap_or_default())
    }

    /// 流式调用 cf-ai-gw Worker（AI Binding，`stream: true`）。
    ///
    /// 返回原始字节流，调用方用 `crate::sse::SseDecoder` 解析为 SSE 事件。
    /// 请求体带 `stream: true` 时 cf-ai-gw 会以 `text/event-stream` 返回
    /// OpenAI 风格 SSE（内部经 AI Binding 流式输出）。
    pub async fn run_text_stream(
        &self,
        model: &str,
        body: Value,
    ) -> std::result::Result<BoxStream<'static, std::result::Result<bytes::Bytes, CfError>>, CfError>
    {
        let cf_model = self.model_mapper.resolve(model);
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验
            self.guard_url(&self.fallback_url)?;
            return self
                .stream_from_worker(&self.fallback_url, &self.fallback_key, &cf_model, body)
                .await;
        }

        let mut last_error = CfError::AllAccountsFailed("All cf-ai-gw Workers exhausted".into());
        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒 → 跳过该账号
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            match self
                .stream_from_worker(&url, &key, &cf_model, body.clone())
                .await
            {
                Ok(stream) => {
                    self.account_pool.mark_used(&account.id);
                    return Ok(stream);
                }
                Err(e) => match &e {
                    // 认证失败只代表该 Worker 的 API Key 失效，继续尝试下一账号
                    CfError::AuthError(_) => {
                        tracing::warn!(
                            "cf-ai-gw stream worker {} auth failed for model {}: {e}",
                            account.name,
                            cf_model
                        );
                        last_error = e;
                        continue;
                    }
                    CfError::RateLimited { .. } => {
                        tracing::warn!(
                            "cf-ai-gw stream worker {} rate limited for model {}: {e}",
                            account.name,
                            cf_model
                        );
                        last_error = e;
                        continue;
                    }
                    CfError::ModelNotFound(_) => return Err(e),
                    _ => {
                        tracing::warn!(
                            "cf-ai-gw stream worker {} failed for model {}: {e}",
                            account.name,
                            cf_model
                        );
                        last_error = e;
                    }
                },
            }
        }
        tracing::warn!("All cf-ai-gw stream workers exhausted for model {cf_model}: {last_error}");
        Err(last_error)
    }

    async fn stream_from_worker(
        &self,
        worker_url: &str,
        api_key: &str,
        cf_model: &str,
        body: Value,
    ) -> std::result::Result<BoxStream<'static, std::result::Result<bytes::Bytes, CfError>>, CfError>
    {
        let url = format!("{worker_url}/v1/chat/completions");
        self.ensure_worker_credential(api_key)?;
        let mut req = self.http.post(&url).json(&body);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        // 流式请求放宽总超时：共享 client 的累计上限会掐断长流；
        // 响应头等待由 `send_stream_request` 的显式上限约束（body 空闲由
        // API 层首事件守卫后的 `idle_timeout_stream` 兜底）。
        let resp = match crate::bridge::send_stream_request(
            req.timeout(crate::bridge::stream_request_timeout()),
        )
        .await
        {
            Ok(r) => r,
            Err(e) => return Err(CfError::NetworkError(format!("Connection error: {e}"))),
        };

        let status = resp.status();
        if status.is_success() {
            let stream = resp.bytes_stream().map(|chunk| {
                chunk.map_err(|e| CfError::NetworkError(format!("stream read error: {e}")))
            });
            Ok(Box::pin(stream))
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if is_forbidden(status.as_u16()) {
            // B3：403 = 无权限（模型未授权/账号受限/策略拒绝），不是凭证失效
            Err(CfError::Forbidden(format!("Forbidden: {status}")))
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("cf-ai-gw status {status}: {body_text}"),
            })
        }
    }

    /// 调用 cf-ai-gw Worker 语音识别（AI Binding）。
    ///
    /// cf-ai-gw 的 `/v1/audio/transcriptions` 接收 multipart/form-data
    /// （字段 `file` + `model`），内部通过 AI Binding 调用 Whisper。
    /// 这里将原始音频字节以 multipart 形式转发到 Worker。
    pub async fn run_audio(
        &self,
        model: &str,
        data: Vec<u8>,
        _content_type: &str,
        endpoint: &str,
    ) -> std::result::Result<Value, CfError> {
        let cf_model = self.model_mapper.resolve(model);
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验
            self.guard_url(&self.fallback_url)?;
            return self
                .audio_from_worker(
                    &self.fallback_url,
                    &self.fallback_key,
                    &cf_model,
                    data,
                    endpoint,
                )
                .await;
        }

        let mut last_error = CfError::AllAccountsFailed("All cf-ai-gw Workers exhausted".into());

        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒 → 跳过该账号
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            for attempt in 0..2 {
                if attempt > 0 {
                    tracing::warn!(
                        "cf-ai-gw audio retry {}/2 for worker {} (model {}): backoff 1s",
                        attempt + 1,
                        account.name,
                        cf_model
                    );
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }

                match self
                    .audio_from_worker(&url, &key, &cf_model, data.clone(), endpoint)
                    .await
                {
                    Ok(v) => {
                        self.account_pool.mark_used(&account.id);
                        return Ok(v);
                    }
                    Err(e) => match &e {
                        CfError::AuthError(_) | CfError::Forbidden(_) => {
                            tracing::warn!(
                                "cf-ai-gw audio worker {} auth failed (model {}): {e}; skipping",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                            break;
                        }
                        CfError::RateLimited { .. } => {
                            tracing::warn!(
                                "cf-ai-gw audio worker {} rate limited (model {}): {e}; skipping",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                            break;
                        }
                        CfError::ModelNotFound(_) => return Err(e),
                        _ => {
                            tracing::warn!(
                                "cf-ai-gw audio worker {} failed (model {}): {e}",
                                account.name,
                                cf_model
                            );
                            last_error = e;
                        }
                    },
                }
            }
        }

        tracing::warn!("All cf-ai-gw audio workers exhausted for model {cf_model}: {last_error}");
        Err(last_error)
    }

    async fn audio_from_worker(
        &self,
        worker_url: &str,
        api_key: &str,
        cf_model: &str,
        data: Vec<u8>,
        endpoint: &str,
    ) -> std::result::Result<Value, CfError> {
        let url = format!("{worker_url}{endpoint}");
        self.ensure_worker_credential(api_key)?;

        // 构造 multipart 表单：字段 file（音频字节，泛型文件名）+ model
        let mut form = reqwest::multipart::Form::new();
        form = form.part(
            "file",
            reqwest::multipart::Part::bytes(data)
                .file_name("audio.bin")
                .mime_str("application/octet-stream")
                .map_err(|e| CfError::ServerError {
                    status: 500,
                    message: format!("mime error: {e}"),
                })?,
        );
        form = form.text("model", cf_model.to_string());

        let mut req = self.http.post(&url).multipart(form);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => return Err(CfError::NetworkError(format!("Connection error: {e}"))),
        };

        let status = resp.status();
        if status.is_success() {
            let v: Value = match resp.json().await {
                Ok(v) => v,
                Err(e) => {
                    return Err(CfError::NetworkError(format!(
                        "Failed to parse audio response: {e}"
                    )));
                }
            };
            Ok(v)
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if is_forbidden(status.as_u16()) {
            // B3：403 = 无权限（模型未授权/账号受限/策略拒绝），不是凭证失效
            Err(CfError::Forbidden(format!("Forbidden: {status}")))
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("cf-ai-gw status {status}: {body_text}"),
            })
        }
    }

    /// 调用 cf-ai-gw Worker 文本转语音（AI Binding）。
    ///
    /// cf-ai-gw 的 `/v1/audio/speech` 接收 OpenAI 格式 JSON body
    /// （`model` / `input` / `voice`），内部经 AI Binding（aura-2 等）
    /// 合成音频并返回**原始音频二进制**（`Content-Type` 为音频类型）。
    /// 多账号故障转移与 `run_text` / `run_audio` 一致。
    pub async fn run_audio_speech(
        &self,
        _model: &str,
        body: Value,
    ) -> std::result::Result<CfAudio, CfError> {
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验
            self.guard_url(&self.fallback_url)?;
            return self
                .speech_from_worker(&self.fallback_url, &self.fallback_key, body)
                .await;
        }

        let mut last_error = CfError::AllAccountsFailed("All cf-ai-gw Workers exhausted".into());

        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒 → 跳过该账号
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            for attempt in 0..2 {
                if attempt > 0 {
                    tracing::warn!(
                        "cf-ai-gw audio/speech retry {}/2 for worker {} (model {}): backoff 1s",
                        attempt + 1,
                        account.name,
                        _model
                    );
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }

                match self.speech_from_worker(&url, &key, body.clone()).await {
                    Ok(audio) => {
                        self.account_pool.mark_used(&account.id);
                        return Ok(audio);
                    }
                    Err(e) => match &e {
                        CfError::AuthError(_) | CfError::Forbidden(_) => {
                            tracing::warn!(
                                "cf-ai-gw audio/speech worker {} auth failed (model {}): {e}; skipping",
                                account.name,
                                _model
                            );
                            last_error = e;
                            break;
                        }
                        CfError::RateLimited { .. } => {
                            tracing::warn!(
                                "cf-ai-gw audio/speech worker {} rate limited (model {}): {e}; skipping",
                                account.name,
                                _model
                            );
                            last_error = e;
                            break;
                        }
                        CfError::ModelNotFound(_) => return Err(e),
                        _ => {
                            tracing::warn!(
                                "cf-ai-gw audio/speech worker {} failed (model {}): {e}",
                                account.name,
                                _model
                            );
                            last_error = e;
                        }
                    },
                }
            }
        }

        tracing::warn!(
            "All cf-ai-gw audio/speech workers exhausted for model {_model}: {last_error}"
        );
        Err(last_error)
    }

    async fn speech_from_worker(
        &self,
        worker_url: &str,
        api_key: &str,
        body: Value,
    ) -> std::result::Result<CfAudio, CfError> {
        let url = format!("{worker_url}/v1/audio/speech");
        self.ensure_worker_credential(api_key)?;
        let mut req = self.http.post(&url).json(&body);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => return Err(CfError::NetworkError(format!("Connection error: {e}"))),
        };

        let status = resp.status();
        if status.is_success() {
            let declared_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let content_type = declared_type
                .clone()
                .unwrap_or_else(|| "audio/wav".to_string());
            // P2-1：200 也可能是 JSON/文本错误信封（cf-ai-gw 先例）——不得把
            // 错误体原样当音频返回给客户端（旧实现缺 content-type 时默认
            // audio/wav，JSON 错误体会被 base64 成「音频」）。
            let essence = content_type.split(';').next().unwrap_or("").trim();
            if essence.starts_with("application/json")
                || essence.starts_with("text/")
                || essence.ends_with("+json")
            {
                let text = resp.text().await.unwrap_or_default();
                let mut truncated: String = text.chars().take(500).collect();
                if text.chars().count() > 500 {
                    truncated.push('…');
                }
                return Err(CfError::ServerError {
                    status: status.as_u16(),
                    message: format!(
                        "cf-ai-gw returned a non-audio body ({content_type}): {truncated}"
                    ),
                });
            }
            let bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(e) => {
                    return Err(CfError::NetworkError(format!(
                        "Failed to read audio bytes: {e}"
                    )));
                }
            };
            if bytes.is_empty() {
                return Err(CfError::ServerError {
                    status: status.as_u16(),
                    message: "cf-ai-gw returned an empty audio body".into(),
                });
            }
            // P2-1 边角：**缺 content-type** 时上面的字符串判据看不到 JSON——
            // 按字节嗅探错误信封（以 { / [ 开头且能被 JSON 解析）。只在没有
            // 声明为音频时嗅探，合法音频字节不误伤。
            let declares_audio = declared_type
                .as_deref()
                .map(|ct| {
                    let ct = ct.trim().to_ascii_lowercase();
                    ct.starts_with("audio/") || ct.starts_with("application/octet-stream")
                })
                .unwrap_or(false);
            if !declares_audio && looks_like_json_error_body(&bytes) {
                let text = String::from_utf8_lossy(&bytes);
                let mut truncated: String = text.chars().take(500).collect();
                if text.chars().count() > 500 {
                    truncated.push('…');
                }
                return Err(CfError::ServerError {
                    status: status.as_u16(),
                    message: format!(
                        "cf-ai-gw returned a JSON body without an audio content-type: {truncated}"
                    ),
                });
            }
            Ok(CfAudio {
                content_type,
                bytes: bytes.to_vec(),
            })
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if is_forbidden(status.as_u16()) {
            // B3：403 = 无权限（模型未授权/账号受限/策略拒绝），不是凭证失效
            Err(CfError::Forbidden(format!("Forbidden: {status}")))
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound("Model not found".to_string()))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("cf-ai-gw status {status}: {body_text}"),
            })
        }
    }

    /// Responses API（`/v1/responses`）透传调用（AI Binding 桥接）。
    ///
    /// body 原样转发给 cf-ai-gw Worker 的 `/v1/responses` 端点（含
    /// model / input 等全部字段），鉴权用账号的 API Key（Bearer，空则
    /// 匿名）。多账号故障转移与 `run_text` / `run_text_stream` 一致：
    /// 认证失败 / 限流跳过当前账号继续，模型不存在直接返回。
    pub async fn run_responses_passthrough(
        &self,
        model: &str,
        body: Value,
        stream: bool,
    ) -> std::result::Result<CfResponsesOutcome, CfError> {
        let active_accounts = self.account_pool.active_accounts();

        if active_accounts.is_empty() {
            if self.fallback_url.is_empty() {
                return Err(CfError::AuthError(
                    "No cf-ai-gw Worker accounts configured and no fallback cf_binding_url".into(),
                ));
            }
            // P0 SSRF：兜底地址同样经 net_guard 校验
            self.guard_url(&self.fallback_url)?;
            return self
                .responses_from_worker(&self.fallback_url, &self.fallback_key, model, body, stream)
                .await;
        }

        let mut last_error = CfError::AllAccountsFailed("All cf-ai-gw Workers exhausted".into());
        for account in &active_accounts {
            // P0 SSRF：账号 URL 被拒 → 跳过该账号
            let Some((url, key)) = self.resolve_target(account) else {
                tracing::warn!(
                    "cf-ai-gw worker {} skipped: SSRF guard rejected upstream url",
                    account.name
                );
                last_error = CfError::AllAccountsFailed("SSRF guard rejected upstream url".into());
                continue;
            };
            match self
                .responses_from_worker(&url, &key, model, body.clone(), stream)
                .await
            {
                Ok(outcome) => {
                    self.account_pool.mark_used(&account.id);
                    return Ok(outcome);
                }
                Err(e) => match &e {
                    // 认证失败只代表该 Worker 的 API Key 失效，继续尝试下一账号
                    CfError::AuthError(_) | CfError::Forbidden(_) | CfError::RateLimited { .. } => {
                        tracing::warn!(
                            "cf-ai-gw responses worker {} failed (model {}, stream={stream}): {e}",
                            account.name,
                            model
                        );
                        last_error = e;
                        continue;
                    }
                    CfError::ModelNotFound(_) => return Err(e),
                    _ => {
                        tracing::warn!(
                            "cf-ai-gw responses worker {} failed (model {}, stream={stream}): {e}",
                            account.name,
                            model
                        );
                        last_error = e;
                    }
                },
            }
        }

        tracing::warn!("All cf-ai-gw responses workers exhausted for model {model}: {last_error}");
        Err(last_error)
    }

    /// 向单个 cf-ai-gw Worker 发起一次 Responses 透传调用。
    ///
    /// 目标端点固定为 `/v1/responses`：body 原样透传（不重写 model、
    /// 不增删字段），`stream=true` 时 Worker 返回 `text/event-stream`，
    /// 原始字节流原样交回调用方（旁路解析仅供计费）。
    async fn responses_from_worker(
        &self,
        worker_url: &str,
        api_key: &str,
        cf_model: &str,
        body: Value,
        stream: bool,
    ) -> std::result::Result<CfResponsesOutcome, CfError> {
        let url = format!("{worker_url}/v1/responses");
        self.ensure_worker_credential(api_key)?;
        let mut req = self.http.post(&url).json(&body);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                return Err(CfError::NetworkError(format!("Connection error: {e}")));
            }
        };

        let status = resp.status();
        if status.is_success() {
            if stream {
                // SSE 原始字节流原样透传，调用方旁路解析提取 usage
                let stream = resp.bytes_stream().map(|chunk| {
                    chunk.map_err(|e| CfError::NetworkError(format!("stream read error: {e}")))
                });
                Ok(CfResponsesOutcome::Stream(Box::pin(stream)))
            } else {
                let v: Value = match resp.json().await {
                    Ok(v) => v,
                    Err(e) => {
                        return Err(CfError::NetworkError(format!(
                            "Failed to parse response: {e}"
                        )));
                    }
                };
                Ok(CfResponsesOutcome::Json(v))
            }
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if is_forbidden(status.as_u16()) {
            // B3：403 = 无权限（模型未授权/账号受限/策略拒绝），不是凭证失效
            Err(CfError::Forbidden(format!("Forbidden: {status}")))
        } else if status.as_u16() == 429 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok());
            Err(CfError::RateLimited { retry_after })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError {
                status: status.as_u16(),
                message: format!("cf-ai-gw status {status}: {body_text}"),
            })
        }
    }
}

/// 文本转语音（TTS）结果：原始音频字节 + 音频 MIME 类型。
pub struct CfAudio {
    pub content_type: String,
    pub bytes: Vec<u8>,
}

/// 响应体是否看起来像 JSON 错误信封（P2-1 缺 content-type 的边角判据）。
///
/// 只用于 speech 200 成功响应：`{...}` / `[...]` 开头且可被 JSON 解析
/// → 视为错误体（合法音频不会是这个形状）。仅在响应**没有**声明音频
/// content-type 时调用，因此不会误伤带正确 MIME 的音频。
fn looks_like_json_error_body(bytes: &[u8]) -> bool {
    let Some(start) = bytes.iter().position(|b| !b.is_ascii_whitespace()) else {
        return false;
    };
    let body = &bytes[start..];
    if !matches!(body.first(), Some(b'{') | Some(b'[')) {
        return false;
    }
    serde_json::from_slice::<Value>(body).is_ok()
}

/// CF API 响应
#[derive(Debug, Serialize, Deserialize)]
pub struct CfResponse {
    pub success: bool,
    pub result: Option<Value>,
    #[serde(default)]
    pub errors: Vec<CfErrorInfo>,
}

/// Responses API（`/v1/responses`）透传单次调用结果。
///
/// - 非流式：上游完整 JSON body
/// - 流式：上游 SSE 原始字节流（调用方原样透传给客户端）
///
/// 不派生 Debug：Stream 变体持有 `Pin<Box<dyn Stream>>`，无法满足
/// derive 约束。
pub enum CfResponsesOutcome {
    Json(Value),
    Stream(BoxStream<'static, std::result::Result<bytes::Bytes, CfError>>),
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CfErrorInfo {
    pub code: Option<i64>,
    pub message: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CfModelInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<CfModelTask>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CfModelTask {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// 错误类型
#[derive(Debug)]
pub enum CfError {
    AuthError(String),
    /// Worker 返回 403（B3）：凭证本身可能是有效的，但该账号/模型无权限
    /// （模型未授权、账号被限、组织策略拒绝）。与 401 语义分开：
    /// 账号池跳号行为相同（换账号可能就通），但错误渲染必须区分
    /// `upstream_forbidden` 与 `upstream_auth_error`。
    Forbidden(String),
    RateLimited {
        retry_after: Option<u64>,
    },
    /// Worker 返回的非 2xx（401/403/404/429 之外）。`status` 保留上游真实
    /// 状态码，供 `bridge::cf::map_cf_error` 原样透传（旧实现一律折成 502）。
    ServerError {
        status: u16,
        message: String,
    },
    ModelNotFound(String),
    QuotaExceeded,
    AllAccountsFailed(String),
    NetworkError(String),
}

impl std::fmt::Display for CfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CfError::AuthError(msg) => write!(f, "Authentication error: {msg}"),
            CfError::Forbidden(msg) => write!(f, "Forbidden: {msg}"),
            CfError::RateLimited { retry_after } => {
                if let Some(secs) = retry_after {
                    write!(f, "Rate limited, retry after {secs}s")
                } else {
                    write!(f, "Rate limited")
                }
            }
            CfError::ServerError { message, .. } => write!(f, "Server error: {message}"),
            CfError::ModelNotFound(name) => write!(f, "Model not found: {name}"),
            CfError::QuotaExceeded => write!(f, "Quota exceeded"),
            CfError::AllAccountsFailed(msg) => write!(f, "All accounts failed: {msg}"),
            CfError::NetworkError(msg) => write!(f, "Network error: {msg}"),
        }
    }
}

impl std::error::Error for CfError {}

/// 判断是否为认证错误（B3：只认 401——403 是「无权限」，走
/// [`CfError::Forbidden`]，不再与凭证失效混为一谈）。
fn is_auth_error(status: u16) -> bool {
    status == 401
}

/// 判断是否为无权限（B3：账号池跳号语义同 401，错误语义独立）。
fn is_forbidden(status: u16) -> bool {
    status == 403
}

/// 从 CF 响应中提取文本输出（兼容多种格式）
pub fn process_text(output: &Value) -> Option<String> {
    if let Some(choices) = output.get("choices").and_then(|c| c.as_array()) {
        if let Some(first) = choices.first() {
            // chat completions: choices[0].message.content
            if let Some(content) = first
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
            {
                return Some(content.to_string());
            }
            // text completions: choices[0].text
            if let Some(text) = first.get("text").and_then(|t| t.as_str()) {
                return Some(text.to_string());
            }
        }
    }
    if let Some(response) = output.get("response") {
        return match response {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            Value::Object(_) => Some(response.to_string()),
            _ => None,
        };
    }
    None
}

/// 从错误响应体中提取人类可读的错误信息
pub fn extract_error_message(raw: &Value) -> Option<String> {
    // CF 网关格式: { errors: [{ code, message }] }
    if let Some(errors) = raw.get("errors").and_then(|e| e.as_array()) {
        if let Some(first) = errors.first() {
            if let Some(msg) = first.get("message").and_then(|m| m.as_str()) {
                return Some(msg.to_string());
            }
        }
    }
    // 提供商格式: { error: { message } }
    if let Some(error) = raw.get("error") {
        if let Some(msg) = error.get("message").and_then(|m| m.as_str()) {
            return Some(msg.to_string());
        }
        if let Some(msg) = error.as_str() {
            return Some(msg.to_string());
        }
    }
    if let Some(msg) = raw.get("message").and_then(|m| m.as_str()) {
        return Some(msg.to_string());
    }
    None
}

/// 根据 CF 模型名获取 owned_by 信息
pub fn get_model_owned_by(cf_model: &str) -> &str {
    const OWNER_MAP: &[(&str, &str)] = &[
        ("@cf/meta/", "meta"),
        ("@cf/google/", "google"),
        ("@cf/mistral/", "mistral"),
        ("@cf/microsoft/", "microsoft"),
        ("@cf/openai/", "openai"),
        ("@cf/nvidia/", "nvidia"),
        ("@cf/deepseek-ai/", "deepseek"),
        ("@cf/qwen/", "qwen"),
        ("@cf/zai-org/", "zai-org"),
        ("@cf/moonshotai/", "moonshotai"),
        ("@cf/baai/", "baai"),
        ("@cf/stabilityai/", "stabilityai"),
        ("@cf/black-forest-labs/", "black-forest-labs"),
        ("@cf/codellama/", "codellama"),
        ("@cf/llava-hf/", "llava-hf"),
        ("@cf/internlm/", "internlm"),
        ("@cf/myshell-ai/", "myshell-ai"),
        ("@cf/moondream/", "moondream"),
    ];
    for (prefix, owner) in OWNER_MAP {
        if cf_model.starts_with(prefix) {
            return owner;
        }
    }
    "system"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cf_account(account_id: &str) -> CfAccount {
        CfAccount {
            id: "acc-1".to_string(),
            name: "test".to_string(),
            account_id: account_id.to_string(),
            api_token: "tok".to_string(),
            status: "active".to_string(),
            last_error: None,
            last_used_at: None,
            created_at: 1_000_000,
        }
    }

    /// 默认（逃生阀关闭）：内网/环回/元数据地址被拒（返回 None）。
    #[test]
    fn resolve_target_rejects_internal_by_default() {
        for account_id in [
            "127.0.0.1:11434/v1",
            "localhost:3000",
            "169.254.169.254/latest/meta-data/",
            "10.0.0.5",
        ] {
            assert!(
                resolve_target_checked(&cf_account(account_id), false).is_none(),
                "{account_id} 应被 SSRF 校验拒绝"
            );
        }
    }

    /// 逃生阀打开：内网地址放行（wrangler dev 本地调试场景）。
    #[test]
    fn resolve_target_escape_hatch() {
        let (url, key) = resolve_target_checked(&cf_account("127.0.0.1:11434/v1"), true).unwrap();
        assert_eq!(url, "http://127.0.0.1:11434/v1");
        assert_eq!(key, "tok");
    }

    /// 公网字面量：补 scheme + 通过校验（字面量 IP 不做 DNS 查询）。
    #[test]
    fn resolve_target_public_literal_ok() {
        let (url, _) = resolve_target_checked(&cf_account("1.1.1.1/v1"), false).unwrap();
        assert_eq!(url, "https://1.1.1.1/v1");
        // 已带 scheme 的去尾斜杠原样保留
        let (url, _) = resolve_target_checked(&cf_account("https://8.8.8.8:8080/"), false).unwrap();
        assert_eq!(url, "https://8.8.8.8:8080");
    }

    /// ★空 key 的兜底 Worker 默认不可调用（Hub 401 掩盖真实错误的根因）。
    /// 只有显式 `cf_binding_allow_anonymous` opt-in 才放行匿名调用。
    #[test]
    fn empty_fallback_key_is_not_callable_without_opt_in() {
        // `CfApiClient::new` 会建 reqwest/rustls 客户端：进程级 crypto provider
        // 必须先装（与 egress/mock_upstream 等测试同口径）。
        crate::install_rustls_provider_for_tests();
        let pool_dir = tempfile::TempDir::new().unwrap();
        let mapper_dir = tempfile::TempDir::new().unwrap();
        let pool = Arc::new(AccountPool::new(Arc::new(crate::storage::FileStore::new(
            pool_dir.path().to_path_buf(),
        ))));
        let mapper = Arc::new(crate::model::ModelMapper::new(Arc::new(
            crate::storage::FileStore::new(mapper_dir.path().to_path_buf()),
        )));
        // 未配置 URL → 不可用
        let mut client = CfApiClient::new(pool.clone(), mapper.clone());
        assert!(!client.fallback_available());
        // 配了 URL 但 key 为空（默认匿名关闭）→ 仍不可用 + 拒绝发请求
        client.with_fallback("http://127.0.0.1:8787".into(), String::new());
        assert!(
            !client.fallback_available(),
            "空 key 不得被视为可用兜底（生产事故根因）"
        );
        assert!(
            client.ensure_worker_credential("").is_err(),
            "空凭证必须拒绝发起 Worker 请求（不产生网络调用）"
        );
        assert!(client.ensure_worker_credential("sk-x").is_ok());

        // 显式匿名 opt-in → 放行
        let mut anonymous = CfApiClient::new(pool, mapper);
        anonymous.with_fallback("http://127.0.0.1:8787".into(), String::new());
        let mut anonymous = anonymous.with_fallback_anonymous(true);
        assert!(anonymous.fallback_available());
        assert!(anonymous.ensure_worker_credential("").is_ok());
        // 无 key 但有账号的部署：兜底可用性由账号池决定（resolve 侧整合判定）
        assert!(!anonymous.has_fallback_key());
        anonymous.with_fallback("http://127.0.0.1:8787".into(), "sk-real".into());
        assert!(anonymous.has_fallback_key());
    }

    /// ★B3：401（凭证失效）与 403（无权限）在分类层就已分开——
    /// 后续生成的 CfError 变体、错误渲染与账号跳号语义互不混淆。
    #[test]
    fn status_classification_separates_401_from_403() {
        assert!(is_auth_error(401));
        assert!(!is_auth_error(403), "403 不再是认证错误");
        assert!(is_forbidden(403));
        assert!(!is_forbidden(401));
        // 其余状态码两边都不命中（走 429/404/ServerError 分支）
        for code in [400u16, 402, 404, 429, 500, 503] {
            assert!(!is_auth_error(code) && !is_forbidden(code), "{code}");
        }
        // Display 区分两种语义（日志/错误文案不互相冒充）
        assert_eq!(
            CfError::Forbidden("worker denied".into()).to_string(),
            "Forbidden: worker denied"
        );
        assert!(CfError::AuthError("401".into())
            .to_string()
            .starts_with("Authentication error"));
    }

    /// P2-1 边角：speech 200 响应**缺 content-type** 时，JSON 错误体不得被
    /// 当音频返回；真正以 audio/* 声明或二进制音频不受影响。
    #[test]
    fn speech_json_error_body_detected_without_content_type() {
        // 缺 content-type（或声明非音频）时的 JSON 错误信封 → 判错误
        assert!(looks_like_json_error_body(
            br#"  {"error":{"message":"model not found"}}"#
        ));
        assert!(looks_like_json_error_body(br#"[{"error":"x"}]"#));
        // 反向对照：合法音频字节（RIFF/WAV 头）与空体不误判
        assert!(!looks_like_json_error_body(b"RIFF\x24\x00\x00\x00WAVEfmt "));
        assert!(!looks_like_json_error_body(b""));
        assert!(!looks_like_json_error_body(b"{not-json"));
        // 带正确音频 MIME 的响应即使以 { 开头也不会走该判据（调用方只在
        // 未声明音频时调用）——这里钉住 helper 本身只做形状判断。
    }
}
