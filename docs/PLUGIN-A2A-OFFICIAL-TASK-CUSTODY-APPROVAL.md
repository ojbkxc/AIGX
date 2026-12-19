# A2A 官方定时任务：原包保管复核与批准回执

本阶段只批准已有的官方原包保管记录，不批准安装、不启用、不执行。它不接入原有安装批准、运行器、定时调度、账号、模型或客户路由。服务端只能读取并重新核验本地暂存的确切 ZIP 和原始脚本，不访问上游、不接收下载 URL。

1. 管理员使用 `POST /api/plugins/sources/{id}/upstream-task/approval-review`。请求是已暂存的原样 `candidate` 对象：`plugin_id`、`version`、`release_ref`、`archive_sha256`、`expected_source_revision`、`expected_snapshot_revision`、`expected_catalog_sha256`。这一步仅返回核验过的 `review.staged`、`review.stage_sha256`、结构化权限 `review.permissions`、`review.approval_revision`。它不会写入审批回执。
2. 管理员读完权限后，显式调用 `POST /api/plugins/sources/{id}/upstream-task/approve`，提交同一个 `candidate` 对象、`expected_stage_sha256`、`expected_permissions_sha256`、`expected_approval_revision` 以及 `confirm_permissions=true`。权限摘要由 `review.staged.binding.permissions_sha256` 提供；暂存摘要也可从原 Stage 结果取得。任何变更必须重新复核，不允许沿用空确认或隐式目录判断。
3. 服务端独立复验原归档、原始脚本、发布者签名及权限，SQLite 同一事务再核对当前来源、可信公钥、目录快照、暂存原始证据/字节和审批修订。成功后只在独立保管批准表插入一条只可写一次的回执，包含批准人、时间、暂存摘要、来源/快照、ZIP/脚本、签名者公钥指纹及权限摘要。回执由初始修订 0 递增为 1；重复提交不改写旧回执。
4. 返回 `official_a2a_task_custody_approved_only`，`custody_approved=true`、`install_approved=false`、`runtime_authorized=false`。原有批准和启用 API 不能消费这个回执，不会把它变成运行器文件或授予任何系统能力。

条件不满足时：缺少暂存记录为 404；来源、可信密钥、快照、确认摘要或审批修订变化为 409；确切暂存字节或签名校验失败为 422。拒绝不改变已经保存的回执。新的目录不会自动重新批准旧版本。此阶段没有重审、撤销或历史列表接口；后续若引入安装，仍必须新建显式且可撤销的运行授权边界并检查当前可信状态。

测试只使用合成独立密钥和无副作用脚本，对跨重启确认、并发审批 CAS、签名者丢失、快照改变、权限不匹配、暂存校验失败、无旧安装回落和管理员边界分别验收。不会实际运行任何脚本。
