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
/// `api_token` = 调用该 Worker 时使用的 API Key（cf-ai-gw 管理面板中创建；
/// 空则匿名调用，需 cf-ai-gw 未启用代理鉴权）。多账号负载均衡与故障切换
/// 仍在 AIGX 层面按账号池实现。
pub struct CfApiClient {
    http: Client,
    account_pool: Arc<AccountPool>,
    model_mapper: Arc<ModelMapper>,
    /// 兜底 cf-ai-gw Worker 地址（无账号时使用，取自配置 `cf_binding_url`）
    fallback_url: String,
    /// 兜底调用凭证（空则匿名）
    fallback_key: String,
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
        }
    }

    /// 配置兜底 cf-ai-gw Worker 地址与凭证（启动时由 `AppState` 调用）。
    pub fn with_fallback(&mut self, url: String, key: String) {
        self.fallback_url = url.trim().trim_end_matches('/').to_string();
        self.fallback_key = key;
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
                        CfError::AuthError(_) => {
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
            Err(CfError::ServerError(format!(
                "cf-ai-gw status {status}: {body_text}"
            )))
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
            return Err(CfError::ServerError(format!("list models status {status}")));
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
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError(format!(
                "cf-ai-gw status {status}: {body_text}"
            )))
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
                        CfError::AuthError(_) => {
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

        // 构造 multipart 表单：字段 file（音频字节，泛型文件名）+ model
        let mut form = reqwest::multipart::Form::new();
        form = form.part(
            "file",
            reqwest::multipart::Part::bytes(data)
                .file_name("audio.bin")
                .mime_str("application/octet-stream")
                .map_err(|e| CfError::ServerError(format!("mime error: {e}")))?,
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
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound(format!(
                "Model {cf_model} not found"
            )))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError(format!(
                "cf-ai-gw status {status}: {body_text}"
            )))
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
                        CfError::AuthError(_) => {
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
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("audio/wav")
                .to_string();
            let bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(e) => {
                    return Err(CfError::NetworkError(format!(
                        "Failed to read audio bytes: {e}"
                    )));
                }
            };
            Ok(CfAudio {
                content_type,
                bytes: bytes.to_vec(),
            })
        } else if is_auth_error(status.as_u16()) {
            Err(CfError::AuthError(format!("Auth failed: {status}")))
        } else if status.as_u16() == 429 {
            Err(CfError::RateLimited { retry_after: None })
        } else if status.as_u16() == 404 {
            Err(CfError::ModelNotFound("Model not found".to_string()))
        } else {
            let body_text = resp.text().await.unwrap_or_default();
            Err(CfError::ServerError(format!(
                "cf-ai-gw status {status}: {body_text}"
            )))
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
                    CfError::AuthError(_) | CfError::RateLimited { .. } => {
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
            Err(CfError::ServerError(format!(
                "cf-ai-gw status {status}: {body_text}"
            )))
        }
    }
}

/// 文本转语音（TTS）结果：原始音频字节 + 音频 MIME 类型。
pub struct CfAudio {
    pub content_type: String,
    pub bytes: Vec<u8>,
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
    RateLimited { retry_after: Option<u64> },
    ServerError(String),
    ModelNotFound(String),
    QuotaExceeded,
    AllAccountsFailed(String),
    NetworkError(String),
}

impl std::fmt::Display for CfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CfError::AuthError(msg) => write!(f, "Authentication error: {msg}"),
            CfError::RateLimited { retry_after } => {
                if let Some(secs) = retry_after {
                    write!(f, "Rate limited, retry after {secs}s")
                } else {
                    write!(f, "Rate limited")
                }
            }
            CfError::ServerError(msg) => write!(f, "Server error: {msg}"),
            CfError::ModelNotFound(name) => write!(f, "Model not found: {name}"),
            CfError::QuotaExceeded => write!(f, "Quota exceeded"),
            CfError::AllAccountsFailed(msg) => write!(f, "All accounts failed: {msg}"),
            CfError::NetworkError(msg) => write!(f, "Network error: {msg}"),
        }
    }
}

impl std::error::Error for CfError {}

/// 判断是否为认证错误
fn is_auth_error(status: u16) -> bool {
    matches!(status, 401 | 403)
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
}
