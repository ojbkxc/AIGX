// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 网络搜索的批量编排（搜索 + 抓取）。
//!
//! ── 搜索 ────────────────────────────────────────────────────
//! queries 1~10 条，可并发；每条 query 并发后台选中的**全部**提供商，单条
//! query 内先合并各家重复来源；跨 query 再按全局编号去重（上限来自
//! `ToolConfig::max_global_sources`，默认 200，可在设置页调）。
//! 部分上游失败时返回成功结果 + warnings；全部 query 失败时由 HTTP 层回错误
//! 状态。响应形状与上游 Skill 端点逐字段一致。
//!
//! ── 抓取 ────────────────────────────────────────────────────
//! urls 1~10 条，保持输入顺序，尽量部分成功；只接受公网 http/https。

use serde_json::{json, Value};

use super::normalize::{
    dedupe_strings, deduplicate_sources, normalize_fetch_urls, truncate_query,
    web_source_dedup_key, SourceDraft, FETCH_NOTICE, MAX_BATCH_ITEMS, SEARCH_NOTICE,
};
use super::providers;
use super::ToolServices;
use crate::api::auth::ApiKey;

/// 搜索词超出该来源字数上限时的处理（A2A `LongQueryPolicy` 同义同值）。
///
/// 三档对应设置页「搜索词超长处理」：截断后搜索（默认）/ 跳过该来源 / 直接报错。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LongQueryPolicy {
    Truncate,
    Skip,
    Error,
}

impl LongQueryPolicy {
    pub fn parse(value: &str) -> Self {
        match value {
            "skip" => Self::Skip,
            "error" => Self::Error,
            _ => Self::Truncate,
        }
    }
}

/// 按策略处理「query 超出来源字数上限」（A2A `search::apply_query_policy` 同行为）。
///
/// `max_chars = None`（来源没申报上限）一律原样放行——这是唯一不会误伤的分支。
pub(super) fn apply_query_policy(
    query: &str,
    max_chars: Option<usize>,
    policy: LongQueryPolicy,
) -> Result<String, SearchError> {
    let Some(max_chars) = max_chars else {
        return Ok(query.to_string());
    };
    if query.chars().count() <= max_chars {
        return Ok(query.to_string());
    }
    match policy {
        LongQueryPolicy::Truncate => Ok(truncate_query(query, max_chars)),
        LongQueryPolicy::Skip => Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            format!("搜索词超过 {max_chars} 个字符上限，已跳过"),
        )),
        LongQueryPolicy::Error => Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            format!("该搜索来源最多接受 {max_chars} 个字符"),
        )),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchErrorCode {
    InvalidProviderKey,
    QuotaExhausted,
    RateLimited,
    TimedOut,
    NoResults,
    ProviderUnavailable,
    Configuration,
    InvalidInput,
    PermissionDenied,
}

impl SearchErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidProviderKey => "invalid_provider_key",
            Self::QuotaExhausted => "quota_exhausted",
            Self::RateLimited => "rate_limited",
            Self::TimedOut => "timed_out",
            Self::NoResults => "no_results",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::Configuration => "configuration",
            Self::InvalidInput => "invalid_input",
            Self::PermissionDenied => "permission_denied",
        }
    }

    pub fn http_status(self) -> u16 {
        match self {
            Self::InvalidInput => 400,
            Self::PermissionDenied => 403,
            Self::QuotaExhausted => 402,
            Self::RateLimited => 429,
            Self::Configuration => 503,
            Self::TimedOut => 504,
            _ => 502,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SearchError {
    pub code: SearchErrorCode,
    pub message: String,
    /// 上游声明的额度/限流恢复时间（毫秒时间戳，`None` = 未识别）。
    pub reset_at: Option<i64>,
}

impl SearchError {
    pub fn new(code: SearchErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            reset_at: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct FetchErrorItem {
    pub url: String,
    pub code: SearchErrorCode,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct FetchPageDraft {
    pub requested_url: String,
    pub title: String,
    pub url: String,
    pub published_date: Option<String>,
    pub providers: Vec<String>,
    pub content: String,
}

impl FetchPageDraft {
    pub fn from_source(requested_url: String, source: SourceDraft) -> Self {
        Self {
            requested_url,
            title: source.title,
            url: source.url,
            published_date: source.published_date,
            providers: source.providers,
            content: source.content,
        }
    }
}

fn source_json(number: usize, source: &SourceDraft) -> Value {
    json!({
        "number": number,
        "title": source.title,
        "url": source.url,
        "publishedDate": source.published_date,
        "providers": source.providers,
        "content": source.content,
    })
}

/// 校验 queries / urls 的批量入参（1~10 条非空字符串）。
pub fn batch_items(values: Option<&Value>, field: &str) -> Result<Vec<String>, SearchError> {
    let Some(items) = values.and_then(Value::as_array) else {
        return Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            format!("{field} must contain between 1 and {MAX_BATCH_ITEMS} strings"),
        ));
    };
    if items.is_empty() || items.len() > MAX_BATCH_ITEMS {
        return Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            format!("{field} must contain between 1 and {MAX_BATCH_ITEMS} strings"),
        ));
    }
    let result: Vec<String> = items
        .iter()
        .map(|item| item.as_str().map(str::trim).unwrap_or("").to_string())
        .collect();
    if result.iter().any(String::is_empty) {
        return Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            format!("{field} must contain only non-empty strings"),
        ));
    }
    Ok(result)
}

struct QueryOutcome {
    query: String,
    sources: Vec<SourceDraft>,
    error: Option<SearchError>,
    warnings: Vec<String>,
}

/// 一个可执行的搜索来源（密钥型）。
///
/// 密钥由请求层按需轮换解密（`providers::search`），这里只记 provider 名。
#[derive(Clone, Debug)]
struct SearchSource {
    provider: String,
}

impl SearchSource {
    fn provider(&self) -> &str {
        &self.provider
    }

    async fn search(
        &self,
        services: &ToolServices,
        client: &reqwest::Client,
        query: &str,
        timeout: u64,
        policy: LongQueryPolicy,
    ) -> Result<Vec<SourceDraft>, SearchError> {
        // 字数上限与条数上限都来自 provider meta（四家内置源）；没有 meta 的
        // 来源两处都是 None/兜底值，策略不介入。
        let provider = self.provider.as_str();
        let meta = providers::api_provider_meta(provider);
        let effective =
            apply_query_policy(query, meta.and_then(|item| item.max_query_chars), policy)?;
        let config = services.load();
        let entry = config.providers.get(provider).cloned().unwrap_or_default();
        let limit = providers::effective_max_results(provider, entry.max_results)
            .unwrap_or(super::normalize::MAX_QUERY_RESULT_LIMIT);
        providers::search(services, client, provider, &effective, timeout, limit).await
    }
}

#[allow(clippy::too_many_arguments)] // v3.5.1 对齐加 policy 后为 7 参；打包成结构体属签名设计变更，留给该模块负责人（此处只保留语义）
async fn search_one_query(
    services: &ToolServices,
    client: &reqwest::Client,
    query: String,
    sources_to_use: &[SearchSource],
    timeout: u64,
    policy: LongQueryPolicy,
    skipped: &[String],
) -> QueryOutcome {
    let calls = sources_to_use.iter().map(|source| async {
        (
            source.provider(),
            source
                .search(services, client, &query, timeout, policy)
                .await,
        )
    });
    let outcomes = futures::future::join_all(calls).await;
    let mut warnings = skipped.to_vec();
    let mut sources = Vec::new();
    let mut first_error: Option<SearchError> = None;
    let mut all_failed = true;
    for (provider, outcome) in outcomes {
        match outcome {
            Ok(items) => {
                all_failed = false;
                sources.extend(items);
            }
            Err(error) => {
                warnings.push(format!(
                    "{}: {}",
                    super::provider_display_name(provider),
                    error.message
                ));
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
    }
    let sources = deduplicate_sources(sources);
    if sources.is_empty() {
        let code = if all_failed {
            first_error
                .as_ref()
                .map(|error| error.code)
                .unwrap_or(SearchErrorCode::ProviderUnavailable)
        } else {
            SearchErrorCode::NoResults
        };
        let message = if all_failed {
            "All configured search providers failed for this query"
        } else {
            "No configured search provider returned results for this query"
        };
        return QueryOutcome {
            query,
            sources: Vec::new(),
            error: Some(SearchError::new(code, message)),
            warnings,
        };
    }
    QueryOutcome {
        query,
        sources,
        error: None,
        warnings,
    }
}

pub struct SearchRun {
    pub payload: Value,
    pub successful: usize,
}

/// 跨 query 的全局编号与去重（纯函数，单测直接覆盖）。
///
/// `max_global_sources` 来自配置（设置页「单次汇总总条数上限」），不再写死 100。
fn assemble_searches(
    outcomes: Vec<QueryOutcome>,
    max_global_sources: usize,
) -> (Vec<Value>, usize) {
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut next_number = 1usize;
    let mut searches = Vec::new();
    let mut successful = 0usize;

    for item in outcomes {
        if let Some(error) = item.error {
            let mut entry = json!({
                "query": item.query,
                "results": [],
                "error": { "code": error.code.as_str(), "message": error.message },
            });
            if !item.warnings.is_empty() {
                entry["warnings"] = json!(item.warnings);
            }
            searches.push(entry);
            continue;
        }
        successful += 1;
        let mut results = Vec::new();
        let mut duplicates = Vec::new();
        for draft in item.sources {
            let key = web_source_dedup_key(&draft.url);
            let existing = if key.is_empty() {
                None
            } else {
                index.get(&key).copied()
            };
            if existing.is_some() || next_number > max_global_sources {
                duplicates.push(draft);
            } else {
                let number = next_number;
                next_number += 1;
                if !key.is_empty() {
                    index.insert(key, number);
                }
                results.push((number, draft));
            }
        }
        let mut entry = json!({
            "query": item.query,
            "results": results
                .iter()
                .map(|(number, source)| source_json(*number, source))
                .collect::<Vec<_>>(),
        });
        if !item.warnings.is_empty() {
            entry["warnings"] = json!(item.warnings);
        }
        if !duplicates.is_empty() {
            entry["duplicateResultsMergedIntoSources"] = Value::Array(
                duplicates
                    .iter()
                    .map(|source| {
                        json!({
                            "title": source.title,
                            "url": source.url,
                            "publishedDate": source.published_date,
                            "providers": source.providers,
                            "content": source.content,
                        })
                    })
                    .collect(),
            );
        }
        searches.push(entry);
    }
    (searches, successful)
}

/// 网关 Key 的 provider scope 判定：`None`（无网关 Key 的内部/管理调用）= 不限；
/// 有 Key 时严格走 `ApiKey::allows_provider`（allow / deny 名单模式、空名单不限）。
pub(crate) fn provider_allowed_by_key(api_key: Option<&ApiKey>, provider: &str) -> bool {
    api_key.map_or(true, |key| key.allows_provider(provider))
}

/// 按网关 Key 的 provider scope 过滤搜索候选来源：被排除的来源既不会执行，
/// 也不会作为其它来源不可用时的兜底被选中。
pub(crate) fn scoped_search_selection(
    selection: &[String],
    api_key: Option<&ApiKey>,
) -> Vec<String> {
    selection
        .iter()
        .filter(|provider| provider_allowed_by_key(api_key, provider.as_str()))
        .cloned()
        .collect()
}

/// 执行一次批量搜索。
///
/// 搜索来源全部是管理员配置的密钥型提供商；网关 Key 有 provider scope 时，
/// 只允许名单内的搜索来源参与（deny 模式排除名单内来源），scope 不允许的
/// 来源绝不执行也不作兜底；无网关 Key（内部调用）行为与此前一致。
pub async fn run_search(
    services: &ToolServices,
    client: &reqwest::Client,
    queries: Vec<String>,
    api_key: Option<&ApiKey>,
) -> Result<SearchRun, SearchError> {
    let queries: Vec<String> = queries
        .into_iter()
        .map(|query| query.trim().to_string())
        .collect();
    if queries.iter().any(String::is_empty) {
        return Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            "Query strings must not be empty",
        ));
    }
    let queries = dedupe_strings(queries);

    let config = services.load();
    let timeout = config
        .timeouts
        .get(super::WEB_SEARCH_SERVICE_ID)
        .copied()
        .unwrap_or(30)
        .clamp(super::TIMEOUT_MIN_SECONDS, super::TIMEOUT_MAX_SECONDS);
    // 两个搜索行为参数一次取齐：来源上限进入去重编号，超长策略进入单来源分发。
    let max_global_sources = config.max_global_sources;
    let policy = LongQueryPolicy::parse(&config.long_query_policy);
    let mut sources = Vec::new();
    let mut skipped = Vec::new();
    let scoped_selection = scoped_search_selection(&config.selection.search, api_key);
    // 一批请求只取一次配置快照；只遍历 scope 允许的候选来源。
    for provider in &scoped_selection {
        let entry = config.providers.get(provider).cloned().unwrap_or_default();
        if !entry.enabled {
            continue;
        }
        if !super::provider_keys::has_keys(&entry) {
            skipped.push(format!(
                "{}: 提供商尚未配置有效密钥",
                super::provider_display_name(provider)
            ));
            continue;
        }
        sources.push(SearchSource {
            provider: provider.clone(),
        });
    }
    if sources.is_empty() {
        if !config.selection.search.is_empty()
            && scoped_selection.len() < config.selection.search.len()
        {
            return Err(SearchError::new(
                SearchErrorCode::PermissionDenied,
                "Provider scope denied: 当前网关 Key 的 provider scope 不允许使用已配置的搜索提供商",
            ));
        }
        return Err(SearchError::new(
            SearchErrorCode::Configuration,
            if skipped.is_empty() {
                "没有已启用并配置好的搜索来源".into()
            } else {
                skipped.join("；")
            },
        ));
    }
    let active: Vec<String> = sources
        .iter()
        .map(|source| source.provider().to_string())
        .collect();
    let outcomes = futures::future::join_all(queries.iter().cloned().map(|query| {
        search_one_query(services, client, query, &sources, timeout, policy, &skipped)
    }))
    .await;

    let (searches, successful) = assemble_searches(outcomes, max_global_sources);
    Ok(SearchRun {
        payload: json!({
            "notice": SEARCH_NOTICE,
            "providers": active,
            "searches": searches,
        }),
        successful,
    })
}

pub struct FetchRun {
    pub payload: Value,
    pub successful: usize,
}

/// 执行一次批量抓取。
pub async fn run_fetch(
    services: &ToolServices,
    client: &reqwest::Client,
    urls: Vec<String>,
    api_key: Option<&ApiKey>,
) -> Result<FetchRun, SearchError> {
    let provider = services.load().selection.fetch;
    if !provider_allowed_by_key(api_key, &provider) {
        return Err(SearchError::new(
            SearchErrorCode::PermissionDenied,
            format!(
                "Provider scope denied: 当前网关 Key 的 provider scope 不允许配置的抓取提供商 \"{provider}\""
            ),
        ));
    }
    if !super::is_fetch_provider(&provider) || !super::configured_provider(services, &provider) {
        return Err(SearchError::new(
            SearchErrorCode::Configuration,
            format!(
                "Configured fetch provider \"{provider}\" is not enabled or not configured with an API key"
            ),
        ));
    }

    let (accepted, rejected) = normalize_fetch_urls(urls);
    if accepted.is_empty() {
        return Err(SearchError::new(
            SearchErrorCode::InvalidInput,
            "All provided URLs were rejected (only public http/https URLs are allowed)",
        ));
    }
    let normalized: Vec<String> = accepted
        .iter()
        .map(|(_, normalized)| normalized.clone())
        .collect();
    let timeout = super::timeout_seconds(services, super::WEB_SEARCH_SERVICE_ID);
    let (pages, mut errors) =
        providers::fetch(services, client, &provider, &normalized, timeout).await?;
    let by_normalized: std::collections::HashMap<&str, &str> = accepted
        .iter()
        .map(|(input, normalized)| (normalized.as_str(), input.as_str()))
        .collect();
    let mut numbered = Vec::new();
    for page in pages {
        let number = numbered.len() + 1;
        let requested_url = by_normalized
            .get(page.url.as_str())
            .map(|input| (*input).to_string())
            .unwrap_or_else(|| page.requested_url.clone());
        numbered.push(json!({
            "number": number,
            "requestedUrl": requested_url,
            "title": page.title,
            "url": page.url,
            "publishedDate": page.published_date,
            "providers": page.providers,
            "content": page.content,
        }));
    }
    for error in &mut errors {
        if let Some(input) = by_normalized.get(error.url.as_str()) {
            error.url = (*input).to_string();
        }
    }
    let mut payload = json!({
        "notice": FETCH_NOTICE,
        "provider": provider,
        "pages": numbered,
    });
    if !errors.is_empty() {
        payload["errors"] = Value::Array(
            errors
                .iter()
                .map(|error| {
                    json!({
                        "url": error.url,
                        "code": error.code.as_str(),
                        "message": error.message,
                    })
                })
                .collect(),
        );
    }
    if !rejected.is_empty() {
        payload["rejectedUrls"] = json!(rejected);
    }
    Ok(FetchRun {
        payload,
        successful: numbered.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn batch_items_validates_shape() {
        assert!(batch_items(None, "queries").is_err());
        assert!(batch_items(Some(&json!([])), "queries").is_err());
        assert!(batch_items(Some(&json!(["a", "", "b"])), "queries").is_err());
        let ok = batch_items(Some(&json!([" a ", "b"])), "queries").unwrap();
        assert_eq!(ok, vec!["a", "b"]);
        let too_many: Vec<String> = (0..11).map(|i| i.to_string()).collect();
        assert!(batch_items(Some(&json!(too_many)), "queries").is_err());
    }

    fn draft(url: &str, provider: &str, content: &str) -> SourceDraft {
        SourceDraft {
            title: url.to_string(),
            url: url.to_string(),
            published_date: None,
            providers: vec![provider.to_string()],
            content: content.to_string(),
        }
    }

    #[test]
    fn assemble_searches_numbers_and_dedupes_across_queries() {
        let outcomes = vec![
            QueryOutcome {
                query: "q1".into(),
                sources: vec![
                    draft("https://example.com/a", "Tavily", "body a"),
                    draft("https://example.com/b", "Tavily", "body b"),
                ],
                error: None,
                warnings: vec!["skip1".into()],
            },
            QueryOutcome {
                query: "q2".into(),
                sources: vec![
                    // 跨 query 重复（末尾斜杠 / www 归一后同键）
                    draft("https://www.example.com/a/", "Querit", "body a2"),
                    draft("https://example.com/c", "Querit", "body c"),
                ],
                error: None,
                warnings: Vec::new(),
            },
        ];
        let (searches, successful) = assemble_searches(outcomes, 200);
        assert_eq!(successful, 2);
        assert_eq!(searches[0]["results"].as_array().unwrap().len(), 2);
        assert_eq!(searches[0]["warnings"], json!(["skip1"]));
        // q2 的 /a 重复 → 只保留 /c，编号接续为 3
        let second = searches[1]["results"].as_array().unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0]["number"], 3);
        assert_eq!(
            searches[1]["duplicateResultsMergedIntoSources"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn assemble_searches_reports_error_entries() {
        let outcomes = vec![QueryOutcome {
            query: "q".into(),
            sources: Vec::new(),
            error: Some(SearchError::new(SearchErrorCode::RateLimited, "slow down")),
            warnings: Vec::new(),
        }];
        let (searches, successful) = assemble_searches(outcomes, 200);
        assert_eq!(successful, 0);
        assert_eq!(searches[0]["error"]["code"], "rate_limited");
    }

    #[test]
    fn error_codes_map_to_http_status() {
        assert_eq!(SearchErrorCode::InvalidInput.http_status(), 400);
        assert_eq!(SearchErrorCode::PermissionDenied.http_status(), 403);
        assert_eq!(SearchErrorCode::RateLimited.http_status(), 429);
        assert_eq!(SearchErrorCode::Configuration.http_status(), 503);
        assert_eq!(SearchErrorCode::TimedOut.http_status(), 504);
        assert_eq!(SearchErrorCode::ProviderUnavailable.http_status(), 502);
    }

    fn key_with_provider_scope(list: Option<Vec<&str>>, mode: &str) -> ApiKey {
        serde_json::from_value(json!({
            "id": "k-scope",
            "key": "sk-scope",
            "name": "k-scope",
            "created_at": 0,
            "allowed_providers": list,
            "provider_list_mode": mode,
        }))
        .unwrap()
    }

    fn test_services() -> (tempfile::TempDir, ToolServices) {
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let services = ToolServices::new(store);
        (dir, services)
    }

    fn configure_provider(services: &ToolServices, provider: &str, enabled_with_key: bool) {
        services
            .update(|cfg| {
                cfg.selection.search = vec![provider.to_string()];
                cfg.selection.fetch = provider.to_string();
                let entry = cfg.providers.entry(provider.to_string()).or_default();
                entry.enabled = enabled_with_key;
                entry.keys = if enabled_with_key {
                    vec![crate::tool_services::ProviderKeyConfig {
                        id: "k1".to_string(),
                        encrypted_key: "enc1:dummy-test-key".to_string(),
                        key_hint: String::new(),
                        updated_at: 0,
                        limits: Default::default(),
                    }]
                } else {
                    Vec::new()
                };
            })
            .unwrap();
    }

    #[test]
    fn provider_scope_pure_filter_allow_deny_and_unrestricted() {
        // None key（内部/管理调用）= 不限
        let selection = vec!["tavily".to_string(), "querit".to_string()];
        assert_eq!(scoped_search_selection(&selection, None), selection);

        // allow 名单内放行、名单外拒绝且不回落
        let allow_key = key_with_provider_scope(Some(vec!["tavily"]), "allow");
        assert!(provider_allowed_by_key(Some(&allow_key), "tavily"));
        assert!(!provider_allowed_by_key(Some(&allow_key), "querit"));
        assert_eq!(
            scoped_search_selection(&selection, Some(&allow_key)),
            vec!["tavily".to_string()]
        );

        // deny 黑名单内拒绝、名单外放行
        let deny_key = key_with_provider_scope(Some(vec!["tavily"]), "deny");
        assert!(!provider_allowed_by_key(Some(&deny_key), "tavily"));
        assert!(provider_allowed_by_key(Some(&deny_key), "querit"));
        assert_eq!(
            scoped_search_selection(&selection, Some(&deny_key)),
            vec!["querit".to_string()]
        );

        // None / 空名单即使在 deny 模式也不限
        for list in [None, Some(Vec::new())] {
            let k = key_with_provider_scope(list, "deny");
            assert_eq!(scoped_search_selection(&selection, Some(&k)), selection);
        }
    }

    #[tokio::test]
    async fn run_search_and_fetch_enforce_key_provider_scope_without_network() {
        let client = crate::test_http_client();
        let allow_urls = || vec!["https://example.com/page".to_string()];

        // 场景 1：提供商已启用且配置了密钥 —— scope 拒绝必须在发网络请求前返回 403。
        let (_dir, services) = test_services();
        configure_provider(&services, "tavily", true);

        let deny_key = key_with_provider_scope(Some(vec!["tavily"]), "deny");
        let err = run_fetch(&services, &client, allow_urls(), Some(&deny_key))
            .await
            .err()
            .expect("deny 名单内的 fetch provider 必须拒绝");
        assert_eq!(err.code, SearchErrorCode::PermissionDenied);
        assert_eq!(err.code.http_status(), 403);
        let err = run_search(
            &services,
            &client,
            vec!["rust".to_string()],
            Some(&deny_key),
        )
        .await
        .err()
        .expect("deny 名单内的 search provider 必须拒绝");
        assert_eq!(err.code, SearchErrorCode::PermissionDenied);

        let allow_miss = key_with_provider_scope(Some(vec!["querit"]), "allow");
        let err = run_fetch(&services, &client, allow_urls(), Some(&allow_miss))
            .await
            .err()
            .expect("allow 名单外的 fetch provider 必须拒绝");
        assert_eq!(err.code, SearchErrorCode::PermissionDenied);
        let err = run_search(
            &services,
            &client,
            vec!["rust".to_string()],
            Some(&allow_miss),
        )
        .await
        .err()
        .expect("allow 名单外的 search provider 必须拒绝");
        assert_eq!(err.code, SearchErrorCode::PermissionDenied);

        // 场景 2：提供商未启用（不触发网络调用）—— scope 放行时必须通过 scope 门进入配置校验，
        // 返回 Configuration（503）而不是 PermissionDenied（403）；内部 None key 同样不受限。
        let (_dir2, disabled_services) = test_services();
        configure_provider(&disabled_services, "tavily", false);
        let allow_hit = key_with_provider_scope(Some(vec!["tavily"]), "allow");
        let err = run_fetch(&disabled_services, &client, allow_urls(), Some(&allow_hit))
            .await
            .err()
            .expect("未启用 provider 应报配置错误");
        assert_eq!(err.code, SearchErrorCode::Configuration);
        let err = run_search(
            &disabled_services,
            &client,
            vec!["rust".to_string()],
            Some(&allow_hit),
        )
        .await
        .err()
        .expect("未启用 provider 应报配置错误");
        assert_eq!(err.code, SearchErrorCode::Configuration);

        let deny_other = key_with_provider_scope(Some(vec!["querit"]), "deny");
        let err = run_fetch(&disabled_services, &client, allow_urls(), Some(&deny_other))
            .await
            .err()
            .expect("deny 名单外的 provider 应放行过 scope 门");
        assert_eq!(err.code, SearchErrorCode::Configuration);

        let err = run_fetch(&disabled_services, &client, allow_urls(), None)
            .await
            .err()
            .expect("无 key 内部调用不应被 scope 拒绝");
        assert_eq!(err.code, SearchErrorCode::Configuration);
    }
}
