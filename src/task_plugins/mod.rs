//! 定时任务类插件子系统：协议解析、加密持久化、内置 QuickJS 沙箱、Cron 调度与远程商店集成。
//!
//! 对齐 Agent2API v3.6.0 `core/task_plugins/`。与 AIGX 既有的两类任务**互不相同**：
//!   - `src/scheduled_tasks/`：间隔型（凭证维护/模型刷新/版本检查），无脚本沙箱；
//!   - `/api/plugins/tasks`（`plugin_tasks.rs`）：Wasm 提供商插件申报的后台任务。
//! 本模块承载的是**用户可导入的单文件 `.js` 定时任务插件**（QuickJS 沙箱 + Cron +
//! 任务实例 + 官方商店）。
//!
//! ## 单文件插件示例
//!
//! ```javascript
//! /* @agent2api-task-plugin
//! {
//!   "id": "demo-checkin",
//!   "name": "示例签到",
//!   "version": "1.0.0",
//!   "defaultCron": "0 9 * * *",
//!   "defaultTimezone": "Asia/Shanghai",
//!   "defaultTimeout": 30,
//!   "permissions": { "domains": ["api.example.com"], "notify": true },
//!   "fields": [ { "key": "token", "label": "Token", "type": "password", "secret": true } ]
//! }
//! */
//! export async function onSchedule(ctx) {
//!   const res = await ctx.http.get('https://api.example.com/checkin');
//!   await ctx.notify.send('签到结果', `HTTP ${res.status}`);
//!   return { level: 'success', message: 'done' };
//! }
//! ```
//!
//! ## 接线状态
//! 路由与启动（`install` / `install_notify` / `spawn_scheduler`）由主控在 `main.rs`
//! 统一接线（本分支不改 main.rs 路由注册）。接线前模块整体尚未被调用，暂以
//! `#![allow(dead_code)]` 抑制未接线告警；接线后应移除该行。
#![allow(dead_code)]

pub mod cron_schedule;
pub mod sandbox;
pub mod sandbox_bridge;
pub mod scheduler;
pub mod store;
pub mod store_remote;
pub mod types;

pub use scheduler::spawn_scheduler;
pub use store::{install, install_notify};

/// 当前 UTC 毫秒时间戳（与上游 `logging::now_ms` 同口径）。
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
