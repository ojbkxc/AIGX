# 管理端：明确记录禁用的官方定时任务私有安装

功能默认关闭。只有管理员会话、当地单实例 SQLite 插件中心、进程显式设置 `AIGX_EXPERIMENTAL_PRIVATE_TASK_INSTALL=enabled`，以及同一数据库中已经通过受控流程初始化的安装与撤销权威同时成立时才可使用。设置变量不会初始化账本、打开插件或触发请求；没有 HTTP 初始化入口。没有生产初始化命令，也没有部署动作在这项改动中发生。

1. `POST /api/plugins/sources/{id}/upstream-task/install-review` 提交与原包复核相同的精确 `plugin_id`、`version`、`release_ref`、`archive_sha256`、`expected_source_revision`、`expected_snapshot_revision`、`expected_catalog_sha256`。管理员只读查看同源原包、发布者、权限、现行回执摘要、批准修订和私有安装修订。只有私有修订 0 可以继续新建。现有记录、撤销与来源状态不会因请求而改变。
2. `POST /api/plugins/sources/{id}/upstream-task/install` 提交上述原样 `candidate`、`expected_receipt_sha256`、`expected_stage_sha256`、`expected_permissions_sha256`、`expected_approval_revision`、`expected_install_revision: 0` 和 `confirm_install: true`。写事务重新校验已初始化的权威、当期来源/快照/密钥、同一份原包字节、准确权限、现行未撤销回执和没有遗留身份冲突。任何陈旧证据都不会自动换成最近版本。
3. 成功只返回 `install_recorded=true`、`install_enabled=false`、`runtime_authorized=false`，及 `scope=private_custody` 的 UUID 和修订 1。普通插件列表、正式注册表、运行队列和客户请求都不会增加或改变。重复请求不能变成更新或回滚。

关停/未初始化时返回 503；授权、输入、无回执/暂存证据及来源冲突采用现有插件中心错误边界；已撤销、修订冲突或旧身份占用可返回 409。不存在启动、重试、排程、下载、签发租约或真正执行的请求。在通过实际受控原包验收前，不能把这条禁用记录当成“插件已经接通”。
