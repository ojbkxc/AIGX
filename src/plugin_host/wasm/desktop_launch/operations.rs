// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! `desktop.launch.v1` 的管理面操作（`/api/plugins/desktop-launch/*`）。
//!
//! ── AIGX 平台定位（如实声明）──────────────────────────────────────
//! 上游的这套操作绑定在**桌面壳**（Tauri）上：它要求本机回环来源 +
//! `x-panel-token` 桌面管理会话（`local_session::Source`），并且宿主进程本身
//! 就是那个桌面应用（`update::desktop_shell()`）。AIGX 是**无界面网关服务**，
//! 既没有桌面壳也没有本机管理会话，因此这些操作在本平台**没有执行条件**。
//!
//! 按「声明即服务、但返回明确的平台不支持错误」的口径：能力仍列入
//! [`super::super::manifest::SERVED_CAPABILITIES`]（插件可声明、可加载），
//! 管理面端点也真实注册；被调用时返回 [`PLATFORM_UNSUPPORTED`]，而不是
//! 静默 404/500，更不是假装成功。
//!
//! ── 与上游的形状对齐 ──────────────────────────────────────────────
//! 请求体结构（[`Selection`] / [`PrepareSelection`] / [`Configure`]）与上游逐
//! 字段一致，包括 3.6.1 的 `Configure.path: Option<String>` 与新增的 `args`；
//! 这样主控接线时只替换本模块的实现，不改端点契约。

use serde::Deserialize;
use serde_json::Value;

/// 平台不支持时的统一文案（管理面据此给用户明确解释）。
pub(crate) const PLATFORM_UNSUPPORTED: &str = "AIGX 网关不是桌面宿主，本机客户端启动仅在桌面端可用";

/// 一个「选择」（provider × account × client）。
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Selection {
    pub provider: String,
    pub account: String,
    pub client: String,
}

/// `prepare` 的选择：比 [`Selection`] 多一个可选的「带代理启动」。
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PrepareSelection {
    pub provider: String,
    pub account: String,
    pub client: String,
    #[serde(default)]
    pub use_proxy: Option<bool>,
}

/// `settings` 的写入体（3.6.1：`path` 变 `Option`、新增 `args`）。
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Configure {
    pub selection: Selection,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub args: Option<String>,
    pub revision: String,
}

fn unsupported<T>() -> Result<T, String> {
    Err(PLATFORM_UNSUPPORTED.into())
}

/// `GET /pending` —— 未完成的凭证切换备份。
pub fn pending() -> Result<Value, String> {
    unsupported()
}

/// `POST /recovery-prepare` —— 为某份备份准备恢复。
pub fn recovery_prepare(_backup: String) -> Result<Value, String> {
    unsupported()
}

/// `POST /prepare` —— 校验资格并进入「待确认」。
pub fn prepare(_selection: PrepareSelection) -> Result<Value, String> {
    unsupported()
}

/// `POST /confirm` —— 确认执行切换。
pub fn confirm(_intent: String, _restart_confirmed: bool) -> Result<Value, String> {
    unsupported()
}

/// `GET /status` —— 查询一次切换的进度。
pub fn status(_intent: &str) -> Result<Value, String> {
    unsupported()
}

/// `POST /cancel` —— 取消一次未完成的切换。
pub fn cancel(_intent: &str) -> Result<Value, String> {
    unsupported()
}

/// `POST /retry-start` —— 凭证已写入但客户端未启动时重试启动。
pub fn retry_start(_intent: String, _restart_confirmed: bool) -> Result<Value, String> {
    unsupported()
}

/// `POST /restore` —— 用备份恢复原凭证。
pub fn restore(_intent: String, _confirmed: bool) -> Result<Value, String> {
    unsupported()
}

/// `POST /settings` —— 读取客户端路径/参数设置。
pub fn settings(_selection: Selection) -> Result<Value, String> {
    unsupported()
}

/// `PATCH /settings` —— 保存客户端路径/参数设置（CAS：revision 不符即失败）。
pub fn configure(
    _selection: Selection,
    _path: Option<String>,
    _args: Option<String>,
    _revision: &str,
) -> Result<Value, String> {
    unsupported()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_operation_reports_platform_unsupported() {
        let selection = Selection {
            provider: "p".into(),
            account: "a".into(),
            client: "c".into(),
        };
        let prepare_selection = PrepareSelection {
            provider: "p".into(),
            account: "a".into(),
            client: "c".into(),
            use_proxy: None,
        };
        for result in [
            pending(),
            recovery_prepare("b".into()),
            prepare(prepare_selection),
            confirm("i".into(), false),
            status("i"),
            cancel("i"),
            retry_start("i".into(), false),
            restore("i".into(), false),
            settings(selection.clone()),
            configure(selection, None, Some("--x".into()), "r"),
        ] {
            assert_eq!(result.unwrap_err(), PLATFORM_UNSUPPORTED);
        }
    }
}
