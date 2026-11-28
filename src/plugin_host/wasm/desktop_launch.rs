// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! `desktop.launch.v1` —— 本机客户端凭证切换（宿主侧）。
//!
//! 插件声明「能把账号凭证切换进哪些本机客户端」，宿主据此校验程序身份并把
//! 凭证写进声明限定的位置。3.6.1 把它做成了 Antigravity CLI 切号宿主：新增
//! Authenticode 签名校验与 `switch_only`（仅切换凭证）。
//!
//! ── 模块结构 ──────────────────────────────────────────────────────
//! - [`declaration`]：`wasm.json` 的 `desktop_launch` 声明（含
//!   `Identity::Authenticode{signers≤8}` 与 `switch_only` 互斥校验）。
//! - [`operations`]：`/api/plugins/desktop-launch/*` 的操作契约（请求体形状
//!   逐字段对齐上游 3.6.1，含 `Configure.path: Option` 与 `args`）。
//! - `windows`：Authenticode 签名读取（Windows 用 Win32 FFI，非 Windows 空实现）。
//!
//! ── 平台边界（如实声明）───────────────────────────────────────────
//! 上游的切换执行依赖桌面壳（Tauri）+ 本机管理会话；AIGX 是无界面网关服务，
//! 不具备这些条件。按任务口径，能力**声明即服务**（列入 `SERVED_CAPABILITIES`、
//! 可加载、端点真实注册），但执行动作返回明确的「平台不支持」错误，不静默
//! 不服务、也不假装完成。

// 声明结构体镜像上游完整契约（`validate` 只读其中一部分）；网关侧不执行切换，
// 故 `ProxyLaunch.kind` 等字段只被 serde 反序列化、从不读取。显式放行未使用告警。
#[allow(dead_code)]
pub(crate) mod declaration;
// 请求体结构逐字段对齐上游，部分字段（如 `Selection.provider/account/client`）
// 在网关侧只透传不读取；端点契约完整保留以便主控接通真实实现时零改动。
// `unnecessary_wraps`：网关侧每个操作都返回统一的 `Result` 以便替换为真实
// 实现，暂全部走 `Err(平台不支持)` 分支。
#[allow(dead_code, clippy::unnecessary_wraps)]
pub(crate) mod operations;
// 待接线：Authenticode 校验在桌面宿主接通真实切换链路后调用；网关侧只保留
// 声明校验与端点契约，故此处显式放行未使用告警（不是遗漏）。
#[allow(dead_code, clippy::unnecessary_wraps)]
mod windows;
/// 契约（写进 `init` 的能力描述，形状对齐上游 `desktop_launch::contract`）。
pub(crate) fn contract() -> serde_json::Value {
    serde_json::json!({
        "capability": declaration::CAPABILITY,
        "entry": "local_desktop_confirmation",
        "methods": [declaration::CHECK, declaration::PREPARE],
        "storage": ["json_file", "sqlite", "keyring"],
        "platforms": ["windows"],
        "implicitExecution": false,
        "credentialsReturnedToUi": false,
        // AIGX 是无界面网关：能力可声明、端点可注册，但执行返回平台不支持。
        "execution": "unsupported_on_gateway",
        "served": super::manifest::served(declaration::CAPABILITY),
    })
}
