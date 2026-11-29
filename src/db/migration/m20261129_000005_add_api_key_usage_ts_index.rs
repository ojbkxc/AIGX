//! 迁移 000005 — 给 `api_key_usage_events` 补纯 `ts` 索引。
//!
//! 背景：保留策略按 `ts < cutoff` 分批删除过期台账行（`key_usage::purge_before`），
//! 原表只有 `(key_id, ts)` 复合索引，前缀是 `key_id`，按 ts 范围删只能全表扫。
//!
//! 为什么不改迁移 000004：已升级的库 `seaql_migrations` 里已有 000004 记录，
//! 不会再重跑；改它对新装有效、对存量库无效。必须新增一条。
//!
//! SQLite 场景（默认构建）由 `key_usage::install` 用 `include_str!` 执行
//! `db/schema_api_key_usage.sql` 建表（`CREATE INDEX IF NOT EXISTS` 幂等），
//! 本迁移覆盖启用 sea-orm 的 PostgreSQL/MySQL 后端。

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .create_index(
                Index::create()
                    .name("idx_api_key_usage_ts")
                    .table(ApiKeyUsageEvents::Table)
                    .col(ApiKeyUsageEvents::Ts)
                    // 幂等：手工补过索引或曾中断重跑的库不应因「已存在」失败。
                    .if_not_exists()
                    .to_owned(),
            )
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .name("idx_api_key_usage_ts")
                    .table(ApiKeyUsageEvents::Table)
                    .to_owned(),
            )
            .await?;
        Ok(())
    }
}

#[derive(DeriveIden)]
enum ApiKeyUsageEvents {
    Table,
    Ts,
}
