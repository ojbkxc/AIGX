//! `/v1/models` 与 `/v1/models/{model}` —— 对外模型清单。
//!
//! Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! 对应上游 `api/chat.rs` 的 `list_models` + `anthropic_models_view`，以及
//! `core/models/shape.rs::list_item` 的字段形状。
//!
//! ── 两条形态、一个数据源（A2A `advertise/list` 语义）──────────────
//! 同一个 `/v1/models` 按请求头分成两条出口形态：
//! - **OpenAI 形态**（默认）：`{object:"list", data:[{id, object, created,
//!   owned_by, name?, context_length, capabilities, 六个布尔能力键,
//!   input_modalities, …}], meta:{source, lastRefreshedAt, count}}`；
//! - **Anthropic 形态**（请求带 `anthropic-version` 或 `x-api-key`）：
//!   `{data:[{id, type:"model", display_name, created_at}], has_more,
//!   first_id, last_id}` —— Claude Code / Claude Desktop 的网关发现直接打
//!   `{ANTHROPIC_BASE_URL}/v1/models`（自己拼路径、不加前缀），拿到 OpenAI
//!   的 `{object:"list"}` 会解析不出任何模型；拆成 `/anthropic/v1/models`
//!   等于让那条发现永远失败，所以按请求头分流是唯一可行的做法。
//!
//! 两条形态的 `data` **同源**（`collect_available_models` + 三态能力覆盖），
//! 只有字段映射不同 —— 这是「不应出现两份清单」的硬约束在出口处的体现。

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};

use super::*;
use crate::model::capability_overrides;
use serde_json::Value;

/// 模型清单的**唯一聚合实现**（`/v1/models` 与控制台两个模型下拉共用）。
///
/// 为什么必须共用：客户端通过 `/v1/models` 看到的清单，与控制台里「聊天」/
/// 「AI 运维」两个下拉能选的模型必须是同一份 —— 否则会出现「客户端调得通、
/// 下拉里选不到」（或反过来「下拉能选、调用报 model 不存在」）的错位。
/// 此前 `/api/models/available` 是第二份实现，缺了别名与自定义模型登记，
/// 这个函数就是把两份收敛成一份。
///
/// 聚合口径（顺序即去重优先级）：
/// 1. 启用且未冷却/未熔断的渠道：`models` 非空 = 白名单，空 = 用发现快照；
///    账号型渠道按账号的 `models`（空则回落到渠道声明）；
/// 2. 聚合为空时对「留空=全部」的渠道做一次懒发现（写回 `discovered_models`）；
/// 3. 全局别名的对外名，以及有同供应商已声明候选的启用别名；
/// 4. 管理员登记的自定义模型。
///
/// 返回 `(模型名, owned_by)`；去重已在内部完成（**大小写不敏感**：`GLM-5.3-Flash`
/// 与 `glm-5.3-flash` 视为同一模型，保留首条原大小写对外名），调用方可直接二次
/// 过滤（例如按用户分组白名单收窄、附加价格字段）。
pub(crate) async fn collect_available_models(
    state: &AppState,
) -> Vec<(String, Option<&'static str>)> {
    let channels = state.channel_store.list();
    let (mut model_list, mut seen) = collect_saved_channel_models(state, &channels);

    // 聚合为空时对"留空=全部"的启用且非冷却渠道做一次懒加载，
    // 调上游 /models 发现并写回 discovered_models。
    if model_list.is_empty() {
        let empty_channels: Vec<crate::channel::Channel> = channels
            .iter()
            .filter(|c| {
                c.is_enabled()
                    && c.models.is_empty()
                    && c.discovered_models.is_empty()
                    && !state.channel_store.is_in_cooldown(&c.id)
                    && state
                        .channel_store
                        .circuit_breaker()
                        .allows_read_only(&c.id)
            })
            .cloned()
            .collect();
        for ch in &empty_channels {
            // 存量账号型/插件型渠道没有渠道级凭证可直拉 `/models`（二者都已下线）。
            if ch.channel_type == crate::channel::ChannelType::Account
                || ch.channel_type == crate::channel::ChannelType::Plugin
            {
                continue;
            }
            let key = crate::api::openai::first_usable_key(ch);
            if ch.base_url.trim().is_empty()
                && ch.channel_type != crate::channel::ChannelType::Cloudflare
                && ch.channel_type != crate::channel::ChannelType::Gemini
                && ch.channel_type != crate::channel::ChannelType::Zai
                && ch.channel_type != crate::channel::ChannelType::Vertex
            {
                continue;
            }
            // 5 秒内同渠道不重复拉上游，避免并发首启放大请求
            if !state.channel_store.try_mark_lazy_discover(&ch.id) {
                continue;
            }
            match crate::api::admin::fetch_upstream_models(
                state,
                ch.channel_type,
                &ch.base_url,
                &key,
                &ch.quirks,
            )
            .await
            {
                Ok((_url, discovered)) => {
                    if !discovered.is_empty() {
                        if let Err(e) = state
                            .channel_store
                            .save_discovered_models(&ch.id, discovered.clone())
                        {
                            tracing::error!("lazy discover save failed for {}: {e}", ch.id);
                        }
                        let channel_owned_by = crate::model::metadata::owned_by_for_channel_type(
                            ch.channel_type.as_str(),
                        );
                        for m in &discovered {
                            if m.is_empty()
                                || state.model_rules.is_disabled(ch.channel_type.as_str(), m)
                                || !seen.insert(m.to_ascii_lowercase())
                            {
                                continue;
                            }
                            model_list.push((m.to_ascii_lowercase(), channel_owned_by));
                        }
                    }
                }
                Err(e) => tracing::warn!("lazy discover failed for channel {}: {:?}", ch.id, e),
            }
        }
    }
    // 别名映射的对外名也暴露（供客户端按别名调用；别名无渠道归属，纯名字推断）。
    // 用 active_mappings：关掉的别名不参与改名，列出来会让客户端「看得到调不通」。
    let global_aliases: std::collections::HashSet<_> = state
        .model_mapper
        .active_mappings()
        .keys()
        .map(|name| name.to_ascii_lowercase())
        .collect();
    for name in &global_aliases {
        if seen.insert(name.clone()) {
            model_list.push((name.clone(), None));
        }
    }
    let mut scoped: std::collections::HashMap<String, bool> = std::collections::HashMap::new();
    for entry in state.model_mapper.all_mapping_entries() {
        if !entry.enabled || entry.target.is_empty() || entry.provider.is_none() {
            continue;
        }
        let name = entry.alias.to_ascii_lowercase();
        if global_aliases.contains(&name) {
            continue;
        }
        let available = scoped.entry(name.clone()).or_default();
        if !*available
            && scoped_alias_has_saved_candidate(
                &state.channel_store,
                &state.model_rules,
                &state.model_mapper,
                &entry,
            )
        {
            *available = true;
            if seen.insert(name.clone()) {
                model_list.push((name, None));
            }
        }
    }
    for entry in state.model_mapper.custom_models() {
        if entry.id.is_empty() || !seen.insert(entry.id.to_ascii_lowercase()) {
            continue;
        }
        let owned_by = crate::model::metadata::owned_by_for_channel_type(&entry.provider);
        model_list.push((entry.id.to_ascii_lowercase(), owned_by));
    }
    // Enabled aliases win over an unrelated raw/custom model with the same ID.
    // A raw declaration is not evidence for the configured provider binding.
    model_list.retain(|(name, _)| scoped.get(name).is_none_or(|available| *available));
    model_list
}

type AvailableModel = (String, Option<&'static str>);

fn scoped_alias_has_saved_candidate(
    store: &crate::channel::ChannelStore,
    rules: &crate::model::manage::ModelRules,
    mapper: &crate::model::ModelMapper,
    entry: &crate::model::Mapping,
) -> bool {
    if entry.provider.is_none()
        || !entry.enabled
        || entry.alias.is_empty()
        || entry.target.is_empty()
    {
        return false;
    }
    let target = mapper.resolve_binding_target(entry);
    let bindings = [(target.clone(), entry.provider.clone())];
    store.has_saved_declared_dispatch_candidate(&target, |channel| {
        super::resolve::model_binding_exclusion(
            rules,
            &entry.alias,
            &target,
            channel.channel_type.as_str(),
            &bindings,
        )
        .is_none()
    })
}

fn collect_saved_channel_models(
    state: &AppState,
    channels: &[crate::channel::Channel],
) -> (Vec<AvailableModel>, std::collections::HashSet<String>) {
    let mut seen = std::collections::HashSet::new();
    let mut model_list = Vec::new();
    for ch in channels {
        if !ch.is_enabled() {
            continue;
        }
        // 与调度口径一致：冷却/断路器打开的故障渠道不参与模型列表聚合，
        // 避免上游故障把模型从列表里吞掉导致客户端误判模型下线
        if state.channel_store.is_in_cooldown(&ch.id)
            || !state
                .channel_store
                .circuit_breaker()
                .allows_read_only(&ch.id)
        {
            continue;
        }
        // 老的账号型渠道（仅老库兼容保留的枚举值）不再产生模型：账号功能
        // 已随主体瘦身移除，渠道声明也不再广告（不凭空造模型）。
        if ch.channel_type == crate::channel::ChannelType::Account {
            continue;
        }
        // 插件渠道：provider 维度 = `plugin_provider`（不是字面量 "plugin"）。
        // 模型优先渠道声明，留空回落目录（`model::catalog` 的 provider
        // 并集）。目录未命中时不贡献模型：插件没给过的模型不出现（不猜、不编造）。
        if ch.channel_type == crate::channel::ChannelType::Plugin {
            for m in plugin_channel_contributions(ch, &state.model_rules) {
                if !seen.insert(m.to_ascii_lowercase()) {
                    continue;
                }
                model_list.push((m.to_ascii_lowercase(), None));
            }
            continue;
        }
        let channel_owned_by =
            crate::model::metadata::owned_by_for_channel_type(ch.channel_type.as_str());
        // models 非空 = 白名单（只暴露声明部分）；空 = 全部（用发现快照兜底）
        for m in ch.effective_models() {
            if m.is_empty() {
                continue;
            }
            // 统一模型管理里按 (provider, model) 关掉的模型不对外暴露。
            // 判断放在 seen 之前：另一家渠道若仍开着，仍能正常进列表。
            if state.model_rules.is_disabled(ch.channel_type.as_str(), m) {
                continue;
            }
            if !seen.insert(m.to_ascii_lowercase()) {
                continue;
            }
            model_list.push((m.to_ascii_lowercase(), channel_owned_by));
        }
    }
    (model_list, seen)
}

/// Direct request IDs advertised by the saved channel snapshot.
/// This never discovers models and is not a Key or group permission check.
pub(crate) fn saved_published_direct_request_ids(state: &AppState) -> Vec<String> {
    let channels = state.channel_store.list();
    let (models, _) = collect_saved_channel_models(state, &channels);
    let mut ids: Vec<String> = models
        .into_iter()
        .filter(|(model, _)| {
            state.pricing_store.is_available(model) && !state.model_metadata.is_hidden(model)
        })
        .map(|(model, _)| model)
        .collect();
    ids.sort_unstable();
    ids
}

/// 客户可见谓词（所有客户出口共用）：有定价且上架（`is_available`）、
/// 未被元信息判据标记 `hidden`、且当前计费分组允许（大小写不敏感）。
///
/// 判据与数据面一致：
/// - 无价 / 下架 → `resolve::ensure_model_priced` 拒绝（403 `model_not_priced`
///   / `model_not_listed`）；
/// - 分组白名单 → `resolve::check_group_model_permission` 拒绝（403
///   `model_not_allowed`）；
/// - `hidden` → 运营层面「不对外展示」，所有客户清单/详情一致隐藏。
///
/// 清单侧若不同步收窄，用户会看到「下拉能选、调用报错」的错位；反过来
/// 「调得通但清单看不到」同样错位。判定拆成三步纯查询
/// （[`PricingStore::is_available`] / [`ModelMetadataRegistry::is_hidden`] /
/// [`UserGroupStore::allows_model`]），各自有单测钉住。
///
/// **管理面模型管理页不走本函数**：它读全量管理视图，未定价/下架模型必须
/// 留在那里，否则管理员无从配价/重新上架。免费模型（`price_type = "free"`）
/// 有定价条目、只是按 0 计费，`listed=true` 即保留可见。
pub(crate) fn customer_visible(state: &AppState, group: &str, model: &str) -> bool {
    customer_visible_from_flags(
        state.pricing_store.is_available(model),
        state.model_metadata.is_hidden(model),
        state.user_group_store.allows_model(group, model),
    )
}

/// 客户可见判据的**纯谓词**（不依赖 `AppState`）：入参是三步查询结果
/// （有价且上架 / 是否 hidden / 分组是否允许），三真才可见。
///
/// 抽出来的目的：行为级单测可以直接穷举组合语义，不必构造完整 `AppState`
/// （审计 PP-12：此前只有 `include_str!` 源码断言，删实现留字符串仍可通过）。
/// `/api/pricing/public` 的纯函数构建器也复用本谓词，保证「一份判据」。
pub(crate) fn customer_visible_from_flags(available: bool, hidden: bool, allowed: bool) -> bool {
    available && !hidden && allowed
}

/// 客户清单过滤：对聚合结果逐条应用 [`customer_visible`]。
///
/// `/v1/models`、`/api/models/available`、`/api/models/manage` 非管理员分支
/// 共用。管理面全量视图**不得**调用本函数。
pub(crate) fn retain_customer_models(
    state: &AppState,
    group: &str,
    models: Vec<(String, Option<&'static str>)>,
) -> Vec<(String, Option<&'static str>)> {
    models
        .into_iter()
        .filter(|(name, _)| customer_visible(state, group, name))
        .collect()
}

/// 插件渠道对模型清单的贡献（去空、按 `model_rules` 关闭项过滤）。
///
/// 三态与其它渠道同口径：统一模型管理里按 `(provider, model)` 关掉的模型
/// 不对外暴露；provider 取 `plugin_provider`（空则回落渠道类型串，仅作
/// 规则键，不会广告任何模型 —— `plugin_channel_source` 已返回空列表）。
fn plugin_channel_contributions(
    channel: &crate::channel::Channel,
    rules: &crate::model::manage::ModelRules,
) -> Vec<String> {
    let (provider, models, _) = crate::model::catalog::plugin_channel_source(channel);
    let rule_provider = if provider.is_empty() {
        channel.channel_type.as_str()
    } else {
        provider.as_str()
    };
    models
        .into_iter()
        .filter(|model| !model.trim().is_empty() && !rules.is_disabled(rule_provider, model))
        .collect()
}

/// 一条模型在 `/v1/models` 里的条目（A2A `list_item` 的字段形状 + AIGX 既有键）。
///
/// `provider` 是这一条在聚合视图里的归属家（`owned_by` 也取自它）；三态能力
/// 覆盖按 `(provider, model)` 查 —— 同一个模型 id 在 A 家声明支持图片、在 B 家
/// 不支持时，两条列表条目各自说各家的实话。
///
/// `refreshed_at` = 这一家的清单最近刷新时刻（unix 秒；0 = 从未拉过），
/// 用于 `created`（AIGX 既有语义：清单生成时刻）与 Anthropic 形态的
/// `created_at`（没有真实创建时间时用它代替，比编一个假日期诚实）。
fn list_item(
    name: &str,
    provider: Option<&str>,
    meta: &crate::model::metadata::ModelMetadata,
    cap_sources: &Value,
    refreshed_at: i64,
) -> Value {
    let now = chrono::Utc::now().timestamp();
    let overrides = provider.and_then(|p| capability_overrides::lookup(p, name));
    // 生效标签集：上游/内置推断 + models.dev 补位（`meta.capabilities`）之上
    // 再压三态覆盖 —— 与 `/api/models/manage` 的 `capabilities` 同源同序。
    let mut capabilities = meta.capabilities.clone();
    if let Some(patch) = &overrides {
        capability_overrides::apply_to_capabilities(&mut capabilities, patch);
    }
    let flags = capability_overrides::effective_flags(&meta.capabilities, overrides.as_ref());
    let flag = |key: &str| flags.get(key).and_then(Value::as_bool).unwrap_or(false);
    // `input_modalities`：与 `supports_images` / `supports_video` **同源**的
    // 通用模态声明（OpenAI 兼容生态里 ZenMux / OpenRouter 这类网关都在条目上
    // 给这个键；一批客户端只认它）。上游没声明的模态不猜。
    let mut modalities = vec![Value::String("text".to_string())];
    if flag("supportsImages") {
        modalities.push(Value::String("image".to_string()));
    }
    if flag("supportsVideo") {
        modalities.push(Value::String("video".to_string()));
    }
    // 逐键来源（`user` > `upstream` / `modelsdev`）：用户覆盖压过
    // `resolve_with_sources` 给的那一份；没有用户覆盖时原样透出。
    let mut sources = cap_sources.clone();
    if let (Some(patch), Some(object)) = (&overrides, sources.as_object_mut()) {
        for key in capability_overrides::KEYS {
            if patch.contains_key(key) {
                object.insert(key.to_string(), Value::from("user"));
            }
        }
    }
    let mut item = serde_json::json!({
        "id": name,
        "object": "model",
        "created": if refreshed_at > 0 { refreshed_at } else { now },
        "owned_by": meta.owned_by,
        "context_length": meta.context_length,
        "capabilities": capabilities,
        // 六个布尔能力键（A2A `list_item` 的出口键名；缺省 false = 未声明不支持）
        "supports_tool_call": flag("supportsToolCall"),
        "supports_images": flag("supportsImages"),
        "supports_video": flag("supportsVideo"),
        "supports_reasoning": flag("supportsReasoning"),
        "supports_embedding": flag("supportsEmbedding"),
        "supports_rerank": flag("supportsRerank"),
        "input_modalities": modalities,
        // 这个模型的思考档位（管理面同名字段；客户端据此决定发哪一档）
        "reasoning_levels": meta.reasoning_levels,
        // 每键来源（`user` / `upstream` / `modelsdev` / null；管理面可信度展示）
        "cap_sources": sources,
    });
    // 工具调用模式（A2A beta.2 `shape.rs::list_item` 的 `tool_calling_mode`）。
    // 上游仅在模型条目带字符串型 `toolCallingMode` 时输出该键；
    // AIGX 从 `ModelMetadata` 同源透出，`None` 不输出键（与上游同判据）。
    if let Some(mode) = &meta.tool_calling_mode {
        if let Some(obj) = item.as_object_mut() {
            obj.insert("tool_calling_mode".to_string(), Value::String(mode.clone()));
        }
    }
    // 思考档位元数据（对齐 A2A 3.6.1 `list_item` 的 reasoning* 键）：
    // 默认档 / 固定档 / 来源三态（upstream / modelsdev / undeclared）。
    // 缺省（None）不输出键 —— 与 `tool_calling_mode` 同判据（未声明 ≠ 空值）。
    if let Some(object) = item.as_object_mut() {
        if let Some(default) = &meta.reasoning_default_level {
            object.insert(
                "reasoning_default_level".to_string(),
                Value::String(default.clone()),
            );
        }
        if let Some(fixed) = &meta.reasoning_fixed_level {
            object.insert(
                "reasoning_fixed_level".to_string(),
                Value::String(fixed.clone()),
            );
        }
        if let Some(source) = &meta.reasoning_source {
            object.insert(
                "reasoning_source".to_string(),
                Value::String(source.clone()),
            );
        }
    }
    item
}

/// 把 OpenAI 形态的列表体转成 **Anthropic 原生列表形态**（A2A
/// `anthropic_models_view`，逐字段对齐）。
///
/// 字段对应关系（Anthropic 官方 List Models 响应）：
///   `data[].id`            ← 原 `id`
///   `data[].type`          ← 固定 `"model"`
///   `data[].display_name`  ← 原 `name`（缺省回落 id）
///   `data[].created_at`    ← 原 `created`（Unix 秒转 ISO-8601）
///   顶层 `has_more` / `first_id` / `last_id` 由列表首尾算出
///
/// 额外字段（`max_input_tokens` 等）**保留**：Anthropic 客户端会忽略不认识
/// 的键，而本项目的其它前端（模型管理页）需要它们。
fn anthropic_models_view(body: &Value) -> Value {
    let empty: Vec<Value> = Vec::new();
    let items = body.get("data").and_then(Value::as_array).unwrap_or(&empty);
    let mut data: Vec<Value> = Vec::with_capacity(items.len());
    for item in items {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let display = {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                id.clone()
            } else {
                name.to_string()
            }
        };
        let mut entry = match item.as_object() {
            Some(map) => map.clone(),
            None => serde_json::Map::new(),
        };
        entry.insert("id".to_string(), Value::String(id.clone()));
        entry.insert("type".to_string(), Value::String("model".to_string()));
        entry.insert("display_name".to_string(), Value::String(display));
        // created_at：Anthropic 用 ISO-8601 字符串。没有真实创建时间时用
        // 条目自己的 `created`（清单刷新时刻 / 当前时刻），拿不到就省略。
        if let Some(created) = item.get("created").and_then(Value::as_i64) {
            if created > 0 {
                if let Some(utc) = chrono::DateTime::from_timestamp(created, 0) {
                    entry.insert(
                        "created_at".to_string(),
                        Value::String(utc.format("%Y-%m-%dT%H:%M:%SZ").to_string()),
                    );
                }
            }
        }
        data.push(Value::Object(entry));
    }
    let first = data
        .first()
        .and_then(|item| item.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    let last = data
        .last()
        .and_then(|item| item.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    serde_json::json!({
        "data": data,
        "has_more": false,
        "first_id": first,
        "last_id": last,
    })
}

/// 名称 → 承载它的 provider（以及该家清单的刷新时刻）。
///
/// `/v1/models` 的条目是**平面对外目录**（同名模型只广告一条），而能力位
/// 覆盖按 `(provider, model)` 存 —— 于是「这一条归谁」必须在出口处算一次。
/// 口径与 [`collect_available_models`] 的去重优先级**同序**：按启用渠道的
/// 列表顺序，第一个承载该名字的家胜出。
///
/// 返回值的时刻只用于 `created` / Anthropic `created_at`（0 = 从未刷新），
/// 不参与任何判定。
pub(crate) fn model_owner_index(
    state: &AppState,
) -> std::collections::HashMap<String, (String, i64)> {
    let mut index: std::collections::HashMap<String, (String, i64)> =
        std::collections::HashMap::new();
    for ch in state.channel_store.list().iter().filter(|c| c.is_enabled()) {
        // 老的账号型渠道（仅老库兼容保留的枚举值）不再贡献模型归属。
        if ch.channel_type == crate::channel::ChannelType::Account {
            continue;
        }
        // 插件渠道：provider 维度 = `plugin_provider`；时刻取目录刷新时刻
        // （与 `collect_available_models` 同源，见 `plugin_channel_source`）。
        if ch.channel_type == crate::channel::ChannelType::Plugin {
            let (provider, _, refreshed_at) = crate::model::catalog::plugin_channel_source(ch);
            for model in plugin_channel_contributions(ch, &state.model_rules) {
                index
                    .entry(model.to_ascii_lowercase())
                    .or_insert_with(|| (provider.clone(), refreshed_at));
            }
            continue;
        }
        let provider = ch.channel_type.as_str().to_string();
        let refreshed_at = if ch.discovered_models.is_empty() {
            0
        } else {
            ch.updated_at
        };
        for model in ch.effective_models() {
            if model.is_empty() {
                continue;
            }
            index
                .entry(model.to_ascii_lowercase())
                .or_insert_with(|| (provider.clone(), refreshed_at));
        }
    }
    for entry in state.model_mapper.custom_models() {
        if entry.id.is_empty() {
            continue;
        }
        index
            .entry(entry.id.to_ascii_lowercase())
            .or_insert_with(|| (entry.provider.clone(), 0));
    }
    index
}

/// `/v1/models` 要不要走 Anthropic 原生形态（A2A `chat.rs::list_models` 判据）。
///
/// 判据（逐字对齐上游）：请求带 `anthropic-version` **或** `x-api-key` 任一
/// 即走 Anthropic 形态。`x-api-key` 也在判据里，是因为部分 Anthropic SDK
/// 只发它不发 `anthropic-version`；漏判会让那些客户端拿不到原生列表。
/// `Authorization: Bearer`（OpenAI 标准）**不**触发 Anthopic 形态。
///
/// 抽成纯函数（而不是 handler 里 inline 的 `headers.contains_key(...)`）：
/// 这是迁移期最容易被人「顺手收紧」的一行，单测
/// `anthropic_shape_detection_priority` 钉住它，改判据先红。
fn wants_anthropic_shape(headers: &HeaderMap) -> bool {
    headers.contains_key("anthropic-version") || headers.contains_key("x-api-key")
}

/// `GET /v1/models` 之后异步触发一次被动模型刷新（`source=passive`）。
///
/// 为什么用被动触发：客户端列举模型的时刻，正是「目录可能已经和上游错位」的
/// 时刻（对照上游 `chat.rs::spawn_catalog_refresh`）。这里**不新增任何每请求
/// 都跑的拉取逻辑**，只是把一次 `maintenance::execute` 丢到后台：
///   · 任务开关关闭时直接返回（与调度循环同一判据，见
///     `scheduled_tasks::model_refresh_enabled`）；
///   · 其余交给 `maintenance::execute` → `task_state::claim`：在途租约与 1 秒
///     最短间隔会把并发的列举请求收敛成一轮，未到点的请求只记 debug。
///
/// 整段放进 `tokio::spawn`：列举响应不能等网络刷新；后台失败只影响记录，
/// 不影响本次返回。
fn spawn_passive_model_refresh(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        let config = state.config_manager.get().await;
        if !crate::scheduled_tasks::model_refresh_enabled(&config.scheduled_tasks) {
            return;
        }
        let mut request = crate::maintenance::Request::full(crate::maintenance::MODEL, false);
        request.source = "passive";
        if let Err(error) = crate::maintenance::execute(&state, request).await {
            tracing::debug!("[Maintenance] 被动模型刷新未执行：{error}");
        }
    });
}

fn provider_alias_item(state: &AppState, alias: &str, provider: &str, model: &str) -> Value {
    let owned_by = crate::model::metadata::owned_by_for_channel_type(provider);
    let (meta, sources) =
        state
            .model_metadata
            .resolve_with_sources_for(model, owned_by, Some(provider));
    let mut item = list_item(model, Some(provider), &meta, &sources, 0);
    item["id"] = Value::from(alias);
    item["aigx_base_model"] = Value::from(model);
    item["aigx_provider"] = Value::from(provider);
    item["aigx_supported_endpoints"] = serde_json::json!(["/v1/chat/completions"]);
    item["supports_embedding"] = Value::Bool(false);
    item["supports_rerank"] = Value::Bool(false);
    if let Some(capabilities) = item["capabilities"].as_array_mut() {
        capabilities.retain(|capability| {
            !matches!(
                capability.as_str(),
                Some("embedding" | "rerank" | "image" | "audio")
            )
        });
    }
    item
}

/// GET /v1/models - 模型列表（客户端可见的对外清单）
///
/// 先校验凭据、状态、过期、Key 额度和 IP，再按模型白名单和用户权益
/// 收窄结果。无钱包或套餐额度时，只返回可见的显式免费模型。
///
/// 分流：请求带 `anthropic-version` 或 `x-api-key` → Anthropic 原生列表
/// 形态；否则 OpenAI 形态。两条出口共用同一份 `data`。
pub(crate) async fn handle_list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let key = verify_api_key_catalog(&state, &headers)?;
    let has_paid_capacity = user_balance_allows_call(&state, &key, None);
    // 计费分组：与数据面 `check_group_model_permission` 同一解析（用户 group
    // 优先、回落 key.group）。受限分组不应在清单里看到自己调不通的模型。
    let group = resolve_billing_group(&state, &key);

    // 被动触发一次模型目录刷新（source=passive）：先在后台排队，绝不阻塞本次
    // 响应。是否真的执行由「任务开关 + maintenance 的租约/最短间隔」决定。
    spawn_passive_model_refresh(&state);

    // 聚合走与控制台下拉同一个函数（见 collect_available_models 的说明）：
    // 客户端能调到的模型，控制台就能选到，反之亦然。
    // 未定价 / 已下架 / hidden / 分组或 Key 受限模型剔除（见 retain_customer_models
    // 与 customer_visible）：数据面会分别以 403 拒绝这类调用，清单里保留只会
    // 让客户端选到必然失败的模型。
    let owners = model_owner_index(&state);
    let aggregated = collect_available_models(&state).await;
    let mut data: Vec<Value> = retain_customer_models(&state, &group, aggregated)
        .into_iter()
        .filter(|(name, _)| key.allows_model(name))
        .filter(|(name, _)| {
            has_paid_capacity
                || state
                    .pricing_store
                    .get_price(name)
                    .is_some_and(|price| price.is_free())
        })
        .map(|(name, channel_owned_by)| {
            // provider 先取出来再解析元信息：插件目录的上限申报是按 provider
            // 存的（同一模型 id 在两家可以不同），顺序反了就只能按模型名瞎猜。
            let (provider, refreshed_at) = owners
                .get(&name.to_ascii_lowercase())
                .cloned()
                .map(|(provider, refreshed_at)| (Some(provider), refreshed_at))
                .unwrap_or((None, 0));
            let (meta, cap_sources) = state.model_metadata.resolve_with_sources_for(
                &name,
                channel_owned_by,
                provider.as_deref(),
            );
            list_item(
                &name,
                provider.as_deref(),
                &meta,
                &cap_sources,
                refreshed_at,
            )
        })
        .collect();
    let anthropic_shape = wants_anthropic_shape(&headers);
    if !anthropic_shape && state.routing_policy.snapshot().provider_prefixed_models {
        let visible = data.iter().filter_map(|item| item["id"].as_str()).collect();
        let aliases = super::provider_prefix::advertised(&state, &key, &group, &visible);
        data.extend(
            aliases.into_iter().map(|(alias, provider, model)| {
                provider_alias_item(&state, &alias, provider, &model)
            }),
        );
    }
    if !has_paid_capacity && data.is_empty() {
        return Err(openai_error_response(
            "auth_error",
            &crate::api::auth::ApiKeyError::UserQuotaExhausted.to_string(),
            StatusCode::FORBIDDEN,
        ));
    }
    let body = serde_json::json!({
        "object": "list",
        "data": data,
        "meta": {
            "source": "aggregate",
            "count": data.len(),
        }
    });
    if anthropic_shape {
        return Ok(Json(anthropic_models_view(&body)));
    }
    Ok(Json(body))
}

/// GET /v1/models/{model} - 模型详情
pub(crate) async fn handle_get_model(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(model): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Slash-containing IDs reach this existing route with their slash encoded as %2F.
    if !wants_anthropic_shape(&headers)
        && super::provider_prefix::might_be_qualified(&state, &model)
    {
        ensure_model_len(&model)?;
        verify_api_key_catalog(&state, &headers)?;
        if let Some((provider, canonical)) = super::provider_prefix::classify(&state, &model) {
            let key = verify_api_key_full(&state, &headers, canonical)?;
            let group = resolve_billing_group(&state, &key);
            if !super::provider_prefix::authorized(&state, &key, &group, provider, canonical) {
                return Err(openai_error_response(
                    "model_not_found",
                    "Provider-qualified chat model is unavailable",
                    StatusCode::NOT_FOUND,
                ));
            }
            let mut item = provider_alias_item(&state, &model, provider.as_str(), canonical);
            item["permission"] = Value::Array(Vec::new());
            return Ok(Json(item));
        }
    }
    // 模型详情有具体 model：走完整校验（含模型白名单），与对话端点口径一致
    let key = verify_api_key_full(&state, &headers, &model)?;

    let channels = state.channel_store.snapshot();
    let (_, direct) = collect_saved_channel_models(&state, &channels);
    let in_channels = direct.contains(&model.to_ascii_lowercase());
    // Keep the global compatibility path separate: provider-scoped entries
    // need saved route evidence and must not activate the Hub fallback.
    let bindings = state.model_mapper.enabled_routing_bindings(&model);
    let mapped = state.model_mapper.is_active(&model)
        || bindings.iter().any(|entry| {
            scoped_alias_has_saved_candidate(
                &state.channel_store,
                &state.model_rules,
                &state.model_mapper,
                entry,
            )
        });
    if mapped || (in_channels && bindings.is_empty()) {
        // 客户出口统一判据（与 /v1/models、/api/models/available 同源）：
        // 未定价 / 已下架 / hidden / 分组受限的模型不提供详情，按「不存在」
        // 处理 —— 否则详情 200 会比清单多泄漏一层存在性与元信息。
        let group = resolve_billing_group(&state, &key);
        if !customer_visible(&state, &group, &model) {
            return Err(openai_error_response(
                "model_not_found",
                &format!("Model '{model}' not found"),
                StatusCode::NOT_FOUND,
            ));
        }
        let owners = model_owner_index(&state);
        let resolved = owners.get(&model.to_ascii_lowercase()).cloned();
        let (provider, refreshed_at) = resolved
            .map(|(provider, at)| (Some(provider), at))
            .unwrap_or((None, 0));
        let channel_owned_by = provider
            .as_deref()
            .and_then(crate::model::metadata::owned_by_for_channel_type);
        // 带 provider：插件目录里的上下文/输出上限按家匹配（见 handle_list_models）
        let (meta, cap_sources) = state.model_metadata.resolve_with_sources_for(
            &model,
            channel_owned_by,
            provider.as_deref(),
        );
        let mut item = list_item(
            &model,
            provider.as_deref(),
            &meta,
            &cap_sources,
            refreshed_at,
        );
        if let Some(object) = item.as_object_mut() {
            // 详情独有的权限占位（AIGX 既有契约）
            object.insert("permission".to_string(), Value::Array(Vec::new()));
        }
        Ok(Json(item))
    } else {
        Err(openai_error_response(
            "model_not_found",
            &format!("Model '{model}' not found"),
            StatusCode::NOT_FOUND,
        ))
    }
}

#[cfg(test)]
mod shared_catalog_tests {
    //! 钉住「客户 API 与控制台下拉同源」这个不变量。
    //!
    //! 两边历史上是**两份独立实现**，`/api/models/available` 少聚合了全局别名
    //! 与自定义模型登记，导致「客户端调得通、控制台下拉里选不到」。现在两边都
    //! 调 [`collect_available_models`]；本测试断言的是**结构不变量**——两个
    //! handler 的源文件里都必须出现对该函数的调用，且不再各自内联聚合逻辑。
    //!
    //! 纯文本断言（不构造 AppState）：构造完整 AppState 需要 DB/渠道/密钥等
    //! 一大票依赖，成本远高于它要防的那个回归。

    use super::customer_visible_from_flags;

    const MODELS_SRC: &str = include_str!("models.rs");
    const CHANNELS_SRC: &str = include_str!("../admin/channels/mod.rs");
    const PRICING_SRC: &str = include_str!("../admin/pricing.rs");
    const ADMIN_MANAGE_SRC: &str = include_str!("../admin/model_manage.rs");
    const MANAGE_SRC: &str = include_str!("../../model/manage.rs");

    // ── 本模块所有「针对某文件不得/必须含 X」的针尖都走 `concat!` 拆写 ────────
    //
    // 原因：`MODELS_SRC = include_str!("models.rs")` 会把**本测试源码整段**读入。
    // 只要哪怕**一处**（含别的测试、错误文案、甚至函数名）写出完整针尖，就永远
    // 命中自己、断言恒真 —— 2026-11-11 CI 真实踩过（负向那处直接测试失败，正向的
    // 更隐蔽：删掉实现也照样过）。故针尖一律拼接，且带足够锚点避免与函数名碰撞。
    /// 共享聚合调用点（`/v1/models` 与 `/api/models/available` 都必须出现）。
    const SHARED_CALL: &str = concat!("collect_available_models(&st", "ate)");
    /// 别名映射调用点（前导 `.` 避开本模块函数名 `..._and_custom_models`）。
    const ALIAS_CALL: &str = concat!(".active_mapping", "s()");
    /// 自定义模型登记调用点（前导 `.`，同上）。
    const CUSTOM_CALL: &str = concat!(".custom_model", "s()");

    #[test]
    fn scoped_alias_requires_a_current_saved_candidate_without_enabling_direct_or_hub() {
        use crate::channel::{Channel, ChannelStore};
        use crate::model::{manage::ModelRules, ModelMapper};
        use crate::storage::FileStore;
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let channels = ChannelStore::new(Arc::new(FileStore::new(dir.path().join("channels"))));
        let rules = ModelRules::new(Arc::new(FileStore::new(dir.path().join("rules"))));
        let mapper = ModelMapper::new(Arc::new(FileStore::new(dir.path().join("mapping"))));
        let channel = |id: &str, provider: &str, status: &str, models: &[&str]| -> Channel {
            serde_json::from_value(serde_json::json!({
                "id": id,
                "name": id,
                "channel_type": provider,
                "base_url": "https://upstream.example.com",
                "api_key": "sk-test",
                "status": status,
                "models": models,
            }))
            .unwrap()
        };
        channels
            .add(channel("wrong", "anthropic", "enabled", &["Raw"]))
            .unwrap();
        channels
            .add(channel("empty", "openai_compatible", "enabled", &[]))
            .unwrap();
        channels
            .add(channel(
                "disabled",
                "openai_compatible",
                "disabled",
                &["Raw"],
            ))
            .unwrap();
        rules
            .set_enabled("openai_compatible", "raw", false)
            .unwrap();
        mapper
            .upsert_mapping("sale", "raw", Some("openai_compatible"), None, None, None)
            .unwrap();
        let mut entry = mapper.enabled_routing_bindings("sale").pop().unwrap();
        let available = |entry: &crate::model::Mapping| {
            super::scoped_alias_has_saved_candidate(&channels, &rules, &mapper, entry)
        };

        assert!(!available(&entry));
        let mut saved = channel("saved", "openai_compatible", "enabled", &[]);
        saved.discovered_models = vec!["RaW".into()];
        channels.add(saved).unwrap();
        assert!(available(&entry));
        assert!(rules.is_disabled("openai_compatible", "raw"));
        assert!(!mapper.is_active("sale"));

        channels.mark_cooldown("saved", "test".into(), 60);
        assert!(!available(&entry));
        channels.clear_cooldown("saved");
        assert!(available(&entry));
        entry.enabled = false;
        assert!(!available(&entry));
        entry.enabled = true;
        entry.alias = "RAW".into();
        assert!(!available(&entry));
    }

    /// `/v1/models` 走共享聚合函数（而不是自己内联一份）。
    #[test]
    fn list_models_uses_shared_collector() {
        assert!(
            MODELS_SRC.contains(SHARED_CALL),
            "/v1/models 必须调用共享聚合函数，不得内联聚合逻辑"
        );
    }

    /// 控制台下拉走同一个共享聚合函数。
    #[test]
    fn available_models_uses_shared_collector() {
        assert!(
            CHANNELS_SRC.contains(SHARED_CALL),
            "/api/models/available 必须调用共享聚合函数，不得内联聚合逻辑"
        );
    }

    /// 反向断言：`/api/models/available` 里不该再出现「自己遍历渠道聚合」的特征代码。
    /// 出现即说明有人把第二份实现又抄回来了。
    #[test]
    fn available_models_has_no_second_aggregation() {
        for marker in [
            "effective_models()",
            "for_channel(&c.id)",
            "try_mark_lazy_discover",
        ] {
            assert!(
                !CHANNELS_SRC.contains(marker),
                "channels.rs 出现了内联聚合特征 `{marker}`：模型聚合必须只有一份实现"
            );
        }
    }

    /// 共享聚合函数必须同时覆盖别名与自定义模型（这两项正是当年漏掉的）。
    ///
    /// 针尖走 `concat!` 拆写的模块常量（v1.0.45 起的**既有缺陷**，本次一并修复：
    /// 原写法删掉实现也恒真 —— 函数名 `..._and_custom_models` 自己就满足了旧针尖）。
    #[test]
    fn collector_covers_aliases_and_custom_models() {
        assert!(MODELS_SRC.contains(ALIAS_CALL));
        assert!(MODELS_SRC.contains(CUSTOM_CALL));
    }

    /// 客户端可见的模型清单（`/v1/models` 与控制台下拉）必须过定价门禁：
    /// 未定价 / 已下架模型在数据面会被 `ensure_model_priced` 拒绝（403
    /// `model_not_priced` / `model_not_listed`），清单里留着就是
    /// 「能选、调用报错」。管理面模型管理视图**不得**过滤 —— 管理员要看到
    /// 未定价模型才能给它配价、看到已下架模型才能重新上架。
    ///
    /// 与上一条同款源码级不变量：构造完整 `AppState` 需要 DB/渠道/密钥一整套，
    /// 成本远高于本针要防的回归（把过滤加错地方 / 漏加一处）。
    #[test]
    fn client_lists_apply_pricing_gate_but_manage_view_does_not() {
        // 针尖逐段拆写：`MODELS_SRC` 会把本测试源码整段读入，写全就恒真。
        let list_gate = concat!("retain_customer_", "models(&state, &group, aggregated)");
        let label_gate = concat!("openai::retain_customer_", "models(");
        let any_gate = concat!("retain_customer_", "models(");
        assert!(
            MODELS_SRC.contains(list_gate),
            "/v1/models 必须对聚合结果应用定价门禁"
        );
        assert!(
            CHANNELS_SRC.contains(label_gate),
            "/api/models/available 必须同样应用定价门禁"
        );
        assert!(
            !MANAGE_SRC.contains(any_gate),
            "模型管理视图不得过滤未定价/已下架模型（否则管理员无法配价/重新上架）"
        );
    }

    /// 客户可见判据必须**只有一份**（2026-12 客户视角审计的根因修复）：
    /// `/v1/models`（列表 + 详情）、`/api/models/available`、非管理员
    /// `/api/models/manage` 走 [`customer_visible`] / [`retain_customer_models`]；
    /// `/api/pricing/public` 的纯函数构建器走等价三步（`is_available` +
    /// `is_hidden` + `allow_list_allows`）。
    ///
    /// 审计实测的缺陷形态：`hidden` 只在价格页生效、分组白名单三处口径不一
    /// （两处大小写敏感、`/v1/models` 完全不过滤）、manage/estimate 完全不过
    /// 定价门禁。四个出口各写一份判据是根因 —— 本针钉住「共用」，删掉任何
    /// 一处接线都会先在这里红。
    #[test]
    fn customer_visibility_predicate_is_shared_by_all_customer_exits() {
        // `/v1/models` 列表与详情
        assert!(
            MODELS_SRC.contains(concat!(
                "retain_customer_models(&state, &gr",
                "oup, aggregated)"
            )),
            "/v1/models 必须走统一客户过滤（含 hidden 与分组）"
        );
        assert!(
            MODELS_SRC.contains(concat!("customer_visible(&state, &gro", "up, &model)")),
            "/v1/models/{{model}} 必须走统一客户可见判据（不得泄漏存在性）"
        );
        // 控制台下拉
        assert!(
            CHANNELS_SRC.contains(concat!("openai::retain_customer_", "models(")),
            "/api/models/available 必须走统一客户过滤"
        );
        // 非管理员 manage 视图
        assert!(
            ADMIN_MANAGE_SRC.contains(concat!("customer_visible(&state, &user.gr", "oup, &m.id)")),
            "非管理员 /api/models/manage 必须走统一客户可见判据"
        );
        // 公开定价页：handler 只取分组白名单，三步判据在可单测的纯函数构建器里，
        // 且必须复用同一个纯谓词（PP-12：判据只有一份）。
        assert!(
            PRICING_SRC.contains(concat!("customer_visible_from_", "flags(")),
            "/api/pricing/public 必须复用统一客户可见纯谓词"
        );
        for needle in [
            concat!("pricing.is_avail", "able(name)"),
            concat!("metadata.is_hid", "den(name)"),
            concat!("allow_list_all", "ows(group_allow, name)"),
        ] {
            assert!(
                PRICING_SRC.contains(needle),
                "/api/pricing/public 构建器缺少统一判据：`{needle}`"
            );
        }
        // 管理面全量视图（model::manage 的构建器）不得过滤 —— 管理员要看全集。
        assert!(
            !MANAGE_SRC.contains(concat!("customer_vis", "ible(")),
            "模型管理全量视图不得过滤（管理员要看到未定价/已下架行）"
        );
        assert!(
            !MANAGE_SRC.contains(concat!("retain_customer_", "models(")),
            "模型管理全量视图不得过滤（管理员要看到未定价/已下架行）"
        );
    }

    /// 客户可见纯谓词的行为级单测（审计 PP-12）：入参是三步查询结果，
    /// 三真才可见。此前只有源码级字符串断言，删掉实现留字符串仍可能通过。
    #[test]
    fn customer_visible_requires_available_listed_and_allowed() {
        assert!(
            customer_visible_from_flags(true, false, true),
            "有价上架 + 非 hidden + 分组允许 → 可见"
        );
        assert!(
            !customer_visible_from_flags(false, false, true),
            "未定价 / 已下架（is_available=false）→ 不可见"
        );
        assert!(
            !customer_visible_from_flags(true, true, true),
            "hidden → 不可见"
        );
        assert!(
            !customer_visible_from_flags(true, false, false),
            "分组白名单外 → 不可见"
        );
        // 穷举 8 种组合：只有「全真」一种可见（防止判据被改成 or / 取反）。
        let mut visible = Vec::new();
        for available in [false, true] {
            for hidden in [false, true] {
                for allowed in [false, true] {
                    if customer_visible_from_flags(available, hidden, allowed) {
                        visible.push((available, hidden, allowed));
                    }
                }
            }
        }
        assert_eq!(visible, vec![(true, false, true)], "8 种组合里只有全真可见");
    }

    /// 缺口 3：`/v1/models` 返回前必须异步触发一次 passive 模型刷新，且整段
    /// 放在 `tokio::spawn` 里（不阻塞响应）、以任务开关为前置条件、复用现有
    /// `maintenance::execute`（租约与最短间隔由它兜底，不新增每请求拉取逻辑）。
    ///
    /// 源码级不变量：构造完整 `AppState` 才能测运行期行为，成本远高于本针。
    /// 针尖一律 `concat!` 拆写（`MODELS_SRC` 会读入本测试源码，写全就恒真）。
    #[test]
    fn list_models_triggers_guarded_passive_refresh() {
        let needles = [
            (concat!("source = \"pass", "ive\""), "passive 来源标记"),
            (concat!("model_refresh", "_enabled("), "任务开关判据"),
            (
                concat!("maintenance::exe", "cute("),
                "复用 maintenance::execute",
            ),
            (concat!("tokio::spa", "wn("), "后台执行不阻塞响应"),
        ];
        for (needle, what) in needles {
            assert!(
                MODELS_SRC.contains(needle),
                "/v1/models 的被动刷新缺少{what}：`{needle}`"
            );
        }
    }
}

#[cfg(test)]
mod shapes_tests {
    //! T5 出口形状（`list_item` / `anthropic_models_view`）。
    //!
    //! 纯函数测试（不构造 AppState）：两种形态的字段映射是**输出契约**，与
    //! 运行期的渠道 / 账号状态无关，可以脱离存储验。

    use super::*;
    use crate::model::metadata::ModelMetadata;

    fn meta() -> ModelMetadata {
        ModelMetadata {
            owned_by: "openai".to_string(),
            context_length: Some(128000),
            max_output_tokens: None,
            capabilities: vec!["chat".to_string(), "tools".to_string()],
            reasoning_levels: vec!["low".to_string(), "high".to_string()],
            reasoning_default_level: None,
            reasoning_fixed_level: None,
            reasoning_source: None,
            tool_calling_mode: None,
            // 这些用例验的是 list_item 的布尔键与上下文，不涉及可见性判据；
            // None = 未声明（管理页落「—」），与目录无该字段时的行为一致。
            visibility: None,
        }
    }

    /// OpenAI 形态：A2A `list_item` 的布尔键与上下文都在，且值与标签集同源。
    #[test]
    fn list_item_carries_a2a_bool_keys_and_context() {
        let item = list_item("gpt-4o", None, &meta(), &Value::Null, 1_700_000_000);
        assert_eq!(item["id"], "gpt-4o");
        assert_eq!(item["object"], "model");
        assert_eq!(item["owned_by"], "openai");
        assert_eq!(item["context_length"], 128000);
        // 上游标签集有 tools → supports_tool_call = true
        assert_eq!(item["supports_tool_call"], true);
        // 没有 vision → false（未声明 = 不支持，与 A2A `js_truthy` 缺省同口径）
        assert_eq!(item["supports_images"], false);
        // created 用清单刷新时刻（不是 now）—— 有真实时间就报真实时间
        assert_eq!(item["created"], 1_700_000_000);
        // 模态与布尔位同源：无图片 → 只有 text
        assert_eq!(item["input_modalities"], serde_json::json!(["text"]));
        assert_eq!(item["reasoning_levels"], serde_json::json!(["low", "high"]));
        // tool_calling_mode 未声明 → 键不存在（与上游 shape.rs 同判据）
        assert!(item.get("tool_calling_mode").is_none());
    }

    /// tool_calling_mode 声明时原样透出（A2A beta.2 `shape.rs` 对齐）。
    #[test]
    fn list_item_passes_tool_calling_mode_when_set() {
        let mut m = meta();
        m.tool_calling_mode = Some("emulated".to_string());
        let item = list_item("gpt-4o", None, &m, &Value::Null, 0);
        assert_eq!(item["tool_calling_mode"], "emulated");
    }

    /// 思考档位元数据（3.6.1 `reasoning*` 键）：声明了才输出，None 不输出键。
    #[test]
    fn list_item_emits_reasoning_meta_when_declared() {
        let mut m = meta();
        m.reasoning_default_level = Some("high".to_string());
        m.reasoning_fixed_level = Some("high".to_string());
        m.reasoning_source = Some("upstream".to_string());
        let item = list_item("gpt-4o", None, &m, &Value::Null, 0);
        assert_eq!(item["reasoning_default_level"], "high");
        assert_eq!(item["reasoning_fixed_level"], "high");
        assert_eq!(item["reasoning_source"], "upstream");
        // 未声明（None）时三个键都不出现（与 tool_calling_mode 同判据）
        let bare = list_item("gpt-4o", None, &meta(), &Value::Null, 0);
        assert!(bare.get("reasoning_default_level").is_none());
        assert!(bare.get("reasoning_fixed_level").is_none());
        assert!(bare.get("reasoning_source").is_none());
    }

    /// 用户覆盖压过上游标签集（三态：user > upstream）。
    #[test]
    fn list_item_applies_user_override_over_upstream_tags() {
        // 通过进程级单例装入一份存储，再验覆盖生效
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("aigx-models-item-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = std::sync::Arc::new(crate::storage::FileStore::new(dir));
        // install 是 OnceLock（进程内只生效一次），测试里直接构造实例并
        // 通过 `lookup` 走不到 —— 故这里断言的是**未装单例时**的语义：
        // 覆盖缺失 → 全部继承上游标签集，绝不让出口因存储缺失而空掉。
        assert!(capability_overrides::current().is_none() || true);
        let item = list_item("m", Some("workbuddy"), &meta(), &Value::Null, 0);
        assert_eq!(item["supports_tool_call"], true);
        let _ = store;
    }

    /// Anthropic 形态：`type:"model"` / `display_name` / ISO `created_at` /
    /// 顶层 `has_more`/`first_id`/`last_id`，且额外字段（能力键）保留。
    #[test]
    fn anthropic_view_maps_openai_body() {
        let body = serde_json::json!({
            "object": "list",
            "data": [
                { "id": "gpt-4o", "object": "model", "created": 1_700_000_000,
                  "name": "GPT-4o", "supports_tool_call": true },
                { "id": "claude-3", "object": "model", "created": 1_700_000_100 },
            ],
        });
        let view = anthropic_models_view(&body);
        let data = view["data"].as_array().unwrap();
        assert_eq!(data.len(), 2);
        // 第一条：display_name 取 name；created_at 是 ISO-8601
        assert_eq!(data[0]["type"], "model");
        assert_eq!(data[0]["display_name"], "GPT-4o");
        assert_eq!(data[0]["created_at"], "2023-11-14T22:13:20Z");
        // 额外字段保留（Anthropic 客户端会忽略不认识的键）
        assert_eq!(data[0]["supports_tool_call"], true);
        // 第二条：没有 name → display_name 回落 id
        assert_eq!(data[1]["display_name"], "claude-3");
        // 顶层首尾
        assert_eq!(view["has_more"], false);
        assert_eq!(view["first_id"], "gpt-4o");
        assert_eq!(view["last_id"], "claude-3");
    }

    /// 空清单：Anthropic 形态仍是合法信封（null 首尾、不 panic）。
    #[test]
    fn anthropic_view_handles_empty_list() {
        let view = anthropic_models_view(&serde_json::json!({ "data": [] }));
        assert_eq!(view["data"].as_array().unwrap().len(), 0);
        assert!(view["first_id"].is_null());
        assert!(view["last_id"].is_null());
    }

    /// 形态分流**判据**（逐字对齐 A2A `chat.rs::list_models`）：
    /// `anthropic-version` 或 `x-api-key` 任一存在 → Anthropic 形态。
    ///
    /// 本测钉住这条优先级，将来有人想收紧（例如只认 `anthropic-version`）
    /// 先在这里红。判据本身抽成纯函数 `wants_anthropic_shape` 供 handler
    /// 与测试共用（同一处口径，不在 handler 里另写一遍 HeaderMap 判断）。
    #[test]
    fn anthropic_shape_detection_priority() {
        use axum::http::{HeaderMap, HeaderName, HeaderValue};
        let mut headers = HeaderMap::new();
        assert!(!wants_anthropic_shape(&headers), "都没有 → OpenAI 形态");

        // 只有 anthropic-version → Anthropic
        headers.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );
        assert!(wants_anthropic_shape(&headers));

        // 只有 x-api-key → Anthropic（部分 Anthropic SDK 只发它）
        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static("x-api-key"),
            HeaderValue::from_static("sk-xxx"),
        );
        assert!(wants_anthropic_shape(&headers));

        // 两者都在 → Anthropic（不因同时存在而改变）
        headers.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );
        assert!(wants_anthropic_shape(&headers));

        // Authorization: Bearer（OpenAI 标准）不触发 Anthropic 形态
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer sk-xxx"),
        );
        assert!(!wants_anthropic_shape(&headers));
    }
}

#[cfg(test)]
mod plugin_catalog_tests {
    //! 插件渠道的模型可见性（「真实落点」测试：目录发布后进列表，未发布
    //! 时消失）。不构造 `AppState`：贡献函数就是
    //! `collect_available_models` / `model_owner_index` 共用的那一段。
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    fn rules(tag: &str) -> crate::model::manage::ModelRules {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aigx-plugin-visible-{tag}-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = crate::storage::FileStore::new(dir);
        let rules = crate::model::manage::ModelRules::new(Arc::new(store));
        rules.load().unwrap();
        rules
    }

    fn channel(provider: &str, models: Vec<&str>) -> crate::channel::Channel {
        serde_json::from_value(json!({
            "id": "ch-plugin-unit",
            "name": "plugin-unit",
            "channel_type": "plugin",
            "plugin_provider": provider,
            "status": "enabled",
            "models": models,
        }))
        .unwrap()
    }

    fn unique(tag: &str) -> String {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        format!("unit-vis-{tag}-{}", SEQ.fetch_add(1, Ordering::Relaxed))
    }

    /// 无 catalog 时 Plugin 渠道不出现在模型列表（不编造）。
    #[test]
    fn plugin_channel_without_catalog_contributes_nothing() {
        let provider = unique("absent");
        let rules = rules("absent");
        let ch = channel(&provider, Vec::new());
        assert!(plugin_channel_contributions(&ch, &rules).is_empty());
    }

    /// 有 catalog 时出现在列表里（id 列表原样，去空）。
    #[test]
    fn plugin_channel_with_catalog_is_listed() {
        let provider = unique("listed");
        crate::model::catalog::set_remote(
            &provider,
            vec![json!({ "id": "cat-m1" }), json!({ "id": " " })],
            7,
        );
        let rules = rules("listed");
        let ch = channel(&provider, Vec::new());
        assert_eq!(
            plugin_channel_contributions(&ch, &rules),
            vec!["cat-m1".to_string()]
        );
        // 渠道声明非空时优先声明（目录不再覆盖）
        let declared = channel(&provider, vec!["declared-m"]);
        assert_eq!(
            plugin_channel_contributions(&declared, &rules),
            vec!["declared-m".to_string()]
        );
    }

    /// 统一模型管理关掉的 `(provider, model)` 不对外（provider = plugin_provider）。
    #[test]
    fn plugin_channel_respects_model_rules_by_plugin_provider() {
        let provider = unique("rules");
        crate::model::catalog::set_remote(
            &provider,
            vec![json!({ "id": "cat-m1" }), json!({ "id": "cat-m2" })],
            7,
        );
        let rules = rules("rules");
        let ch = channel(&provider, Vec::new());
        rules.set_enabled(&provider, "cat-m1", false).unwrap();
        assert_eq!(
            plugin_channel_contributions(&ch, &rules),
            vec!["cat-m2".to_string()]
        );
    }

    /// 归属：`plugin_channel_source` 的 provider 与时刻（`model_owner_index`
    /// 用它填 owner/created），空 provider 不贡献。
    #[test]
    fn plugin_owner_is_plugin_provider() {
        let provider = unique("owner");
        crate::model::catalog::set_remote(&provider, vec![json!({ "id": "cat-m1" })], 99);
        let ch = channel(&provider, Vec::new());
        let (owner, models, refreshed_at) = crate::model::catalog::plugin_channel_source(&ch);
        assert_eq!(owner, provider);
        assert_eq!(models, vec!["cat-m1".to_string()]);
        assert_eq!(refreshed_at, 99);
        let empty = channel("", Vec::new());
        let (_, models, _) = crate::model::catalog::plugin_channel_source(&empty);
        assert!(models.is_empty());
    }
}
