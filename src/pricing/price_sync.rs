//! 价格同步 — 定期从上游拉取最新模型定价并同步到本地 `PricingStore`。
//!
//! 参照 burncloud `crates/router/src/price_sync.rs` 的多源优先级设计：
//! 1. 本地覆盖配置（`pricing.override.json`，最高优先级）
//! 2. 远程定价仓库（GitHub 主 + Gitee 镜像回退）
//!    - 启动快路径：本地已有定价且非强制 → 跳过远程
//!    - 周期同步（forced=true）：始终拉取远程
//!
//! 适配 AIGX 单 crate + FileStore 架构：远程 JSON 解析为 `RemotePricingConfig`，
//! 逐条 upsert 到 `PricingStore`（不引入 burncloud 的多币种/分层定价复杂度）。

#![allow(dead_code)] // 价格周期同步（预留，未启动）
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use reqwest::Client;
use serde::{Deserialize, Serialize};

use super::ModelPrice;
use super::PricingStore;

/// HTTP 客户端超时（秒）。
const HTTP_CLIENT_TIMEOUT_SECS: u64 = 30;
/// 默认远程同步间隔（秒，24 小时）。
pub const DEFAULT_REMOTE_SYNC_INTERVAL_SECS: u64 = 86400;

/// AIGX 官方定价仓库（GitHub raw）。
pub const AIGX_PRICES_URL: &str =
    "https://raw.githubusercontent.com/AIGX/pricing_data/main/pricing.json";
/// Gitee 镜像（CN 环境回退）。
pub const AIGX_PRICES_URL_GITEE: &str = "https://gitee.com/AIGX/pricing_data/raw/main/pricing.json";

/// 同步结果统计。
#[derive(Debug, Clone, Default)]
pub struct SyncResult {
    /// 已同步模型数
    pub models_synced: usize,
    /// 失败模型数
    pub errors: usize,
    /// 数据来源标识
    pub source: String,
}

/// 价格同步配置。
#[derive(Debug, Clone)]
pub struct PriceSyncConfig {
    /// 本地覆盖配置文件路径
    pub override_config_path: PathBuf,
    /// 远程定价仓库主 URL（通常 GitHub）
    pub remote_url: String,
    /// 主 URL 失败时的回退 URL（如 Gitee 镜像）
    pub remote_url_fallback: Option<String>,
    /// 是否启用远程同步
    pub remote_sync_enabled: bool,
    /// 远程同步间隔（秒）
    pub remote_sync_interval_secs: u64,
}

impl Default for PriceSyncConfig {
    fn default() -> Self {
        Self {
            override_config_path: PathBuf::from("conf/pricing.override.json"),
            remote_url: AIGX_PRICES_URL.to_string(),
            remote_url_fallback: Some(AIGX_PRICES_URL_GITEE.to_string()),
            remote_sync_enabled: true,
            remote_sync_interval_secs: DEFAULT_REMOTE_SYNC_INTERVAL_SECS,
        }
    }
}

/// 远程定价 JSON 单条目格式。
///
/// 期望远程 `pricing.json` 形如：
/// ```json
/// {
///   "models": [
///     {"model_name": "gpt-4", "input_price": 0.03, "output_price": 0.06, "price_type": "token"}
///   ]
/// }
/// ```
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RemotePricingConfig {
    #[serde(default)]
    pub models: Vec<RemoteModelPrice>,
}

/// 远程定价单条目。所有价格字段都是 `Option`：
/// `None` 表示「远端未提供该字段」，同步时保留本地已配置的值，而不是用 0/默认值覆盖。
/// 这是 P0 修复的关键——此前 `count_price` 硬编码 `None`、`price_type` 直接取远端
/// 默认 `"token"`，手动「价格同步」会把管理员配好的按次价/缓存价清空、把 free/count
/// 重置成 token。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteModelPrice {
    pub model_name: String,
    /// 输入价：token 型为 CNY/百万 token，count 型为 CNY/次。`None` = 未提供。
    #[serde(default)]
    pub input_price: Option<f64>,
    /// 输出价：CNY/百万 token。`None` = 未提供。
    #[serde(default)]
    pub output_price: Option<f64>,
    /// 计价类型（token/count/free）。`None` = 未提供，合并时保留本地值；
    /// 本地也没有时回落 `"token"`。
    #[serde(default)]
    pub price_type: Option<String>,
    /// 缓存价：CNY/百万 token。`None` = 未提供，合并时保留本地值。
    #[serde(default)]
    pub cache_price: Option<f64>,
    /// 按次价：CNY/次。`None` = 未提供，合并时保留本地值（远端通常不提供此字段，
    /// 因此管理员配置的按次价不会被同步抹掉）。
    #[serde(default)]
    pub count_price: Option<f64>,
}

fn default_price_type() -> String {
    "token".to_string()
}

impl RemoteModelPrice {
    /// 转为本地 `ModelPrice`，**按字段与本地已有条目合并**：
    /// 远端提供了的字段覆盖本地，远端未提供的字段（`None`）保留本地值；
    /// 本地也没有（新模型）时用 0 / `"token"` 兜底。
    ///
    /// 时间戳：保留本地 `created_at`（upsert 在 0 时补 now），`updated_at` 交给
    /// `PricingStore::upsert_price` 刷新。
    fn merge_with_local(&self, local: Option<&ModelPrice>) -> ModelPrice {
        ModelPrice {
            model_name: self.model_name.clone(),
            input_price: self
                .input_price
                .or(local.map(|l| l.input_price))
                .unwrap_or(0.0),
            output_price: self
                .output_price
                .or(local.map(|l| l.output_price))
                .unwrap_or(0.0),
            cache_price: self.cache_price.or(local.and_then(|l| l.cache_price)),
            count_price: self.count_price.or(local.and_then(|l| l.count_price)),
            price_type: self
                .price_type
                .clone()
                .or_else(|| local.map(|l| l.price_type.clone()))
                .unwrap_or_else(default_price_type),
            // 官方价与上下架是管理员本地维护的展示/运营字段，远程价格同步不覆盖：
            // 本地有则保留，新模型用 None / 默认上架兜底。
            official_input_price: local.and_then(|l| l.official_input_price),
            official_output_price: local.and_then(|l| l.official_output_price),
            official_cache_price: local.and_then(|l| l.official_cache_price),
            listed: local.map(|l| l.listed).unwrap_or(true),
            created_at: local.map(|l| l.created_at).unwrap_or(0),
            updated_at: 0,
        }
    }
}

/// 价格同步服务 — 多源优先级同步到 `PricingStore`。
pub struct PriceSyncService {
    store: Arc<PricingStore>,
    http_client: Client,
    config: PriceSyncConfig,
    /// 上次成功远程同步时间
    last_remote_sync: Option<DateTime<Utc>>,
}

impl PriceSyncService {
    /// 用默认配置构造。
    pub fn new(store: Arc<PricingStore>) -> Self {
        Self::with_config(store, PriceSyncConfig::default())
    }

    /// 用自定义配置构造。
    pub fn with_config(store: Arc<PricingStore>, config: PriceSyncConfig) -> Self {
        let http_client = Client::builder()
            .timeout(std::time::Duration::from_secs(HTTP_CLIENT_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|e| {
                tracing::warn!("按超时构建 HTTP 客户端失败，回退默认: {e}");
                Client::new()
            });
        Self {
            store,
            http_client,
            config,
            last_remote_sync: None,
        }
    }

    /// 按优先级同步所有源。
    ///
    /// - `forced=false`（启动）：本地已有定价 → 跳过远程
    /// - `forced=true`（周期/手动）：始终拉取远程
    ///
    /// 远程失败时：本地有定价 → 优雅降级返回 Ok；本地空 → 重试 3 次（5s/15s/30s）后返回 Err。
    pub async fn sync_all(&mut self, forced: bool) -> anyhow::Result<SyncResult> {
        // 1. 本地覆盖（最高优先级，始终检查）
        if let Some(config) = self.load_local_override()? {
            tracing::info!("应用本地覆盖定价配置...");
            return self.apply_remote_config(&config, "local_override").await;
        }

        // 2. 启动快路径：本地已有定价且非强制 → 跳过远程
        if !forced {
            let local_count = self.store.list_prices().len();
            if local_count > 0 {
                tracing::info!(
                    models = local_count,
                    "本地已有定价，跳过远程同步（启动快路径）"
                );
                return Ok(SyncResult {
                    source: "local_cache".to_string(),
                    ..Default::default()
                });
            }
        }

        // 3. 远程拉取 + 冷启动重试
        if !self.config.remote_sync_enabled {
            tracing::info!("远程同步已禁用");
            return Ok(SyncResult {
                source: "disabled".to_string(),
                ..Default::default()
            });
        }

        const RETRY_DELAYS_SECS: &[u64] = &[5, 15, 30];
        let mut last_err: Option<anyhow::Error> = None;
        for (attempt, &delay) in RETRY_DELAYS_SECS.iter().enumerate() {
            match self.sync_remote_prices().await {
                Ok(result) => {
                    self.last_remote_sync = Some(Utc::now());
                    return Ok(result);
                }
                Err(e) => {
                    if attempt < RETRY_DELAYS_SECS.len() - 1 {
                        tracing::warn!(
                            attempt = attempt + 1,
                            delay_secs = delay,
                            error = %e,
                            "远程定价同步失败，重试中..."
                        );
                        tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
                    }
                    last_err = Some(e);
                }
            }
        }

        let err = last_err.ok_or_else(|| anyhow::anyhow!("重试后 last_err 必然被设置"))?;
        let local_count = self.store.list_prices().len();
        if local_count > 0 {
            tracing::warn!(
                error = %err,
                models = local_count,
                "远程同步全部重试失败，沿用本地已有定价"
            );
            return Ok(SyncResult {
                source: "local_fallback".to_string(),
                ..Default::default()
            });
        }

        tracing::error!(
            error = %err,
            "FATAL: 远程定价不可达且本地无定价，请检查网络或预置本地定价"
        );
        Err(err)
    }

    /// 加载本地覆盖配置文件。
    fn load_local_override(&self) -> anyhow::Result<Option<RemotePricingConfig>> {
        let path = &self.config.override_config_path;
        if !path.exists() {
            return Ok(None);
        }
        let content = std::fs::read_to_string(path)?;
        let config: RemotePricingConfig = serde_json::from_str(&content)?;
        Ok(Some(config))
    }

    /// 把远程配置逐条 upsert 到 `PricingStore`。
    pub async fn apply_remote_config(
        &self,
        config: &RemotePricingConfig,
        source: &str,
    ) -> anyhow::Result<SyncResult> {
        let mut result = SyncResult {
            source: source.to_string(),
            ..Default::default()
        };

        let mut identities = HashMap::new();
        for remote in &config.models {
            *identities
                .entry(remote.model_name.trim().to_ascii_lowercase())
                .or_insert(0usize) += 1;
        }
        for remote in &config.models {
            let name = remote.model_name.trim();
            if name.is_empty() || identities[&name.to_ascii_lowercase()] > 1 {
                result.errors += 1;
                continue;
            }
            // Merge under the catalog lock so missing remote fields preserve the
            // latest local values rather than a stale admin edit snapshot.
            match self
                .store
                .edit_price(&remote.model_name, |local| remote.merge_with_local(local))
            {
                Ok(_) => result.models_synced += 1,
                Err(e) => {
                    tracing::error!("upsert 定价失败 (model={}): {}", remote.model_name, e);
                    result.errors += 1;
                }
            }
        }

        tracing::info!(
            "从 {} 同步了 {} 个模型定价（{} 个错误）",
            source,
            result.models_synced,
            result.errors
        );
        Ok(result)
    }

    /// 从远程仓库同步（含 Gitee 回退）。
    ///
    /// 包含模型数量骤降保护：新数据模型数 < 旧数据 50% 时告警。
    async fn sync_remote_prices(&self) -> anyhow::Result<SyncResult> {
        let response = self.fetch_remote_config().await?;
        let config: RemotePricingConfig = serde_json::from_str(&response)
            .map_err(|e| anyhow::anyhow!("解析远程定价 JSON 失败: {e}"))?;

        // 模型数量骤降保护
        let prev_count = self.store.list_prices().len();
        let new_count = config.models.len();
        if prev_count > 0 && new_count * 2 < prev_count {
            tracing::warn!(
                prev_models = prev_count,
                new_models = new_count,
                "远程定价模型数比本地少 >50% — 可能数据异常"
            );
        }

        self.apply_remote_config(&config, "remote").await
    }

    /// 拉取远程定价，主 URL 失败时回退镜像。
    async fn fetch_remote_config(&self) -> anyhow::Result<String> {
        match self
            .http_client
            .get(&self.config.remote_url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
        {
            Ok(response) => crate::net_guard::read_text_bounded(response, 16 * 1024 * 1024)
                .await
                .map_err(anyhow::Error::msg),
            Err(e) => {
                if let Some(fallback_url) = &self.config.remote_url_fallback {
                    tracing::warn!(
                        primary_url = %self.config.remote_url,
                        error = %e,
                        "主 URL 失败，尝试回退镜像"
                    );
                    let response = self
                        .http_client
                        .get(fallback_url)
                        .send()
                        .await?
                        .error_for_status()?;
                    crate::net_guard::read_text_bounded(response, 16 * 1024 * 1024)
                        .await
                        .map_err(anyhow::Error::msg)
                } else {
                    Err(e.into())
                }
            }
        }
    }

    /// 上次远程同步时间。
    pub fn last_remote_sync(&self) -> Option<DateTime<Utc>> {
        self.last_remote_sync
    }

    // ── 配置访问器/设置器（供管理 API 用） ─────────────────────────

    /// 获取当前配置快照。
    pub fn config(&self) -> &PriceSyncConfig {
        &self.config
    }

    /// 设置是否启用远程同步。
    pub fn set_remote_sync_enabled(&mut self, enabled: bool) {
        self.config.remote_sync_enabled = enabled;
    }

    /// 设置远程定价 URL。
    pub fn set_remote_url(&mut self, url: String) {
        self.config.remote_url = url;
    }

    /// 设置回退 URL。
    pub fn set_remote_url_fallback(&mut self, url: Option<String>) {
        self.config.remote_url_fallback = url;
    }

    /// 设置远程同步间隔（秒）。
    pub fn set_remote_sync_interval(&mut self, secs: u64) {
        self.config.remote_sync_interval_secs = secs;
    }

    /// 启动后台周期同步任务（每小时检查一次）。
    pub fn start_periodic_sync(self: Arc<Self>, interval_secs: u64) {
        tokio::spawn(async move {
            let mut interval =
                tokio::time::interval(tokio::time::Duration::from_secs(interval_secs));
            loop {
                interval.tick().await;
                // 取可变借用：通过 Arc::get_mut 仅当唯一引用时可用；
                // 这里服务封装为 Arc 共享，采用内部同步逻辑（无 &mut 需求）。
                // 简化：直接调用 sync_remote_prices 的等价路径——
                // 由于 last_remote_sync 字段非关键，此处仅触发拉取并 apply。
                if let Err(e) = Self::periodic_tick(&self).await {
                    tracing::warn!("周期定价同步失败: {e}");
                }
            }
        });
    }

    /// 周期同步单次执行（内部辅助，不修改 last_remote_sync）。
    async fn periodic_tick(self: &Arc<Self>) -> anyhow::Result<()> {
        let response = self.fetch_remote_config().await?;
        let config: RemotePricingConfig = serde_json::from_str(&response)
            .map_err(|e| anyhow::anyhow!("解析远程定价 JSON 失败: {e}"))?;
        self.apply_remote_config(&config, "periodic").await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::FileStore;
    use tempfile::TempDir;

    fn pricing_store() -> Arc<PricingStore> {
        Arc::new(PricingStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        ))))
    }

    #[test]
    fn remote_merge_into_empty_uses_remote_fields() {
        // 本地无条目：远端全字段照写，缺失字段回落 0 / "token"。
        let remote = RemoteModelPrice {
            model_name: "gpt-4".to_string(),
            input_price: Some(0.03),
            output_price: Some(0.06),
            price_type: Some("token".to_string()),
            cache_price: Some(0.015),
            count_price: None,
        };
        let local = remote.merge_with_local(None);
        assert_eq!(local.model_name, "gpt-4");
        assert!((local.input_price - 0.03).abs() < 1e-9);
        assert!((local.output_price - 0.06).abs() < 1e-9);
        assert_eq!(local.price_type, "token");
        assert_eq!(local.cache_price, Some(0.015));
        assert_eq!(local.count_price, None);
        // 时间戳由 upsert 补齐
        assert_eq!(local.created_at, 0);
        assert_eq!(local.updated_at, 0);
    }

    #[test]
    fn remote_merge_preserves_local_fields_when_remote_missing() {
        // P0 核心：远端只提供 input/output（典型上游数据），本地管理员配的
        // count_price / cache_price / price_type=free 必须被保留，不能被清空/重置。
        let mut local = ModelPrice::new("m", 10.0, 20.0);
        local.cache_price = Some(1.5);
        local.count_price = Some(0.8);
        local.price_type = "free".to_string();
        local.created_at = 12345;
        let remote = RemoteModelPrice {
            model_name: "m".to_string(),
            input_price: Some(12.0),
            output_price: Some(24.0),
            price_type: None, // 远端未提供
            cache_price: None,
            count_price: None,
        };
        let merged = remote.merge_with_local(Some(&local));
        assert!(
            (merged.input_price - 12.0).abs() < 1e-9,
            "远端提供的字段覆盖本地"
        );
        assert!((merged.output_price - 24.0).abs() < 1e-9);
        assert_eq!(merged.cache_price, Some(1.5), "远端缺失 → 保留本地缓存价");
        assert_eq!(merged.count_price, Some(0.8), "远端缺失 → 保留本地按次价");
        assert_eq!(merged.price_type, "free", "远端缺失 → 保留本地计价类型");
        assert_eq!(merged.created_at, 12345, "created_at 保留本地");
    }

    #[test]
    fn remote_merge_remote_fields_override_local() {
        // 远端显式提供字段时覆盖本地（含 price_type / count_price）。
        let local = ModelPrice::new("m", 10.0, 20.0);
        let remote = RemoteModelPrice {
            model_name: "m".to_string(),
            input_price: Some(1.0),
            output_price: None,
            price_type: Some("count".to_string()),
            cache_price: None,
            count_price: Some(2.5),
        };
        let merged = remote.merge_with_local(Some(&local));
        assert!((merged.input_price - 1.0).abs() < 1e-9);
        assert!(
            (merged.output_price - 20.0).abs() < 1e-9,
            "远端缺省 → 本地值"
        );
        assert_eq!(merged.price_type, "count");
        assert_eq!(merged.count_price, Some(2.5));
    }

    #[tokio::test]
    async fn apply_remote_config_upserts_to_store() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        let svc = PriceSyncService::new(store.clone());
        let config = RemotePricingConfig {
            models: vec![
                RemoteModelPrice {
                    model_name: "gpt-4".to_string(),
                    input_price: Some(0.03),
                    output_price: Some(0.06),
                    price_type: Some("token".to_string()),
                    cache_price: None,
                    count_price: None,
                },
                RemoteModelPrice {
                    model_name: "dall-e".to_string(),
                    input_price: Some(0.04),
                    output_price: Some(0.0),
                    price_type: Some("count".to_string()),
                    cache_price: None,
                    count_price: None,
                },
            ],
        };
        let result = svc.apply_remote_config(&config, "test").await.unwrap();
        assert_eq!(result.models_synced, 2);
        assert_eq!(result.errors, 0);
        assert_eq!(result.source, "test");

        // 验证写入 store
        let p = store.get_price("gpt-4").unwrap();
        assert!((p.input_price - 0.03).abs() < 1e-9);
        let p2 = store.get_price("dall-e").unwrap();
        assert_eq!(p2.price_type, "count");
    }

    /// P0 端到端：同步前本地已配按次价/缓存价/free，远端只给 input/output，
    /// 同步后这些字段必须原样保留。
    #[tokio::test]
    async fn apply_remote_config_preserves_admin_fields_on_sync() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        let mut local = ModelPrice::new("keep-me", 10.0, 20.0);
        local.cache_price = Some(1.2);
        local.count_price = Some(0.9);
        local.price_type = "free".to_string();
        store.upsert_price(local).unwrap();

        let svc = PriceSyncService::new(store.clone());
        let config = RemotePricingConfig {
            models: vec![RemoteModelPrice {
                model_name: "keep-me".to_string(),
                input_price: Some(11.0),
                output_price: Some(22.0),
                price_type: None,
                cache_price: None,
                count_price: None,
            }],
        };
        svc.apply_remote_config(&config, "remote").await.unwrap();

        let p = store.get_price("keep-me").unwrap();
        assert!((p.input_price - 11.0).abs() < 1e-9, "远端 input 覆盖");
        assert!((p.output_price - 22.0).abs() < 1e-9);
        assert_eq!(p.cache_price, Some(1.2), "缓存价不得被同步清空");
        assert_eq!(p.count_price, Some(0.9), "按次价不得被同步清空");
        assert_eq!(p.price_type, "free", "free 不得被重置为 token");
    }

    #[tokio::test]
    async fn apply_remote_config_skips_empty_model_name() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        let svc = PriceSyncService::new(store);
        let config = RemotePricingConfig {
            models: vec![RemoteModelPrice {
                model_name: "".to_string(),
                input_price: Some(0.0),
                output_price: Some(0.0),
                price_type: Some("token".to_string()),
                cache_price: None,
                count_price: None,
            }],
        };
        let result = svc.apply_remote_config(&config, "test").await.unwrap();
        assert_eq!(result.models_synced, 0);
        assert_eq!(result.errors, 1);
    }

    #[tokio::test]
    async fn remote_collisions_do_not_replace_or_relist_a_local_row() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        let mut existing = ModelPrice::new("Local-Price", 1.0, 2.0);
        existing.listed = false;
        existing.official_input_price = Some(5.0);
        store.upsert_price(existing).unwrap();
        let svc = PriceSyncService::new(store.clone());
        let ambiguous: RemotePricingConfig = serde_json::from_str(
            r#"{"models":[{"model_name":" local-price ","input_price":9.0},{"model_name":"LOCAL-PRICE","input_price":10.0}]}"#,
        )
        .unwrap();
        let result = svc.apply_remote_config(&ambiguous, "test").await.unwrap();
        assert_eq!(result.models_synced, 0);
        assert_eq!(result.errors, 2);
        assert_eq!(store.get_price("local-price").unwrap().input_price, 1.0);

        let single: RemotePricingConfig = serde_json::from_str(
            r#"{"models":[{"model_name":" local-price ","input_price":3.0}]}"#,
        )
        .unwrap();
        let result = svc.apply_remote_config(&single, "test").await.unwrap();
        assert_eq!(result.models_synced, 1);
        let updated = store.get_price("local-price").unwrap();
        assert_eq!(updated.model_name, "Local-Price");
        assert_eq!(updated.input_price, 3.0);
        assert_eq!(updated.official_input_price, Some(5.0));
        assert!(!updated.listed);
    }

    #[tokio::test]
    async fn sync_all_startup_fast_path_skips_remote() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        // 预置一条定价
        store
            .upsert_price(ModelPrice::new("gpt-4", 0.03, 0.06))
            .unwrap();
        let mut svc = PriceSyncService::new(store);
        // forced=false 且本地有定价 → 走快路径，不触网
        let result = svc.sync_all(false).await.unwrap();
        assert_eq!(result.source, "local_cache");
    }

    #[tokio::test]
    async fn sync_all_local_override_takes_priority() {
        crate::install_rustls_provider_for_tests();
        let store = pricing_store();
        let mut config = PriceSyncConfig::default();
        // 写一个临时覆盖文件
        let dir = TempDir::new().unwrap();
        let override_path = dir.path().join("override.json");
        std::fs::write(
            &override_path,
            r#"{"models":[{"model_name":"override-model","input_price":0.5,"output_price":1.0,"price_type":"token"}]}"#,
        )
        .unwrap();
        config.override_config_path = override_path;
        // 禁用远程避免触网
        config.remote_sync_enabled = false;

        let mut svc = PriceSyncService::with_config(store.clone(), config);
        let result = svc.sync_all(true).await.unwrap();
        assert_eq!(result.source, "local_override");
        assert_eq!(result.models_synced, 1);
        let p = store.get_price("override-model").unwrap();
        assert!((p.input_price - 0.5).abs() < 1e-9);
    }

    #[test]
    fn remote_pricing_config_parses_json() {
        let json = r#"{
            "models": [
                {"model_name": "a", "input_price": 0.01, "output_price": 0.02},
                {"model_name": "b", "input_price": 0.0, "output_price": 0.0, "price_type": "count"}
            ]
        }"#;
        let config: RemotePricingConfig = serde_json::from_str(json).unwrap();
        assert_eq!(config.models.len(), 2);
        // 缺省 price_type → None（合并时回退本地或 "token"），不再强制默认 "token"
        assert_eq!(config.models[0].price_type, None);
        assert_eq!(config.models[1].price_type.as_deref(), Some("count"));
        // 缺省价格字段 → None（合并时保留本地）
        assert_eq!(config.models[0].cache_price, None);
        assert_eq!(config.models[0].count_price, None);
    }

    #[test]
    fn price_sync_config_default_urls() {
        let cfg = PriceSyncConfig::default();
        assert_eq!(cfg.remote_url, AIGX_PRICES_URL);
        assert_eq!(
            cfg.remote_url_fallback.as_deref(),
            Some(AIGX_PRICES_URL_GITEE)
        );
        assert!(cfg.remote_sync_enabled);
        assert_eq!(
            cfg.remote_sync_interval_secs,
            DEFAULT_REMOTE_SYNC_INTERVAL_SECS
        );
    }
}
