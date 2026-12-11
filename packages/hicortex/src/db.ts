/**
 * Database initialization with better-sqlite3 + sqlite-vec.
 * Ported from hicortex/db.py — same schema for migration compatibility.
 */

import { hicortexHome } from "./paths.js";
import Database from "better-sqlite3";
import { existsSync, lstatSync, mkdirSync, renameSync, symlinkSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

const EMBEDDING_DIMENSIONS = 384;

/** Canonical Hicortex home directory. */
const HICORTEX_HOME = hicortexHome();

/** Legacy OC plugin DB path (pre-v0.3 installations). */
const LEGACY_OC_DB = join(homedir(), ".openclaw", "data", "hicortex.db");

/**
 * Resolve the database path. Handles migration from legacy OC location.
 *
 * Priority:
 * 1. Explicit override (env var or config)
 * 2. Canonical ~/.hicortex/hicortex.db (if exists)
 * 3. Legacy ~/.openclaw/data/hicortex.db (migrate to canonical, leave symlink)
 * 4. Default: create ~/.hicortex/hicortex.db
 */
export function resolveDbPath(override?: string): string {
  // 1. Explicit override
  if (override) return override;
  const envOverride = process.env.HICORTEX_DB_PATH;
  if (envOverride) return envOverride;

  const canonicalPath = join(HICORTEX_HOME, "hicortex.db");

  // 2. Canonical path exists — use it
  if (existsSync(canonicalPath)) {
    if (existsSync(LEGACY_OC_DB) && !isSymlink(LEGACY_OC_DB)) {
      console.warn(
        `[hicortex] WARNING: DB exists at both ${canonicalPath} and ${LEGACY_OC_DB}. ` +
        `Using canonical path. Remove the legacy file if it is stale.`
      );
    }
    return canonicalPath;
  }

  // 3. Legacy OC path exists — migrate
  if (existsSync(LEGACY_OC_DB)) {
    return migrateDb(LEGACY_OC_DB, canonicalPath);
  }

  // 4. Fresh install — ensure directory exists
  mkdirSync(HICORTEX_HOME, { recursive: true });
  return canonicalPath;
}

/**
 * Migrate DB from legacy path to canonical ~/.hicortex/.
 * Moves the main DB file plus WAL/SHM if present.
 * Leaves a symlink at the old path for backward compatibility.
 */
function migrateDb(legacyPath: string, canonicalPath: string): string {
  mkdirSync(dirname(canonicalPath), { recursive: true });

  // Move main DB file
  renameSync(legacyPath, canonicalPath);

  // Move WAL and SHM files if present
  for (const suffix of ["-wal", "-shm"]) {
    const legacySuffix = legacyPath + suffix;
    if (existsSync(legacySuffix)) {
      renameSync(legacySuffix, canonicalPath + suffix);
    }
  }

  // Leave symlink at old path for backward compat
  try {
    symlinkSync(canonicalPath, legacyPath);
  } catch {
    // Non-fatal — symlink may fail on some filesystems
  }

  console.log(`[hicortex] Migrated database to ${canonicalPath}`);
  return canonicalPath;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,

    -- Decay & Strengthening
    base_strength REAL DEFAULT 0.5,
    last_accessed TIMESTAMP,
    access_count INTEGER DEFAULT 0,
    created_at TIMESTAMP NOT NULL,
    ingested_at TIMESTAMP NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')),

    -- Classification
    source_agent TEXT DEFAULT 'default',
    source_session TEXT,
    project TEXT,
    -- #332: the two-level memory classification ('standard' | 'confidential').
    -- Server-derived at intake from source_agent × the confidentialAgents
    -- roster — never client-declared. The fresh-schema default flipped from the
    -- pre-0.16 'WORK' (migration v27 maps every legacy value/NULL → standard).
    privacy TEXT DEFAULT 'standard',
    memory_type TEXT DEFAULT 'experience',
    updated_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS memory_links (
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relationship TEXT NOT NULL,
    strength REAL DEFAULT 0.5,
    created_at TIMESTAMP NOT NULL,
    PRIMARY KEY (source_id, target_id),
    FOREIGN KEY (source_id) REFERENCES memories(id),
    FOREIGN KEY (target_id) REFERENCES memories(id)
);

CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at);
CREATE INDEX IF NOT EXISTS idx_links_source ON memory_links(source_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON memory_links(target_id);
`;

// Fielded FTS5 (#205, migration v10 "fts_fielded"): three columns so bm25()
// can weight matches per field (body / project / domain). Column order matters
// — the weights passed to `bm25(memories_fts, w_body, w_project, w_domain)` in
// storage.searchFts are positional on this declaration. `domain` reads the
// derived PRIMARY `memories.domain` (the argmax-weight tag from the classifier,
// set nightly), NOT a memory_tags join — that was judged too fiddly for this
// phase (a multi-table FTS trigger is fragile and rebuilds on every tag edit).
// `content_rowid='rowid'` is preserved for lockstep with the legacy schema.
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    content,
    project,
    domain,
    content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS memories_fts_insert AFTER INSERT ON memories
BEGIN
    INSERT INTO memories_fts (rowid, content, project, domain)
    VALUES (NEW.rowid, NEW.content, NEW.project, NEW.domain);
END;

CREATE TRIGGER IF NOT EXISTS memories_fts_update AFTER UPDATE OF content, project, domain ON memories
BEGIN
    UPDATE memories_fts
       SET content = NEW.content, project = NEW.project, domain = NEW.domain
     WHERE rowid = NEW.rowid;
END;

CREATE TRIGGER IF NOT EXISTS memories_fts_delete AFTER DELETE ON memories
BEGIN
    DELETE FROM memories_fts WHERE rowid = OLD.rowid;
END;
`;

const VEC_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_vectors USING vec0(
    id TEXT PRIMARY KEY,
    embedding float[${EMBEDDING_DIMENSIONS}]
);
`;

/**
 * Initialize the database: load sqlite-vec, enable WAL, create all tables.
 * Returns the open Database instance (caller manages lifetime).
 */
export function initDb(dbPath: string): Database.Database {
  const db = new Database(dbPath);

  // Load sqlite-vec extension
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const sqliteVec = require("sqlite-vec");
  sqliteVec.load(db);

  // Pragmas
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // Create core tables and indexes
  db.exec(SCHEMA);

  // Create FTS5 virtual table and sync triggers
  db.exec(FTS_SCHEMA);

  // Create vec0 virtual table
  db.exec(VEC_SCHEMA);

  // Run migrations for existing databases
  migrate(db);

  return db;
}

// ---------------------------------------------------------------------------
// Versioned migrations
// ---------------------------------------------------------------------------

interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

/**
 * Helper: check if a column exists on a table without aborting.
 * Used by migrations to stay idempotent across partially-migrated databases.
 */
function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const cols = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * Migrations are append-only. Add new entries at the end with monotonically
 * increasing version numbers. Each migration runs in a single transaction
 * and the schema_version row is inserted only on success.
 *
 * IMPORTANT: never edit a migration after it has shipped — write a new one.
 *
 * IMPORTANT: sqlite-vec virtual tables (memory_vectors) and FTS5 virtual
 * tables (memories_fts) cannot be ALTER'd. If a future Pro feature needs
 * per-vector metadata, add a sidecar table and JOIN, do not try to extend
 * the virtual table in place.
 */
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "add_ingested_at",
    up: (db) => {
      if (!hasColumn(db, "memories", "ingested_at")) {
        db.exec("ALTER TABLE memories ADD COLUMN ingested_at TIMESTAMP");
        db.exec("UPDATE memories SET ingested_at = created_at WHERE ingested_at IS NULL");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_memories_ingested ON memories(ingested_at)");
    },
  },
  {
    version: 2,
    name: "add_updated_at",
    up: (db) => {
      if (!hasColumn(db, "memories", "updated_at")) {
        db.exec("ALTER TABLE memories ADD COLUMN updated_at TIMESTAMP");
      }
    },
  },
  {
    version: 3,
    name: "add_domain",
    up: (db) => {
      if (!hasColumn(db, "memories", "domain")) {
        db.exec("ALTER TABLE memories ADD COLUMN domain TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_memories_domain ON memories(domain)");
    },
  },
  {
    version: 4,
    name: "unique_source_session",
    up: (db) => {
      // De-duplicate any pre-existing source_session values (e.g. from the
      // /ingest + /distill race before this migration): keep the oldest row per
      // source_session, NULL the rest so they lose their dedup key (the memory
      // itself is preserved). Then add a UNIQUE partial index so the server can
      // idempotently re-distill a segment without double-inserting.
      db.exec(`
        UPDATE memories SET source_session = NULL
        WHERE rowid NOT IN (
          SELECT MIN(rowid) FROM memories
          WHERE source_session IS NOT NULL
          GROUP BY source_session
        )
        AND source_session IS NOT NULL
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_source_session_unique
          ON memories(source_session) WHERE source_session IS NOT NULL
      `);
    },
  },
  {
    version: 5,
    name: "rescale_link_strength_to_cosine",
    up: (db) => {
      // memory_links.strength was stored on an accidental 1−L2 scale
      // (consolidate.ts computed similarity as `1 − distance`, where distance
      // is sqlite-vec's L2 distance). Embeddings are L2-normalized, so the
      // true cosine is 1 − d²/2; with old = 1 − d this rewrites to
      //   cosine = 1 − (1 − old)² / 2.
      // LLM-classified links also stored the candidate similarity as
      // strength, so the rewrite applies to ALL rows. Guarded to strengths in
      // (0, 1] — the only range the old formula could have written above the
      // link threshold (values are 0.55–0.8 in practice); anything outside is
      // left untouched. The rewrite is NOT self-idempotent: it must run
      // exactly once, which the schema_version gate in migrate() guarantees
      // (up() and the version-row insert share one transaction).
      db.exec(`
        UPDATE memory_links
        SET strength = 1.0 - ((1.0 - strength) * (1.0 - strength)) / 2.0
        WHERE strength > 0 AND strength <= 1
      `);
    },
  },
  {
    version: 6,
    name: "add_memory_tags",
    up: (db) => {
      // Multi-tag classification (feat/memory-tags). `memories.domain` keeps its
      // meaning as the PRIMARY tag; this sidecar table carries the full label
      // set (including the primary). Sidecar (not a virtual-table column) per
      // the migration rules above. FK → memories(id); deletes cascade in code
      // (storage.deleteMemory) since foreign_keys pragma is on but existing rows
      // predate the constraint. Idempotent: IF NOT EXISTS on table + index.
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_tags (
          memory_id TEXT NOT NULL,
          tag TEXT NOT NULL,
          PRIMARY KEY (memory_id, tag),
          FOREIGN KEY (memory_id) REFERENCES memories(id)
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag)");
    },
  },
  {
    version: 7,
    name: "graded_tag_weights",
    up: (db) => {
      // Graded schema membership (spec 2026-07-07): every tag assignment gets a
      // derived association weight = cosine(memory embedding, domain prototype).
      // NULL until the first prototype/weight computation runs (nightly stage or
      // classification-time write). Guarded with hasColumn for idempotency
      // across partially-migrated databases.
      if (!hasColumn(db, "memory_tags", "weight")) {
        db.exec("ALTER TABLE memory_tags ADD COLUMN weight REAL");
      }
      // Domain prototypes: L2-normalized centroid of member embeddings (or the
      // embedded config description as a cold-start seed when member_count < 5).
      // Sidecar table, NOT a vec0 virtual table — prototypes are point-read by
      // name, never KNN-searched (see the virtual-table rule above).
      db.exec(`
        CREATE TABLE IF NOT EXISTS domain_prototypes (
          domain TEXT PRIMARY KEY,
          embedding BLOB,
          member_count INTEGER,
          updated_at TIMESTAMP
        )
      `);
    },
  },
  {
    version: 8,
    name: "add_shown_count",
    up: (db) => {
      // #192 recall alignment: exposure tracking separate from use. shown_count
      // counts appearances in the pushed recall index (/recall-index), which
      // refreshes last_accessed (mild strengthen: decay clock resets) but does
      // NOT touch access_count — hardening, the prune shield, and the adoption
      // metric (uses per showing) stay driven by real use only.
      if (!hasColumn(db, "memories", "shown_count")) {
        db.exec("ALTER TABLE memories ADD COLUMN shown_count INTEGER DEFAULT 0");
      }
    },
  },
  {
    version: 9,
    name: "add_dedup_log",
    up: (db) => {
      // `hicortex dedup` (#100) audit trail. Every merged-away loser gets a
      // row here BEFORE it is deleted, keyed by loser_id so a loser can only
      // be logged once (defensive — the CLI never re-merges a deleted id).
      // `source_session` is the loser's OWN source_session value (may be
      // NULL): it is CRITICAL that /distill's dedup prechecks in
      // mcp-server.ts also consult this table, because a deleted loser may
      // have carried the ONLY marker for a session — without this table a
      // `--recapture-window` run could re-ingest content the merge already
      // consolidated. Sidecar table (not a memories column) since it survives
      // the row it describes being deleted.
      db.exec(`
        CREATE TABLE IF NOT EXISTS dedup_log (
          loser_id TEXT PRIMARY KEY,
          canonical_id TEXT NOT NULL,
          source_session TEXT,
          content_head TEXT,
          merged_at TIMESTAMP NOT NULL
        )
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_dedup_log_source_session ON dedup_log(source_session)",
      );
    },
  },
  {
    version: 10,
    name: "fts_fielded",
    up: (db) => {
      // #205 fielded BM25F. FTS5 cannot be ALTERed (see the virtual-table rule
      // above), so the single-column `memories_fts(content)` from pre-v10 must
      // be dropped + recreated multi-column (`content, project, domain`) and
      // rebuilt from the canonical `memories` rows. The runner wraps up() in a
      // single transaction (db.ts:216) — that transaction IS the crash window:
      // a power loss mid-migration rolls back, leaving the OLD single-column
      // FTS intact (recall falls back to vector-only until the next open;
      // never silently empty). The nightly capture lock does NOT cover
      // initDb migrations, so the tx guard is the only safety net.
      //
      // Idempotent by construction: DROP IF EXISTS + CREATE + rebuild. On a
      // fresh DB (where FTS_SCHEMA already created the multi-column form) this
      // is a 0-row rebuild — wasted but harmless. On a legacy single-column DB
      // it converts in place. Re-running against an already-migrated DB is a
      // no-op shape + a refill of the same rows.
      //
      // Triggers are dropped + recreated to pick up the new column list (the
      // pre-v10 update trigger fired only on `UPDATE OF content`; the new one
      // also fires on project/domain updates so a tag reclassification lands
      // in FTS without a content edit).
      db.exec("DROP TRIGGER IF EXISTS memories_fts_insert");
      db.exec("DROP TRIGGER IF EXISTS memories_fts_update");
      db.exec("DROP TRIGGER IF EXISTS memories_fts_delete");
      db.exec("DROP TABLE IF EXISTS memories_fts");
      db.exec(`
        CREATE VIRTUAL TABLE memories_fts USING fts5(
          content,
          project,
          domain,
          content_rowid='rowid'
        )
      `);
      // COALESCE on project/domain because FTS5 stores NULL as no-tokens,
      // which is what we want for unscoped memories (NULL domain = not yet
      // classified; NULL project = no cwd-derived label). content is NOT NULL
      // by the insert contract.
      db.exec(`
        INSERT INTO memories_fts (rowid, content, project, domain)
        SELECT rowid, content, COALESCE(project, ''), COALESCE(domain, '') FROM memories
      `);
      db.exec(`
        CREATE TRIGGER memories_fts_insert AFTER INSERT ON memories
        BEGIN
          INSERT INTO memories_fts (rowid, content, project, domain)
          VALUES (NEW.rowid, NEW.content, NEW.project, NEW.domain);
        END
      `);
      db.exec(`
        CREATE TRIGGER memories_fts_update AFTER UPDATE OF content, project, domain ON memories
        BEGIN
          UPDATE memories_fts
             SET content = NEW.content, project = NEW.project, domain = NEW.domain
           WHERE rowid = NEW.rowid;
        END
      `);
      db.exec(`
        CREATE TRIGGER memories_fts_delete AFTER DELETE ON memories
        BEGIN
          DELETE FROM memories_fts WHERE rowid = OLD.rowid;
        END
      `);
    },
  },
  {
    version: 11,
    name: "add_source_attribution",
    up: (db) => {
      // 0.16.x attribution + provenance. Two nullable columns on `memories`,
      // both populated ONLY by capture (/distill) from client-declared values;
      // nothing filters, scopes, or scores on either (attribution + echo).
      //
      // `source_agent_id`: the capturing client's stable UUID (config.json
      //   `agentId`, generated once by init). Survives agent/machine renames
      //   — unlike `source_agent`, a readable name. NULL on legacy rows.
      // `source_domain`: the client-declared topic/domain of the capturing
      //   agent (config.json `domain`). Distinct from the content-classified
      //   `domain` column (which stays the LLM/prototype-derived primary).
      // Guarded with hasColumn for idempotency across partially-migrated DBs.
      if (!hasColumn(db, "memories", "source_agent_id")) {
        db.exec("ALTER TABLE memories ADD COLUMN source_agent_id TEXT");
      }
      if (!hasColumn(db, "memories", "source_domain")) {
        db.exec("ALTER TABLE memories ADD COLUMN source_domain TEXT");
      }
    },
  },
  {
    version: 12,
    name: "add_dashboard_snapshots",
    up: (db) => {
      // #224 memory analytics dashboard. One row per FULL nightly run (never
      // capture-only — the snapshot reflects corpus state, so it is written
      // from the same !dryRun && !captureOnly block that runs consolidation).
      // `run_at` is the ISO timestamp of the run (PRIMARY KEY so a re-run for
      // the same instant is idempotent — the nightly never retries within one
      // process, and a manual re-run uses a fresh `now`). `metrics` is a JSON
      // blob (not typed columns): the metric set is meant to evolve without a
      // migration (add a key, ship), so the schema stays one column. The
      // backfill (dashboard.ts:backfillSnapshots) also writes here, one row
      // per derived day. Adoption fields are point-in-time and can't be
      // reconstructed from created_at — backfilled rows leave them null.
      // IF NOT EXISTS keeps it idempotent across partial migrations.
      db.exec(`
        CREATE TABLE IF NOT EXISTS dashboard_snapshots (
          run_at TEXT PRIMARY KEY,
          metrics TEXT NOT NULL
        )
      `);
    },
  },
  {
    version: 13,
    name: "memory_type_unified_terminology",
    up: (db) => {
      // #264 final step: rename the memory_type COLUMN VALUES from the raw
      // internal enum (fact/episode/decision/lesson) to the unified human
      // terms (knowledge/experience/decisions/learnings). The column itself,
      // its default, and every SQL query/filter were updated in the same
      // change; this migration converts existing rows in place. Idempotent:
      // re-running against an already-migrated DB matches 0 rows per clause.
      // The CREATE TABLE default is now 'experience' (was 'episode'); legacy
      // rows with the old default value are rewritten here.
      //
      // Ordering is irrelevant (each clause keys on a distinct old value) and
      // no clause can fire on another clause's output (the new values are
      // disjoint from the old). The transaction wrapper in migrate() makes the
      // whole migration atomic.
      db.exec("UPDATE memories SET memory_type = 'knowledge'  WHERE memory_type = 'fact'");
      db.exec("UPDATE memories SET memory_type = 'experience' WHERE memory_type = 'episode'");
      db.exec("UPDATE memories SET memory_type = 'decisions'  WHERE memory_type = 'decision'");
      db.exec("UPDATE memories SET memory_type = 'learnings'  WHERE memory_type = 'lesson'");
    },
  },
  {
    version: 14,
    name: "reconsolidation_status_history",
    up: (db) => {
      // #384 reconsolidation. `memories.status` is the code-defined state
      // vocabulary (NULL/active default; 'superseded'/'retracted' demote in
      // ranking; 'corrected' = rewritten, never demotes; 'absorbed' =
      // invisible to recall — no vector, no FTS row). NULL default with NO
      // backfill: legacy supersessions stay link-driven (findSupersededIds
      // already demotes them); a status is only ever written by the
      // reconsolidation stage, an explicit ingest mark, or a rollback.
      // `memory_history` records CONTENT REWRITES ONLY (before/after content,
      // prior status, trigger dispositions) — one structure serving audit AND
      // `hicortex history --rollback`. Marks need no history row: they are
      // auditable via links + status. Idempotent: hasColumn + IF NOT EXISTS.
      if (!hasColumn(db, "memories", "status")) {
        db.exec("ALTER TABLE memories ADD COLUMN status TEXT");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id TEXT NOT NULL,
          old_content TEXT NOT NULL,
          new_content TEXT NOT NULL,
          prev_status TEXT,
          new_status TEXT,
          triggers_json TEXT,
          evidence_id TEXT,
          confidence REAL,
          cause TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_memory_history_memory ON memory_history(memory_id)");
    },
  },
  {
    version: 15,
    name: "source_machine",
    up: (db) => {
      // #421 direction (machine × harness identity): nullable, NO
      // backfill — honesty over guesses. Rows written before this column
      // stay NULL and group under "earlier captures" in the console; that
      // bucket shrinks as nights accumulate stamped captures. Stamped by the
      // nightly capture path (config `machineName` ?? os.hostname()) and
      // accepted optionally by /distill + /ingest. Idempotent via hasColumn.
      if (!hasColumn(db, "memories", "source_machine")) {
        db.exec("ALTER TABLE memories ADD COLUMN source_machine TEXT");
      }
    },
  },
  {
    version: 16,
    name: "distill_activity",
    up: (db) => {
      // #422 Phase 2 — /distill capture-health accounting. One row per POST
      // (every outcome incl. held/skipped), written by
      // capture-health.ts:recordDistillActivity from the /distill handler's
      // exits. This is OPERATIONS telemetry, not memory data: rows prune
      // after 7 days (in-module, once per process per UTC day), so the table
      // stays bounded while giving the console's capture-health card a real
      // posts/sessions/bytes/held picture per machine × agent. `retried` is
      // computed at insert (an earlier row with the same session_id +
      // segment_id means this POST is a client retry of a cursor-held
      // segment) — never updated afterwards. Sidecar table (no memories FK):
      // the memory rows of a failed POST may never exist; the activity row
      // must record the attempt anyway. Idempotent: IF NOT EXISTS everywhere.
      db.exec(`
        CREATE TABLE IF NOT EXISTS distill_activity (
          ts TEXT NOT NULL,
          day TEXT NOT NULL,
          machine TEXT NOT NULL DEFAULT '',
          agent TEXT NOT NULL DEFAULT '',
          session_id TEXT,
          segment_id TEXT,
          bytes INTEGER NOT NULL DEFAULT 0,
          outcome TEXT NOT NULL,
          retried INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_distill_activity_day ON distill_activity(day)");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_distill_activity_session_segment ON distill_activity(session_id, segment_id)",
      );
    },
  },
  {
    version: 17,
    name: "memory_corroboration",
    up: (db) => {
      // #423 phase 3 — explicit owner corroboration trail (POST /enrich).
      // DEFAULT 0 with NO backfill: a pre-v17 row was never enriched and 0 is
      // the honest count. /memory rides it via SELECT * (the console detail's
      // "corroborated × N"); the enrich itself writes base_strength — it
      // never fakes access/shown counts (those are the recall-adoption
      // signal). Idempotent via hasColumn (the v15 pattern).
      if (!hasColumn(db, "memories", "corroboration_count")) {
        db.exec("ALTER TABLE memories ADD COLUMN corroboration_count INTEGER NOT NULL DEFAULT 0");
      }
    },
  },
  {
    version: 18,
    name: "capture_pauses",
    up: (db) => {
      // #423 phase 3, D3 — server-side 200-skip for a paused machine ×
      // harness bundle. A row EXISTS = paused; absence = capturing (no
      // "paused" flag to keep honest). Deliberately NO retention/pruning: the
      // rows are few and operator-owned, and pruning one would silently
      // resume capture the operator meant to hold. Idempotent: IF NOT EXISTS.
      db.exec(`
        CREATE TABLE IF NOT EXISTS capture_pauses (
          machine TEXT NOT NULL DEFAULT '',
          harness TEXT NOT NULL,
          paused_at TEXT NOT NULL,
          PRIMARY KEY(machine, harness)
        )
      `);
    },
  },
  {
    version: 19,
    name: "add_importance_scored_at",
    up: (db) => {
      // #425 — scored-at watermark for importance scoring. getUnscoredMemories
      // keys on importance_scored_at IS NULL (v19+), replacing the old
      // base_strength = 0.5 sentinel, which re-rolled every row the model
      // genuinely scored 0.5 every night. Backfill: existing rows that are NOT
      // at the 0.5 sentinel are stamped "settled" (COALESCE(updated_at,
      // ingested_at, created_at)) — they carry a real historical score and
      // leave the nightly pool. Rows AT the sentinel stay NULL so the next
      // nightly scores them ONCE under the new rubric (bounded — the watermark
      // write in stageImportance then takes them out of the pool). The
      // rescore-importance backfill CLI re-judges settled rows wholesale under
      // its own cursor; this migration only makes the NIGHTLY pool honest.
      // Idempotent via hasColumn (the v8 pattern).
      if (!hasColumn(db, "memories", "importance_scored_at")) {
        db.exec("ALTER TABLE memories ADD COLUMN importance_scored_at TEXT");
      }
      db.exec(
        `UPDATE memories SET importance_scored_at = COALESCE(updated_at, ingested_at, created_at)
         WHERE importance_scored_at IS NULL AND base_strength != 0.5`
      );
    },
  },
  {
    version: 20,
    name: "add_promotion_last_count",
    up: (db) => {
      // #448 — promotion baseline: the access_count the nightly promotion
      // stage (stagePromotion) last consumed. Backfilled to access_count so
      // the first post-upgrade nightly does not replay lifetime counts as
      // promotions (v19 backfill precedent). Written by the stage, this
      // backfill, and dedup merges (the baseline moves with the summed
      // counter). Idempotent via hasColumn (the v8 pattern).
      if (!hasColumn(db, "memories", "promotion_last_count")) {
        db.exec("ALTER TABLE memories ADD COLUMN promotion_last_count INTEGER");
      }
      db.exec(
        "UPDATE memories SET promotion_last_count = access_count WHERE promotion_last_count IS NULL"
      );
    },
  },
  {
    version: 21,
    name: "memory_layout",
    up: (db) => {
      // #464 — the console field's server-computed placement. One row per
      // placed memory at one epoch; the CURRENT epoch is MAX(epoch) and the
      // payload (dashboard.ts handleDashboardField) LEFT JOINs on it. A full
      // re-projection (`hicortex layout --reproject`) writes a NEW epoch and
      // drops older ones in the SAME transaction (atomic swap — a mid-write
      // failure leaves the previous epoch fully intact). Epochs exist so the
      // whole store moves at once (one announced visual shift), never as a
      // mix of projections. Idempotent: IF NOT EXISTS (the v18 pattern —
      // plain CREATE, no ALTER).
      // Kept after the #464/#475 field revert (#474): nothing reads or writes
      // this table now — a dormant orphan. Rc databases already applied v21
      // (user_version 21), so removing it would fork schema versions; it
      // stays per the append-only migration discipline.
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_layout (
            memory_id TEXT PRIMARY KEY,
            x REAL NOT NULL,
            y REAL NOT NULL,
            epoch INTEGER NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_memory_layout_epoch ON memory_layout(epoch)");
    },
  },
  {
    version: 22,
    name: "recall_precision_events",
    up: (db) => {
      // #476 — the Memory Precision card's event store (Option A,
      // decision: per-push event rows incl. a ≤256-char prompt
      // excerpt — the exact-window Level-1 measures + the judge follow-up's
      // sample frame). Two sidecar tables, the v16 distill_activity pattern:
      // OPERATIONS telemetry, no memories FK — recall_events.memory_id is
      // DATA (absorbed memories' history stays queryable; rows outliving
      // their memory are valid). recall_pushes: one row per NON-skipped
      // /recall-index call (short-prompt skips and resets record nothing; a
      // silent turn records its push row with zero events — the silence rate
      // is computable). recall_events: one kind='shown' row per pushed line
      // (similarity = cosine vs the PURE prompt embedding, redundancy = max
      // cosine vs the standing-context basis — both RAW, verdicts computed at
      // render so recalibration never rewrites history) + one kind='fetch'
      // row per handleMemoryGet (push_id NULL). Pruned nightly at the
      // retention horizon (= the longest window, the capture-health
      // single-constant law). Idempotent: IF NOT EXISTS everywhere.
      db.exec(`
        CREATE TABLE IF NOT EXISTS recall_pushes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          day TEXT NOT NULL,
          session_id TEXT,
          prompt_excerpt TEXT
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_recall_pushes_day ON recall_pushes(day)");
      db.exec(`
        CREATE TABLE IF NOT EXISTS recall_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          day TEXT NOT NULL,
          push_id INTEGER,
          memory_id TEXT NOT NULL,
          similarity REAL,
          redundancy REAL,
          kind TEXT NOT NULL
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_recall_events_day ON recall_events(day)");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_recall_events_memory_kind ON recall_events(memory_id, kind)",
      );
    },
  },
  {
    version: 23,
    name: "volatile_sweep_log",
    up: (db) => {
      // #489 — `hicortex sweep-volatile` audit trail (decision 3:
      // one-shot store sweep, mark-not-delete). Every swept memory gets a row
      // here as it is absorbed: the sweep is inspectable forever, never
      // silent. The dedup_log precedent (a sidecar audit table, no memories
      // FK), but with no runtime consumer — the CAPTURE-side volatility gate
      // is the re-ingest safety net, so nothing consults this table; it is
      // purely the durable record of what --apply retired and when.
      // Idempotent: IF NOT EXISTS.
      db.exec(`
        CREATE TABLE IF NOT EXISTS volatile_sweep_log (
          memory_id TEXT PRIMARY KEY,
          swept_at TEXT NOT NULL,
          preview TEXT
        )
      `);
    },
  },
  {
    version: 24,
    name: "distill_queue",
    up: (db) => {
      // #529 — the durable distill inbox. POST /distill in queue mode stores
      // the REDACTED segment here and answers 201 immediately (no LLM call);
      // the nightly drain distills rows oldest-first and deletes each row in
      // the same transaction as its memory inserts. One table in the shared
      // SQLite DB — one store, same backup and tooling as the corpus (design
      // decision; not files). The row carries every /distill wire field needed
      // to re-distill later (attribution, project, session_date, privacy) so
      // the drain reproduces the sync path's insert exactly.
      //
      // UNIQUE(session_id, segment_id) is the delivery-time idempotency key: a
      // queued-but-undistilled segment re-POST answers 200 skipped (the
      // handler's prechecks consult this table), and a failed drain attempt
      // never duplicates on retry. Legacy no-segment posts normalize
      // segment_id ''. session_id stays NULL for posts that carry no session
      // key — SQLite unique indexes treat NULLs as distinct, so those rows
      // (which have no dedup key by construction, same as the sync path's
      // sourceSession-undefined inserts) each enqueue separately.
      // Idempotent: IF NOT EXISTS (the v18/v21 pattern — plain CREATE).
      db.exec(`
        CREATE TABLE IF NOT EXISTS distill_queue (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          segment_id TEXT NOT NULL DEFAULT '',
          source_agent TEXT,
          source_agent_id TEXT,
          source_domain TEXT,
          source_machine TEXT,
          project TEXT,
          session_date TEXT,
          privacy TEXT,
          text TEXT NOT NULL,
          arrived_at TEXT NOT NULL
        )
      `);
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_distill_queue_session_segment
          ON distill_queue(session_id, segment_id)
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_distill_queue_arrived ON distill_queue(arrived_at)",
      );
    },
  },
  {
    version: 25,
    name: "use_clock_correction",
    up: (db) => {
      // #569 — close the exposure-refresh loop. Since v8 (#192) every
      // recall-index showing stamped last_accessed = now, and that column is
      // the clock effectiveStrength decays on (the strength term of
      // computeScore, the stageDecayPrune predicate, the cap-eviction
      // ordering) — so shown-but-never-fetched noise stayed young forever.
      // touchMemoriesShown now bumps shown_count only, superseding the v8
      // refresh semantics, and this one-time correction re-anchors the
      // accumulated false youth: for rows never fetched AND never
      // owner-corroborated, no use ever happened, so creation age is the
      // honest decay clock. Used and enriched rows keep their stamps — the
      // classes that earned them. The v20 promotion-baseline backfill is the
      // precedent for correcting a signal's history when its semantics
      // change. Idempotent: re-running rewrites the same creation value onto
      // the same rows (the fixed writer produces no new exposure stamps).
      db.exec(
        `UPDATE memories SET last_accessed = created_at
         WHERE access_count = 0 AND COALESCE(corroboration_count, 0) = 0`
      );
    },
  },
  {
    version: 26,
    name: "quality_verdicts",
    up: (db) => {
      // #578 — the quality scoreboard's store half. Two additions:
      //
      // (1) recall_pushes.project — the CANONICALIZED wire label the #566
      // fence gated with (handleRecallIndex already computes
      // canonicalizeProject(req.project) before the recorder runs; the label
      // was simply dropped on the floor). Nullable, NO backfill — the v15
      // source_machine precedent: pre-v26 rows stay NULL and attribute via
      // the `#`-prefix join on memories.source_session (which is
      // segment-scoped `<sessionId>#<segment>` — bare equality matches 0
      // rows, measured #578); the join covers nearly all pushes, and the
      // attribution COVERAGE % renders beside the cross-project share so the
      // gap is explicit, never silent.
      //
      // (2) recall_verdicts — the judgment sidecar (the v16/v22 sidecar law:
      // OPERATIONS/judgment telemetry, no memories FK — a verdict row
      // outliving its memory, or grading a memory later absorbed, is valid;
      // memory_id is DATA). One row per (grader × push × memory × time):
      // grader 'auto' (weekly grade stage), 'owner' (dashboard thumbs — the
      // calibration reference, NEVER pruned), or 'revealed'
      // (shown-then-fetched, marked useful with zero grading calls). score +
      // confidence are stored RAW and THRESHOLD-FREE (the #476 law —
      // "useful" and "contested" are derived at render), verdict carries the
      // reviewer's ±1 thumb (NULL for the 'auto' grader, derived at render). Pruned with
      // the 90-day horizon EXCEPT grader='owner' rows.
      //
      // Idempotent: hasColumn-guarded ALTER (v15 pattern) + IF NOT EXISTS.
      if (!hasColumn(db, "recall_pushes", "project")) {
        db.exec("ALTER TABLE recall_pushes ADD COLUMN project TEXT");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS recall_verdicts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          day TEXT NOT NULL,
          push_id INTEGER,
          memory_id TEXT NOT NULL,
          grader TEXT NOT NULL,
          score REAL,
          confidence REAL,
          verdict INTEGER
        )
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_recall_verdicts_day ON recall_verdicts(day)");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_recall_verdicts_push_memory ON recall_verdicts(push_id, memory_id)",
      );
    },
  },
  {
    version: 27,
    name: "privacy_standard",
    up: (db) => {
      // #332 — the privacy column becomes the two-level classification carrier
      // ('standard' | 'confidential'). Production rows carry BOTH legacy
      // populations: 'WORK' (the pre-0.16 schema default) and NULL (modern
      // inserts, which passed `privacy ?? null`). Both map to 'standard' — the
      // fail-closed default class; 'confidential' only ever exists once the
      // server derives it at intake (source_agent × the confidentialAgents
      // roster) or the operator backfills it. Any other legacy value ('',
      // 'PERSONAL', …) maps the same way. The distill_queue rows are normalized
      // with the SAME predicate so a pre-upgrade queued segment distills with
      // the same stamp the migration just gave its already-stored siblings.
      // Idempotent: re-running rewrites the same 'standard' onto the same rows.
      db.exec(
        `UPDATE memories SET privacy = 'standard'
         WHERE privacy IS NULL OR privacy NOT IN ('standard', 'confidential')`
      );
      db.exec(
        `UPDATE distill_queue SET privacy = 'standard'
         WHERE privacy IS NULL OR privacy NOT IN ('standard', 'confidential')`
      );
    },
  },
  {
    version: 28,
    name: "workspace_path",
    up: (db) => {
      // #609 — confidential birthplace by workspace. Both tables gain the
      // delivery's workspace path (the wire `workspace_path` field): the
      // intake matcher stamps confidential when it matches a
      // `confidentialPaths` pattern, and `hicortex backfill-privacy` re-plans
      // retroactively from the stored value — impossible without persisting
      // it. Metadata in the same class as the already-stored `project`
      // (matched/attributed, never distilled into prompt text). Pre-v28 rows
      // have no path by construction and stay NULL — there is deliberately no
      // client re-scan to recover them (the spec's non-goal); their routes to
      // confidential remain the agent-roster backfill or explicit acceptance.
      // Idempotent: hasColumn-guarded ALTER (the v15/v26 pattern).
      if (!hasColumn(db, "memories", "workspace_path")) {
        db.exec("ALTER TABLE memories ADD COLUMN workspace_path TEXT");
      }
      if (!hasColumn(db, "distill_queue", "workspace_path")) {
        db.exec("ALTER TABLE distill_queue ADD COLUMN workspace_path TEXT");
      }
    },
  },
  {
    version: 29,
    name: "observed_agents",
    up: (db) => {
      // #642 AC-11/AC-15 — the observed-agents store. Read-side agent names
      // were never persisted before (dashboard agent visibility was
      // capture-time source_agent only), so a brand-new workspace was
      // INVISIBLE to the dashboard until its first nightly capture. This
      // store records an agent id the FIRST time it appears on a gated read
      // (the requesterVisibleSpaces seam in mcp-server.ts) — a workspace
      // shows as unassigned within seconds of its first prompt, before any
      // capture exists. Additive only: NO migration touches memories.privacy
      // (AC-15 — the widened space vocabulary rides v27's column as data,
      // ids are values, never schema). Idempotent: IF NOT EXISTS.
      db.exec(
        `CREATE TABLE IF NOT EXISTS observed_agents (
           agent TEXT PRIMARY KEY,
           first_seen TEXT NOT NULL,
           last_seen TEXT NOT NULL
         )`,
      );
    },
  },
  {
    version: 30,
    name: "queue_workspace_origin",
    up: (db) => {
      // #843 — a linked git worktree is delivered with its translated
      // main-worktree path as `workspace_path` and its original folder as
      // `workspace_origin`. The queue keeps the origin so the drain's
      // excluded-list re-check judges BOTH paths (a segment queued before its
      // folder was excluded must still be dropped). Nullable, additive,
      // forward-only: NULL for every earlier row and for every delivery whose
      // path was not translated. Idempotent: hasColumn-guarded ALTER (the v28
      // pattern). The memories table is deliberately untouched.
      if (!hasColumn(db, "distill_queue", "workspace_origin")) {
        db.exec("ALTER TABLE distill_queue ADD COLUMN workspace_origin TEXT");
      }
    },
  },
];

/**
 * Run all pending migrations against the database.
 *
 * Creates the schema_version tracking table if missing, then applies any
 * migration whose version > the current max. Each migration runs inside its
 * own transaction so a partial failure rolls back cleanly. Existing databases
 * with the relevant columns already present pass through as no-ops because
 * each migration's up() is idempotent.
 */
function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const row = db
    .prepare("SELECT MAX(version) as v FROM schema_version")
    .get() as { v: number | null };
  const currentVersion = row.v ?? 0;

  const pending = MIGRATIONS.filter((m) => m.version > currentVersion);
  if (pending.length === 0) return;

  for (const m of pending) {
    const tx = db.transaction(() => {
      m.up(db);
      db.prepare(
        "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(m.version, m.name, new Date().toISOString());
    });

    try {
      tx();
      console.log(`[hicortex] Applied migration ${m.version}: ${m.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Migration ${m.version} (${m.name}) failed: ${msg}`);
    }
  }
}

/** Read the currently-applied schema version. Returns 0 if no migrations applied. */
export function getSchemaVersion(db: Database.Database): number {
  try {
    const row = db
      .prepare("SELECT MAX(version) as v FROM schema_version")
      .get() as { v: number | null };
    return row.v ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Return database statistics.
 */
export function getStats(
  db: Database.Database,
  dbPath: string
): {
  memories: number;
  links: number;
  db_size_bytes: number;
  by_type: Record<string, number>;
} {
  const memoryCount = (
    db.prepare("SELECT count(*) as cnt FROM memories").get() as {
      cnt: number;
    }
  ).cnt;
  const linkCount = (
    db.prepare("SELECT count(*) as cnt FROM memory_links").get() as {
      cnt: number;
    }
  ).cnt;

  let dbSize = 0;
  try {
    dbSize = statSync(dbPath).size;
  } catch {
    // File may not exist yet
  }

  const typeCounts: Record<string, number> = {};
  const rows = db
    .prepare("SELECT memory_type, count(*) as cnt FROM memories GROUP BY memory_type")
    .all() as Array<{ memory_type: string; cnt: number }>;
  for (const row of rows) {
    typeCounts[row.memory_type] = row.cnt;
  }

  return {
    memories: memoryCount,
    links: linkCount,
    db_size_bytes: dbSize,
    by_type: typeCounts,
  };
}
