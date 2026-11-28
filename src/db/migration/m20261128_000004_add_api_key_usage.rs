//! 迁移 000004 — 新增 API Key 用量独立台账表 `api_key_usage_events`
//! （对齐 Agent2API v3.6.1 `db/schema_api_key_usage.sql`）。
//!
//! - `api_key_usage_events(row_id,id,key_id,ts,tokens,requests)`；
//! - `id` 唯一（按请求 id 幂等写入）；`(key_id, ts)` 索引供窗口聚合；
//! - 与请求明细表脱钩：清日志/裁剪不回退额度。
//!
//! SQLite 场景由 `key_usage::install` 用 `include_str!` 建表（默认后端），
//! 本迁移覆盖启用 sea-orm 的 PostgreSQL/MySQL 后端。

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .create_table(
                Table::create()
                    .table(ApiKeyUsageEvents::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::RowId)
                            .big_integer()
                            .not_null()
                            .auto_increment()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::Id)
                            .string_len(255)
                            .not_null()
                            .unique_key(),
                    )
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::KeyId)
                            .string_len(64)
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::Ts)
                            .big_integer()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::Tokens)
                            .big_integer()
                            .not_null()
                            .default(0),
                    )
                    .col(
                        ColumnDef::new(ApiKeyUsageEvents::Requests)
                            .big_integer()
                            .not_null()
                            .default(1),
                    )
                    .to_owned(),
            )
            .await?;
        manager
            .create_index(
                Index::create()
                    .name("idx_api_key_usage_events_key_ts")
                    .table(ApiKeyUsageEvents::Table)
                    .col(ApiKeyUsageEvents::KeyId)
                    .col(ApiKeyUsageEvents::Ts)
                    .to_owned(),
            )
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(ApiKeyUsageEvents::Table).to_owned())
            .await?;
        Ok(())
    }
}

#[derive(DeriveIden)]
enum ApiKeyUsageEvents {
    Table,
    RowId,
    Id,
    KeyId,
    Ts,
    Tokens,
    Requests,
}
