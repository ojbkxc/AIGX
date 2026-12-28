use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use parking_lot::RwLock;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::storage::FileStore;

/// 管理会话
#[derive(Debug, Clone)]
pub struct Session {
    pub token: String,
    pub session_id: String,
    #[allow(dead_code)]
    pub email: String,
    #[allow(dead_code)]
    pub created_at: i64,
    pub expires_at: i64,
}

/// API 密钥
///
/// 参照 new-api token.go 的 Token 模型：name/group/allowed_models/expires_at/quota_limit/
/// used_quota/ip_limit/status。所有新字段用 `#[serde(default)]` 确保旧数据可加载。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ApiKey {
    pub id: String,
    pub key: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub is_active: bool,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    /// 所属用户 ID（None=管理员级令牌）
    #[serde(default)]
    pub user_id: Option<String>,
    /// 分组（计费倍率依据，default "default"）
    #[serde(default = "default_group")]
    pub group: String,
    /// 模型白名单（None=不限）
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    /// Provider 白名单（None=不限；07 D 章 allowedProviders 对齐项）。
    ///
    /// 匹配单元与数据面一致：渠道型渠道 = `channel_type.as_str()`
    /// （openai_compatible/anthropic/gemini/zai/cloudflare），账号型 = 账号的
    /// `provider` kind。空列表与 `None` 同义（不限，见 normalize_model_list）。
    #[serde(default)]
    pub allowed_providers: Option<Vec<String>>,
    /// 账号白名单（None=不限；对齐 A2A v3.7.4 `allowedAccounts`）。
    /// 精确匹配（与 A2A `normalize_exact` 同口径），不转小写。
    #[serde(default)]
    pub allowed_accounts: Option<Vec<String>>,
    /// 路由组白名单（None=不限；对齐 A2A v3.7.4 `allowedRoutingGroups`）。
    /// 精确匹配。
    #[serde(default)]
    pub allowed_routing_groups: Option<Vec<String>>,
    /// 过期时间（unix timestamp，None=永不过期）
    #[serde(default)]
    pub expires_at: Option<i64>,
    /// 额度上限（None=不限）
    #[serde(default)]
    pub quota_limit: Option<i64>,
    /// 已用额度
    #[serde(default)]
    pub used_quota: i64,
    /// 逐笔未结算预留（P0-2：替代裸 reserved_quota，支持并发请求各自精确回收）
    #[serde(default)]
    pub reservations: Vec<crate::user::ReservationEntry>,
    /// 预留 token 分配器（单调递增；0 保留表示「空预留」）
    #[serde(default)]
    pub next_reservation_token: u64,
    /// 结算击穿限额的累计溢出额（P0-3；仅记账展示）
    #[serde(default)]
    pub overdraft_quota: i64,
    /// 版本号（P1-4：异步落盘防乱序，每次修改自增）
    #[serde(default)]
    pub version: u64,
    /// IP 白名单（None=不限）
    #[serde(default)]
    pub ip_limit: Option<Vec<String>>,
    /// 每把 Key 的最大并发请求数（None/0 = 不限）。超限数据面返回 429
    /// `key_concurrency_limit_exceeded`（与用量限额 `key_usage_limit_exceeded`
    /// 区分）。`#[serde(default)]` 保证旧数据可加载。
    #[serde(default)]
    pub max_concurrent: Option<u32>,
    /// 状态：active / disabled（与 is_active 并存，向后兼容）
    #[serde(default = "default_active_status")]
    pub status: String,
    /// 各维度名单模式（对齐 A2A v3.7.4 `ListMode`）：`allow`=白名单 / `deny`=黑名单。
    /// 缺省/空 = `allow`（与 A2A `normalizeListMode` 同口径）。
    #[serde(default)]
    pub provider_list_mode: String,
    #[serde(default)]
    pub account_list_mode: String,
    #[serde(default)]
    pub routing_group_list_mode: String,
    #[serde(default)]
    pub model_list_mode: String,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_true() -> bool {
    true
}

fn default_group() -> String {
    "default".to_string()
}

fn default_active_status() -> String {
    "active".to_string()
}

impl ApiKey {
    /// 是否启用（兼容 is_active 与 status 双字段）
    pub fn is_enabled(&self) -> bool {
        self.is_active && self.status == "active"
    }

    /// 是否过期
    pub fn is_expired(&self) -> bool {
        match self.expires_at {
            Some(exp) => chrono::Utc::now().timestamp() >= exp,
            None => false,
        }
    }

    /// 是否允许使用指定模型。
    ///
    /// `None` 与 `Some(vec![])` 均表示不限（空列表在 allow/deny 下都放行，
    /// 与 resolve.rs `KeyScopeFilter` 的 account/routing_group 口径一致）；
    /// `model_list_mode == "deny"`（忽略大小写与首尾空白）时名单内拒绝、
    /// 名单外放行，其余模式按白名单处理（名单匹配大小写不敏感）。
    pub fn allows_model(&self, model: &str) -> bool {
        let Some(list) = self.allowed_models.as_deref() else {
            return true;
        };
        if list.is_empty() {
            return true;
        }
        let hit = list.iter().any(|m| m.eq_ignore_ascii_case(model));
        if normalize_list_mode(&self.model_list_mode) == "deny" {
            !hit
        } else {
            hit
        }
    }

    /// 是否允许使用指定 provider 域的渠道/账号。
    ///
    /// `None` 与 `Some(vec![])` 均表示不限（与 allows_model 同语义：空=全部放行）；
    /// `provider_list_mode == "deny"` 时名单内拒绝、名单外放行，否则按白名单。
    pub fn allows_provider(&self, provider: &str) -> bool {
        let Some(list) = self.allowed_providers.as_deref() else {
            return true;
        };
        if list.is_empty() {
            return true;
        }
        let hit = list.iter().any(|p| p == provider);
        if normalize_list_mode(&self.provider_list_mode) == "deny" {
            !hit
        } else {
            hit
        }
    }

    /// 是否配置了非空 provider 名单（不区分 allow/deny；供「受限 Key」判断用）。
    pub fn has_provider_filter(&self) -> bool {
        self.allowed_providers
            .as_deref()
            .is_some_and(|list| !list.is_empty())
    }

    /// 数据面**白名单视图**：仅 allow 模式返回非空名单（空名单归一为 `None`）。
    ///
    /// deny（黑名单）模式无法用允许列表表达，这里返回 `None` 让允许列表层不做
    /// 限制，避免把黑名单误当白名单；黑名单拒绝语义由 [`Self::allows_provider`]
    /// 与数据面 `KeyScopeFilter`（`allowed_providers` / `provider_list_mode`）执行。
    pub fn provider_filter(&self) -> Option<Vec<String>> {
        if normalize_list_mode(&self.provider_list_mode) == "deny" {
            return None;
        }
        normalize_model_list(self.allowed_providers.clone())
    }

    /// 是否允许来自指定 IP。
    ///
    /// `None` 与 `Some(vec![])` 均表示不限（与 allows_model/allows_provider
    /// 同语义：空=全部放行）。历史数据里存在 `"ip_limit":[]`（创建路径未归一
    /// 化时写入），若把空列表当白名单则 any() 恒 false → 拒绝所有 IP，
    /// 表现为经反代的请求全部 403 而本机直连正常。
    pub fn allows_ip(&self, ip: &str) -> bool {
        match &self.ip_limit {
            None => true,
            Some(list) => list.is_empty() || list.iter().any(|allowed| allowed == ip),
        }
    }

    /// 是否超出额度上限（含已预留）
    pub fn is_quota_exhausted(&self) -> bool {
        match self.quota_limit {
            Some(limit) => {
                crate::user::quota_headroom(limit, self.used_quota, self.reserved_total()) == 0
            }
            None => false,
        }
    }

    /// 当前全部未结算预留之和（P0-2：逐笔预留的聚合视图）。
    pub fn reserved_total(&self) -> i64 {
        crate::user::reservation_total(&self.reservations)
    }

    /// 自增版本号（P1-4：每次修改调用，异步落盘据此丢弃旧快照）。
    pub fn bump_version(&mut self) {
        self.version = self.version.wrapping_add(1);
    }
}

/// API Key 鉴权失败原因（B22：结构化错误）。
///
/// 调用方按变体映射 HTTP 状态码，取代原先对错误消息文本的
/// `contains(...)` 匹配（消息措辞变化会静默改变 API 行为）。
#[derive(Debug, Clone, thiserror::Error)]
pub enum ApiKeyError {
    #[error("Invalid API key")]
    Invalid,
    #[error("API key is disabled")]
    Disabled,
    #[error("API key has expired")]
    Expired,
    #[error("Model '{0}' is not allowed for this API key")]
    ModelNotAllowed(String),
    #[error("API key quota exhausted")]
    QuotaExhausted,
    #[error("User quota exhausted, please top up")]
    UserQuotaExhausted,
    #[error("IP '{0}' is not allowed for this API key")]
    IpNotAllowed(String),
}

/// API 密钥存储
pub struct ApiKeyStore {
    store: Arc<FileStore>,
    /// enc1: 信封加密的数据目录（`account.key` 密钥文件所在目录，与 FileStore
    /// 同目录；main 启动时在 `set_data_dir` 之后传入）。
    data_dir: PathBuf,
    /// 密钥表：值为 `Arc<ApiKey>`，鉴权路径只做引用计数克隆（O(1)），
    /// 不再每请求深拷贝整份 `ApiKey`（含 reservations / 白名单等 Vec）。
    keys: Arc<RwLock<HashMap<String, Arc<ApiKey>>>>,
    key_hash_map: Arc<RwLock<HashMap<String, String>>>, // hash -> id
    /// 用户存储（余额预检用；None 时跳过用户级检查）
    user_store: Option<std::sync::Arc<crate::user::UserStore>>,
}

#[derive(Debug, thiserror::Error)]
#[error("API key snapshot is obsolete")]
struct ObsoleteApiKeySnapshot;

impl ApiKeyStore {
    pub fn new(store: Arc<FileStore>, data_dir: PathBuf) -> Self {
        Self {
            store,
            data_dir,
            keys: Arc::new(RwLock::new(HashMap::new())),
            key_hash_map: Arc::new(RwLock::new(HashMap::new())),
            user_store: None,
        }
    }

    /// 落盘形态：`key` 字段用 enc1: AES-GCM 信封加密（复用
    /// `crypto::secret` 的密钥文件与信封格式）。
    ///
    /// 内存中始终保留明文（鉴权哈希比对、管理端展示、update 重算哈希都
    /// 依赖它），磁盘上绝不落明文。已是 `enc1:` 信封的原样返回（幂等）；
    /// 加密失败时退化为旧 `enc:` 可逆混淆（`seal_or_keep` 语义），绝不
    /// 把明文写回存储。
    fn for_storage(&self, api_key: &ApiKey) -> ApiKey {
        Self::seal_for_storage(api_key.clone(), &self.data_dir)
    }

    fn seal_for_storage(mut api_key: ApiKey, data_dir: &Path) -> ApiKey {
        if !api_key.key.is_empty() && !api_key.key.starts_with("enc1:") {
            api_key.key = crate::crypto::secret::seal_or_keep(&api_key.key, data_dir);
        }
        api_key
    }

    /// 注入用户存储（启动时由 main 调用，供余额预检）。
    pub fn with_user_store(&mut self, user_store: std::sync::Arc<crate::user::UserStore>) {
        self.user_store = Some(user_store);
    }

    /// 从存储加载密钥
    pub fn load(&self) -> Result<(), anyhow::Error> {
        let keys = self.store.list("apikey_")?;
        // 锁外读取所有密钥（同步 IO 不持写锁，避免写守卫内做磁盘 IO——
        // 历史死锁同类结构）；持写锁仅做内存 map 插入（快路径）。
        let mut loaded: Vec<(String, ApiKey, String)> = Vec::with_capacity(keys.len());
        for key in &keys {
            if let Some(mut api_key) = self.store.get::<ApiKey>(key)? {
                let id = key.strip_prefix("apikey_").unwrap_or(key).to_string();
                // 磁盘值可能是 `enc1:` 信封（新写入）、旧 `enc:` 混淆或明文
                // （存量）。统一解密出明文再算哈希——与 validate()/
                // generate_with_options() 保持同一口径（对去掉 "sk-" 前缀的
                // 明文计算哈希，否则重启加载后鉴权全部失配）。
                let disk_value = api_key.key.clone();
                let plaintext = crate::crypto::secret::open_secret(&disk_value, &self.data_dir);
                if disk_value.starts_with("enc1:") && plaintext.is_empty() {
                    tracing::warn!("API key {id} 信封解密失败（密钥文件与库是否同源？），已跳过");
                    continue;
                }
                // 向后兼容迁移：磁盘是明文/旧形态 → 立即回写 enc1: 信封
                // （内存保持明文；迁移失败仅告警，下次 load 再试）
                // 注意：needs_migration 必须在 move 之前判定（plaintext 会被
                // `api_key.key = plaintext` 移走，之后不可再借用）
                let needs_migration = !disk_value.starts_with("enc1:") && !plaintext.is_empty();
                api_key.key = plaintext;
                if needs_migration {
                    if let Err(e) = self.store.put(key, &self.for_storage(&api_key)) {
                        tracing::warn!("API key {id} 加密迁移回写失败：{e}");
                    }
                }
                let hash = hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key));
                loaded.push((id, api_key, hash));
            }
        }
        let mut map = self.keys.write();
        let mut hash_map = self.key_hash_map.write();
        for (id, api_key, hash) in loaded {
            hash_map.insert(hash, id.clone());
            map.insert(id, Arc::new(api_key));
        }

        tracing::info!("Loaded {} API keys", map.len());
        Ok(())
    }

    /// 验证 API Key（返回共享引用，调用方 `Arc::clone` 即可，避免深拷贝）。
    pub fn validate(&self, key: &str) -> Option<Arc<ApiKey>> {
        let actual_key = if let Some(stripped) = key.strip_prefix("sk-") {
            stripped
        } else {
            key
        };

        let hash = hash_api_key(actual_key);
        let id = self.key_hash_map.read().get(&hash).cloned()?;
        let keys = self.keys.read();
        keys.get(&id).filter(|k| k.is_active).map(Arc::clone)
    }

    /// 生成新密钥（简化版，默认分组、无限制）
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn generate(&self, name: &str) -> Result<ApiKey, anyhow::Error> {
        self.generate_with_options(CreateApiKeyOptions {
            name: name.to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        })
    }

    /// 生成新密钥（带完整选项）
    pub fn generate_with_options(
        &self,
        opts: CreateApiKeyOptions,
    ) -> Result<ApiKey, anyhow::Error> {
        let id = uuid::Uuid::new_v4().to_string();
        // 自定义密钥值（cf-ai-gw 同款语义）：非空用用户值（查重防撞），空则随机
        let key = match opts.custom_key.as_deref() {
            Some(k) if !k.trim().is_empty() => {
                let k = k.trim();
                // `enc1:` 是加密信封前缀：自定义值以它开头会在重启 load 时被
                // 当作信封解密（失败即跳过丢失）——直接拒绝，避免语义冲突。
                if k.starts_with("enc1:") {
                    return Err(anyhow::anyhow!(
                        "自定义密钥值不能以 enc1: 开头（与加密信封前缀冲突）"
                    ));
                }
                // 查重：与现有密钥撞值会导致 validate 命中错误对象
                let hash = hash_api_key(k.strip_prefix("sk-").unwrap_or(k));
                if self.key_hash_map.read().contains_key(&hash) {
                    return Err(anyhow::anyhow!("密钥值已存在，请换一个"));
                }
                k.to_string()
            }
            _ => format!("sk-{}", uuid::Uuid::new_v4().to_string().replace('-', "")),
        };
        let now = chrono::Utc::now().timestamp();

        let api_key = ApiKey {
            id: id.clone(),
            key,
            name: opts.name,
            is_active: true,
            created_at: now,
            last_used_at: None,
            user_id: opts.user_id,
            group: opts.group,
            allowed_models: normalize_model_list(opts.allowed_models),
            allowed_providers: normalize_model_list(opts.allowed_providers),
            allowed_accounts: normalize_model_list(opts.allowed_accounts),
            allowed_routing_groups: normalize_model_list(opts.allowed_routing_groups),
            expires_at: opts.expires_at,
            quota_limit: opts.quota_limit,
            used_quota: 0,
            reservations: Vec::new(),
            next_reservation_token: 0,
            overdraft_quota: 0,
            version: 0,
            ip_limit: normalize_model_list(opts.ip_limit),
            max_concurrent: opts.max_concurrent.filter(|v| *v > 0),
            status: "active".to_string(),
            provider_list_mode: normalize_list_mode(&opts.provider_list_mode),
            account_list_mode: normalize_list_mode(&opts.account_list_mode),
            routing_group_list_mode: normalize_list_mode(&opts.routing_group_list_mode),
            model_list_mode: normalize_list_mode(&opts.model_list_mode),
            updated_at: now,
        };

        let hash = hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key));

        // P0：落盘前加密 key 字段（内存保持明文供鉴权哈希比对）
        self.store
            .put(&format!("apikey_{id}"), &self.for_storage(&api_key))?;
        self.keys
            .write()
            .insert(id.clone(), Arc::new(api_key.clone()));
        self.key_hash_map.write().insert(hash, id);

        Ok(api_key)
    }

    /// 更新密钥（读取-修改-写入）
    pub fn update(
        &self,
        id: &str,
        mutator: impl FnOnce(&mut ApiKey),
    ) -> Result<ApiKey, anyhow::Error> {
        let mut api_key = self
            .keys
            .read()
            .get(id)
            .map(|key| (**key).clone())
            .ok_or_else(|| anyhow::anyhow!("api key not found"))?;
        let old_hash = hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key));
        mutator(&mut api_key);
        api_key.allowed_models = normalize_model_list(api_key.allowed_models.take());
        api_key.allowed_providers = normalize_model_list(api_key.allowed_providers.take());
        api_key.allowed_accounts = normalize_model_list(api_key.allowed_accounts.take());
        api_key.allowed_routing_groups =
            normalize_model_list(api_key.allowed_routing_groups.take());
        api_key.provider_list_mode = normalize_list_mode(&api_key.provider_list_mode);
        api_key.account_list_mode = normalize_list_mode(&api_key.account_list_mode);
        api_key.routing_group_list_mode = normalize_list_mode(&api_key.routing_group_list_mode);
        api_key.model_list_mode = normalize_list_mode(&api_key.model_list_mode);
        // ip_limit 同口径归一化：`Some(vec![])` 会被 allows_ip 判为「拒绝所有 IP」
        // （空迭代器 any() 恒 false），必须与 None 统一为「不限」。
        api_key.ip_limit = normalize_model_list(api_key.ip_limit.take());
        api_key.updated_at = chrono::Utc::now().timestamp();
        api_key.is_active = api_key.status == "active";
        api_key.bump_version();
        let new_hash = hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key));

        // P0：落盘前加密 key 字段（内存保持明文供鉴权哈希比对）
        self.store
            .put(&format!("apikey_{id}"), &self.for_storage(&api_key))?;
        self.keys
            .write()
            .insert(id.to_string(), Arc::new(api_key.clone()));
        let mut hm = self.key_hash_map.write();
        if old_hash != new_hash {
            hm.remove(&old_hash);
        }
        hm.insert(new_hash, id.to_string());
        Ok(api_key)
    }

    /// 克隆一把 Key（对齐 A2A v3.7.4 `api_keys::clone_entry`）：继承全部配置
    /// （分组、四维名单与名单模式、过期、额度、IP、最大并发、用量限额），
    /// 生成新 id 与新随机密钥值；**不继承**已用额度、预留与用量台账（新 Key
    /// 从零起算）。克隆出的新 Key 默认启用。
    pub fn clone_key(&self, id: &str) -> Result<ApiKey, anyhow::Error> {
        let source = self
            .keys
            .read()
            .get(id)
            .map(|key| (**key).clone())
            .ok_or_else(|| anyhow::anyhow!("api key not found"))?;
        let new_id = uuid::Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp();
        let api_key = ApiKey {
            id: new_id.clone(),
            key: format!("sk-{}", uuid::Uuid::new_v4().to_string().replace('-', "")),
            name: format!("{}（副本）", source.name),
            is_active: true,
            created_at: now,
            last_used_at: None,
            user_id: source.user_id.clone(),
            group: source.group.clone(),
            allowed_models: source.allowed_models.clone(),
            allowed_providers: source.allowed_providers.clone(),
            allowed_accounts: source.allowed_accounts.clone(),
            allowed_routing_groups: source.allowed_routing_groups.clone(),
            expires_at: source.expires_at,
            quota_limit: source.quota_limit,
            used_quota: 0,
            reservations: Vec::new(),
            next_reservation_token: 0,
            overdraft_quota: 0,
            version: 0,
            ip_limit: source.ip_limit.clone(),
            max_concurrent: source.max_concurrent,
            status: "active".to_string(),
            provider_list_mode: source.provider_list_mode.clone(),
            account_list_mode: source.account_list_mode.clone(),
            routing_group_list_mode: source.routing_group_list_mode.clone(),
            model_list_mode: source.model_list_mode.clone(),
            updated_at: now,
        };
        let hash = hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key));
        self.store
            .put(&format!("apikey_{new_id}"), &self.for_storage(&api_key))?;
        self.keys
            .write()
            .insert(new_id.clone(), Arc::new(api_key.clone()));
        self.key_hash_map.write().insert(hash, new_id.clone());
        // 用量限额是旁路 KV：克隆必须带过来（否则新 Key 的限额配置丢失，
        // 与「继承全部配置」的口径不符）。失败仅告警，不回滚（Key 本身已建成）。
        if let Some(limit) = crate::key_usage::load_limit(&source.id) {
            if let Err(message) = crate::key_usage::save_limit(&new_id, Some(&limit)) {
                tracing::warn!("克隆 API Key「{}」用量限额失败：{message}", source.name);
            }
        }
        tracing::info!(
            "[Keys] 克隆 API Key「{}」→ 新 Key「{}」",
            source.name,
            new_id
        );
        Ok(api_key)
    }

    /// 列出某用户的所有密钥
    pub fn list_by_user(&self, user_id: &str) -> Vec<ApiKey> {
        self.keys
            .read()
            .values()
            .filter(|k| k.user_id.as_deref() == Some(user_id))
            .map(|k| (**k).clone())
            .collect()
    }

    /// 绑定用户钱包是否已归零（P1-2：只回答「钱包」一个维度）。
    ///
    /// 订阅池/免费模型的豁免需要订阅库与定价，由数据面调用方
    /// （`api::openai::user_balance_allows_call`）补齐——本方法保持
    /// ApiKeyStore 不依赖那些 store。用户不存在 / Key 未绑定用户 → false
    /// （保持旧行为：找不到用户即放行）。
    pub fn bound_user_balance_exhausted(&self, api_key: &ApiKey) -> bool {
        let Some(uid) = &api_key.user_id else {
            return false;
        };
        let Some(store) = &self.user_store else {
            return false;
        };
        store
            .get_by_id(uid)
            .map(|user| user.remaining() <= 0)
            .unwrap_or(false)
    }

    /// 校验 API Key 并执行全部鉴权检查。
    ///
    /// 参照 new-api token.go：状态、过期、模型白名单、额度上限、IP 限制。
    ///
    /// B22：返回结构化错误 `ApiKeyError`——原先返回裸 String，调用方只能靠
    /// `msg.contains(...)` 字符串匹配判断 HTTP 状态码（401/403），错误消息
    /// 一旦调整措辞就会静默改变 API 行为。
    pub fn validate_request(
        &self,
        key: &str,
        model: &str,
        ip: Option<&str>,
    ) -> Result<Arc<ApiKey>, ApiKeyError> {
        let api_key = self.validate(key).ok_or(ApiKeyError::Invalid)?;
        if !api_key.is_enabled() {
            return Err(ApiKeyError::Disabled);
        }
        if api_key.is_expired() {
            return Err(ApiKeyError::Expired);
        }
        if !api_key.allows_model(model) {
            return Err(ApiKeyError::ModelNotAllowed(model.to_string()));
        }
        if api_key.is_quota_exhausted() {
            return Err(ApiKeyError::QuotaExhausted);
        }
        if let Some(ip) = ip {
            if !api_key.allows_ip(ip) {
                return Err(ApiKeyError::IpNotAllowed(ip.to_string()));
            }
        }
        // P1-2：绑定用户的余额预检**下沉到 state 上下文**（订阅池/免费模型
        // 豁免）。本层只有 ApiKeyStore，看不到订阅库与定价，无法区分
        // 「钱包 0 但有活跃订阅」和「真的耗尽」。数据面入口统一走
        // `verify_api_key_full_with_lease` 的 `user_balance_allows_call`。
        Ok(api_key)
    }

    /// 校验令牌的**只读列举**权限（`/v1/models` 这类不绑定具体模型的请求）。
    ///
    /// 与 [`Self::validate_request`] 的唯一差别：**跳过模型白名单** ——
    /// 列举请求没有具体 model，用空串去比白名单会把「只允许 gpt-4 的 Key」
    /// 误判为无权限。其余检查（禁用/过期/额度/IP）照常执行；
    /// 用户余额预检同样由调用方在 state 上下文补齐（订阅池豁免）。
    pub fn validate_listing(
        &self,
        key: &str,
        ip: Option<&str>,
    ) -> Result<Arc<ApiKey>, ApiKeyError> {
        let api_key = self.validate(key).ok_or(ApiKeyError::Invalid)?;
        if !api_key.is_enabled() {
            return Err(ApiKeyError::Disabled);
        }
        if api_key.is_expired() {
            return Err(ApiKeyError::Expired);
        }
        if api_key.is_quota_exhausted() {
            return Err(ApiKeyError::QuotaExhausted);
        }
        if let Some(ip) = ip {
            if !api_key.allows_ip(ip) {
                return Err(ApiKeyError::IpNotAllowed(ip.to_string()));
            }
        }
        // P1-2：用户余额预检由调用方（state 上下文）补齐，见 validate_request
        // 的同一说明。
        Ok(api_key)
    }

    /// Keep encryption and storage IO off the request worker. Recheck the
    /// version within the write transaction, not before scheduling it.
    fn persist_async(&self, snapshot: ApiKey) {
        let store = Arc::clone(&self.store);
        let data_dir = self.data_dir.clone();
        let write = move || {
            let id = snapshot.id.clone();
            if let Err(error) = Self::persist_usage_snapshot(&store, &data_dir, snapshot) {
                tracing::error!(key_id = %id, %error, "Failed to persist API key usage");
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            drop(runtime.spawn_blocking(write));
        } else {
            write();
        }
    }

    fn persist_usage_snapshot(
        store: &FileStore,
        data_dir: &Path,
        snapshot: ApiKey,
    ) -> Result<(), anyhow::Error> {
        let key = format!("apikey_{}", snapshot.id);
        let desired = Self::seal_for_storage(snapshot, data_dir);
        let result = store.mutate::<ApiKey, _>(&key, move |current| match current {
            Some(current) if current.version < desired.version => Ok(desired),
            // Either a newer snapshot is already durable, or the key was
            // deleted. Never write the old value back or recreate the key.
            _ => Err(ObsoleteApiKeySnapshot.into()),
        });
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.is::<ObsoleteApiKeySnapshot>() => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// 预留令牌额度（P0-2：逐笔预留，返回 token）。
    ///
    /// 返回 `Some(token)` 表示预留成功（token=0 表示 amount<=0 的空预留）；
    /// `None` 表示超出 key 额度上限。
    pub fn reserve_quota(&self, id: &str, amount: i64) -> Option<u64> {
        if amount <= 0 {
            return Some(0);
        }
        let mut keys = self.keys.write();
        let api_key = Arc::make_mut(keys.get_mut(id)?);
        if let Some(limit) = api_key.quota_limit {
            if amount
                > crate::user::quota_headroom(limit, api_key.used_quota, api_key.reserved_total())
            {
                return None;
            }
        }
        let token = api_key.next_reservation_token.wrapping_add(1);
        api_key.next_reservation_token = token;
        api_key.reservations.push(crate::user::ReservationEntry {
            token,
            amount,
            at: chrono::Utc::now().timestamp(),
        });
        api_key.bump_version();
        let snapshot = api_key.clone();
        drop(keys);
        self.persist_async(snapshot);
        Some(token)
    }

    /// Post completed usage for a route that did not reserve quota.
    /// Admission is already past; reaching the limit is not a reason to drop usage.
    pub(crate) fn settle_unreserved_usage(&self, id: &str, actual: i64) {
        self.settle_quota(id, 0, actual);
    }

    /// Record incurred usage and release this request's hold, if any.
    /// Token 0 denotes a zero estimate, not necessarily zero actual usage;
    /// it must never remove a hold belonging to another request.
    pub fn settle_quota(&self, id: &str, token: u64, actual: i64) {
        let actual = actual.max(0);
        if token == 0 && actual == 0 {
            return;
        }
        let mut keys = self.keys.write();
        let api_key = match keys.get_mut(id) {
            Some(k) => Arc::make_mut(k),
            None => return,
        };
        if let Some(pos) = api_key
            .reservations
            .iter()
            .position(|r| token != 0 && r.token == token)
        {
            api_key.reservations.remove(pos);
        }
        // P0-3：used_quota 照记（不白送），超限部分累计 overdraft
        let over = crate::user::accrue_usage(
            &mut api_key.used_quota,
            &mut api_key.overdraft_quota,
            api_key.quota_limit,
            actual,
        );
        if over > 0 {
            tracing::warn!(
                key = %api_key.id,
                overdraft_delta = over,
                used_quota = api_key.used_quota,
                quota_limit = ?api_key.quota_limit,
                "settle_quota exceeded key quota_limit; recorded as overdraft"
            );
        }
        api_key.last_used_at = Some(chrono::Utc::now().timestamp());
        api_key.bump_version();
        let snapshot = api_key.clone();
        drop(keys);
        self.persist_async(snapshot);
    }

    /// 释放令牌预留额度（P0-2：按 token 精确归还，不产生 used 消费）。
    pub fn release_quota(&self, id: &str, token: u64) {
        if token == 0 {
            return;
        }
        let mut keys = self.keys.write();
        let api_key = match keys.get_mut(id) {
            Some(k) => Arc::make_mut(k),
            None => return,
        };
        let Some(pos) = api_key.reservations.iter().position(|r| r.token == token) else {
            return;
        };
        api_key.reservations.remove(pos);
        api_key.bump_version();
        let snapshot = api_key.clone();
        drop(keys);
        self.persist_async(snapshot);
    }

    /// 回收超时未结算的预留（P0-2：只清 `at < cutoff` 的逐笔条目）。
    pub fn release_stale_reservations(&self, ttl_secs: i64) -> u64 {
        let cutoff = chrono::Utc::now().timestamp() - ttl_secs;
        let mut count = 0u64;
        let mut dirty: Vec<ApiKey> = Vec::new();
        {
            let mut keys = self.keys.write();
            for entry in keys.values_mut() {
                let key = Arc::make_mut(entry);
                let before = key.reservations.len();
                key.reservations.retain(|r| r.at >= cutoff);
                if key.reservations.len() != before {
                    key.bump_version();
                    dirty.push(key.clone());
                    count += 1;
                }
            }
        }
        // 锁外异步落盘（P1-4：version 单调校验防乱序覆盖）
        for snapshot in dirty {
            self.persist_async(snapshot);
        }
        count
    }
    /// 重置已用额度
    pub fn reset_used_quota(&self, id: &str) -> bool {
        let mut keys = self.keys.write();
        if let Some(entry) = keys.get_mut(id) {
            let api_key = Arc::make_mut(entry);
            api_key.used_quota = 0;
            api_key.updated_at = chrono::Utc::now().timestamp();
            api_key.bump_version();
            let snapshot = api_key.clone();
            drop(keys);
            self.persist_async(snapshot);
            true
        } else {
            false
        }
    }

    /// 删除密钥
    pub fn delete(&self, id: &str) -> Result<(), anyhow::Error> {
        let hash =
            self.keys.read().get(id).map(|api_key| {
                hash_api_key(api_key.key.strip_prefix("sk-").unwrap_or(&api_key.key))
            });
        if let Some(hash) = hash {
            self.key_hash_map.write().remove(&hash);
        }

        self.store.delete(&format!("apikey_{id}"))?;
        self.keys.write().remove(id);
        Ok(())
    }

    /// Last settled usage across the user's current keys. No key material
    /// or per-key history is copied into the admin audience snapshot.
    pub(crate) fn last_usage_by_user(&self) -> HashMap<String, i64> {
        let mut latest = HashMap::new();
        for key in self.keys.read().values() {
            if let (Some(id), Some(at)) = (&key.user_id, key.last_used_at) {
                let last = latest.entry(id.clone()).or_insert(at);
                *last = (*last).max(at);
            }
        }
        latest
    }

    /// 列出所有密钥
    pub fn list(&self) -> Vec<ApiKey> {
        self.keys.read().values().map(|k| (**k).clone()).collect()
    }

    /// 当前**可用**的启用密钥数量（`is_enabled()` 且未过期）。
    ///
    /// 「可用」口径与数据面 `validate_request` 的准入一致：仅 `is_active &&
    /// status == "active"` 不够——过期 Key 实际无法鉴权，不应计入「至少保留
    /// 一把可用 Key」的保护名额（否则会逼管理员保留一把已失效的钥匙）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn enabled_count(&self) -> usize {
        self.keys
            .read()
            .values()
            .filter(|k| k.is_enabled() && !k.is_expired())
            .count()
    }

    /// 删除/停用该 Key 后是否会导致全系统不再有可用的启用 Key。
    ///
    /// 对标 Agent2API 2.9.1「最后一把 Key 保护」：目标 Key 必须本身可用，
    /// 且它是当前唯一一把可用 Key 时返回 true（调用方应拒绝操作并提示先新建）。
    /// 未知 id / 目标已停用或已过期 → false（不占保护名额）。
    pub fn would_drop_last_enabled(&self, id: &str) -> bool {
        let keys = self.keys.read();
        let Some(target) = keys.get(id) else {
            return false;
        };
        if !target.is_enabled() || target.is_expired() {
            return false;
        }
        keys.values()
            .filter(|k| k.is_enabled() && !k.is_expired())
            .count()
            <= 1
    }

    pub fn len(&self) -> usize {
        self.keys.read().len()
    }

    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn is_empty(&self) -> bool {
        self.keys.read().is_empty()
    }
}

/// 创建 API Key 的选项
#[derive(Debug, Clone)]
pub struct CreateApiKeyOptions {
    pub name: String,
    pub user_id: Option<String>,
    pub group: String,
    pub allowed_models: Option<Vec<String>>,
    /// Provider 白名单（None/空 = 不限）
    pub allowed_providers: Option<Vec<String>>,
    /// 账号白名单（None/空 = 不限；对齐 A2A v3.7.4 allowedAccounts）
    pub allowed_accounts: Option<Vec<String>>,
    /// 路由组白名单（None/空 = 不限；对齐 A2A v3.7.4 allowedRoutingGroups）
    pub allowed_routing_groups: Option<Vec<String>>,
    pub expires_at: Option<i64>,
    pub quota_limit: Option<i64>,
    pub ip_limit: Option<Vec<String>>,
    /// 最大并发请求数（None/0 = 不限）。
    pub max_concurrent: Option<u32>,
    /// 各维度名单模式（对齐 A2A v3.7.4 ListMode）：`allow`/`deny`，空 = allow。
    pub provider_list_mode: String,
    pub account_list_mode: String,
    pub routing_group_list_mode: String,
    pub model_list_mode: String,
    /// 自定义密钥值（cf-ai-gw 同款语义）：非空则用该值，空则随机生成 sk-xxx。
    /// 带不带 `sk-` 前缀均可（validate 兼容两种形态）。
    pub custom_key: Option<String>,
}

/// 空白名单归一化为 `None`：`Some(vec![])` 与 `None` 语义相同（均不限），
/// 统一存储形态，避免历史数据与判断逻辑出现双语义。
pub(crate) fn normalize_model_list(list: Option<Vec<String>>) -> Option<Vec<String>> {
    match list {
        Some(v) if v.is_empty() => None,
        other => other,
    }
}

/// 名单模式归一化（对齐 A2A `normalizeListMode`）：非 `deny`（忽略大小写）一律
/// 归 `allow`，保证存量数据与历史客户端的缺省值一致。
pub(crate) fn normalize_list_mode(mode: &str) -> String {
    if mode.trim().eq_ignore_ascii_case("deny") {
        "deny".to_string()
    } else {
        "allow".to_string()
    }
}

// ── 会话注册表（P1：会话撤销）──────────────────────────────────────────
//
// SessionStore 的 token 是无状态 HMAC 签名——签名与有效期通过即合法，
// 无法服务端单点作废。会话注册表补上这一层：
//
// - 登录时 create_session 注册（jti → email，并维护 email → 活跃 jti 集合）
// - 验证时 validate_session 之后查 revocation：jti 已撤销 → 拒绝
// - logout / 改密 / 管理端踢人时 revoke，旧 token 立即失效
//
// 撤销记录 TTL 与会话 TTL 对齐：会话本身过期后撤销记录也无意义，
// 过期自动清扫避免注册表无限膨胀。重启后注册表为空——已签发且
// 未撤销的 token 仍有效（无状态签名的固有语义，重启不做全量失效），
// 撤销中的会话在重启后恢复有效是可接受的权衡（需撤销+重启同时发生）。

/// 会话注册表 — 撤销检查 + 用户维度活跃会话计数。
///
/// 线程安全（内部 dashmap）；TTL 由后台清扫或懒惰清理负责。
pub struct SessionRegistry {
    /// 已撤销的 jti → 撤销时间戳（TTL 后清扫，与会话有效期对齐）
    revoked: dashmap::DashMap<String, i64>,
    /// email → 活跃 jti → 注册时间戳（登录注册，撤销/过期移除）
    active: dashmap::DashMap<String, dashmap::DashMap<String, i64>>,
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self {
            revoked: dashmap::DashMap::new(),
            active: dashmap::DashMap::new(),
        }
    }

    /// 注册新会话（登录成功时调用）。
    pub fn register(&self, email: &str, session_id: &str) {
        self.active
            .entry(email.to_string())
            .or_default()
            .insert(session_id.to_string(), chrono::Utc::now().timestamp());
    }

    /// 是否已撤销。
    pub fn is_revoked(&self, session_id: &str) -> bool {
        // 旧版三段式 token 无 session_id（空串）：无撤销语义，不视为撤销
        !session_id.is_empty() && self.revoked.contains_key(session_id)
    }

    /// 撤销单个会话（logout / 单点踢出）。返回是否确实撤销。
    pub fn revoke(&self, email: &str, session_id: &str) -> bool {
        if session_id.is_empty() {
            return false;
        }
        let removed_active = self
            .active
            .get(email)
            .map(|set| set.remove(session_id).is_some())
            .unwrap_or(false);
        let newly_revoked = self
            .revoked
            .insert(session_id.to_string(), chrono::Utc::now().timestamp())
            .is_none();
        removed_active || newly_revoked
    }

    /// 撤销某用户全部活跃会话（改密 / 管理端全踢）。返回撤销数。
    pub fn revoke_all(&self, email: &str) -> usize {
        let Some((_, sessions)) = self.active.remove(email) else {
            return 0;
        };
        let now = chrono::Utc::now().timestamp();
        let count = sessions.len();
        for jti in sessions.iter() {
            self.revoked.insert(jti.key().clone(), now);
        }
        count
    }

    /// 撤销某用户除 `keep_session_id` 外的全部活跃会话（改账号名保留当前会话）。
    pub fn revoke_except(&self, email: &str, keep_session_id: &str) -> usize {
        let jtis: Vec<String> = match self.active.get(email) {
            Some(sessions) => sessions
                .iter()
                .map(|entry| entry.key().clone())
                .filter(|jti| jti != keep_session_id)
                .collect(),
            None => return 0,
        };
        let mut revoked = 0usize;
        for jti in jtis {
            if self.revoke(email, &jti) {
                revoked += 1;
            }
        }
        revoked
    }

    /// 某用户当前活跃会话数。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn active_count(&self, email: &str) -> usize {
        self.active.get(email).map(|s| s.len()).unwrap_or(0)
    }

    /// 撤销时间早于 `before`（unix 秒）的撤销记录清扫。
    ///
    /// 用于让注册表与会话 TTL 对齐：会话自然过期后撤销记录
    /// 保留已无意义。由定时任务或懒惰触发调用。
    pub fn sweep_expired_revocations(&self, before: i64) -> usize {
        let old_len = self.revoked.len();
        self.revoked.retain(|_, ts| *ts >= before);
        self.active.retain(|_, sessions| {
            sessions.retain(|_, ts| *ts >= before);
            !sessions.is_empty()
        });
        old_len.saturating_sub(self.revoked.len())
    }

    /// 注册表规模（测试/监控用）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn revoked_len(&self) -> usize {
        self.revoked.len()
    }
}

/// 会话存储 - 使用 HMAC 签名方式，无需共享内存状态
pub struct SessionStore {
    secret: String,
    expiry_hours: i64,
}

impl SessionStore {
    pub fn new(session_secret: &str, expiry_hours: i64) -> Self {
        Self {
            secret: session_secret.to_string(),
            expiry_hours,
        }
    }

    /// 创建会话并返回签名的 token
    pub fn create_session(&self, email: &str) -> Session {
        let now = chrono::Utc::now().timestamp();
        let expires_at = now + self.expiry_hours * 3600;
        let session_id = uuid::Uuid::new_v4().to_string();
        let token = self.sign_token(email, &session_id, expires_at);

        Session {
            token,
            session_id,
            email: email.to_string(),
            created_at: now,
            expires_at,
        }
    }

    /// 验证签名的 token 并返回会话信息
    ///
    /// 兼容两种 token 形态：
    /// - 新版四段式：base64(email).session_id.expires_at.hmac_hex
    /// - 旧版三段式：base64(email).expires_at.hmac_hex（升级前签发，
    ///   无 session_id；仍验证签名与有效期，session_id 置空串）
    pub fn validate_session(&self, token: &str) -> Option<Session> {
        let parts: Vec<&str> = token.splitn(4, '.').collect();
        let (email_b64, session_id, expires_str, _sig) = match parts.len() {
            4 => (parts[0], parts[1].to_string(), parts[2], parts[3]),
            3 => (parts[0], String::new(), parts[1], parts[2]),
            _ => return None,
        };

        // 解码 email（base64 URL_SAFE_NO_PAD，避免 email 中的 '.' 干扰 splitn）
        let email_bytes = URL_SAFE_NO_PAD.decode(email_b64).ok()?;
        let email_str = String::from_utf8(email_bytes).ok()?;

        // 验证签名（按 token 形态选择对应签名输入）
        let expected_sig = if parts.len() == 4 {
            self.compute_signature_triple(&email_str, &session_id, expires_str)
        } else {
            self.compute_signature(&email_str, expires_str)
        };
        let sig_ok = _sig.len() == expected_sig.len()
            && _sig
                .bytes()
                .zip(expected_sig.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
        if !sig_ok {
            return None;
        }

        // 解析过期时间
        let expires_at: i64 = expires_str.parse().ok()?;
        let now = chrono::Utc::now().timestamp();
        if expires_at <= now {
            return None;
        }

        let now_ts = chrono::Utc::now().timestamp();
        Some(Session {
            token: token.to_string(),
            session_id,
            email: email_str,
            created_at: now_ts,
            expires_at,
        })
    }

    /// 生成签名 token：base64(email).session_id.expires_at.hmac_hex
    ///
    /// email 经 base64 URL_SAFE_NO_PAD 编码，避免 email 中的 '.'（如 user@example.com）
    /// 干扰 token 的 `splitn(4, '.')` 解析；session_id（jti）参与签名，
    /// 使每个会话的 token 互不相同，撤销时可按 session_id 精确吊销。
    fn sign_token(&self, email: &str, session_id: &str, expires_at: i64) -> String {
        let sig = self.compute_signature_triple(email, session_id, &expires_at.to_string());
        let email_b64 = URL_SAFE_NO_PAD.encode(email.as_bytes());
        format!("{}.{}.{}.{}", email_b64, session_id, expires_at, sig)
    }

    fn compute_signature(&self, email: &str, expires: &str) -> String {
        use hmac::{Hmac, Mac};
        use sha2::Sha256;

        type HmacSha256 = Hmac<Sha256>;

        let mut mac = HmacSha256::new_from_slice(self.secret.as_bytes()).expect("HMAC key");
        mac.update(email.as_bytes());
        mac.update(b".");
        mac.update(expires.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// 三段输入（email.session_id.expires）的签名 —— 新版四段式 token 用。
    fn compute_signature_triple(&self, email: &str, session_id: &str, expires: &str) -> String {
        use hmac::{Hmac, Mac};
        use sha2::Sha256;

        type HmacSha256 = Hmac<Sha256>;

        let mut mac = HmacSha256::new_from_slice(self.secret.as_bytes()).expect("HMAC key");
        mac.update(email.as_bytes());
        mac.update(b".");
        mac.update(session_id.as_bytes());
        mac.update(b".");
        mac.update(expires.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }
}

/// 计算 API Key 的哈希
fn hash_api_key(key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    hex::encode(hasher.finalize())
}
#[cfg(test)]
mod session_registry_tests {
    use super::*;

    #[test]
    fn register_and_revoke_single() {
        let reg = SessionRegistry::new();
        reg.register("a@x.com", "jti-1");
        reg.register("a@x.com", "jti-2");
        assert_eq!(reg.active_count("a@x.com"), 2);
        assert!(!reg.is_revoked("jti-1"));

        assert!(reg.revoke("a@x.com", "jti-1"));
        assert!(reg.is_revoked("jti-1"));
        assert!(!reg.is_revoked("jti-2"));
        assert_eq!(reg.active_count("a@x.com"), 1);

        // 重复撤销同一 jti：revoked 标记幂等，active 已移除 → false
        assert!(!reg.revoke("a@x.com", "jti-1"));
    }

    // ── 预留/结算/释放语义测试（P0-2 逐笔 token 化，2026-11-04）──

    fn key_store() -> ApiKeyStore {
        let dir = temp_data_dir("keystore");
        let store = Arc::new(FileStore::new(dir.clone()));
        ApiKeyStore::new(store, dir)
    }

    /// 独立临时数据目录（account.key 密钥文件与库同目录，测试用独立目录
    /// 避免污染全局 `secret::data_dir`——后者是进程级全局态，并行测试下
    /// 会被其他模块的 set_data_dir 换掉）。
    fn temp_data_dir(tag: &str) -> std::path::PathBuf {
        // PID + sequence repeats in sandboxed test runs sharing TMPDIR.
        let dir = tempfile::Builder::new()
            .prefix(&format!("aigx-apikey-{tag}-"))
            .tempdir()
            .unwrap()
            .keep();
        dir
    }

    /// P1-2：ApiKeyStore 只回答「绑定用户钱包是否归零」这一维；
    /// 未绑定用户 / 用户不存在 → false（保持旧放行行为）。
    #[test]
    fn bound_user_balance_exhausted_reads_bound_user() {
        let dir = temp_data_dir("balance-precheck");
        let users = Arc::new(crate::user::UserStore::new(Arc::new(FileStore::new(
            dir.clone(),
        ))));
        let mut s = key_store();
        s.with_user_store(users.clone());
        let user = users
            .create("zero@test.com", "pw", crate::user::Role::User, 0)
            .unwrap();
        let key = s.generate("k1").unwrap();
        s.update(&key.id, |k| k.user_id = Some(user.id.clone()))
            .unwrap();
        let bound = s.validate(&key.key).unwrap();
        assert!(s.bound_user_balance_exhausted(&bound));
        // 充值后不再归零
        users.add_quota(&user.id, 10).unwrap();
        let bound = s.validate(&key.key).unwrap();
        assert!(!s.bound_user_balance_exhausted(&bound));
        // 未绑定用户的 Key 恒不拦截
        let unbound = s.generate("k2").unwrap();
        assert!(!s.bound_user_balance_exhausted(&unbound));
    }

    /// P0：API Key 落盘必须是 enc1: 信封——磁盘原文不得含明文。
    #[test]
    fn apikey_encrypted_at_rest() {
        let s = key_store();
        let k = s.generate("enc").unwrap();
        // 绕过内存缓存直接读磁盘存储值
        let stored = s
            .store
            .get::<ApiKey>(&format!("apikey_{}", k.id))
            .unwrap()
            .unwrap();
        assert!(
            stored.key.starts_with("enc1:"),
            "磁盘原文必须是 enc1: 信封：{}",
            stored.key
        );
        assert!(
            !stored.key.contains(&k.key),
            "磁盘原文不得含明文：{}",
            stored.key
        );
        // 内存视图仍是明文（鉴权哈希比对/管理端展示依赖）
        let in_mem = s.list().into_iter().find(|x| x.id == k.id).unwrap();
        assert_eq!(in_mem.key, k.key);
    }

    /// 信封 key 重启后可解密鉴权（load → validate 命中）。
    #[test]
    fn apikey_sealed_roundtrip_across_restart() {
        let dir = temp_data_dir("restart");
        let store = Arc::new(FileStore::new(dir.clone()));
        let s1 = ApiKeyStore::new(store.clone(), dir.clone());
        let k = s1.generate("t").unwrap();
        // 重启：全新实例从同一目录 load（密钥文件已落盘，信封可解）
        let s2 = ApiKeyStore::new(store, dir);
        s2.load().unwrap();
        let validated = s2.validate(&k.key).expect("重启后信封 key 必须可鉴权");
        assert_eq!(validated.id, k.id);
    }

    /// 存量明文 key：load 时自动解密算哈希 + 回写加密迁移。
    #[test]
    fn apikey_legacy_plaintext_migrated_on_load() {
        let dir = temp_data_dir("legacy-migrate");
        let store = Arc::new(FileStore::new(dir.clone()));
        // 全字段形态蓝本（其目录无关紧要，仅借字段）
        let mut legacy = key_store().generate("blueprint").unwrap();
        legacy.id = "legacy-1".to_string();
        legacy.key = "sk-legacy-plain".to_string();
        store.put("apikey_legacy-1", &legacy).unwrap();

        // 首次 load：解密算哈希 + 回写 enc1: 迁移
        let s = ApiKeyStore::new(store.clone(), dir.clone());
        s.load().unwrap();
        assert!(
            s.validate("sk-legacy-plain").is_some(),
            "迁移后鉴权必须命中（哈希按明文计算）"
        );
        let stored = store.get::<ApiKey>("apikey_legacy-1").unwrap().unwrap();
        assert!(
            stored.key.starts_with("enc1:"),
            "磁盘应迁移为信封：{}",
            stored.key
        );
        assert!(!stored.key.contains("legacy-plain"));
    }

    /// 自定义密钥值不得以 enc1: 开头（与加密信封前缀冲突，否则重启后
    /// 被当作信封解密失败而丢失）。
    #[test]
    fn apikey_custom_key_enc1_prefix_rejected() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "bad".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: Some("enc1:evil".to_string()),
        };
        assert!(s.generate_with_options(opts).is_err());
    }

    #[test]
    fn api_usage_snapshot_cannot_rollback_or_resurrect_key() {
        let store = key_store();
        let initial = store.generate("versioned usage").unwrap();
        let mut newest = initial.clone();
        newest.version = 3;
        newest.used_quota = 60;
        let mut stale = initial.clone();
        stale.version = 2;
        stale.used_quota = 10;
        let path = format!("apikey_{}", initial.id);
        for snapshot in [newest.clone(), stale] {
            ApiKeyStore::persist_usage_snapshot(&store.store, &store.data_dir, snapshot).unwrap();
        }
        let saved = store.store.get::<ApiKey>(&path).unwrap().unwrap();
        assert_eq!((saved.version, saved.used_quota), (3, 60));
        assert!(saved.key.starts_with("enc1:"));
        store.delete(&initial.id).unwrap();
        ApiKeyStore::persist_usage_snapshot(&store.store, &store.data_dir, newest).unwrap();
        assert!(store.store.get::<ApiKey>(&path).unwrap().is_none());
    }

    /// 预留 → 结算：按 token 摘除预留，used 增加实际消费。
    #[test]
    fn apikey_reserve_then_settle() {
        let s = key_store();
        let k = s.generate("t1").unwrap();
        let tok = s.reserve_quota(&k.id, 100).unwrap();
        assert_eq!(s.validate(&k.key).unwrap().reserved_total(), 100);
        s.settle_quota(&k.id, tok, 60);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 60);
    }

    /// 预留 → 释放：预留解冻，used 不变（无消费）。
    #[test]
    fn apikey_reserve_then_release() {
        let s = key_store();
        let k = s.generate("t2").unwrap();
        let tok = s.reserve_quota(&k.id, 100).unwrap();
        s.release_quota(&k.id, tok);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 0);
    }

    /// 释放未知 token 是 no-op（不误伤其他预留，取代旧钳制上限）。
    #[test]
    fn apikey_release_unknown_token_noop() {
        let s = key_store();
        let k = s.generate("t3").unwrap();
        let tok = s.reserve_quota(&k.id, 50).unwrap();
        s.release_quota(&k.id, tok + 999);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.reserved_total(), 50);
        assert_eq!(after.used_quota, 0);
    }

    /// P0-3：key 结算超额 → used 照记、overdraft 记超出、is_quota_exhausted 仍成立。
    #[test]
    fn apikey_settle_overdraft() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "over".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: Some(100),
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        };
        let k = s.generate_with_options(opts).unwrap();
        let tok = s.reserve_quota(&k.id, 100).unwrap();
        // 实际消费 150，超出 limit 50
        s.settle_quota(&k.id, tok, 150);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 150);
        assert_eq!(after.overdraft_quota, 50);
        assert!(after.is_quota_exhausted());
    }

    #[test]
    fn apikey_zero_estimate_records_actual_usage_without_consuming_other_holds() {
        let s = key_store();
        let k = s.generate("zero-estimate").unwrap();
        s.update(&k.id, |key| key.quota_limit = Some(100)).unwrap();
        let seed = s.reserve_quota(&k.id, 80).unwrap();
        s.settle_quota(&k.id, seed, 80);
        let other = s.reserve_quota(&k.id, 10).unwrap();

        let version = s.validate(&k.key).unwrap().version;
        s.settle_quota(&k.id, 0, 0);
        assert_eq!(s.validate(&k.key).unwrap().version, version);

        // The request held nothing, but billed usage is known now.
        s.settle_quota(&k.id, 0, 35);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.used_quota, 115);
        assert_eq!(after.overdraft_quota, 15);
        assert!(after.is_quota_exhausted());
        assert_eq!(after.reserved_total(), 10);
        assert_eq!(after.reservations[0].token, other);
        assert!(s.reserve_quota(&k.id, 1).is_none());

        s.settle_quota(&k.id, other, 0);
        let final_key = s.validate(&k.key).unwrap();
        assert_eq!(final_key.used_quota, 115);
        assert_eq!(final_key.overdraft_quota, 15);
        assert!(final_key.reservations.is_empty());
    }

    #[test]
    fn apikey_direct_usage_posts_each_completed_charge_and_preserves_other_holds() {
        let s = key_store();
        let k = s.generate("direct").unwrap();
        s.update(&k.id, |key| key.quota_limit = Some(100)).unwrap();
        let held = s.reserve_quota(&k.id, 10).unwrap();

        s.settle_unreserved_usage(&k.id, 90);
        assert!(s.validate(&k.key).unwrap().is_quota_exhausted());
        // A second request already in flight completes across the limit.
        s.settle_unreserved_usage(&k.id, 35);

        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.used_quota, 125);
        assert_eq!(after.overdraft_quota, 25);
        assert_eq!(after.reservations[0].token, held);
        assert_eq!(after.reserved_total(), 10);

        s.release_quota(&k.id, held);
        let after = s.validate(&k.key).unwrap();
        assert!(after.is_quota_exhausted());
        assert_eq!(after.used_quota, 125);
        assert_eq!(after.overdraft_quota, 25);
        assert_eq!(after.reserved_total(), 0);
    }

    #[test]
    fn apikey_limited_quota_does_not_wrap_at_storage_ceiling() {
        let s = key_store();
        let k = s.generate("limited").unwrap();
        s.update(&k.id, |key| key.quota_limit = Some(i64::MAX))
            .unwrap();
        let seed = s.reserve_quota(&k.id, i64::MAX - 20).unwrap();
        s.settle_quota(&k.id, seed, i64::MAX - 20);
        assert!(s.reserve_quota(&k.id, 21).is_none());
        let first = s.reserve_quota(&k.id, 12).unwrap();
        let second = s.reserve_quota(&k.id, 8).unwrap();
        assert!(s.reserve_quota(&k.id, 1).is_none());
        let full = s.validate(&k.key).unwrap();
        assert_eq!(full.reserved_total(), 20);
        assert!(full.is_quota_exhausted());

        s.settle_quota(&k.id, first, 30);
        let mid = s.validate(&k.key).unwrap();
        assert_eq!(mid.used_quota, i64::MAX);
        assert_eq!(mid.overdraft_quota, 10);
        assert_eq!(mid.reserved_total(), 8);
        assert!(mid.is_quota_exhausted());
        s.settle_quota(&k.id, second, 8);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.used_quota, i64::MAX);
        assert_eq!(after.overdraft_quota, 18);
        assert_eq!(after.reserved_total(), 0);
    }

    #[test]
    fn apikey_unlimited_aggregate_clamps_without_losing_individual_holds() {
        let s = key_store();
        let k = s.generate("unlimited").unwrap();
        let first = s.reserve_quota(&k.id, i64::MAX).unwrap();
        let second = s.reserve_quota(&k.id, 10).unwrap();
        assert_eq!(s.validate(&k.key).unwrap().reserved_total(), i64::MAX);
        s.settle_quota(&k.id, first, i64::MAX);
        assert_eq!(s.validate(&k.key).unwrap().reserved_total(), 10);
        s.settle_quota(&k.id, second, 10);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.used_quota, i64::MAX);
        assert_eq!(after.overdraft_quota, 0);
        assert_eq!(after.reserved_total(), 0);
        assert!(!after.is_quota_exhausted());
    }

    /// G2：API key 逐笔预留超时只清过期那条。
    #[test]
    fn apikey_stale_reservation_released() {
        let s = key_store();
        let k = s.generate("stale").unwrap();
        let stale_tok = s.reserve_quota(&k.id, 100).unwrap();
        let fresh_tok = s.reserve_quota(&k.id, 40).unwrap();
        {
            let mut keys = s.keys.write();
            let entry = Arc::make_mut(keys.get_mut(&k.id).unwrap())
                .reservations
                .iter_mut()
                .find(|r| r.token == stale_tok)
                .unwrap();
            entry.at = chrono::Utc::now().timestamp() - 3600;
        }
        assert_eq!(s.release_stale_reservations(30 * 60), 1);
        let after = s.validate(&k.key).unwrap();
        assert_eq!(after.reserved_total(), 40);
        assert!(after.reservations.iter().any(|r| r.token == fresh_tok));
    }

    #[test]
    fn revoke_all_sessions() {
        let reg = SessionRegistry::new();
        reg.register("b@x.com", "jti-a");
        reg.register("b@x.com", "jti-b");
        reg.register("c@x.com", "jti-c");

        assert_eq!(reg.revoke_all("b@x.com"), 2);
        assert!(reg.is_revoked("jti-a"));
        assert!(reg.is_revoked("jti-b"));
        assert!(!reg.is_revoked("jti-c"));
        assert_eq!(reg.active_count("b@x.com"), 0);

        // 再撤销空用户：0
        assert_eq!(reg.revoke_all("b@x.com"), 0);
    }

    #[test]
    fn revoke_except_keeps_current_session_and_revokes_others() {
        let reg = SessionRegistry::new();
        reg.register("b@x.com", "jti-keep");
        reg.register("b@x.com", "jti-other-1");
        reg.register("b@x.com", "jti-other-2");
        reg.register("c@x.com", "jti-other-user");

        assert_eq!(reg.revoke_except("b@x.com", "jti-keep"), 2);
        assert!(!reg.is_revoked("jti-keep"));
        assert!(reg.is_revoked("jti-other-1"));
        assert!(reg.is_revoked("jti-other-2"));
        assert!(!reg.is_revoked("jti-other-user"));
        assert_eq!(reg.active_count("b@x.com"), 1);
    }

    #[test]
    fn legacy_empty_session_id_not_revocable() {
        let reg = SessionRegistry::new();
        // 旧版三段式 token 的 session_id 为空串：不参与撤销语义
        assert!(!reg.is_revoked(""));
        assert!(!reg.revoke("a@x.com", ""));
    }

    #[test]
    fn sweep_expired_revocations_removes_old_only() {
        let reg = SessionRegistry::new();
        reg.revoke("a@x.com", "jti-old");
        reg.revoke("a@x.com", "jti-new");
        // 手动把 jti-old 的撤销时间拨到过去
        *reg.revoked.get_mut("jti-old").unwrap() = 1000;
        assert_eq!(reg.sweep_expired_revocations(2000), 1);
        assert!(!reg.is_revoked("jti-old"));
        assert!(reg.is_revoked("jti-new"));
        assert_eq!(reg.revoked_len(), 1);
    }

    /// 生成时 Some([]) 归一化为 None（语义：不限）。
    #[test]
    fn generate_normalizes_empty_allowed_models() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "n1".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: Some(vec![]),
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        };
        let k = s.generate_with_options(opts).unwrap();
        assert!(k.allowed_models.is_none());
        assert!(s.validate(&k.key).unwrap().allows_model("any-model"));
    }

    /// ip_limit 与 allowed_models 同口径：Some([]) 归一化为 None（不限）。
    ///
    /// 回归：空数组落到 `allows_ip` 的空迭代器 `any()` 恒 false，会被判成
    /// 「拒绝所有 IP」——生产上表现为经反代（带 X-Forwarded-For）的请求
    /// 全部 403「IP ... is not allowed for this API key」，而本机直连
    /// （无代理头 → ip=None）却正常，故站内测试难以发现。
    #[test]
    fn ip_limit_empty_array_normalized_to_unrestricted() {
        let s = key_store();
        // 历史脏数据形态：直接构造 Some(vec![])（绕过写入侧归一化）也必须放行
        let legacy = ApiKey {
            ip_limit: Some(vec![]),
            ..s.generate("ip-legacy").unwrap()
        };
        assert!(legacy.allows_ip("1.2.3.4"));
        // 创建时空数组 → None（不限），任意 IP 放行
        let opts = CreateApiKeyOptions {
            name: "ip0".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: Some(vec![]),
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        };
        let k = s.generate_with_options(opts).unwrap();
        assert!(k.ip_limit.is_none());
        assert!(k.allows_ip("1.2.3.4"));
        // 非空白名单照常生效
        s.update(&k.id, |key| {
            key.ip_limit = Some(vec!["9.9.9.9".to_string()]);
        })
        .unwrap();
        assert!(!s.validate(&k.key).unwrap().allows_ip("1.2.3.4"));
        assert!(s.validate(&k.key).unwrap().allows_ip("9.9.9.9"));
        // 更新侧空数组同样归一为 None（handle_update_token 同规则）
        s.update(&k.id, |key| {
            key.ip_limit = Some(vec![]);
        })
        .unwrap();
        let after = s.validate(&k.key).unwrap();
        assert!(after.ip_limit.is_none());
        assert!(after.allows_ip("1.2.3.4"));
    }

    /// update 后空列表归一化为 None（防写入双语义）。
    #[test]
    fn update_normalizes_empty_allowed_models() {
        let s = key_store();
        let k = s.generate("n2").unwrap();
        s.update(&k.id, |key| {
            key.allowed_models = Some(vec![]);
        })
        .unwrap();
        let after = s.validate(&k.key).unwrap();
        assert!(after.allowed_models.is_none());
        assert!(after.allows_model("any-model"));
    }

    /// provider 白名单：None/空 = 不限，非空名单按家放行；provider_filter
    /// 归一空名单为 None（数据面 resolve 层的过滤视图）。
    #[test]
    fn allowed_providers_semantics() {
        let s = key_store();
        // 未设置 = 不限
        let k = s.generate("p0").unwrap();
        assert!(k.allowed_providers.is_none());
        assert!(k.allows_provider("anthropic"));
        assert!(k.provider_filter().is_none());
        // 创建时空数组归一为 None（与 allowed_models 同语义）
        let opts = CreateApiKeyOptions {
            name: "p1".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: Some(vec![]),
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        };
        let k = s.generate_with_options(opts).unwrap();
        assert!(k.allowed_providers.is_none());
        // 非空名单生效 + filter 视图
        s.update(&k.id, |key| {
            key.allowed_providers = Some(vec!["anthropic".to_string()]);
        })
        .unwrap();
        let after = s.validate(&k.key).unwrap();
        assert!(after.allows_provider("anthropic"));
        assert!(!after.allows_provider("gemini"));
        assert_eq!(
            after.provider_filter().as_deref(),
            Some(&["anthropic".to_string()][..])
        );
        // 更新侧空数组归一为 None（handle_update_token 同规则）
        s.update(&k.id, |key| {
            key.allowed_providers = Some(vec![]);
        })
        .unwrap();
        let after = s.validate(&k.key).unwrap();
        assert!(after.allowed_providers.is_none());
        assert!(after.allows_provider("gemini"));
    }

    /// 自定义密钥值：非空用用户值（sk- 前缀可选），validate 双形态可命中。
    #[test]
    fn generate_with_custom_key() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "n3".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: Some("my-secret-token".to_string()),
        };
        let k = s.generate_with_options(opts).unwrap();
        assert_eq!(k.key, "my-secret-token");
        assert_eq!(s.validate("my-secret-token").unwrap().id, k.id);
        assert_eq!(s.validate("sk-my-secret-token").unwrap().id, k.id);
    }

    /// 自定义密钥值撞已有 key → 报错不落库。
    #[test]
    fn generate_with_duplicate_custom_key_fails() {
        let s = key_store();
        let k = s.generate("n4").unwrap();
        let opts = CreateApiKeyOptions {
            name: "n5".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: Some(k.key.clone()),
        };
        assert!(s.generate_with_options(opts).is_err());
    }

    /// custom_key 为空串/纯空白 → 回退随机生成（cf-ai-gw `key || random` 语义）。
    #[test]
    fn generate_with_blank_custom_key_falls_back() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "n6".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: None,
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: Some("   ".to_string()),
        };
        let k = s.generate_with_options(opts).unwrap();
        assert!(k.key.starts_with("sk-"));
    }

    // ── 网关 Key 保护（对标 Agent2API 2.7.0 fail-closed / 2.9.1 最后一把）──

    /// 空库 fail-closed：未建任何 Key 时任意 Key（含空库自带前缀）都不可通过。
    ///
    /// 数据面 `verify_api_key_full` 对缺失 Authorization 直接 401；带任意 Key
    /// 时落到这里 → `validate` 无命中 → `ApiKeyError::Invalid` → 401。没有
    /// 「未建 Key 就放行」的旁路。
    #[test]
    fn empty_store_rejects_any_key_fail_closed() {
        let s = key_store();
        assert_eq!(s.enabled_count(), 0);
        assert!(s.validate("sk-anything").is_none());
        for key in ["sk-anything", "anything", "", "sk-"] {
            assert!(
                matches!(
                    s.validate_request(key, "gpt-4o", None),
                    Err(ApiKeyError::Invalid)
                ),
                "空库必须 fail-closed 拒绝 {key:?}"
            );
        }
    }

    /// 最后一把启用 Key 的判定：只在「目标可用且它是唯一可用」时为 true。
    #[test]
    fn would_drop_last_enabled_tracks_usable_keys() {
        let s = key_store();
        assert!(
            !s.would_drop_last_enabled("missing"),
            "未知 id 不占用保护名额"
        );

        let first = s.generate("first").unwrap();
        assert_eq!(s.enabled_count(), 1);
        assert!(
            s.would_drop_last_enabled(&first.id),
            "唯一可用 Key 删除/停用必须被保护"
        );

        let second = s.generate("second").unwrap();
        assert_eq!(s.enabled_count(), 2);
        assert!(!s.would_drop_last_enabled(&first.id));
        assert!(!s.would_drop_last_enabled(&second.id));

        // 停用第二把后，第一把重新成为最后一把
        s.update(&second.id, |k| k.status = "disabled".to_string())
            .unwrap();
        assert_eq!(s.enabled_count(), 1);
        assert!(s.would_drop_last_enabled(&first.id));
        // 已停用的 Key 自身不占用保护名额（删除它不减少可用 Key 数）
        assert!(
            !s.would_drop_last_enabled(&second.id),
            "已停用 Key 不应被保护"
        );
    }

    /// 过期 Key 不算「可用」，不应阻止删除/停用（否则会逼用户保留死钥匙）。
    #[test]
    fn expired_key_does_not_count_as_usable() {
        let s = key_store();
        let expired = s.generate("expired").unwrap();
        s.update(&expired.id, |k| {
            k.expires_at = Some(chrono::Utc::now().timestamp() - 60);
        })
        .unwrap();
        assert_eq!(s.enabled_count(), 0);
        assert!(!s.would_drop_last_enabled(&expired.id));

        let live = s.generate("live").unwrap();
        assert_eq!(s.enabled_count(), 1);
        assert!(s.would_drop_last_enabled(&live.id));
    }

    #[test]
    fn clone_key_inherits_config_with_new_secret_and_resets_usage() {
        let s = key_store();
        let opts = CreateApiKeyOptions {
            name: "源令牌".to_string(),
            user_id: None,
            group: "vip".to_string(),
            allowed_models: Some(vec!["gpt-4o".to_string()]),
            allowed_providers: Some(vec!["openai_compatible".to_string()]),
            allowed_accounts: Some(vec!["acc-1".to_string()]),
            allowed_routing_groups: Some(vec!["rg-1".to_string()]),
            expires_at: Some(chrono::Utc::now().timestamp() + 3600),
            quota_limit: Some(5000),
            ip_limit: Some(vec!["127.0.0.1".to_string()]),
            max_concurrent: Some(4),
            provider_list_mode: "allow".to_string(),
            account_list_mode: "deny".to_string(),
            routing_group_list_mode: "deny".to_string(),
            model_list_mode: "allow".to_string(),
            custom_key: None,
        };
        let original = s.generate_with_options(opts.clone()).unwrap();
        // 原 Key 设置部分已用额度，验证克隆不带过来
        s.update(&original.id, |k| {
            k.used_quota = 200;
        })
        .unwrap();

        let cloned = s.clone_key(&original.id).expect("clone_key");
        assert_ne!(cloned.id, original.id);
        assert_ne!(cloned.key, original.key);
        assert!(cloned.key.starts_with("sk-"));
        assert!(cloned.name.contains("副本"));
        assert_eq!(cloned.group, "vip");
        assert_eq!(cloned.quota_limit, Some(5000));
        assert_eq!(cloned.max_concurrent, Some(4));
        assert_eq!(cloned.allowed_accounts, original.allowed_accounts);
        assert_eq!(
            cloned.allowed_routing_groups,
            original.allowed_routing_groups
        );
        assert_eq!(cloned.account_list_mode, "deny");
        assert_eq!(cloned.routing_group_list_mode, "deny");
        assert_eq!(cloned.provider_list_mode, "allow");
        assert_eq!(cloned.model_list_mode, "allow");
        assert_eq!(cloned.used_quota, 0);
        assert!(cloned.reservations.is_empty());
        assert!(cloned.is_enabled());
        // 新密钥可鉴权，且对应克隆出的 id
        let validated = s.validate(&cloned.key).expect("validate cloned secret");
        assert_eq!(validated.id, cloned.id);

        assert!(s.clone_key("nonexistent-id").is_err());
    }

    /// `model_list_mode` allow/deny/空名单三态与 `normalize_list_mode` 归一口径。
    #[test]
    fn allows_model_respects_list_mode() {
        let s = key_store();
        let base = s.generate("model-mode").unwrap();
        let listed = Some(vec!["GPT-4o".to_string()]);

        for mode in ["", "allow", "ALLOW"] {
            let k = ApiKey {
                allowed_models: listed.clone(),
                model_list_mode: mode.to_string(),
                ..base.clone()
            };
            assert!(k.allows_model("gpt-4o"), "mode={mode:?} 白名单内放行");
            assert!(!k.allows_model("claude-3"), "mode={mode:?} 白名单外拒绝");
        }

        for mode in ["deny", "Deny", " DENY "] {
            let k = ApiKey {
                allowed_models: listed.clone(),
                model_list_mode: mode.to_string(),
                ..base.clone()
            };
            assert!(!k.allows_model("gpt-4o"), "mode={mode:?} 黑名单内拒绝");
            assert!(!k.allows_model("GPT-4O"), "黑名单匹配大小写不敏感");
            assert!(k.allows_model("claude-3"), "mode={mode:?} 黑名单外放行");
        }

        // None / Some([]) 在 deny 下同样是「不限制」（与 account_list_mode 口径一致）
        for list in [None, Some(vec![])] {
            let k = ApiKey {
                allowed_models: list,
                model_list_mode: "deny".to_string(),
                ..base.clone()
            };
            assert!(k.allows_model("gpt-4o"));
            assert!(k.allows_model("claude-3"));
        }

        // 数据面鉴权入口 validate_request 端到端走修复后的 allows_model
        let opts = CreateApiKeyOptions {
            name: "deny-req".to_string(),
            user_id: None,
            group: "default".to_string(),
            allowed_models: Some(vec!["banned-model".to_string()]),
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: "deny".to_string(),
            custom_key: None,
        };
        let k = s.generate_with_options(opts).unwrap();
        assert!(matches!(
            s.validate_request(&k.key, "banned-model", None),
            Err(ApiKeyError::ModelNotAllowed(_))
        ));
        assert!(s.validate_request(&k.key, "other-model", None).is_ok());
    }

    /// `provider_list_mode` allow/deny/空名单三态及白名单视图 `provider_filter`。
    #[test]
    fn provider_list_mode_allow_deny_and_filter_view() {
        let s = key_store();
        let base = s.generate("provider-mode").unwrap();

        let allow = ApiKey {
            allowed_providers: Some(vec!["anthropic".to_string()]),
            provider_list_mode: "allow".to_string(),
            ..base.clone()
        };
        assert!(allow.allows_provider("anthropic"));
        assert!(!allow.allows_provider("gemini"));
        assert!(allow.has_provider_filter());
        assert_eq!(
            allow.provider_filter().as_deref(),
            Some(&["anthropic".to_string()][..])
        );

        let deny = ApiKey {
            allowed_providers: Some(vec!["anthropic".to_string()]),
            provider_list_mode: "DENY".to_string(),
            ..base.clone()
        };
        assert!(!deny.allows_provider("anthropic"));
        assert!(deny.allows_provider("gemini"));
        assert!(deny.has_provider_filter());
        assert!(
            deny.provider_filter().is_none(),
            "deny 模式不得把黑名单作为白名单视图返回"
        );

        // 空名单在 deny 下不限制，且 provider_filter 为 None
        for list in [None, Some(vec![])] {
            let k = ApiKey {
                allowed_providers: list,
                provider_list_mode: "deny".to_string(),
                ..base.clone()
            };
            assert!(k.allows_provider("anthropic"));
            assert!(!k.has_provider_filter());
            assert!(k.provider_filter().is_none());
        }
    }
}
