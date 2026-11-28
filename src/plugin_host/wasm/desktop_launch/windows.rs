// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! `desktop_launch` 的平台相关部分。
//!
//! AIGX 用 `#[cfg]` 把 Windows 专属实现（Authenticode 签名读取）与非 Windows
//! 空实现分开：非 Windows 构建里本模块仍可编译，调用方拿到的是一条明确的
//! 「当前平台尚未接通本机客户端启动」错误，而不是链接失败或静默放行。

#[cfg(windows)]
mod signature;

#[cfg(windows)]
#[allow(unused_imports)] // 待接线：切换执行链路接通后由 operations 调用
pub(crate) use signature::verify_authenticode;

/// 非 Windows：本机客户端启动不适用，如实报错。
///
/// 与 Windows 实现同签名，调用方无需 `cfg` 分支。
#[cfg(not(windows))]
pub(crate) fn verify_authenticode(
    _path: &std::path::Path,
    _expected_signers: &[String],
) -> Result<(), String> {
    Err("当前平台尚未接通本机客户端启动".into())
}
