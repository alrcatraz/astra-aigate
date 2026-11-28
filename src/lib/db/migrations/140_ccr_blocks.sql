-- 140_ccr_blocks.sql
-- PostgreSQL tier for the CCR (cache-control rescue) block store.
--
-- 移植自上游 OmniRoute（v3.8.5x 窗口）的 `src/lib/db/ccrBlocks.ts`：上游为同步
-- SQLite（lazy CREATE），本仓库为 async-first + PostgreSQL，按本仓库惯例改为
-- 编号迁移建表 + 异步模块（`src/lib/db/ccrBlocks.ts`）。
--
-- 语义：CCR 引擎内存 Map 的 durable 第二层，best-effort——任何写入/读取失败都
-- 视为"本次不持久"，绝不影响请求本身（引擎侧 deferDurable + try/catch 已兜）。
--
-- IF NOT EXISTS 与压缩分析类表同范式（可幂等重放）。

CREATE TABLE IF NOT EXISTS ccr_blocks (
  principal_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  content TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_accessed_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (principal_id, hash)
);

CREATE INDEX IF NOT EXISTS ccr_blocks_expires_at_idx ON ccr_blocks (expires_at);
