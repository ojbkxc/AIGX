//! 账号型渠道会话池 —— 渠道内的第二级调度（账号级优先级/冷却/并发/粘性）。
//!
//! 模块划分：
//! - [`model`]：账号/凭证数据模型（凭证独立于 `Channel` 存储）
//! - [`registry`]：provider 目录（粘贴哪家 Key、用哪个原生 Bridge）
//! - [`adapter`]：账号 → `Bridge` 适配（复用既有原生 Bridge）
//! - [`store`]：KV 持久化 + 内存池 + 租约式并发 + 冷却表
//! - [`rotate`]：失败分类 → 冷却时长（分类复用渠道断路器）
//! - [`rpm`]：账号级 60 秒滑动窗口请求速率限制（RPM，纯内存）
//! - [`maintenance`]：周期清理（冷却过期、凭证过期状态同步）
//! - [`refresh`]：账号级 token 自动刷新（qoder / autoclaw / trae / codearts / officeace，表驱动）
//! - [`flight`]：刷新单飞原语（一次性 refresh_token 必须并发收口）
//! - [`catalog`]：按账号自动发现上游模型目录（抄 Agent2API 的 provider 目录）
//! - [`usage_query`]：余额自动查询巡检（按账号独立间隔，抄 A2A 的 usageQuery）
//! - [`secret`]：凭证的 AES-256-GCM 真加密（抄 Agent2API 的 crypto.rs）
//! - [`import`]：从本机其他 AI 客户端（cc-switch）导入账号
//! - [`plugin`]：插件账号合同（不透明凭证 / 公开投影 / 身份归并 / 状态 CAS）
//! - [`auth_file`]：账号文件导入（authFileContent / b64 / Cookies SQLite）
//! - [`sorting`]：服务端账号排序规则（credit / balance / added）
//! - [`usage_jobs`]：余额查询异步任务（start / cancel / 状态）
//! - [`subscriptions`]：内置订阅三家（claude / chatgpt / codex-subscription）的数据面适配
//! - [`custom_providers`]：自定义提供商（运行期 CRUD / 模型目录拉取 / `custom-*` 账号）

pub mod adapter;
pub mod auth_file;
pub mod balance;
pub mod catalog;
pub mod custom_providers;
pub mod flight;
pub mod import;
pub mod limiter;
pub mod maintenance;
pub mod model;
pub mod plugin;
pub mod refresh;
pub mod registry;
pub mod rotate;
pub mod rpm;
pub mod secret;
pub mod sorting;
pub mod store;
pub mod subscriptions;
pub mod usage_jobs;
pub mod usage_query;

pub use model::AccountSession;
pub use store::AccountSessionStore;
