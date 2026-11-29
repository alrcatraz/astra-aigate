import { v4 as uuidv4 } from "uuid";
import type {
  CompressionEngineId,
  CompressionPipelineStep,
} from "@omniroute/open-sse/services/compression/types.ts";
import type { OutputStyleSelectionEntry } from "@omniroute/open-sse/services/compression/outputStyles/apply.ts";

import { backupDbFile } from "./backup";
import { getAsyncDb, rowToCamel } from "./core";

export interface CompressionCombo {
  id: string;
  name: string;
  description: string;
  pipeline: CompressionPipelineStep[];
  languagePacks: string[];
  outputMode: boolean;
  outputModeIntensity: string;
  outputStyles: OutputStyleSelectionEntry[];
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CompressionComboAssignment {
  id: string;
  compressionComboId: string;
  routingComboId: string;
  createdAt: string;
}

type JsonRecord = Record<string, unknown>;

const DEFAULT_COMPRESSION_COMBO_ID = "default-caveman";
const DEFAULT_COMPRESSION_COMBO_NAME = "Standard Savings";
const DEFAULT_COMPRESSION_COMBO_DESCRIPTION = "Default lossless dedup and whitespace compression";
const LEGACY_RTK_CAVEMAN_DESCRIPTION = "Default RTK + Caveman compression pipeline";
const LEGACY_DEFAULT_COMPRESSION_COMBO_DESCRIPTION = "Default Caveman compression pipeline";

function defaultCompressionComboPipeline(): CompressionPipelineStep[] {
  return [{ engine: "session-dedup" }, { engine: "lite" }];
}

function isPreviousLossySeedPipeline(pipeline: CompressionPipelineStep[]): boolean {
  return (
    pipeline.length === 2 &&
    pipeline[0]?.engine === "rtk" &&
    pipeline[0]?.intensity === "standard" &&
    pipeline[1]?.engine === "caveman" &&
    pipeline[1]?.intensity === "full"
  );
}

function parseJsonArray<T>(value: unknown, fallback: T[]): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value !== "string") return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

// Keep in sync with stackedPipelineStepSchema + ENGINE_CATALOG (#6747).
const KNOWN_ENGINE_IDS = [
  "lite",
  "caveman",
  "aggressive",
  "ultra",
  "rtk",
  "headroom",
  "session-dedup",
  "ccr",
  "llmlingua",
  "relevance",
  "codex-responses",
];

function normalizePipeline(value: unknown): CompressionPipelineStep[] {
  return parseJsonArray<CompressionPipelineStep>(value, []).filter((step) => {
    return step && typeof step === "object" && KNOWN_ENGINE_IDS.includes(String(step.engine));
  });
}

function normalizeLanguagePacks(value: unknown): string[] {
  const packs = parseJsonArray<string>(value, ["en"]).filter(
    (pack): pack is string => typeof pack === "string" && pack.trim().length > 0
  );
  return [...new Set(packs.length > 0 ? packs.map((pack) => pack.trim()) : ["en"])];
}

function normalizeOutputStyles(value: unknown): OutputStyleSelectionEntry[] {
  return parseJsonArray<OutputStyleSelectionEntry>(value, []).filter(
    (entry): entry is OutputStyleSelectionEntry =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof entry.id === "string" &&
      entry.id.trim().length > 0 &&
      ["lite", "full", "ultra"].includes(entry.level)
  );
}

function isLegacySeededDefaultPipeline(pipeline: CompressionPipelineStep[]): boolean {
  if (pipeline.length !== 1) return false;
  const [step] = pipeline;
  return step.engine === "caveman" && (step.intensity === undefined || step.intensity === "full");
}

async function upgradeLegacySeededDefaultCompressionCombo(): Promise<void> {
  const db = getAsyncDb();
  const row = (await db
    .prepare("SELECT name, description, pipeline FROM compression_combos WHERE id = ?")
    .get(DEFAULT_COMPRESSION_COMBO_ID)) as
    { name?: string; description?: string; pipeline?: string } | undefined;

  if (!row) return;

  const description = String(row.description ?? "");
  const isSeededMetadata =
    String(row.name ?? "") === DEFAULT_COMPRESSION_COMBO_NAME &&
    (description === LEGACY_DEFAULT_COMPRESSION_COMBO_DESCRIPTION ||
      description === LEGACY_RTK_CAVEMAN_DESCRIPTION ||
      description === DEFAULT_COMPRESSION_COMBO_DESCRIPTION);

  const pipeline = normalizePipeline(row.pipeline);
  const untouchedSeed =
    isLegacySeededDefaultPipeline(pipeline) || isPreviousLossySeedPipeline(pipeline);
  if (!isSeededMetadata || !untouchedSeed) return;

  await db
    .prepare(
      `
    UPDATE compression_combos
    SET description = ?, pipeline = ?, updated_at = ?
    WHERE id = ?
  `
    )
    .run(
      DEFAULT_COMPRESSION_COMBO_DESCRIPTION,
      JSON.stringify(defaultCompressionComboPipeline()),
      new Date().toISOString(),
      DEFAULT_COMPRESSION_COMBO_ID
    );
}

// Bootstrap once per DB instance: listCompressionCombos() runs on every chat request,
// and the INSERT OR IGNORE seed takes the write lock even when the row exists. Keyed
// by instance so a restore/reset (new instance) bootstraps again.
const bootstrappedDbs = new WeakSet<object>();

async function ensureCompressionComboTables(): Promise<void> {
  const db = getAsyncDb();
  if (bootstrappedDbs.has(db)) return;
  await db.exec(`
    CREATE TABLE IF NOT EXISTS compression_combos (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      pipeline TEXT NOT NULL DEFAULT '[]',
      language_packs TEXT DEFAULT '["en"]',
      output_mode INTEGER DEFAULT 0,
      output_mode_intensity TEXT DEFAULT 'full',
      output_styles TEXT DEFAULT '[]',
      is_default INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS compression_combo_assignments (
      id TEXT PRIMARY KEY,
      compression_combo_id TEXT NOT NULL REFERENCES compression_combos(id) ON DELETE CASCADE,
      routing_combo_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(routing_combo_id)
    );

    CREATE INDEX IF NOT EXISTS idx_compression_combos_default
      ON compression_combos(is_default);
    CREATE INDEX IF NOT EXISTS idx_compression_combo_assignments_combo
      ON compression_combo_assignments(compression_combo_id);
    CREATE INDEX IF NOT EXISTS idx_compression_combo_assignments_routing
      ON compression_combo_assignments(routing_combo_id);
  `);
  // Schema authority for our own table: migration 042 created an older shape, and
  // CREATE IF NOT EXISTS cannot add columns to an existing table. Backfill any
  // column the current module writes but an older schema lacks (idempotent,
  // same PRAGMA-table_info pattern as core.ts column backfills).
  const expectedComboColumns = [
    "id",
    "name",
    "description",
    "pipeline",
    "language_packs",
    "output_mode",
    "output_mode_intensity",
    "output_styles",
    "is_default",
    "created_at",
    "updated_at",
  ];
  const existingCols = new Set(
    (
      (await db.prepare("PRAGMA table_info(compression_combos)").all()) as Array<{ name: string }>
    ).map((c) => c.name)
  );
  for (const col of expectedComboColumns) {
    if (!existingCols.has(col)) {
      const ddlType =
        col === "output_mode" || col === "is_default"
          ? "INTEGER"
          : col === "created_at" || col === "updated_at"
            ? "TEXT DEFAULT (datetime('now'))"
            : "TEXT DEFAULT '[]'";
      await db.exec(`ALTER TABLE compression_combos ADD COLUMN ${col} ${ddlType}`);
    }
  }
  await db
    .prepare(
      `
    INSERT OR IGNORE INTO compression_combos (
      id, name, description, pipeline, language_packs, output_mode, output_mode_intensity, is_default
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `
    )
    .run(
      DEFAULT_COMPRESSION_COMBO_ID,
      DEFAULT_COMPRESSION_COMBO_NAME,
      DEFAULT_COMPRESSION_COMBO_DESCRIPTION,
      JSON.stringify(defaultCompressionComboPipeline()),
      JSON.stringify(["en"]),
      0,
      "full",
      1
    );
  await upgradeLegacySeededDefaultCompressionCombo();
  bootstrappedDbs.add(db);
}

function rowToCompressionCombo(row: unknown): CompressionCombo | null {
  if (!row) return null;
  const camel = rowToCamel(row as Record<string, unknown>) as JsonRecord;
  return {
    id: String(camel.id),
    name: String(camel.name ?? ""),
    description: String(camel.description ?? ""),
    pipeline: normalizePipeline(camel.pipeline),
    languagePacks: normalizeLanguagePacks(camel.languagePacks),
    outputMode: Boolean(camel.outputMode),
    outputModeIntensity: String(camel.outputModeIntensity ?? "full"),
    outputStyles: normalizeOutputStyles(camel.outputStyles),
    isDefault: Boolean(camel.isDefault),
    createdAt: String(camel.createdAt ?? ""),
    updatedAt: String(camel.updatedAt ?? ""),
  };
}

function rowToAssignment(row: unknown): CompressionComboAssignment | null {
  if (!row) return null;
  const camel = rowToCamel(row as Record<string, unknown>) as JsonRecord;
  return {
    id: String(camel.id),
    compressionComboId: String(camel.compressionComboId),
    routingComboId: String(camel.routingComboId),
    createdAt: String(camel.createdAt ?? ""),
  };
}

function buildComboPayload(data: Partial<CompressionCombo>, existing?: CompressionCombo) {
  const now = new Date().toISOString();
  return {
    id: existing?.id ?? data.id ?? uuidv4(),
    name: data.name?.trim() || existing?.name || "Compression Combo",
    description: data.description ?? existing?.description ?? "",
    pipeline:
      data.pipeline && data.pipeline.length > 0
        ? data.pipeline
        : existing?.pipeline && existing.pipeline.length > 0
          ? existing.pipeline
          : defaultCompressionComboPipeline(),
    languagePacks:
      data.languagePacks && data.languagePacks.length > 0
        ? data.languagePacks
        : existing?.languagePacks && existing.languagePacks.length > 0
          ? existing.languagePacks
          : ["en"],
    outputMode: data.outputMode ?? existing?.outputMode ?? false,
    outputModeIntensity: data.outputModeIntensity ?? existing?.outputModeIntensity ?? "full",
    // Explicit [] clears the combo's own selection (back to inheriting the global panel);
    // undefined leaves an existing selection untouched.
    outputStyles: data.outputStyles ?? existing?.outputStyles ?? [],
    isDefault: data.isDefault ?? existing?.isDefault ?? false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

export async function listCompressionCombos(): Promise<CompressionCombo[]> {
  await ensureCompressionComboTables();
  const db = getAsyncDb();
  return (
    await (
      await db.prepare(
        "SELECT * FROM compression_combos ORDER BY is_default DESC, name COLLATE NOCASE ASC"
      )
    ).all()
  )
    .map(rowToCompressionCombo)
    .filter((combo): combo is CompressionCombo => combo !== null);
}

export async function getCompressionCombo(id: string): Promise<CompressionCombo | null> {
  await ensureCompressionComboTables();
  const row = await getAsyncDb().prepare("SELECT * FROM compression_combos WHERE id = ?").get(id);
  return rowToCompressionCombo(row);
}

export async function getDefaultCompressionCombo(): Promise<CompressionCombo | null> {
  await ensureCompressionComboTables();
  const row = await getAsyncDb()
    .prepare(
      "SELECT * FROM compression_combos WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1"
    )
    .get();
  return rowToCompressionCombo(row);
}

export async function createCompressionCombo(
  data: Partial<CompressionCombo>
): Promise<CompressionCombo> {
  await ensureCompressionComboTables();
  const db = getAsyncDb();
  const combo = buildComboPayload(data);
  const tx = db.transaction(async () => {
    if (combo.isDefault) await db.prepare("UPDATE compression_combos SET is_default = 0").run();
    await db
      .prepare(
        `
      INSERT INTO compression_combos (
        id, name, description, pipeline, language_packs, output_mode, output_mode_intensity,
        output_styles, is_default, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
      )
      .run(
        combo.id,
        combo.name,
        combo.description,
        JSON.stringify(combo.pipeline),
        JSON.stringify(combo.languagePacks),
        combo.outputMode ? 1 : 0,
        combo.outputModeIntensity,
        JSON.stringify(combo.outputStyles),
        combo.isDefault ? 1 : 0,
        combo.createdAt,
        combo.updatedAt
      );
  });
  await tx();
  backupDbFile("pre-write");
  return (await getCompressionCombo(combo.id)) as CompressionCombo;
}

export async function updateCompressionCombo(
  id: string,
  data: Partial<CompressionCombo>
): Promise<CompressionCombo | null> {
  await ensureCompressionComboTables();
  const existing = await getCompressionCombo(id);
  if (!existing) return null;
  const combo = buildComboPayload(data, existing);
  const db = getAsyncDb();
  const tx = db.transaction(async () => {
    if (combo.isDefault) await db.prepare("UPDATE compression_combos SET is_default = 0").run();
    await db
      .prepare(
        `
      UPDATE compression_combos
      SET name = ?, description = ?, pipeline = ?, language_packs = ?, output_mode = ?,
          output_mode_intensity = ?, output_styles = ?, is_default = ?, updated_at = ?
      WHERE id = ?
    `
      )
      .run(
        combo.name,
        combo.description,
        JSON.stringify(combo.pipeline),
        JSON.stringify(combo.languagePacks),
        combo.outputMode ? 1 : 0,
        combo.outputModeIntensity,
        JSON.stringify(combo.outputStyles),
        combo.isDefault ? 1 : 0,
        combo.updatedAt,
        id
      );
  });
  await tx();
  backupDbFile("pre-write");
  return await getCompressionCombo(id);
}

export async function deleteCompressionCombo(id: string): Promise<boolean> {
  await ensureCompressionComboTables();
  const existing = await getCompressionCombo(id);
  if (!existing || existing.isDefault) return false;
  const result = await getAsyncDb().prepare("DELETE FROM compression_combos WHERE id = ?").run(id);
  if (result.changes > 0) backupDbFile("pre-write");
  return result.changes > 0;
}

export async function setDefaultCompressionCombo(id: string): Promise<boolean> {
  await ensureCompressionComboTables();
  if (!getCompressionCombo(id)) return false;
  const db = getAsyncDb();
  const now = new Date().toISOString();
  db.transaction(async () => {
    await db.prepare("UPDATE compression_combos SET is_default = 0").run();
    await db
      .prepare("UPDATE compression_combos SET is_default = 1, updated_at = ? WHERE id = ?")
      .run(now, id);
  })();
  backupDbFile("pre-write");
  return true;
}

export async function getAssignmentsForCompressionCombo(
  id: string
): Promise<CompressionComboAssignment[]> {
  await ensureCompressionComboTables();
  const stmt = await getAsyncDb().prepare(
    "SELECT * FROM compression_combo_assignments WHERE compression_combo_id = ? ORDER BY routing_combo_id"
  );
  return (await stmt.all(id))
    .map(rowToAssignment)
    .filter((assignment): assignment is CompressionComboAssignment => assignment !== null);
}

export async function getCompressionComboForRoutingCombo(
  routingComboId: string
): Promise<CompressionCombo | null> {
  await ensureCompressionComboTables();
  const row = await getAsyncDb()
    .prepare(
      `
      SELECT c.*
      FROM compression_combos c
      JOIN compression_combo_assignments a ON a.compression_combo_id = c.id
      WHERE a.routing_combo_id = ?
      LIMIT 1
    `
    )
    .get(routingComboId);
  return rowToCompressionCombo(row);
}

export async function assignRoutingCombo(
  compressionComboId: string,
  routingComboId: string
): Promise<boolean> {
  await ensureCompressionComboTables();
  if (!getCompressionCombo(compressionComboId) || !routingComboId.trim()) return false;
  await getAsyncDb()
    .prepare(
      `
      INSERT OR REPLACE INTO compression_combo_assignments (
        id, compression_combo_id, routing_combo_id, created_at
      )
      VALUES (?, ?, ?, ?)
    `
    )
    .run(uuidv4(), compressionComboId, routingComboId.trim(), new Date().toISOString());
  backupDbFile("pre-write");
  return true;
}
// Static stackPriority map — mirrors the values defined in each engine file.
// Using a static map avoids cross-workspace imports (open-sse → src/lib/db) that
// would introduce a circular dependency detected by check:cycles.
const ENGINE_STACK_PRIORITY: Record<string, number> = {
  "session-dedup": 3,
  ccr: 4,
  lite: 5,
  rtk: 10,
  headroom: 15,
  caveman: 20,
  aggressive: 30,
  llmlingua: 35,
  ultra: 40,
  "codex-responses": 12,
};

export async function setEngineInDefaultCombo(
  engineId: string,
  enabled: boolean,
  config?: Record<string, unknown>
): Promise<CompressionCombo | null> {
  if (!KNOWN_ENGINE_IDS.includes(engineId)) return null;
  await ensureCompressionComboTables();
  const existing = await getDefaultCompressionCombo();
  if (!existing) return null;

  let newPipeline = [...existing.pipeline];
  if (enabled) {
    const idx = newPipeline.findIndex((s) => s.engine === engineId);
    if (idx >= 0) {
      if (config !== undefined) {
        newPipeline[idx] = { ...newPipeline[idx], config };
      }
    } else {
      newPipeline.push({ engine: engineId as CompressionEngineId, ...(config ? { config } : {}) });
    }
    // Sort by stackPriority ascending so the pipeline runs in the correct order.
    newPipeline.sort((a, b) => {
      const pa = ENGINE_STACK_PRIORITY[a.engine] ?? 50;
      const pb = ENGINE_STACK_PRIORITY[b.engine] ?? 50;
      return pa - pb;
    });
  } else {
    newPipeline = newPipeline.filter((s) => s.engine !== engineId);
  }

  // Direct UPDATE — preserves empty pipeline (Fix #2) without going through
  // buildComboPayload which falls back to defaultCompressionComboPipeline() when
  // the incoming array is empty.
  const db = getAsyncDb();
  const now = new Date().toISOString();
  await db
    .prepare("UPDATE compression_combos SET pipeline = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(newPipeline), now, existing.id);
  backupDbFile("pre-write");

  return await getCompressionCombo(existing.id);
}

export async function updateAssignments(
  compressionComboId: string,
  routingComboIds: string[]
): Promise<boolean> {
  await ensureCompressionComboTables();
  if (!getCompressionCombo(compressionComboId)) return false;
  const cleanedIds = [...new Set(routingComboIds.map((id) => id.trim()).filter(Boolean))];
  const db = getAsyncDb();
  db.transaction(async () => {
    await db
      .prepare("DELETE FROM compression_combo_assignments WHERE compression_combo_id = ?")
      .run(compressionComboId);
    if (cleanedIds.length > 0) {
      const deleteExisting = await db.prepare(
        "DELETE FROM compression_combo_assignments WHERE routing_combo_id = ?"
      );
      const insert = await db.prepare(
        `
        INSERT INTO compression_combo_assignments (
          id, compression_combo_id, routing_combo_id, created_at
        )
        VALUES (?, ?, ?, ?)
      `
      );
      for (const routingComboId of cleanedIds) {
        deleteExisting.run(routingComboId);
        insert.run(uuidv4(), compressionComboId, routingComboId, new Date().toISOString());
      }
    }
  })();
  backupDbFile("pre-write");
  return true;
}
