# A2A 官方包：内嵌签名与 AIGX 准入差别

本轮基准：A2A [v3.7.3](https://github.com/aimod-cc/Agent2API/releases/tag/v3.7.3)，源码 `f1f77a082ddfc76733e9c6980f1136a9388bad84`。2026-12-19 核对的官方 CDN 目录 revision 2899 为下列版本列出 ZIP 和 `.sha256`，**未列出签名整个 ZIP 摘要的分离签名**。`.sha256` 是校验值，不是发布者签名。

三个精确 ZIP 的大小、摘要、成员与模块摘要见[固定向量](fixtures/a2a-v3.7.3-publisher-fixtures.json)。仅用公开的 [`official-2026` 公钥](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/plugin_host/install.rs#L62-L72)和标准 Ed25519 正常验签，不读私钥，不加载任何插件。

| 官方原包 | ZIP SHA-256 前缀 | 对 A2A 内嵌消息的证据 | 将同一签名用于 AIGX 的 ZIP 摘要 |
|---|---|---|---|
| AI Status Watch 1.0.0 | `06eb45d9…` | 用[公开任务文档](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/docs/task-plugins.md#L414-L434)规定的任务消息，正向验证 | 拒绝 |
| Claude Code 采集器 0.1.0 | `ae598524…` | 仅对这个固定发布物，按[对应宿主协议](https://github.com/aimod-cc/Agent2API/blob/f1f77a082ddfc76733e9c6980f1136a9388bad84/desktop-tauri/src-tauri/server/src/server/core/local_direct/manifest.rs#L459-L520)的常量测试向量正向验证；不是通用采集器验签器 | 拒绝 |
| AtomCode 0.1.2 | `aee3657f…` | ZIP、入口 WASM、权限清单和内嵌签名声明均固定；**未构造也未验证此版本的内嵌签名消息**。旧 beta 证据不适用于它 | 拒绝；不是「A2A 内嵌签名无效」 |

正向证据对两个包的**发布者签名消息**成立，不等于签名覆盖 ZIP 的所有成员。ZIP 摘要另固定精确容器字节。没有批准、启用、运行、签到、账号或客户调用。徽章和发版表不得把此记录写成 AIGX 原包准入已通过。

## AIGX 当前应继续拒绝

[AIGX 插件中心](https://github.com/ojbkxc/AIGX/blob/e98343792f5ed55961322b96ce94ca061002b0a7/src/plugin_package/center.rs#L2255-L2330)识别包内已声明签名，但要求目录中的受信分离签名对 *原 ZIP 的 32 字节 SHA-256* 验证。包内已声明签名却没有分离签名时，应保持 `package_signature_requires_catalog_detached_signature`。**不要删除包内签名、用无签名确认代替、把摘要当签名、把测试密钥说成发布者密钥，或在一次校验失败后自动换格式**。测试向量只记录行为，不改变这条规则。

## 安全接入路径与验收

1. **优先选择发布者提供受授权的分离签名**，使用确切原 ZIP 与独立受信来源登记的发布者公钥，复用现有 AIGX 签名方案。若没有此发布物，请求发布方提供带清晰授权的协议规范、正负向量或独立验证接口；没有拿到不要启用。此记录不代表已经联系对方。
2. 如将来支持内嵌签名，应先取得适用的授权/许可审查，尤其是 AtomCode 这类依赖上游 manifest/UI 规范化的消息格式。此仓库没有复制、链接或调用上游 AGPL canonicalizer。运行时按明确的源和包族/格式选择验证，签名域、密钥用途、权限审批与原始字节绑定独立检查，不提供跨模式回退。
3. 验收顺序：已授权的原始发布物和签名正例 → 跨格式、错误密钥、内容改变、版本/类型/权限不对应均拒绝 → 验签不等于批准，旧审批不得复用到新字节 → 独立隔离的原包运行验收。没有后两步不计全链路兼容。真实供应账号、调度和采集另行授权。

`tools/verify_a2a_publisher_fixtures.py` 在标准输入接收固定 ZIP，大于固定位数、错误 SHA 或结构改变立即拒绝。它只读内存和不执行成员。托管任务分别检查三个正版文件及截断输入。
