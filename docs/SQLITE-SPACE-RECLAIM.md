# SQLite 日志空间回收

日志已按保留策略删除，不代表 SQLite 文件会立刻变小。空页通常留在数据库内给后续写入复用。

[Agent2API 的数据库压缩](https://github.com/aimod-cc/Agent2API/blob/d11b649bac0042cc5afbe8e0b36de5fedfd6f8db/desktop-tauri/src-tauri/server/src/server/request_stats/maintenance.rs#L143-L210) 在请求统计库上先后执行 WAL checkpoint 和 VACUUM。这里的“压缩”不是 gzip，也不是上下文压缩。AIGX 的 SQLite KV 与账户、配置、钱包等共用文件，不能把会重建整库的工作挂在线上请求或定时任务里。

AIGX 的首版走 [SQLite VACUUM INTO](https://www.sqlite.org/lang_vacuum.html)：只读打开原库，生成紧凑副本。它不删除日志、不更改保留期、不修改原库或发起热切换。适用于 SQLite KV，不适用于 PostgreSQL 或 JSON FileStore。

## 先预览

```sh
python3 tools/sqlite_reclaim.py --db /path/to/aigx.db
```

结果包含主库、WAL 和空页字节数。空页不是保证能释放的字节；要看副本实测。工具不输出日志内容、密钥或账务记录。

## 维护窗口生成副本

先备份并停止所有使用该库的网关进程和其他写入者。不要把正在写入的源库直接替换成副本。然后执行：

```sh
python3 tools/sqlite_reclaim.py --db /path/to/aigx.db \
  --output /path/to/aigx.compact.db --service-stopped
```

- 输出必须是同一目标目录内的新文件路径，不覆盖任何已有文件。工具预留磁盘空间，检查副本完整性、KV 行数和源是否在校验期间被改动。没有节省空间时不保留副本。
- `saved_bytes_in_copy` 比较的是原库（含 WAL）和紧凑副本，不代表线上已释放空间。SQLite 的 WAL 可能还有已提交内容，不要手工删原库的 `-wal` / `-shm`。参见 [SQLite WAL 文档](https://www.sqlite.org/wal.html)。
- 切换必须在停写窗口走现有备份恢复流程。先保留原库及关联文件，再用副本启动隔离实例确认配置、日志查询、余额和用量；核验通过后才切生产，保留可回退的原库。此工具不会自动切换或删除原库。
