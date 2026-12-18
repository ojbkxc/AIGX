//! JSON/CSV request-log export; policy is shared with the parent module.

use serde_json::Value;

use super::{csv_escape, customer_log_error, RequestLog, RequestLogExtraFilters, RequestLogStore};

impl RequestLogStore {
    /// 导出全部（或按过滤条件）为 JSON 字符串（管理员视角，含全部字段）
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn export_json(&self) -> String {
        self.export_json_filtered(None, None, None, None, None, true)
    }

    /// 导出按 user_id 过滤后的 JSON（普通用户导出自己的记录，剥离敏感字段）
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn export_json_for_user(&self, user_id: &str) -> String {
        self.export_json_filtered(Some(user_id), None, None, None, None, false)
    }

    /// 导出按完整筛选条件过滤后的 JSON（与列表页筛选语义一致）。
    ///
    /// `admin` = false 时走 [`strip_non_admin_fields`]（**与列表页同一个函数**）：
    /// 剥离管理员排障 / 审计专属字段（`debug` / `conversation` / 路由回放 /
    /// `account_skips` / `special_route` / `purge_applied`），并把上游身份遮掉
    /// （`model` 重写为请求侧原名、移除 `origin_model` / 渠道 / 供应商，
    /// `attempt_details[]` 逐行同一把刀）—— 导出与列表页不应给出不同权限边界。
    ///
    /// 历史教训：本函数此前内联抄了一份字段清单，于是列表页补 `purge_applied`
    /// 时这里没补、`attempt_details` 两处都漏。现在只剩一个实现。
    #[allow(clippy::too_many_arguments)]
    pub fn export_json_filtered(
        &self,
        user_id: Option<&str>,
        model: Option<&str>,
        channel_id: Option<&str>,
        start: Option<i64>,
        end: Option<i64>,
        admin: bool,
    ) -> String {
        self.export_json_with_extra(
            user_id,
            model,
            channel_id,
            start,
            end,
            admin,
            &RequestLogExtraFilters::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn export_json_with_extra(
        &self,
        user_id: Option<&str>,
        model: Option<&str>,
        channel_id: Option<&str>,
        start: Option<i64>,
        end: Option<i64>,
        admin: bool,
        extra: &RequestLogExtraFilters,
    ) -> String {
        let filtered: Vec<Value> = self
            .matching_export_logs(user_id, start, end, |log| {
                Self::matches(log, user_id, model, channel_id, start, end, admin)
                    && extra.matches(log, admin)
            })
            .iter()
            .map(|l| l.response_value(admin))
            .collect();
        serde_json::to_string_pretty(&filtered).unwrap_or_else(|_| "[]".to_string())
    }

    /// Keep only exact matches; the storage filter is just a candidate prefilter.
    /// Stable sorting preserves the original key order for equal timestamps.
    fn matching_export_logs(
        &self,
        user_id: Option<&str>,
        start: Option<i64>,
        end: Option<i64>,
        mut matches: impl FnMut(&RequestLog) -> bool,
    ) -> Vec<RequestLog> {
        let Ok(keys) = self.store.request_log_candidates(user_id, start, end) else {
            return Vec::new();
        };
        let mut logs: Vec<RequestLog> = keys
            .into_iter()
            .filter_map(|key| self.store.get::<RequestLog>(&key).ok().flatten())
            .filter(|log| matches(log))
            .collect();
        logs.sort_by_key(|log| std::cmp::Reverse(log.created_at));
        logs
    }

    /// 导出为 CSV 字符串（无 user 过滤 ⇒ 全量，管理员视角）
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn export_csv(&self) -> String {
        self.export_csv_filtered(None, None, None, None, None, true)
    }

    /// 导出按完整筛选条件过滤后的 CSV（与列表页筛选语义一致）。
    ///
    /// `admin` = false 时 `model` 列换成请求侧原名（有映射时）、`origin_model`
    /// 列置空 —— 口径与 JSON 列表/导出（`redact_model_for_non_admin`）一致，
    /// 不让普通用户看穿上游实际模型（CSV 是列式输出，无法复用 Map 版遮罩函数）。
    #[allow(clippy::too_many_arguments)]
    pub fn export_csv_filtered(
        &self,
        user_id: Option<&str>,
        model: Option<&str>,
        channel_id: Option<&str>,
        start: Option<i64>,
        end: Option<i64>,
        admin: bool,
    ) -> String {
        self.export_csv_with_extra(
            user_id,
            model,
            channel_id,
            start,
            end,
            admin,
            &RequestLogExtraFilters::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn export_csv_with_extra(
        &self,
        user_id: Option<&str>,
        model: Option<&str>,
        channel_id: Option<&str>,
        start: Option<i64>,
        end: Option<i64>,
        admin: bool,
        extra: &RequestLogExtraFilters,
    ) -> String {
        let mut buf = String::from(
            "id,created_at,user_id,key_id,channel_id,channel_name,model,origin_model,input_tokens,output_tokens,cost,channel_cost,latency_ms,status_code,error_msg,ip,client_name,client_version,station_charge_unconfirmed,channel_cost_known",
        );
        if admin {
            buf.push_str(
                ",route_status,final_channel_id,final_channel_name,final_provider,logged_provider",
            );
        }
        buf.push('\n');
        for l in self.matching_export_logs(user_id, start, end, |log| {
            Self::matches(log, user_id, model, channel_id, start, end, admin)
                && extra.matches(log, admin)
        }) {
            // 非 admin：`model` 列 = 请求侧原名（[`RequestLog::visible_model`]，
            // 与响应遮罩 / 筛选同一判据），`origin_model` 列置空（避免请求名在
            // CSV 里出现两次）；渠道归属同属上游拓扑（结构体注释「admin 排查用，
            // 用户不展示」），非 admin 两列一并置空，与列表/JSON 导出同一权限边界。
            let (model_col, origin_col, channel_id_col, channel_name_col): (
                &str,
                &str,
                &str,
                &str,
            ) = if admin {
                (
                    l.model.as_str(),
                    l.origin_model.as_deref().unwrap_or(""),
                    l.channel_id.as_deref().unwrap_or(""),
                    l.channel_name.as_deref().unwrap_or(""),
                )
            } else {
                (l.visible_model(), "", "", "")
            };
            buf.push_str(&format!(
                "{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{}",
                csv_escape(&l.id),
                l.created_at,
                csv_escape(l.user_id.as_deref().unwrap_or("")),
                csv_escape(l.key_id.as_deref().unwrap_or("")),
                csv_escape(channel_id_col),
                csv_escape(channel_name_col),
                csv_escape(model_col),
                csv_escape(origin_col),
                l.input_tokens,
                l.output_tokens,
                if l.station_charge_unconfirmed {
                    String::new()
                } else {
                    l.cost.to_string()
                },
                if admin && l.channel_cost_known {
                    l.channel_cost.to_string()
                } else {
                    String::new()
                },
                l.latency_ms,
                l.status_code,
                csv_escape(
                    if admin {
                        l.error_msg.as_deref()
                    } else {
                        customer_log_error(l.error_msg.as_deref(), l.cache_hit)
                    }
                    .unwrap_or(""),
                ),
                csv_escape(l.ip.as_deref().unwrap_or("")),
                // 客户端身份两列：普通用户可见（是其自身识别信息，非上游拓扑），
                // 与列表/JSON 口径一致。
                csv_escape(&l.client_name),
                csv_escape(&l.client_version),
                l.station_charge_unconfirmed,
                match (admin, l.channel_cost_known) {
                    (true, true) => "true",
                    (true, false) => "false",
                    (false, _) => "",
                },
            ));
            if admin {
                let route = l.route_attribution();
                for value in [
                    route.status.as_str(),
                    route.final_channel_id.unwrap_or(""),
                    route.final_channel_name.unwrap_or(""),
                    route.final_provider.unwrap_or(""),
                    route.logged_provider.unwrap_or(""),
                ] {
                    buf.push(',');
                    buf.push_str(&csv_escape(value));
                }
            }
            buf.push('\n');
        }
        buf
    }
}
