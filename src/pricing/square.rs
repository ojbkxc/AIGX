//! 模型广场排序（对照 new-api `setting/operation_setting/model_square_setting.go`
//! + `service/model_square_order.go`）。
//!
//! 与 new-api 同口径的三件事：
//! - **设置**：`sort_mode`（`manual` 手工 / `usage` 用量 / `mixed` 手工置顶 + 用量补齐）、
//!   `sort_metric`（`requests` / `tokens`）、`sort_days`（1 / 7 / 30 天）、
//!   `sort_models`（手工顺序 / mixed 模式的置顶名单）。
//! - **用量**：只从 AIGX 真实数据源计算（日聚合 `by_model`；聚合不可用时回退扫描
//!   请求日志窗口），绝不造数。用量只用于排序，**不随公开定价下发数值**
//!   （`model_order` 只有模型名，与 new-api 「模型广场可公开而排行榜关闭」同取舍）。
//! - **排序输出**：`{recommended, requests, tokens}`。未出现在当前可见集合里的
//!   模型名一律不进任何列表（公开定价只给调用者看得到的模型排序）。
//!
//! 纯函数模块：不读全局配置、不碰存储，单测直接喂值。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::log::daily_agg::{self, DailyAgg};
use crate::log::RequestLog;

pub const SORT_MODE_MANUAL: &str = "manual";
pub const SORT_MODE_USAGE: &str = "usage";
pub const SORT_MODE_MIXED: &str = "mixed";

pub const METRIC_REQUESTS: &str = "requests";
pub const METRIC_TOKENS: &str = "tokens";

/// 用量周期白名单（天）：与 new-api `ValidateModelSquareOption` 的 1/7/30 一致。
pub const ALLOWED_SORT_DAYS: [u32; 3] = [1, 7, 30];

/// 手工排序名单上限：挡住误贴整库清单导致的超大配置落盘。
pub const MAX_SORT_MODELS: usize = 500;

fn default_sort_mode() -> String {
    SORT_MODE_MANUAL.to_string()
}

fn default_sort_metric() -> String {
    METRIC_TOKENS.to_string()
}

fn default_sort_days() -> u32 {
    7
}

/// 模型广场排序设置（持久化在 `AppConfig.model_square`，对应 `config.toml`
/// 的 `[model_square]` 段）。
///
/// 缺省值逐字同 new-api：`manual` / `tokens` / 7 天 / 空名单（空名单 = 按模型名
/// 升序，与公开定价既有顺序一致）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelSquareSetting {
    #[serde(default = "default_sort_mode")]
    pub sort_mode: String,
    #[serde(default = "default_sort_metric")]
    pub sort_metric: String,
    #[serde(default = "default_sort_days")]
    pub sort_days: u32,
    #[serde(default)]
    pub sort_models: Vec<String>,
}

impl Default for ModelSquareSetting {
    fn default() -> Self {
        Self {
            sort_mode: default_sort_mode(),
            sort_metric: default_sort_metric(),
            sort_days: default_sort_days(),
            sort_models: Vec::new(),
        }
    }
}

impl ModelSquareSetting {
    /// 归一化：去首尾空白、丢空名、按首次出现去重（保持顺序）。
    pub fn normalized(mut self) -> Self {
        let mut seen: HashSet<String> = HashSet::new();
        let raw_models = std::mem::take(&mut self.sort_models);
        let mut models: Vec<String> = Vec::with_capacity(raw_models.len());
        for raw in raw_models {
            let name = raw.trim().to_string();
            if name.is_empty() {
                continue;
            }
            let key = name.to_ascii_lowercase();
            if seen.insert(key) {
                models.push(name);
            }
        }
        self.sort_models = models;
        self.sort_mode = self.sort_mode.trim().to_ascii_lowercase();
        self.sort_metric = self.sort_metric.trim().to_ascii_lowercase();
        self
    }
}

/// 校验排序设置（对**归一化后**的值调用）。失败返回可直接回 400 的中文原因。
pub fn validate_model_square_setting(setting: &ModelSquareSetting) -> Result<(), String> {
    if ![SORT_MODE_MANUAL, SORT_MODE_USAGE, SORT_MODE_MIXED].contains(&setting.sort_mode.as_str()) {
        return Err(format!(
            "sort_mode 必须是 manual / usage / mixed，收到 `{}`",
            setting.sort_mode
        ));
    }
    if ![METRIC_REQUESTS, METRIC_TOKENS].contains(&setting.sort_metric.as_str()) {
        return Err(format!(
            "sort_metric 必须是 requests / tokens，收到 `{}`",
            setting.sort_metric
        ));
    }
    if !ALLOWED_SORT_DAYS.contains(&setting.sort_days) {
        return Err(format!(
            "sort_days 必须是 1 / 7 / 30，收到 {}",
            setting.sort_days
        ));
    }
    if setting.sort_models.len() > MAX_SORT_MODELS {
        return Err(format!(
            "sort_models 最多 {MAX_SORT_MODELS} 个模型，收到 {}",
            setting.sort_models.len()
        ));
    }
    if setting
        .sort_models
        .iter()
        .any(|name| name.trim().is_empty())
    {
        return Err("sort_models 不能包含空模型名".to_string());
    }
    Ok(())
}

/// 一个模型在统计窗口内的真实用量（模型广场排序 / 管理端预览用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelUsageTotal {
    pub model_name: String,
    pub requests: u64,
    pub tokens: u64,
}

/// 从日聚合行汇总用量（与报表 `merge_models` 同口径：count / tokens_in+out）。
pub fn usage_from_daily(rows: &[DailyAgg]) -> Vec<ModelUsageTotal> {
    daily_agg::merge_models(rows)
        .into_iter()
        .map(|m| ModelUsageTotal {
            model_name: m.name,
            requests: m.count,
            tokens: m.tokens_in.saturating_add(m.tokens_out),
        })
        .collect()
}

/// 从请求日志汇总用量（日聚合不可用时的回退；大小写不敏感合并，保留首见展示名）。
pub fn usage_from_logs(logs: &[RequestLog]) -> Vec<ModelUsageTotal> {
    let mut order: Vec<String> = Vec::new();
    let mut totals: HashMap<String, ModelUsageTotal> = HashMap::new();
    for log in logs {
        let key = log.model.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let entry = totals.entry(key.clone()).or_insert_with(|| {
            order.push(key);
            ModelUsageTotal {
                model_name: log.model.trim().to_string(),
                requests: 0,
                tokens: 0,
            }
        });
        entry.requests = entry.requests.saturating_add(1);
        let tokens = entry
            .tokens
            .saturating_add(log.input_tokens.saturating_add(log.output_tokens));
        entry.tokens = tokens;
    }
    let mut out: Vec<ModelUsageTotal> = order
        .into_iter()
        .filter_map(|key| totals.remove(&key))
        .collect();
    out.sort_by(|a, b| {
        b.requests
            .cmp(&a.requests)
            .then(b.tokens.cmp(&a.tokens))
            .then_with(|| a.model_name.cmp(&b.model_name))
    });
    out
}

/// 模型广场排序输出（new-api `ModelSquareOrder` 同形）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelSquareOrder {
    pub recommended: Vec<String>,
    pub requests: Vec<String>,
    pub tokens: Vec<String>,
}

/// 按设置 + 真实用量 + 当前可见模型集合生成排序。
///
/// `listed` 是调用者当前可见的模型名集合（公开定价 = 该用户可见的模型；管理端
/// 预览 = 聚合可用模型）。所有输出名一律取 `listed` 里的原始大小写写法，
/// 与用量里的模型名大小写不敏感对齐，保证前端按名匹配不会落空。
pub fn build_model_square_order(
    setting: &ModelSquareSetting,
    usage: &[ModelUsageTotal],
    listed: &HashSet<String>,
) -> ModelSquareOrder {
    let listed_by_lower: HashMap<String, String> = listed
        .iter()
        .map(|name| (name.to_ascii_lowercase(), name.clone()))
        .collect();
    let requests = names_by_metric(usage, &listed_by_lower, METRIC_REQUESTS);
    let tokens = names_by_metric(usage, &listed_by_lower, METRIC_TOKENS);
    let by_metric: &Vec<String> = if setting.sort_metric == METRIC_REQUESTS {
        &requests
    } else {
        &tokens
    };

    let mut recommended: Vec<String> = Vec::new();
    if setting.sort_mode == SORT_MODE_USAGE {
        recommended = by_metric.clone();
    } else {
        // manual / mixed：先按配置名单置顶（只保留可见模型，去重）。
        for raw in &setting.sort_models {
            let key = raw.trim().to_ascii_lowercase();
            if let Some(display) = listed_by_lower.get(&key) {
                if !recommended
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(display))
                {
                    recommended.push(display.clone());
                }
            }
        }
        if setting.sort_mode == SORT_MODE_MIXED {
            let pinned = recommended.len();
            for name in by_metric {
                if !recommended[..pinned].iter().any(|n| n == name) {
                    recommended.push(name.clone());
                }
            }
        }
    }

    ModelSquareOrder {
        recommended,
        requests,
        tokens,
    }
}

/// 按指标给可见模型排序：用量 > 0 的才进榜；降序，同值按名字字节序升序。
fn names_by_metric(
    usage: &[ModelUsageTotal],
    listed_by_lower: &HashMap<String, String>,
    metric: &str,
) -> Vec<String> {
    let mut totals: HashMap<String, (String, u64)> = HashMap::new();
    for item in usage {
        let key = item.model_name.trim().to_ascii_lowercase();
        let Some(display) = listed_by_lower.get(&key) else {
            continue;
        };
        let value = if metric == METRIC_REQUESTS {
            item.requests
        } else {
            item.tokens
        };
        let entry = totals.entry(key).or_insert_with(|| (display.clone(), 0));
        entry.1 = entry.1.saturating_add(value);
    }
    let mut rows: Vec<(String, u64)> = totals
        .into_values()
        .filter(|(_, value)| *value > 0)
        .collect();
    rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    rows.into_iter().map(|(name, _)| name).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage(items: &[(&str, u64, u64)]) -> Vec<ModelUsageTotal> {
        items
            .iter()
            .map(|(name, requests, tokens)| ModelUsageTotal {
                model_name: (*name).to_string(),
                requests: *requests,
                tokens: *tokens,
            })
            .collect()
    }

    fn listed(names: &[&str]) -> HashSet<String> {
        names.iter().map(|n| (*n).to_string()).collect()
    }

    #[test]
    fn default_setting_matches_new_api() {
        let setting = ModelSquareSetting::default();
        assert_eq!(setting.sort_mode, "manual");
        assert_eq!(setting.sort_metric, "tokens");
        assert_eq!(setting.sort_days, 7);
        assert!(setting.sort_models.is_empty());
        assert!(validate_model_square_setting(&setting).is_ok());
    }

    #[test]
    fn validation_rejects_unknown_values_like_new_api() {
        let base = ModelSquareSetting::default();
        let mut bad_mode = base.clone();
        bad_mode.sort_mode = "random".to_string();
        assert!(validate_model_square_setting(&bad_mode).is_err());

        let mut bad_metric = base.clone();
        bad_metric.sort_metric = "cost".to_string();
        assert!(validate_model_square_setting(&bad_metric).is_err());

        let mut bad_days = base.clone();
        bad_days.sort_days = 3;
        assert!(validate_model_square_setting(&bad_days).is_err());

        let mut bad_models = base.clone();
        bad_models.sort_models = vec!["".to_string()];
        assert!(validate_model_square_setting(&bad_models).is_err());

        for days in [1, 7, 30] {
            let mut ok = base.clone();
            ok.sort_days = days;
            assert!(validate_model_square_setting(&ok).is_ok(), "days={days}");
        }
    }

    #[test]
    fn normalized_trims_and_dedupes_manual_order() {
        let setting = ModelSquareSetting {
            sort_mode: " Manual ".to_string(),
            sort_metric: " TOKENS ".to_string(),
            sort_days: 7,
            sort_models: vec![
                " gamma ".to_string(),
                "".to_string(),
                "alpha".to_string(),
                "GAMMA".to_string(),
            ],
        }
        .normalized();
        assert_eq!(setting.sort_mode, "manual");
        assert_eq!(setting.sort_metric, "tokens");
        assert_eq!(setting.sort_models, vec!["gamma", "alpha"]);
        assert!(validate_model_square_setting(&setting).is_ok());
    }

    #[test]
    fn manual_mode_filters_missing_models_and_keeps_pinned_order() {
        let setting = ModelSquareSetting {
            sort_mode: "manual".to_string(),
            sort_metric: "tokens".to_string(),
            sort_days: 7,
            sort_models: vec![
                "gamma".to_string(),
                "vip-only".to_string(),
                "alpha".to_string(),
                "gamma".to_string(),
            ],
        };
        let order = build_model_square_order(
            &setting,
            &usage(&[("alpha", 5, 100), ("gamma", 9, 50)]),
            &listed(&["alpha", "gamma"]),
        );
        assert_eq!(order.recommended, vec!["gamma", "alpha"]);
        // 用量榜只列可见且有正用量的模型。
        assert_eq!(order.tokens, vec!["alpha", "gamma"]);
        assert_eq!(order.requests, vec!["gamma", "alpha"]);
    }

    #[test]
    fn empty_manual_list_stays_name_order_and_usage_lists_need_positive_usage() {
        let setting = ModelSquareSetting::default();
        let order = build_model_square_order(
            &setting,
            &usage(&[("alpha", 0, 0), ("beta", 2, 10)]),
            &listed(&["alpha", "beta"]),
        );
        assert!(order.recommended.is_empty());
        assert_eq!(order.tokens, vec!["beta"]);
        assert_eq!(order.requests, vec!["beta"]);
    }

    #[test]
    fn usage_mode_uses_configured_metric_and_ties_by_name() {
        let setting = ModelSquareSetting {
            sort_mode: "usage".to_string(),
            sort_metric: "requests".to_string(),
            sort_days: 1,
            sort_models: vec!["pinned".to_string()],
        };
        let order = build_model_square_order(
            &setting,
            &usage(&[
                ("b", 3, 1000),
                ("a", 3, 10),
                ("c", 5, 1),
                ("hidden", 99, 99),
            ]),
            &listed(&["a", "b", "c"]),
        );
        assert_eq!(order.recommended, vec!["c", "a", "b"]);
        assert_eq!(order.requests, vec!["c", "a", "b"]);
        assert_eq!(order.tokens, vec!["b", "a", "c"]);
    }

    #[test]
    fn mixed_mode_pins_then_appends_usage_order() {
        let setting = ModelSquareSetting {
            sort_mode: "mixed".to_string(),
            sort_metric: "tokens".to_string(),
            sort_days: 7,
            sort_models: vec!["beta".to_string()],
        };
        let order = build_model_square_order(
            &setting,
            &usage(&[("alpha", 5, 100), ("beta", 9, 50), ("gamma", 1, 10)]),
            &listed(&["alpha", "beta", "gamma"]),
        );
        assert_eq!(order.recommended, vec!["beta", "alpha", "gamma"]);
    }

    #[test]
    fn usage_matches_listed_case_insensitively_and_outputs_listed_name() {
        let setting = ModelSquareSetting {
            sort_mode: "usage".to_string(),
            sort_metric: "tokens".to_string(),
            sort_days: 7,
            sort_models: Vec::new(),
        };
        let order = build_model_square_order(
            &setting,
            &usage(&[("GLM-5.3-Flash", 4, 400), ("glm-5.3-flash", 1, 50)]),
            &listed(&["glm-5.3-flash"]),
        );
        assert_eq!(order.recommended, vec!["glm-5.3-flash"]);
        assert_eq!(order.tokens, vec!["glm-5.3-flash"]);
    }

    #[test]
    fn usage_from_daily_sums_requests_and_tokens_per_model() {
        use crate::log::daily_agg::ModelAccum;
        let mut day = DailyAgg::default();
        day.by_model.push(ModelAccum {
            name: "alpha".to_string(),
            count: 3,
            tokens_in: 100,
            tokens_out: 50,
            ..ModelAccum::default()
        });
        day.by_model.push(ModelAccum {
            name: "beta".to_string(),
            count: 7,
            tokens_in: 1,
            tokens_out: 2,
            ..ModelAccum::default()
        });
        let totals = usage_from_daily(&[day]);
        assert_eq!(totals.len(), 2);
        // merge_models 按 count 降序：beta(7) 在前。
        assert_eq!(totals[0].model_name, "beta");
        assert_eq!(totals[0].requests, 7);
        assert_eq!(totals[0].tokens, 3);
        assert_eq!(totals[1].model_name, "alpha");
        assert_eq!(totals[1].requests, 3);
        assert_eq!(totals[1].tokens, 150);
    }

    #[test]
    fn usage_from_logs_merges_case_variants() {
        let mut log_a = RequestLog::new();
        log_a.model = "GLM-5.3-Flash".to_string();
        log_a.input_tokens = 10;
        log_a.output_tokens = 20;
        let mut log_b = RequestLog::new();
        log_b.model = "glm-5.3-flash".to_string();
        log_b.input_tokens = 5;
        log_b.output_tokens = 5;
        let totals = usage_from_logs(&[log_a, log_b]);
        assert_eq!(totals.len(), 1);
        assert_eq!(totals[0].model_name, "GLM-5.3-Flash");
        assert_eq!(totals[0].requests, 2);
        assert_eq!(totals[0].tokens, 40);
    }
}
