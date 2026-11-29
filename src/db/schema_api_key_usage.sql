-- API Key 用量独立台账（对齐 Agent2API v3.6.1 `db/schema_api_key_usage.sql`）。
--
-- 设计口径：
-- 1. **与请求明细 `reqlog:*` 脱钩**：清理日志/容量裁剪/按天保留都不会回退已用
--    额度；手动清零与删除 Key 只动本表，不影响历史报表。
-- 2. **按请求 id 幂等**：`id` 唯一，写入用 `INSERT OR IGNORE`，重试/重复记账
--    不会双计。
-- 3. 窗口统计（每日/每周/每月/累计）按 `ts` 毫秒时间戳在查询侧聚合，
--    `idx_api_key_usage_events_key_ts` 让「单 Key 全量/近窗」读走索引。
CREATE TABLE IF NOT EXISTS api_key_usage_events (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  key_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_api_key_usage_events_key_ts ON api_key_usage_events(key_id, ts);
-- 4. 保留策略按 `ts < cutoff` 分批删（`key_usage::purge_before`）。纯 ts 索引
--    让删除只扫过期区间，而不是每次全表扫。
CREATE INDEX IF NOT EXISTS idx_api_key_usage_ts ON api_key_usage_events(ts);
