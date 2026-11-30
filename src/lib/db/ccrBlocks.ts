/**
 * Durable second tier for the CCR block store (#9061).
 *
 * The CCR engine's in-process `Map` stays the hot cache; this module is what makes its
 * promise survive an eviction, a TTL sweep, a restart, or a retrieve that lands on
 * another instance. Every function here is best-effort: the caller treats a throw as
 * "not durable this time", never as a request failure.
 *
 * Port note (astra-aigate): converted from upstream OmniRoute's synchronous SQLite
 * module to this fork's async-first DB layer (getAsyncDb; PostgreSQL via the
 * `140_ccr_blocks.sql` migration). Semantics preserved — best-effort, expired reads
 * are deleted and reported as misses, never surfaced as request failures.
 */
import { getAsyncDb, getDbDriver } from "./core";

export interface CcrBlockRow {
  principalId: string;
  hash: string;
  content: string;
  bytes: number;
  chars: number;
  lines: number;
  contentType: string;
  source: string;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number;
}

interface CcrBlockDbRow {
  content: string;
  bytes: number;
  chars: number;
  lines: number;
  content_type: string;
  source: string;
  created_at: number;
  last_accessed_at: number;
  expires_at: number;
}

/**
 * Writes older than this are not worth a prune scan on every call.
 * ponytail: counter-based throttle, swap for a scheduled sweep if the table ever grows
 * fast enough that 200 writes of drift matters.
 */
const PRUNE_EVERY_N_WRITES = 200;
let writesSincePrune = 0;

let tableEnsuredForDb: unknown = null;

/** SQLite lazily creates its table; PostgreSQL gets it from 140_ccr_blocks.sql. */
function ensureCcrBlocksTable(db: ReturnType<typeof getAsyncDb>): void {
  if (tableEnsuredForDb === db) return;
  if (getDbDriver() !== "sqlite") {
    tableEnsuredForDb = db;
    return;
  }
  // fire-and-forget: the durable tier is best-effort and the table materialises on
  // the first write (INSERT OR REPLACE tolerates the create racing).
  void db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ccr_blocks (
         principal_id TEXT NOT NULL,
         hash TEXT NOT NULL,
         content TEXT NOT NULL,
         bytes INTEGER NOT NULL,
         chars INTEGER NOT NULL,
         lines INTEGER NOT NULL,
         content_type TEXT NOT NULL,
         source TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         last_accessed_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL,
         PRIMARY KEY (principal_id, hash)
       )`
    )
    .run()
    .catch(() => {
      /* best-effort: a failed create just means this pass is not durable */
    });
  tableEnsuredForDb = db;
}

export async function persistCcrBlock(row: CcrBlockRow): Promise<void> {
  try {
    const db = getAsyncDb();
    ensureCcrBlocksTable(db);
    await db
      .prepare(
        `INSERT OR REPLACE INTO ccr_blocks (
           principal_id, hash, content, bytes, chars, lines,
           content_type, source, created_at, last_accessed_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.principalId,
        row.hash,
        row.content,
        row.bytes,
        row.chars,
        row.lines,
        row.contentType,
        row.source,
        row.createdAt,
        row.lastAccessedAt,
        row.expiresAt
      );

    if (++writesSincePrune >= PRUNE_EVERY_N_WRITES) {
      writesSincePrune = 0;
      await pruneExpiredCcrBlocks(Date.now());
    }
  } catch {
    /* best-effort: the caller treats a throw as "not durable this time" */
  }
}

/** Returns the block only while it is unexpired; an expired row is deleted and read as a miss. */
export async function loadCcrBlock(
  principalId: string,
  hash: string,
  now: number
): Promise<CcrBlockRow | null> {
  try {
    const db = getAsyncDb();
    ensureCcrBlocksTable(db);
    const row = (await db
      .prepare(
        `SELECT content, bytes, chars, lines, content_type, source,
                created_at, last_accessed_at, expires_at
           FROM ccr_blocks WHERE principal_id = ? AND hash = ?`
      )
      .get(principalId, hash)) as CcrBlockDbRow | undefined;

    if (!row) return null;
    if (row.expires_at <= now) {
      await deleteCcrBlockRow(principalId, hash);
      return null;
    }

    return {
      principalId,
      hash,
      content: row.content,
      bytes: row.bytes,
      chars: row.chars,
      lines: row.lines,
      contentType: row.content_type,
      source: row.source,
      createdAt: row.created_at,
      lastAccessedAt: row.last_accessed_at,
      expiresAt: row.expires_at,
    };
  } catch {
    return null; // "not durable this time" reads as a miss
  }
}

export async function touchCcrBlock(
  principalId: string,
  hash: string,
  lastAccessedAt: number
): Promise<void> {
  try {
    await getAsyncDb()
      .prepare(`UPDATE ccr_blocks SET last_accessed_at = ? WHERE principal_id = ? AND hash = ?`)
      .run(lastAccessedAt, principalId, hash);
  } catch {
    /* best-effort */
  }
}

export async function deleteCcrBlockRow(principalId: string, hash: string): Promise<void> {
  try {
    await getAsyncDb()
      .prepare(`DELETE FROM ccr_blocks WHERE principal_id = ? AND hash = ?`)
      .run(principalId, hash);
  } catch {
    /* best-effort */
  }
}

/** Drops every durable block. Mirrors the engine's `resetCcrStore()` so that "reset" keeps
 * meaning reset once the store has a second tier. */
export async function deleteAllCcrBlocks(): Promise<void> {
  try {
    await getAsyncDb().prepare(`DELETE FROM ccr_blocks`).run();
  } catch {
    /* best-effort */
  }
}

/** Drops every block whose TTL has passed. Returns how many rows went. */
export async function pruneExpiredCcrBlocks(now: number): Promise<number> {
  try {
    const result = (await getAsyncDb()
      .prepare(`DELETE FROM ccr_blocks WHERE expires_at <= ?`)
      .run(now)) as { changes?: number };
    return result?.changes ?? 0;
  } catch {
    return 0;
  }
}
