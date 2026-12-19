# 本地 QuickJS 单文件打包（不代表第三方原包安装）

这是给自己编写或明确获授权的本地任务的离线打包工具。只接受源码里已经声明的 `local-task-*` 身份，版本、ID 须与脚本头完全一致。它不会重写源码、改变换行或改写发布者标识。**不要用这个工具把 A2A 官方/社区产物改包装成它们的原包**。官方裸 JS 的原生准入、原签名和运行仍是独立兼容项。

由可信的独立记录拿到源码 SHA-256。下列命令从标准输入读取一个 UTF-8 JS 文件（最多 256 KiB）；生成包写标准输出，摘要回执写标准错误。失败时退出非零且不输出包体。用新的输出路径，避免 shell 重定向覆盖重要文件。

```sh
python3 -I tools/package_local_quickjs.py --id local-task-example --version 1.0.0 \
  --source-sha256 "$INDEPENDENT_SOURCE_SHA256" < local-task-example.js > local-task-example.zip
```

生成包只包含标记为本地打包的 `pack.json` 与**原始字节** `script.js`；不会导入目录、签名、审批、启用、调度或执行。ZIP 摘要与源码摘要是两个不同的锁。维护私有插件源时，目录需要明确声明 `category: scheduled_task`、`target: task-script`、ZIP `asset.sha256`、大小及 `asset.module_sha256`（源码 SHA-256）。该包本身默认**未签名、未批准**，回执不是凭据。

若接入 AIGX，应使用独立受信的本地源及其正常签名审查，不能把本地源的密钥当作原上游发布者。中心仍独立校验 ZIP 类型/声明、源码身份、包/模块摘要、签名和权限，并要求显式批准才能安装、显式启用才挂载。没有 ZIP 验证失败转裸 JS，也没有新的 HTTP 导入端点或信任例外。

CI 只使用自写无害脚本和临时本地信任根。只验打包和现有管理端准入、批准、启用/禁用、卸载；没有调用脚本、启动排程或读取真实供应信息。
