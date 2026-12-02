/**
 * spaces-store — the db-taking executors behind the #662 destructive space
 * verbs: restampSpace (DELETE's "move to the shared pool" and the rename's
 * from→to), deleteSpaceRows (DELETE's "delete them"), and countSpaceRows
 * (the counts the planner gates on — confirmExpose, the response, the log
 * line). The pure validation lives in spaces-api.ts; mcp-server.ts owns the
 * ordering (backup FIRST, then ONE of these, then the config write).
 *
 * The storage contract these preserve (spaces.ts / storage.ts): a memory ROW
 * belongs to exactly one space, carried by `memories.privacy`;
 * `distill_queue.privacy` carries the same stamp — the ONLY two columns that
 * store a space id. Everything else is keyed by memory id: links, tags,
 * vectors, FTS (trigger-maintained) and the telemetry sidecars. So:
 *   - a MOVE is two single-column UPDATEs — ids, links, tags, vectors,
 *     timestamps and updated_at stay identical; nothing is re-distilled; the
 *     FTS update trigger (content/project/domain only) never fires;
 *   - a DELETE takes every memory row of the space through
 *     storage.deleteMemory (links in BOTH directions, tags, vector, row, FTS
 *     via the delete trigger) PLUS the space's queue rows and the sidecar
 *     rows keyed by those memory ids (memory_history, volatile_sweep_log,
 *     recall_events, recall_verdicts, memory_layout — the first two carry
 *     memory TEXT, and "delete them" on a confidential space must mean gone;
 *     a deliberate widening over /delete, which leaves sidecars, scoped to
 *     this executor). The per-id routine is deleteMemoriesById — ONE
 *     implementation of "a memory and everything keyed to it", shared with
 *     the #665 test-memory purge so the two can never drift. dedup_log is
 *     the ONE exception — SCRUBBED, never
 *     deleted: its content_head (memory text) is set to NULL for rows whose
 *     loser or canonical is in the set, while the ROW stays, because its
 *     source_session is the re-ingest safety net (/distill's prechecks and
 *     countExistingSegment/countExistingSession consult it — a
 *     --recapture-window run could otherwise re-ingest a merged session).
 *
 * storage.ts discipline: take a Database, ONE transaction per operation (a
 * throw anywhere rolls the whole thing back and the space entry STAYS — the
 * caller's policy), every value a SQL parameter, literal table names.
 * 'standard' is refused as a SOURCE: the fixed shared pool is never a space.
 */

import type Database from "better-sqlite3";
import { deleteMemory } from "./storage.js";
import { spaceOf } from "./spaces.js";

/** Per-space row counts (memories includes the lessons). */
export interface SpaceRowCounts {
  memories: number;
  lessons: number;
  queued: number;
}

/** What deleteSpaceRows removed: the rows, their lessons subset, the queue
 *  rows, and the DISTINCT link rows that touched a removed memory on either
 *  side (an internal link counts once). */
export interface SpaceDeleteCounts extends SpaceRowCounts {
  links: number;
}

function assertSpaceSource(spaceId: string): void {
  if (spaceId === "standard") {
    throw new Error(
      "Refusing to treat 'standard' as a space — it is the fixed shared pool, never a space id"
    );
  }
}

/**
 * The rows stamped with `spaceId`: memories (lessons = the memory_type
 * 'learnings' subset) and queued segments. NULL/'standard' rows never match
 * (the stamp is an exact id); an unknown id counts zeros. One read per table.
 */
export function countSpaceRows(db: Database.Database, spaceId: string): SpaceRowCounts {
  const m = db
    .prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(memory_type = 'learnings'), 0) AS l
       FROM memories WHERE privacy = ?`,
    )
    .get(spaceId) as { c: number; l: number };
  const q = db.prepare("SELECT COUNT(*) AS c FROM distill_queue WHERE privacy = ?").get(spaceId) as {
    c: number;
  };
  return { memories: m.c, lessons: m.l, queued: q.c };
}

/** Per-space-id counts for the READ payloads (GET /spaces, fleet.spaces). */
export interface SpaceRowCountMap {
  /** Rows per space id (lessons included). */
  memory: Record<string, number>;
  /** The memory_type 'learnings' subset per space id (#662: the delete
   *  confirm must state memories AND lessons). */
  lessons: Record<string, number>;
  /** Queued segments per space id. */
  queued: Record<string, number>;
}

/**
 * Every space's counts at once for the read payloads — ONE implementation
 * shared by GET /spaces and fleet.spaces (the two must never disagree about
 * what a space holds). One GROUP BY per table, folded through spaceOf so the
 * shared pool (NULL/''/'standard') lands under 'standard' — a key the space
 * lists never carry (it is not a space). Read-only.
 */
export function spaceRowCounts(db: Database.Database): SpaceRowCountMap {
  const out: SpaceRowCountMap = { memory: {}, lessons: {}, queued: {} };
  for (const row of db
    .prepare(
      `SELECT privacy, COUNT(*) AS c, COALESCE(SUM(memory_type = 'learnings'), 0) AS l
       FROM memories GROUP BY privacy`,
    )
    .all() as Array<{ privacy: string | null; c: number; l: number }>) {
    const key = spaceOf(row.privacy);
    out.memory[key] = (out.memory[key] ?? 0) + row.c;
    out.lessons[key] = (out.lessons[key] ?? 0) + row.l;
  }
  for (const row of db
    .prepare(`SELECT privacy, COUNT(*) AS c FROM distill_queue GROUP BY privacy`)
    .all() as Array<{ privacy: string | null; c: number }>) {
    const key = spaceOf(row.privacy);
    out.queued[key] = (out.queued[key] ?? 0) + row.c;
  }
  return out;
}

/** What restampSpace did: the counts AND the exact row ids it moved (the
 *  rename's undo needs them — a target created concurrently in the window). */
export interface SpaceRestampResult extends SpaceRowCounts {
  memoryIds: string[];
  queueIds: number[];
}

/**
 * Re-stamp every memories + distill_queue row of `from` with `to` — the
 * move-to-shared policy (`to === "standard"`) and the rename's from→to alike.
 * ONE transaction: the row ids are SELECTed first, then two single-column
 * UPDATEs by stamp, both ids as parameters. NOTHING else changes: no
 * updated_at, ids/links/tags/vectors/timestamps identical, no FTS touch.
 * Returns the counts (lessons = the subset counted before the stamp) plus
 * the ids, in rowid order (`from` must not equal `to`).
 */
export function restampSpace(db: Database.Database, from: string, to: string): SpaceRestampResult {
  assertSpaceSource(from);
  if (from === to) {
    throw new Error(`restampSpace: from and to are the same id ('${from}') — nothing to re-stamp`);
  }
  return db.transaction((): SpaceRestampResult => {
    const before = countSpaceRows(db, from);
    const memoryIds = (db.prepare("SELECT id FROM memories WHERE privacy = ? ORDER BY rowid").all(from) as Array<{
      id: string;
    }>).map((r) => r.id);
    const queueIds = (db.prepare("SELECT id FROM distill_queue WHERE privacy = ? ORDER BY id").all(from) as Array<{
      id: number;
    }>).map((r) => r.id);
    const memories = db.prepare("UPDATE memories SET privacy = ? WHERE privacy = ?").run(to, from).changes;
    const queued = db.prepare("UPDATE distill_queue SET privacy = ? WHERE privacy = ?").run(to, from).changes;
    return { memories, lessons: before.lessons, queued, memoryIds, queueIds };
  })();
}

/** Ids per IN (...) list — well under every SQLite variable-number limit. */
const IN_CHUNK = 500;

/**
 * Undo a restampSpace by the EXACT ids it reported — and only the rows that
 * still carry `to` (a concurrent writer may have moved or deleted some;
 * those are left alone). ONE transaction; every id a parameter, in chunked
 * IN lists. Returns how many rows went back. The mirror image is what makes
 * the rename's DB-first ordering safe when the target gets created in the
 * window: nothing half-done, nothing lost, nothing exposed.
 */
export function unrestampSpace(
  db: Database.Database,
  from: string,
  to: string,
  ids: { memoryIds: string[]; queueIds: number[] },
): { memories: number; queued: number } {
  if (to === "standard") {
    throw new Error("unrestampSpace: 'standard' is the fixed shared pool — rows moved into it are not a rename to undo");
  }
  assertSpaceSource(from);
  if (from === to) {
    throw new Error(`unrestampSpace: from and to are the same id ('${from}') — nothing to undo`);
  }
  const placeholders = (n: number): string => Array(n).fill("?").join(", ");
  return db.transaction((): { memories: number; queued: number } => {
    let memories = 0;
    for (let i = 0; i < ids.memoryIds.length; i += IN_CHUNK) {
      const chunk = ids.memoryIds.slice(i, i + IN_CHUNK);
      memories += db
        .prepare(`UPDATE memories SET privacy = ? WHERE privacy = ? AND id IN (${placeholders(chunk.length)})`)
        .run(from, to, ...chunk).changes;
    }
    let queued = 0;
    for (let i = 0; i < ids.queueIds.length; i += IN_CHUNK) {
      const chunk = ids.queueIds.slice(i, i + IN_CHUNK);
      queued += db
        .prepare(`UPDATE distill_queue SET privacy = ? WHERE privacy = ? AND id IN (${placeholders(chunk.length)})`)
        .run(from, to, ...chunk).changes;
    }
    return { memories, queued };
  })();
}

/** Sidecar tables keyed by memory id. No FK by design on every other path
 *  (rows outlive their memory — absorbed evidence, operations telemetry);
 *  purged by deleteMemoriesById because two of them carry memory TEXT
 *  (memory_history, volatile_sweep_log). dedup_log is NOT in this set —
 *  scrubbed, kept (see deleteMemoriesById). Literal table/column names, the
 *  ids as parameters. Exported so the callers that VERIFY a deletion (#665's
 *  purge-test-memories) check against the ONE list the deletion clears — the
 *  two can never drift apart. A new memory_id-keyed table must be added here
 *  (the purge suite's schema tripwire fails until it is). */
export const MEMORY_SIDECAR_COLUMNS = [
  ["memory_history", "memory_id"],
  ["volatile_sweep_log", "memory_id"],
  ["recall_events", "memory_id"],
  ["recall_verdicts", "memory_id"],
  ["memory_layout", "memory_id"],
] as const;

/** What deleteMemoriesById removed: the memory rows and the DISTINCT link
 *  rows that touched one of them on either side (an internal link counts once). */
export interface MemoryDeleteCounts {
  memories: number;
  links: number;
}

/**
 * Delete exactly the memories in `ids` and everything keyed to them: each row
 * through storage.deleteMemory (links in BOTH directions, tags, vector, row;
 * FTS via the delete trigger), the sidecar rows keyed by those ids
 * (MEMORY_SIDECAR_COLUMNS), and dedup_log SCRUBBED (content_head to NULL)
 * where the id is loser OR canonical — kept, the re-ingest marker survives
 * (see the module header). A missing id is a no-op and is not counted.
 *
 * ONE transaction — standalone it is the whole unit of work; nested inside a
 * caller's transaction it is a savepoint, so a throw still rolls the caller
 * back whole. No policy lives here: the callers own the guards and hand it an
 * id set they have already vetted (deleteSpaceRows a space's rows;
 * purge-test-memories a confirmed candidate set).
 */
export function deleteMemoriesById(db: Database.Database, ids: readonly string[]): MemoryDeleteCounts {
  return db.transaction((): MemoryDeleteCounts => {
    const linksBefore = (db.prepare("SELECT COUNT(*) AS c FROM memory_links").get() as { c: number }).c;
    const exists = db.prepare("SELECT 1 FROM memories WHERE id = ?");
    const sidecars = MEMORY_SIDECAR_COLUMNS.map(([table, column]) =>
      db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`),
    );
    // The merge record outlives its memories: scrub the text, keep the row
    // (source_session is what stops a recapture from re-ingesting the merge).
    const scrubDedup = db.prepare("UPDATE dedup_log SET content_head = NULL WHERE loser_id = ? OR canonical_id = ?");
    let memories = 0;
    for (const id of ids) {
      if (exists.get(id)) memories++;
      deleteMemory(db, id);
      for (const stmt of sidecars) stmt.run(id);
      scrubDedup.run(id, id);
    }
    const linksAfter = (db.prepare("SELECT COUNT(*) AS c FROM memory_links").get() as { c: number }).c;
    return { memories, links: linksBefore - linksAfter };
  })();
}

/**
 * Delete every row of `spaceId`: each memory through storage.deleteMemory
 * (links in both directions, tags, vector, row; FTS via the delete trigger),
 * the space's distill_queue rows, and the sidecar rows keyed by those memory
 * ids (memory_history, volatile_sweep_log, recall_events, recall_verdicts,
 * memory_layout). dedup_log rows where the id is loser OR canonical are
 * SCRUBBED (content_head to NULL) and kept — the re-ingest marker survives
 * (see the module header). ONE transaction — a throw anywhere rolls every
 * row back. Returns the counts. The confidential guards are the planner's;
 * this layer deletes whatever it is handed (minus the shared pool).
 */
export function deleteSpaceRows(db: Database.Database, spaceId: string): SpaceDeleteCounts {
  assertSpaceSource(spaceId);
  return db.transaction((): SpaceDeleteCounts => {
    const before = countSpaceRows(db, spaceId);
    const ids = (db.prepare("SELECT id FROM memories WHERE privacy = ?").all(spaceId) as Array<{
      id: string;
    }>).map((r) => r.id);

    const queued = db.prepare("DELETE FROM distill_queue WHERE privacy = ?").run(spaceId).changes;
    const { memories, links } = deleteMemoriesById(db, ids);
    return { memories, lessons: before.lessons, queued, links };
  })();
}
