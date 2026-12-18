# 插件历史基线与恢复顺序

- [v1.0.0](https://github.com/ojbkxc/AIGX/releases/tag/v1.0.0) 是早期源码标签，GitHub 页面标记为 tagged。网关有 Rust Bridge 适配器与 Cloudflare 账号池，这不等于可安装插件。
- [v1.0.52 到 v1.0.53](https://github.com/ojbkxc/AIGX/compare/v1.0.52...v1.0.53) 展示了从插件页面与 API 到宿主与 PluginBridge 的早期接线，可用来辨认哪些旧入口只是空态。
- [v1.0.166](https://github.com/ojbkxc/AIGX/releases/tag/v1.0.166) 是当前最早保留的 GitHub 正式发布（提交 `2e0cbb37`）。它是恢复 AIGX 已有产品工作流的基线，而不是当前兼容性证书。
- 上游行为对照用 [Agent2API v3.7.2 的固定源码](https://github.com/aimod-cc/Agent2API/tree/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db)。原版插件包、宿主版本和已验证的方法必须分别记账。

| 工作流 | v1.0.166 的证据 | 当前恢复边界 |
|---|---|---|
| 来源、版本、安装、启停 | [插件管理页](https://github.com/ojbkxc/AIGX/blob/v1.0.166/frontend/src/components/plugins/PluginManagerPage.tsx) 与 [插件请求定义](https://github.com/ojbkxc/AIGX/blob/v1.0.166/frontend/src/api/endpoints/plugins.ts) 两套入口（WASM、脚本） | 复用入口与操作顺序；来源摘要检查、安装、启用和真实执行是不同状态。不要把检查回执当成安装或授权。 |
| 上游账号、登录、续期 | [账号适配与状态](https://github.com/ojbkxc/AIGX/tree/v1.0.166/src/account_session) 和 [历史差距记录](https://github.com/ojbkxc/AIGX/blob/v1.0.166/docs/ACCOUNT-POOL-PLUGIN-PARITY.md) | 先验证不含真实账号的导入与状态契约；凭据只由获授权的同一账号持久维护。登录、续期分别验收。 |
| 上游签到、记录、计划 | [签到中心](https://github.com/ojbkxc/AIGX/blob/v1.0.166/frontend/src/pages/CheckinCenter.tsx) 与 [宿主调度](https://github.com/ojbkxc/AIGX/tree/v1.0.166/src/checkin) | 恢复账号旁的本地状态、历史和计划；手动与自动共用去重，未确认只能核对，不能当作失败重发。与客户每日签到、平台奖励分离。 |
| 模型目录绑定与路由 | [账号绑定目录](https://github.com/ojbkxc/AIGX/blob/v1.0.166/src/account_session/catalog.rs) 和 [插件 Bridge](https://github.com/ojbkxc/AIGX/blob/v1.0.166/src/bridge/plugin.rs) | 先按账号隔离目录和草稿；管理员明确审核、通路验证后才加入客户路由。展示并集不是授权，未知账号不能借用其他账号的目录。历史插件 Bridge 的聊天支持不等于所有接口兼容。 |

值得复用的是稳定 provider 别名、账号去重与脱敏状态、revision 并发控制、流式数据流的统一出口。不要恢复旧账号来源“安装即授权”等便捷路径；缺少明确终止信号的流既不能被填成正常结束，也不能为同一请求重放已交付内容。v1.0.166 有原生和脚本签到流程，但历史报告记录了 WASM 签到方法未接通；不能把旧 UI 或旧能力表当成覆盖。

兼容验收先拿一个可安装的固定原包走完整链路，再扩展插件类型。旧界面的入口、批量操作、错误解释和审核状态值得保留；不整体恢复旧脚本宿主、历史凭据接入或以前的能力声明。

固定 CodeArts `0.1.0-beta.1` 仍用于断网原包核对、元数据、`init` 和无账号目录回归。其 [发布源码清单](https://github.com/ProvidersPlugin/Agent2Providers/blob/694d5d95e2ad721dc0980bf114997d507e5997fa/wasm/codearts/wasm.json) 声明了 [A2A v3.7.2 已退役的刷新能力](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/desktop-tauri/src-tauri/server/src/server/core/plugin_host/wasm/manifest.rs)。摘要匹配仍是有效离线证据，不能证明该包可在目标版本安装或续期，也不应通过重新开启退役能力来制造兼容。
