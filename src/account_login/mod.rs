//! 登录态供应商的「网页登录」引擎（服务端无头登录 + 任务表）。
//!
//! 移植自 Agent2API 的 `core/login`：发起登录 → 返回授权地址 → 用户在浏览器里
//! 完成登录 → 网关在后台轮询/收回调拿到凭证 → 自动落成账号池里的一条账号。
//!
//! ── 与 Agent2API 的差异 ──────────────────────────────────────
//! AIGX 的账号必须挂在 `channel_type = account` 的渠道下，因此每个登录任务
//! 都带一个 `channel_id`（没传时按 provider 找同名渠道，找不到就新建一个）。
//! 登录成功后的落库走 `AccountSessionStore::upsert`，凭证统一进
//! `Credential.secret`（登录态型 = `CREDENTIAL_KIND_SESSION`）。
//!
//! ── 任务表 ──────────────────────────────────────────────────
//! `state` 是每次发起的不可预测随机串（uuid v4）。前端拿它查 `/wait`；
//! 取消/超时/完成后保留 10 分钟，取任务时顺手清过期项。

mod accio;
pub(crate) mod antigravity;
pub(crate) mod autoclaw;
mod catpaw;
pub(crate) mod chatglm;
pub(crate) mod chatgpt_subscription;
pub(crate) mod claude_subscription;
mod cline;
pub(crate) mod codearts;
pub(crate) mod codex_subscription;
pub(crate) mod deepseek_web;
pub(crate) mod lobsterai;
pub mod loomy;
pub(crate) mod modelscope;
mod officeace;
pub mod paste;
mod qoder;
mod raccoon;
mod trae;
mod workbuddy;
mod zcode;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::account_session::model::{AccountSession, Credential, CREDENTIAL_KIND_SESSION};
use crate::account_session::registry;
use crate::account_session::AccountSessionStore;
use crate::api::openai::AppState;
use crate::channel::{Channel, ChannelStore, ChannelType};

/// 轮询间隔（多数家的折中值；各家可在 `LoginFlow::poll_interval` 覆盖）。
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(2);
/// 单次登录总超时。
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// 任务完成后保留时长。
const TASK_RETENTION: Duration = Duration::from_secs(10 * 60);

/// 登录成功后的凭证载荷（与具体供应商无关）。
#[derive(Debug, Clone, Default)]
pub struct Credentials {
    pub name: String,
    /// 落库的凭证（登录态型：Cookie / JWT / AK:SK:STS 等）
    pub secret: String,
    /// 账号级上游地址（空 = 用 provider 默认）
    pub base_url: Option<String>,
    pub extra_headers: HashMap<String, String>,
    pub expires_at: Option<i64>,
}

/// 一个进行中的登录流程。
///
/// `double_must_use`：`async_trait` 宏给每个方法的返回值包一层 pinned future
/// （本身已是 must_use），再叠加一层 `#[must_use]` 会被 clippy 判为重复。
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait LoginFlow: Send + Sync {
    /// 轮询一次：`Ok(None)` = 还没完成，继续等；`Ok(Some(_))` = 拿到凭证。
    async fn poll(&self) -> Result<Option<Credentials>, String>;

    /// 网页端手工粘贴回调地址（浏览器到不了网关 loopback 时的兜底）。
    async fn submit_callback(&self, _url: &str) -> Result<Option<Credentials>, String> {
        Err("该供应商的网页登录不支持回调地址回填".to_string())
    }

    fn poll_interval(&self) -> Duration {
        DEFAULT_POLL_INTERVAL
    }

    /// 轮询错误是否应立即终止任务（默认按瞬时错误继续重试）。
    fn fatal(&self, _error: &str) -> bool {
        false
    }

    /// 登录成功后要一并落进账号的额外具名字段（如 CodeArts 的 DPoP 私钥 / PKCE verifier）。
    /// 默认空 —— 只有需要后续自动续期的家才覆盖（对齐 Agent2API 把 OAuth 上下文随凭据落盘）。
    fn extra_fields(&self) -> HashMap<String, String> {
        HashMap::new()
    }

    /// 登录成功后要落进账号的续期令牌（如 CodeArts 的 refresh_token）。默认空。
    fn refresh_token(&self) -> String {
        String::new()
    }
}

/// 发起结果：授权地址 + 后续轮询句柄。
pub struct Started {
    pub state: String,
    pub auth_url: String,
    pub flow: Arc<dyn LoginFlow>,
}

/// 一次登录任务的状态。
#[derive(Clone)]
pub struct LoginTask {
    pub state: String,
    pub auth_url: String,
    pub provider: String,
    pub channel_id: String,
    pub done: bool,
    pub error: Option<String>,
    pub account_id: Option<String>,
    pub canceled: bool,
    finished_at: Option<Instant>,
    /// 本任务的登录流程（回调型流程要在提交回调地址时复用发起时的上下文）。
    flow: Option<Arc<dyn LoginFlow>>,
}

type Handle = Arc<Mutex<LoginTask>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn table() -> &'static Mutex<HashMap<String, Handle>> {
    static TASKS: OnceLock<Mutex<HashMap<String, Handle>>> = OnceLock::new();
    TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sweep(tasks: &mut HashMap<String, Handle>) {
    let now = Instant::now();
    tasks.retain(|_, handle| {
        let task = lock(handle);
        match task.finished_at {
            Some(finished) => now.duration_since(finished) < TASK_RETENTION,
            None => true,
        }
    });
}

fn register(task: Handle) -> Handle {
    let state = lock(&task).state.clone();
    let mut tasks = lock(table());
    sweep(&mut tasks);
    tasks.insert(state, task.clone());
    task
}

/// 取任务快照（含过期清理）。
pub fn snapshot(state: &str) -> Option<LoginTask> {
    if state.trim().is_empty() {
        return None;
    }
    let mut tasks = lock(table());
    sweep(&mut tasks);
    tasks.get(state).map(|handle| lock(handle).clone())
}

fn finish(handle: &Handle, account_id: Option<String>, error: Option<String>) {
    let mut task = lock(handle);
    task.done = true;
    task.account_id = account_id;
    task.error = error;
    task.finished_at = Some(Instant::now());
}

/// 取消一个任务（立即从表里移除，后续 `/wait` 会拿到 404）。
pub fn cancel(state: &str) -> bool {
    let handle = {
        let tasks = lock(table());
        tasks.get(state).cloned()
    };
    let Some(handle) = handle else {
        return false;
    };
    {
        let mut task = lock(&handle);
        if task.done {
            return false;
        }
        task.canceled = true;
        task.done = true;
        task.error = Some("登录已取消".to_string());
        task.finished_at = Some(Instant::now());
    }
    let mut tasks = lock(table());
    tasks.retain(|_, item| !Arc::ptr_eq(item, &handle));
    true
}

/// `/wait` 的三分支响应：pending / done+error / done+account。
pub fn wait_response(task: &LoginTask) -> Value {
    if !task.done {
        return json!({ "pending": true });
    }
    if let Some(error) = &task.error {
        return json!({ "done": true, "error": error });
    }
    json!({
        "done": true,
        "accountId": task.account_id.clone().unwrap_or_default(),
        "session": {
            "accountUid": task.account_id.clone().unwrap_or_default(),
            "provider": task.provider.clone(),
        },
    })
}

/// 发起网页登录：返回 `{state, authUrl, provider}`，后台任务异步等待完成。
pub async fn start(state: &AppState, provider: &str, channel_id: &str) -> Result<Value, String> {
    let provider = registry::normalize_kind(provider);
    if registry::session_meta(&provider).is_none() && !registry::is_subscription(&provider) {
        return Err(format!("「{provider}」不是登录态型供应商，不需要网页登录"));
    }
    let client = reqwest::Client::new();
    // 拆家的地区 / 池变体复用同一套登录引擎（协议完全相同，只是站点或归属不同）。
    // 站点/地区由 provider id 决定（对齐 Agent2API：provider id 是权威，
    // 不读请求里的 edition 之类的回显字段——账号落错家会稳定打错域名）。
    let started = match provider.as_str() {
        "workbuddy" => workbuddy::start(&client, false).await?,
        "workbuddy-intl" => workbuddy::start(&client, true).await?,
        "qoder" => qoder::start(&client, false).await?,
        "qoder-intl" => qoder::start(&client, true).await?,
        "zcode" => zcode::start(&client, false).await?,
        "zcode-intl" => zcode::start(&client, true).await?,
        "cline" | "cline-free" | "cline-pass" => cline::start(&client).await?,
        "catpaw" => catpaw::start(&client).await?,
        "xiaohuanxiong" => raccoon::start(&client).await?,
        "accio" => accio::start(&client, false).await?,
        "accio-cn" => accio::start(&client, true).await?,
        "antigravity" => antigravity::start(&client).await?,
        "trae" => trae::start(&client).await?,
        "codearts" => codearts::start(&client).await?,
        "officeace" => officeace::start(&client).await?,
        // 内置订阅三家：Codex 设备授权 / ChatGPT PKCE 粘贴回调 / Claude 关联本机 CLI。
        "codex-subscription" => codex_subscription::start(&client).await?,
        "chatgpt-subscription" => chatgpt_subscription::start(&client).await?,
        "claude-subscription" => claude_subscription::start(&client).await?,
        "autoclaw" => {
            // AutoClaw OAuth 需要验证码参数和回调基址——由单独的
            // `start_oauth` 入口处理（见下方），这里不接管。
            return Err("AutoClaw OAuth 请走 /api/account-sessions/login/oauth/start".to_string());
        }
        other => {
            return Err(format!(
                "「{other}」的网页登录引擎尚未接入网关：请改用「填写凭证」粘贴登录态"
            ))
        }
    };
    let handle = register(Arc::new(Mutex::new(LoginTask {
        state: started.state.clone(),
        auth_url: started.auth_url.clone(),
        provider: provider.clone(),
        channel_id: channel_id.trim().to_string(),
        done: false,
        error: None,
        account_id: None,
        canceled: false,
        finished_at: None,
        flow: Some(started.flow.clone()),
    })));
    let flow = started.flow.clone();
    let sessions = state.account_sessions.clone();
    let channels = state.channel_store.clone();
    let runner = handle.clone();
    tokio::spawn(async move {
        run_loop(runner, flow, sessions, channels).await;
    });
    Ok(json!({
        "state": started.state,
        "authUrl": started.auth_url,
        "provider": provider,
    }))
}

/// AutoClaw OAuth 专用发起入口（`POST /api/account-sessions/login/oauth/start`）。
///
/// 与 `start()` 的差异：AutoClaw 是回调型 OAuth，需要前端跑完阿里云验证码
/// 后传 `captcha_verify_param`，且回调基址由网关端口决定（`callback_base`）。
/// `vendor` 是 Zai / Google 之一（URL 里不带 task state——与上游 state 参数
/// 名冲突，任务关联靠 provider + vendor 匹配）。
pub async fn start_oauth(
    state: &AppState,
    provider: &str,
    channel_id: &str,
    vendor: &str,
    captcha_verify_param: &str,
    callback_base: &str,
) -> Result<Value, String> {
    let provider = registry::normalize_kind(provider);
    if registry::session_meta(&provider).is_none() {
        return Err(format!("「{provider}」不是登录态型供应商，不需要网页登录"));
    }
    if provider != "autoclaw" {
        return Err("该端点仅支持 AutoClaw OAuth 登录".to_string());
    }
    let Some(v) = autoclaw::Vendor::from_id(vendor) else {
        return Err(format!("未知的 OAuth 变体：{vendor}（可选 zai / google）"));
    };
    let userapi = if provider == "autoclaw" {
        autoclaw::INTL_USERAPI
    } else {
        autoclaw::CN_USERAPI
    };
    let client = reqwest::Client::new();
    let started = autoclaw::start(&client, userapi, v, captcha_verify_param, callback_base).await?;
    let handle = register(Arc::new(Mutex::new(LoginTask {
        state: started.state.clone(),
        auth_url: started.auth_url.clone(),
        provider: provider.clone(),
        channel_id: channel_id.trim().to_string(),
        done: false,
        error: None,
        account_id: None,
        canceled: false,
        finished_at: None,
        flow: Some(started.flow.clone()),
    })));
    let flow = started.flow.clone();
    let sessions = state.account_sessions.clone();
    let channels = state.channel_store.clone();
    let runner = handle.clone();
    tokio::spawn(async move {
        run_loop(runner, flow, sessions, channels).await;
    });
    Ok(json!({
        "state": started.state,
        "authUrl": started.auth_url,
        "provider": provider,
        "vendor": v.id(),
    }))
}

/// 按 provider + vendor 查找进行中的 OAuth 任务（浏览器回调路由用）。
///
/// 回调 URL 不带 task state（与上游 state 参数名冲突），靠 provider + vendor
/// 匹配最近发起的 pending 任务。找到后返回任务快照（含 flow）。
pub fn find_pending_by_vendor(provider: &str, vendor: &str) -> Option<LoginTask> {
    let provider = registry::normalize_kind(provider);
    let mut tasks = lock(table());
    sweep(&mut tasks);
    tasks.values().find_map(|handle| {
        let task = lock(handle);
        if task.done || task.provider != provider {
            return None;
        }
        // vendor 匹配：从 flow 里无法直接读 vendor（trait 对象），
        // 但 autoclaw 的 navigate_uri 里带了 vendor id（`/auth/callback-{vendor}`），
        // auth_url 里也带。这里用 auth_url 包含 vendor id 做匹配。
        if task.auth_url.contains(vendor) {
            Some(task.clone())
        } else {
            None
        }
    })
}

/// 浏览器回调完成：换凭证 → 落账号 → 标记任务完成。
///
/// 供 `GET /auth/callback-{vendor}` 路由调用。回调 URL 带 code/state，
/// 这里复用任务的 flow 上下文（navigate_uri / device_id / userapi）换凭证。
pub async fn complete_browser_callback(
    state: &AppState,
    task: &LoginTask,
    url: &str,
) -> Result<String, String> {
    let flow = task
        .flow
        .clone()
        .ok_or_else(|| "登录任务的流程上下文已丢失，请重新发起".to_string())?;
    let creds = flow
        .submit_callback(url)
        .await?
        .ok_or_else(|| "回调未产生凭证".to_string())?;
    let account_id = persist_account(
        &state.account_sessions,
        &state.channel_store,
        &task.provider,
        &task.channel_id,
        creds,
        flow.extra_fields(),
        flow.refresh_token(),
    )?;
    // 标记任务完成（从表里移除，保留 10 分钟过期清理）
    let state_str = task.state.clone();
    if let Some(handle) = {
        let tasks = lock(table());
        tasks.get(&state_str).cloned()
    } {
        finish(&handle, Some(account_id.clone()), None);
    }
    Ok(account_id)
}

async fn run_loop(
    handle: Handle,
    flow: Arc<dyn LoginFlow>,
    sessions: AccountSessionStore,
    channels: Arc<ChannelStore>,
) {
    let deadline = Instant::now() + LOGIN_TIMEOUT;
    let interval = flow.poll_interval();
    let mut last_error = String::new();
    loop {
        {
            let task = lock(&handle);
            if task.canceled || task.done {
                return;
            }
        }
        if Instant::now() >= deadline {
            let message = if last_error.is_empty() {
                "网页登录超时，请重新发起".to_string()
            } else {
                format!("网页登录超时（最后一次错误：{last_error}）")
            };
            finish(&handle, None, Some(message));
            return;
        }
        tokio::time::sleep(interval).await;
        {
            let task = lock(&handle);
            if task.canceled || task.done {
                return;
            }
        }
        match flow.poll().await {
            Ok(Some(creds)) => {
                let task = lock(&handle);
                if task.canceled || task.done {
                    return;
                }
                let provider = task.provider.clone();
                let channel_id = task.channel_id.clone();
                drop(task);
                match persist_account(
                    &sessions,
                    &channels,
                    &provider,
                    &channel_id,
                    creds,
                    flow.extra_fields(),
                    flow.refresh_token(),
                ) {
                    Ok(account_id) => finish(&handle, Some(account_id), None),
                    Err(error) => finish(&handle, None, Some(error)),
                }
                return;
            }
            Ok(None) => continue,
            Err(error) => {
                if flow.fatal(&error) {
                    finish(&handle, None, Some(error));
                    return;
                }
                last_error = error;
            }
        }
    }
}

/// 手工提交回调地址：交给对应流程完成换证，成功后落账号。
pub async fn submit_callback(
    state: &AppState,
    task_state: &str,
    url: &str,
) -> Result<String, String> {
    let task = snapshot(task_state).ok_or_else(|| "登录任务不存在或已过期".to_string())?;
    if task.done {
        return task
            .account_id
            .clone()
            .ok_or_else(|| "该登录任务已结束".to_string());
    }
    let provider = task.provider.clone();
    let flow = task
        .flow
        .clone()
        .ok_or_else(|| "登录任务的流程上下文已丢失，请重新发起".to_string())?;
    let creds = flow
        .submit_callback(url)
        .await?
        .ok_or_else(|| "回调未产生凭证".to_string())?;
    let account_id = persist_account(
        &state.account_sessions,
        &state.channel_store,
        &provider,
        &task.channel_id,
        creds,
        flow.extra_fields(),
        flow.refresh_token(),
    )?;
    if let Some(handle) = {
        let tasks = lock(table());
        tasks.get(task_state).cloned()
    } {
        finish(&handle, Some(account_id.clone()), None);
    }
    Ok(account_id)
}

/// 短信登录成功后落账号（供管理面 `sms/verify` 调用）。
///
/// 短信流程没有「流程上下文」，故不带续期用的额外字段（sms 支持的几家里
/// 目前也没有需要随凭据落盘 OAuth 上下文的）。
pub fn save_credentials(
    state: &AppState,
    provider: &str,
    channel_id: &str,
    creds: Credentials,
) -> Result<String, String> {
    persist_account(
        &state.account_sessions,
        &state.channel_store,
        provider,
        channel_id,
        creds,
        HashMap::new(),
        String::new(),
    )
}

/// 落账号并附带续期令牌（chatglm 等需要自动续期的家用）。
///
/// `refresh_secret` 是 `Option<String>`：`Some` 才写 `refresh_secret`；
/// `None` 与 [`save_credentials`] 等价（不写续期令牌）。续期令牌随凭据
/// 落盘（加密），由 `account_session::refresh` 在临期时换证。
///
/// 粘贴式登录的续期令牌从凭证里读出后放 `extra_headers["refresh_token"]`，
/// 调用方取出再交给这里 —— 「解析」与「落盘」共用一份口径，不会分叉。
pub fn save_credentials_with_refresh(
    state: &AppState,
    provider: &str,
    channel_id: &str,
    creds: Credentials,
    refresh_secret: Option<String>,
) -> Result<String, String> {
    persist_account(
        &state.account_sessions,
        &state.channel_store,
        provider,
        channel_id,
        creds,
        HashMap::new(),
        refresh_secret.unwrap_or_default(),
    )
}

/// 登录凭证 → 账号池记录（自动建渠道、补齐默认名称）。
///
/// `extra_fields` / `refresh_token` 由流程提供（见 `LoginFlow::extra_fields` /
/// `refresh_token`）：续期要用的 OAuth 上下文（CodeArts 的 DPoP 私钥 + PKCE
/// verifier）与 refresh token 必须随凭据一起落盘，否则过期后无法自动续期。
fn persist_account(
    sessions: &AccountSessionStore,
    channels: &ChannelStore,
    provider: &str,
    channel_id: &str,
    creds: Credentials,
    extra_fields: HashMap<String, String>,
    refresh_token: String,
) -> Result<String, String> {
    let channel = ensure_channel(channels, channel_id, provider)?;
    let mut session = AccountSession::new(channel.id.clone(), creds.name.clone());
    session.provider = provider.to_string();
    session.base_url = creds.base_url.unwrap_or_default();
    session.credential = Credential {
        kind: CREDENTIAL_KIND_SESSION.to_string(),
        secret: creds.secret,
        fields: extra_fields,
    };
    session.extra_headers = creds.extra_headers;
    session.expires_at = creds.expires_at;
    session.refresh_secret = refresh_token;
    // 登录锚点（#35 C2）：落盘即「这一次登录成功」的时刻，到期提醒按它算。
    // 上游不给过期时间也不给 refresh token 的家（loomy）没有别的地方能知道
    // 「这把钥匙是哪天领的」，而 `expires_at` 只有上游给了真值才写 ——
    // 估算值绝不进 `expires_at`（那是调度判据，假值会让账号集体假红）。
    session.logged_in_at = Some(chrono::Utc::now().timestamp());
    if session.name.trim().is_empty() {
        let count = sessions.for_channel(&channel.id).len();
        session.name = format!("{}#{}", label_of(provider), count + 1);
    }
    let saved = sessions
        .upsert(session)
        .map_err(|error| format!("保存账号失败：{error}"))?;
    // 登录型建号同样要补一次目录发现（与直连建号共用 spawn_catalog_probe，
    // 唯一实现）：新账号的模型白名单为空，不补的话模型管理里一行都看不到。
    crate::account_session::catalog::spawn_catalog_probe(sessions.clone(), saved.id.clone());
    Ok(saved.id)
}

fn ensure_channel(
    channels: &ChannelStore,
    channel_id: &str,
    provider: &str,
) -> Result<Channel, String> {
    if !channel_id.trim().is_empty() {
        let channel = channels
            .get(channel_id.trim())
            .ok_or_else(|| "渠道不存在".to_string())?;
        if channel.channel_type != ChannelType::Account {
            return Err("目标渠道不是账号型渠道".to_string());
        }
        return Ok(channel);
    }
    let label = label_of(provider);
    if let Some(found) = channels.list().into_iter().find(|channel| {
        channel.channel_type == ChannelType::Account && channel.name.starts_with(&label)
    }) {
        return Ok(found);
    }
    let channel = Channel {
        id: String::new(),
        name: format!("{label} 账号池"),
        channel_type: ChannelType::Account,
        base_url: String::new(),
        backup_base_urls: Vec::new(),
        api_key: String::new(),
        api_keys: Vec::new(),
        priority: 0,
        weight: 1,
        status: "enabled".to_string(),
        models: Vec::new(),
        model_mapping: HashMap::new(),
        cost_pricing: HashMap::new(),
        account_id: String::new(),
        plugin_provider: String::new(),
        last_error: None,
        last_used_at: None,
        discovered_models: Vec::new(),
        response_time: None,
        test_time: None,
        balance: None,
        credit: None,
        quirks: Default::default(),
        balance_scheme: String::new(),
        balance_unit: String::new(),
        balance_query_interval_secs: None,
        balance_last_query_at: None,
        balance_last_error: None,
        created_at: 0,
        updated_at: 0,
    };
    channels
        .add(channel)
        .map_err(|error| format!("创建账号型渠道失败：{error}"))
}

fn label_of(provider: &str) -> String {
    // 订阅型没有 `SessionMeta`，但 `display_label` 经 `find` 仍能给出正确展示名
    // （登录落库时渠道名 / 账号名前缀都用它，绝不能退化成裸 kind）。
    registry::display_label(provider)
}
