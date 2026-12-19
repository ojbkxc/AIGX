# A2A 官方定时任务：撤销指定的保管批准回执

这项操作不退役整个发布版本、不撤销发布者密钥、不停止任务、不影响旧插件注册表。只把一个原有的官方任务保管批准回执永久标为不可复用。没有正规安装、启用、运行或租约可被此操作创建。不会访问外网或读取包内容，普通目录刷新或上游缺项也不会触发撤销。

1. 管理员 `POST /api/plugins/sources/{id}/upstream-task/revocation-review`，提交 `plugin_id`、`version`。返回原有保管回执的发布者指纹、归档摘要、`receipt_sha256`、批准修订和撤销修订（0 或 1）。只接受原拥有来源 ID；该来源不必仍然可访问、仍有同一公钥或处于同一目录修订。回执摘要绑定本中心实例与原始不可变回执，不是权限凭证。
2. 看清目标后显式 `POST /api/plugins/sources/{id}/upstream-task/revoke`：提交同一个选择器 `receipt: {plugin_id, version}`，`expected_receipt_sha256`、`expected_approval_revision`、`expected_revocation_revision: 0`、`confirm_revocation: true` 和 `reason: operator_request | security_concern`。同一个 SQLite 写事务读取原回执并比较预期摘要，强制 0→1，只追加操作者、原因、时间等撤销事实，不修改原回执或原包。
3. 成功返回 `custody_revoked=true`、`install_approved=false`、`runtime_authorized=false`。原批准复核和批准事务遇到撤销记录拒绝。无回执或来源不符为 404，回执不可核定为 422，确认/摘要/修订冲突与使用已撤销回执为 409。重复撤销不能覆盖历史。

目前只支持插件中心现有本地 SQLite 权威，仍需已有管理员会话；没有撤销恢复 API。未来开放安装前必须显式初始化、验证权威账本，且在每次安装及新租约的同一权威事务中消费拒绝事实；缺失或无法读取权威不能被当成未撤销。多节点、回执追加重审、整个发布版本的退役、签名者撤销及在途终止分别设计和验证，不能用这个接口假装已经实现。测试用独立合成包与临时数据库，不执行脚本。
