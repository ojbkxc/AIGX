# 插件动态目录：发现与准入分开

不把插件名字、版本或包摘要写死在 AIGX 程序中。新增符合当前协议及已授权格式的包，应通过源更新后进入校验流程；**如果上游改的是协议、运行时、签名或发布形式，则仍需明确兼容开发和新验收**，不得假装能自动使用。

| 来源类型 | 当前行为 |
|---|---|
| AIGX 已有规范的自定义 v1/v2 目录 | 新 ID、新版本随管理员刷新进入同一来源；验证只按当次目录快照锁定的版本、URL、大小、包 SHA-256 和可选模块 SHA-256。继续遵守来源密钥、权限和批准；未批准不安装，未启用不挂载。 |
| Agent2API 官方原生 CDN v1 目录 | 在固定真实源地址识别 `tag_name/assets[]`，写入 `snapshot.upstream_discovery`，并为每个精确产物捕获经过校验的下载地址 `asset_url`。`listed_only` 的 `agent`/`web`/`local_collector` 精确版本可按快照锁定的 size/SHA-256 生成**未签名**校验预览，必须管理员显式 `acknowledge_unsigned` 才能批准；`scheduled_task` 仍只走独立保管/批准流程。**不写入目录 entries**。 |
| Agent2API 社区原生 CDN v1/v2 | 固定真实源地址分别识别两个 schema；优先读 releases 数组，顶层重复的当前版本不重复累计。刷新时校验下载地址（`agent2api.dev` 固定路径，`repo`/`tag`/`asset` 查询参数与声明的产物、标签一致），精确版本同样生成未签名预览并需显式确认。未知类别/协议进入有原因的发现状态，不加入准入。 |
| 喜鹊脚本及任意自定义上游格式 | 不复用 WASM 准入。喜鹊需独立批准的脚本宿主、来源解析、依赖锁和身份绑定。在其准备好前不可标为可用。 |

真实读取核对的三个源为 CDN 的 `agent2api/feeds/plugins/{catalog,community-wasm,community-plugins}.json`。官方 51 行、社区两个 schema 各 16 行（不是 32 个不同插件）。该次读取仅取目录，未访问目录中的资产或账号。条目、计数和发布日期会变化并非程序白名单。其它网站的同名路径不自动得到 Agent2API 格式身份；实际来源是配置保存时明确选择的源 URL。支持的 payload 必须在对应 schema 内，没有未知 schema 降级。

## 快照和阶段含义

- 每次刷新捕获正在使用的源修订和上一次目录快照号。较慢返回的并发刷新不能覆盖赢家；较小上游自报 revision（官方）/lastSyncedAt（社区）不会覆盖较新发现。自报值不代表可信签名。
- 失败的网络/解析、未知格式、原生空目录保留上一次可用快照。相同源修订下文件字节完全一致时不推进快照，不作废正在进行的审批。源 URL 更换仍淘汰旧快照。
- `upstream_discovery.packages[].status` 描述的是上游条目：`listed_only`、`upstream_disabled`、`unsupported_family`、`unsupported_protocol`。可选 `artifact` 是来源声明的候选 pin，不是验签；`artifact.asset_url` 是刷新时校验过的精确下载地址。只有 `listed_only` 且 family 为 `agent`/`web`/`local_collector`、存在唯一精确 artifact 的版本可以通过现有 verify/approve 接口生成预览；`scheduled_task` 仍走 `upstream-task/*` 保管接口（否则返回 `feed_custody_required`）。旧快照缺少社区 `asset_url` 时返回 `feed_refresh_required`，刷新一次即可（官方路径可确定推导）。该目录没有权力授予密钥或修改权限。
- 已有下载器仍限定 HTTPS、禁止重定向，并执行既有网络地址规则；feed 产物只按目录快照锁定的精确 size 与 SHA-256 绑定，下载地址限定为 `agent2api.dev` 的官方/社区固定路径。内嵌签名在拿到受授权的分离发布者签名规范前**不冒充验签**：官方包含内嵌签名时预览标记 `feed_embedded_signature_unverified`，无内嵌签名时为 `feed_digest_only`，两者都是 `unsigned`，不得写成 `verified`，批准必须显式 `acknowledge_unsigned`。已声明的目录分离签名（自定义源 / `a2a_task_v1`）仍按原有规则。不能拿校验和或测试签名代替发布者。
- 校验预览与批准都复用运行器装配前的策略闸门（provider/collector 的 `PermissionPolicy`、`scheduled_task` 的 `TaskSpec::parse`）：运行时无法装配的包在 verify 阶段即以 `layout_rejected` 拒绝（诊断码 `runtime_provider_policy_rejected` / `runtime_collector_policy_rejected` / `runtime_task_policy_rejected`），不会拿到可批准预览；批准时还会对已落盘字节重跑同一闸门。
- “动态兼容”还需要逐包真实账号、可选任务、运行、路由或采集的独立验证。目录适配只负责发现和隔离安全边界。

托管测试使用原有真实后端和隔离来源：每次生成未见过的合成插件 ID；首次目录只有旧版本；新版本发布前验证拒绝且没有下载；刷新只发现、显式校验才下载并验 CI 本地分离签名；管理员批准后显式升级、回滚、卸载。不是对真实官方/社区发布物的安装验收。
