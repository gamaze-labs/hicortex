/**
 * `hicortex purge-test-memories` (#665 item 2b) — remove the memories that
 * scheduled validation / test runs left in the store.
 *
 * A scheduled validation run launches a real harness in a throwaway folder,
 * so capture stamps its memories with the folder's name as the agent — a
 * name that is a timestamp. Those rows are tests, not work: they pollute the
 * Agents list, the corpus size and every recall candidate. This one-shot
 * command removes them. Mirrors `dedup` / `sweep-volatile` (server-mode only;
 * dry run by default; `--apply` explicit, backup first, ONE transaction) with
 * one more gate, because this DELETES from a real memory store:
 *
 *   - The SELECTION RULE is the timestamp SHAPE of the agent name and nothing
 *     else: `<harness>/<YYYY>` (exactly four digits) or
 *     `<harness>/<YYYYMMDD>T<HHMM>`, anchored both ends. A bare number
 *     (`claude-code/7`) is a folder someone named `7` — a real agent's work,
 *     however many memories sit under it — and never matches. The rule is the
 *     stop-gap the owner's ruling allows until the general exclusion feature
 *     (#669) stops these runs at the source; it must not be widened here.
 *   - DRY RUN by default: every matching source with its memories, lessons,
 *     queued segments and date range, the totals, and a CONFIRM TOKEN derived
 *     from the exact row set (sorted source names + counts + memory ids +
 *     queue ids, hashed). Zero writes — not even a lock file.
 *   - `--apply --confirm <token>`: the token must match the plan re-derived
 *     under the capture lock, so the operator has looked at the list that
 *     will actually be deleted. Then, in order: a backup through createBackup
 *     (the space-delete path's shape — `<home>/backups/
 *     pre-purge-test-memories-<ISO>.tar.gz`, pruned per `backupRetention`
 *     within its own name family); a failure there means nothing else runs.
 *   - ONE transaction: the plan is derived AGAIN inside it and must equal the
 *     confirmed one (a delivery that landed meanwhile aborts the run — it is
 *     neither deleted nor left behind as a surprise), the rows go through the
 *     shared per-id routine (spaces-store.deleteMemoriesById: links in both
 *     directions, tags, vector, row, FTS via its trigger, every keyed
 *     sidecar; dedup_log SCRUBBED and kept as the re-ingest marker), the
 *     sources' `distill_queue` rows go by `source_agent`, and the result is
 *     VERIFIED before commit — zero memories under the sources, zero queue
 *     rows, zero sidecar rows keyed by a deleted id. Any failure rolls the
 *     whole thing back; the database is exactly as it was.
 *   - `observed_agents` is never written: it is the roster of real agents.
 *
 * Rails, enforced in code on EVERY run (dry run and apply alike) — a refusal
 * happens BEFORE any backup:
 *   1. No candidate memory or queue row may carry a `privacy` other than
 *      'standard'/NULL. Test memories are never in a private or confidential
 *      space; a private match means the shape rule caught something it must
 *      not delete.
 *   2. No candidate's bare name (the form `observed_agents` stores) may be an
 *      observed agent — that would mean a real agent goes by that name.
 *
 * The way back is the backup (there is no restore command yet — see the
 * README's Restore section): stop the server, move the DB aside with its
 * -wal/-shm files, extract the backup's hicortex.db into place, restart. It
 * restores the WHOLE store to the backup moment, not single memories. What
 * stops the purged sessions from being captured again is the client's
 * capture cursors (untouched here), not this command.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { hicortexHome } from "./paths.js";
import { initDb, resolveDbPath } from "./db.js";
import { acquireCaptureLock } from "./capture.js";
import { readNonNegativeConfig } from "./config-read.js";
import { normalizeAgentId } from "./identity-store.js";
import {
  createBackup,
  pruneBackupArtifacts,
  DEFAULT_BACKUP_RETENTION,
  type CreateBackupOptions,
  type CreateBackupResult,
} from "./backup.js";
import { deleteMemoriesById, MEMORY_SIDECAR_COLUMNS } from "./spaces-store.js";

const HICORTEX_HOME = hicortexHome();

/**
 * The ONE selection rule: a harness token, a slash, then either exactly four
 * digits or eight digits + `T` + four digits — and nothing else. `\d` is
 * ASCII-only in JavaScript and `$` (no `m` flag) is the end of the input, so
 * no unicode digit or trailing character slips through.
 */
export const TEST_RUN_SOURCE_PATTERN = /^[^/]+\/(?:\d{4}|\d{8}T\d{4})$/;

/** Does `source` carry the timestamp shape of a scheduled validation run? */
export function isTestRunSource(source: string | null | undefined): source is string {
  return typeof source === "string" && TEST_RUN_SOURCE_PATTERN.test(source);
}

/** Pre-purge backup family — pruned per `backupRetention` on its own, like the
 *  pre-space-* artifacts; never touches the nightly `hicortex-*` family. */
const PRE_PURGE_BACKUP_PATTERN = /^pre-purge-test-memories-.*\.tar\.gz$/;

/** Confirm-token length in hex characters. A "did you look at the list" gate,
 *  not a secret — short enough to read off a terminal and type back. */
const TOKEN_HEX_CHARS = 8;

/** Ids per IN (...) list — well under every SQLite variable-number limit. */
const IN_CHUNK = 500;

/** The command's own refusal: every deliberate abort (a rail, a bad token, a
 *  busy lock, a failed backup, a failed verification) surfaces as this, with
 *  a message that says nothing was changed — and it is true every time. */
export class PurgeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PurgeRefusedError";
  }
}

export interface PurgeTestMemoriesOptions {
  /** Execute the deletion. Default false = dry run (report only, zero writes). */
  apply?: boolean;
  /** `--confirm <token>`: the token the dry run printed. Required with apply. */
  confirmToken?: string;
  /** DB path override (tests / a snapshot rehearsal). Defaults to the configured DB. */
  dbPath?: string;
  /** HICORTEX_HOME override (tests). Defaults to ~/.hicortex. The backup lands
   *  under <stateDir>/backups/. */
  stateDir?: string;
  /** Config override (tests). Defaults to reading <stateDir>/config.json. */
  config?: Record<string, unknown> | null;
  /** Capture-lock acquirer override (tests). Defaults to capture.ts's lock. */
  acquireLock?: typeof acquireCaptureLock;
  /** Backup override (tests — the failure branch). Defaults to createBackup. */
  backup?: (opts: CreateBackupOptions) => Promise<CreateBackupResult>;
  /** Private dir for the backup's transient DB snapshot (tests). Defaults to
   *  the OS tmpdir. */
  snapshotDir?: string;
}

/** One candidate source as the dry run lists it. */
export interface TestSourceRow {
  source: string;
  memories: number;
  /** The memory_type 'learnings' subset. */
  lessons: number;
  /** Queued distill segments still waiting under this source. */
  queued: number;
  /** First/last created_at date (YYYY-MM-DD) among its memories; null with none. */
  firstDate: string | null;
  lastDate: string | null;
}

export interface PurgeReport {
  dryRun: boolean;
  /** Every candidate source, sorted by name. */
  sources: TestSourceRow[];
  memories: number;
  lessons: number;
  queued: number;
  /** The confirm token of the plan this run saw. */
  token: string;
  /** --apply only: what was deleted (links = the link rows that touched a
   *  deleted memory on either side). */
  deleted?: { memories: number; lessons: number; queued: number; links: number };
  /** --apply only: the pre-purge backup artifact. */
  backupPath?: string;
}

/** The deletion set proper — what the token binds and what --apply deletes. */
interface PurgeSet {
  /** Sorted by name. */
  sources: TestSourceRow[];
  /** Sorted; every candidate memory id. */
  memoryIds: string[];
  /** Sorted ascending; every candidate queue row id. */
  queueIds: number[];
}

/** The full plan: the set, its totals, and the token that identifies it. */
interface PurgePlan extends PurgeSet {
  memories: number;
  lessons: number;
  queued: number;
  token: string;
}

function readConfig(stateDir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(stateDir, "config.json"), "utf-8"));
  } catch {
    return null;
  }
}

function chunk<T>(items: readonly T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const placeholders = (n: number): string => Array(n).fill("?").join(", ");

/** The confirm token: the first hex chars of sha256 over the exact deletion
 *  set — sorted sources with their counts, every memory id, every queue id.
 *  Any change to WHAT would be deleted changes the token; anything else
 *  (a memory under a real source, the order rows were returned in) does not. */
function planToken(plan: PurgeSet): string {
  const lines = [
    ...plan.sources.map((s) => `${s.source}\t${s.memories}\t${s.lessons}\t${s.queued}`),
    ...plan.memoryIds.map((id) => `m\t${id}`),
    ...plan.queueIds.map((id) => `q\t${id}`),
  ];
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, TOKEN_HEX_CHARS);
}

/**
 * Derive the plan from the store as it is RIGHT NOW — read-only — and run
 * both rails. Throws PurgeRefusedError (naming the offending rows) when a
 * rail trips; the caller has written nothing at that point. Called for the
 * dry run, again under the lock for --apply, and once more INSIDE the
 * transaction, so what is deleted is exactly what was listed and confirmed.
 */
export function buildPurgePlan(db: Database.Database): PurgePlan {
  // 1. The candidate sources: every distinct source_agent over memories and
  //    the inbox that carries the timestamp shape. Nothing else qualifies.
  const seen = db
    .prepare(
      `SELECT DISTINCT source_agent AS s FROM memories WHERE source_agent IS NOT NULL
       UNION
       SELECT DISTINCT source_agent FROM distill_queue WHERE source_agent IS NOT NULL`,
    )
    .all() as Array<{ s: string }>;
  const sources = seen.map((r) => r.s).filter(isTestRunSource).sort();
  if (sources.length === 0) {
    return { sources: [], memoryIds: [], queueIds: [], memories: 0, lessons: 0, queued: 0, token: planToken({ sources: [], memoryIds: [], queueIds: [] }) };
  }

  // 2. Every row under them.
  interface MemRow { id: string; source_agent: string; privacy: string | null; memory_type: string | null; day: string | null }
  interface QueueRow { id: number; source_agent: string; privacy: string | null }
  const memRows: MemRow[] = [];
  const queueRows: QueueRow[] = [];
  for (const c of chunk(sources)) {
    memRows.push(...(db.prepare(
      `SELECT id, source_agent, privacy, memory_type, substr(created_at, 1, 10) AS day
       FROM memories WHERE source_agent IN (${placeholders(c.length)})`,
    ).all(...c) as MemRow[]));
    queueRows.push(...(db.prepare(
      `SELECT id, source_agent, privacy FROM distill_queue WHERE source_agent IN (${placeholders(c.length)})`,
    ).all(...c) as QueueRow[]));
  }

  // Rail 1 — nothing outside the shared space.
  const outside = new Map<string, number>();
  for (const r of [...memRows, ...queueRows]) {
    if (r.privacy !== null && r.privacy !== "standard") {
      const key = `${r.source_agent} (privacy '${r.privacy}')`;
      outside.set(key, (outside.get(key) ?? 0) + 1);
    }
  }
  if (outside.size > 0) {
    const listing = [...outside.entries()].map(([k, n]) => `${k}: ${n} row(s)`).join("; ");
    throw new PurgeRefusedError(
      "[hicortex] purge-test-memories: refusing — candidate rows outside the shared space. Test memories are never private or " +
        `confidential, so the shape rule caught something it must not delete: ${listing}. Nothing was changed.`,
    );
  }

  // Rail 2 — the roster of real agents. observed_agents stores the BARE name
  // (one <harness>/ qualifier stripped, sanitized), so both the bare half and
  // the normalized form are compared.
  const forms = new Set<string>();
  const bareOf = new Map<string, string>();
  for (const s of sources) {
    const bare = s.slice(s.indexOf("/") + 1);
    forms.add(bare);
    bareOf.set(s, bare);
    const normalized = normalizeAgentId(s);
    if (normalized) forms.add(normalized);
  }
  const observed = new Set<string>();
  for (const c of chunk([...forms])) {
    for (const r of db.prepare(`SELECT agent FROM observed_agents WHERE agent IN (${placeholders(c.length)})`).all(...c) as Array<{ agent: string }>) {
      observed.add(r.agent);
    }
  }
  if (observed.size > 0) {
    const colliding: string[] = [];
    for (const s of sources) {
      const n = normalizeAgentId(s);
      const bare = bareOf.get(s)!;
      const asObserved = observed.has(bare) ? bare : n !== null && observed.has(n) ? n : null;
      if (asObserved !== null) colliding.push(`${s} ('${asObserved}' in the roster)`);
    }
    throw new PurgeRefusedError(
      `[hicortex] purge-test-memories: refusing — a candidate source's name is an observed agent: ${colliding.join("; ")}. ` +
        "A real agent goes by that name; nothing that matches it is a test run. Nothing was changed.",
    );
  }

  // 3. The plan: per-source summaries, the exact ids, the token.
  const bySource = new Map<string, TestSourceRow>();
  for (const s of sources) bySource.set(s, { source: s, memories: 0, lessons: 0, queued: 0, firstDate: null, lastDate: null });
  for (const r of memRows) {
    const row = bySource.get(r.source_agent)!;
    row.memories++;
    if (r.memory_type === "learnings") row.lessons++;
    if (r.day !== null && (row.firstDate === null || r.day < row.firstDate)) row.firstDate = r.day;
    if (r.day !== null && (row.lastDate === null || r.day > row.lastDate)) row.lastDate = r.day;
  }
  for (const r of queueRows) bySource.get(r.source_agent)!.queued++;

  const memoryIds = memRows.map((r) => r.id).sort();
  const queueIds = queueRows.map((r) => r.id).sort((a, b) => a - b);
  const rows = sources.map((s) => bySource.get(s)!);
  return {
    sources: rows,
    memoryIds,
    queueIds,
    memories: memoryIds.length,
    lessons: rows.reduce((n, s) => n + s.lessons, 0),
    queued: queueIds.length,
    token: planToken({ sources: rows, memoryIds, queueIds }),
  };
}

/** Delete exactly the queued rows `ids` (literal table, ids as parameters). */
function deleteQueueRows(db: Database.Database, ids: readonly number[]): number {
  let deleted = 0;
  for (const c of chunk(ids)) {
    deleted += db.prepare(`DELETE FROM distill_queue WHERE id IN (${placeholders(c.length)})`).run(...c).changes;
  }
  return deleted;
}

/**
 * Post-delete verification, run INSIDE the transaction before it commits:
 * nothing may remain that references a deleted memory — the rows themselves,
 * any row under the purged sources, a link on either side, a tag, a vector,
 * an FTS row (by the memory's former rowid), any keyed sidecar, an unscrubbed
 * dedup_log marker, or a queue row. Returns the locations that still do
 * (empty = clean); the caller treats any entry as a reason to roll back.
 */
function verifyPurge(db: Database.Database, plan: PurgePlan, rowids: number[]): string[] {
  const bad: string[] = [];
  const scalar = (sql: string, ...params: unknown[]): number => (db.prepare(sql).get(...params) as { c: number }).c;
  const countChunks = (values: readonly (string | number)[], sql: (chunkLen: number) => string, params: (c: unknown[]) => unknown[]): number => {
    let n = 0;
    for (const c of chunk(values)) n += scalar(sql(c.length), ...params(c));
    return n;
  };
  const ids = plan.memoryIds;
  const srcs = plan.sources.map((s) => s.source);

  if (countChunks(ids, (n) => `SELECT COUNT(*) AS c FROM memories WHERE id IN (${placeholders(n)})`, (c) => c)) bad.push("memories (deleted ids)");
  if (countChunks(srcs, (n) => `SELECT COUNT(*) AS c FROM memories WHERE source_agent IN (${placeholders(n)})`, (c) => c)) bad.push("memories (purged sources)");
  if (countChunks(ids, (n) => `SELECT COUNT(*) AS c FROM memory_links WHERE source_id IN (${placeholders(n)}) OR target_id IN (${placeholders(n)})`, (c) => [...c, ...c])) bad.push("memory_links");
  if (countChunks(ids, (n) => `SELECT COUNT(*) AS c FROM memory_tags WHERE memory_id IN (${placeholders(n)})`, (c) => c)) bad.push("memory_tags");
  for (const [table, column] of MEMORY_SIDECAR_COLUMNS) {
    if (countChunks(ids, (n) => `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} IN (${placeholders(n)})`, (c) => c)) bad.push(table);
  }
  // The vec0 virtual table's WHERE support is limited — point lookups, the
  // proven shape.
  const vectorHas = db.prepare("SELECT 1 FROM memory_vectors WHERE id = ?");
  if (ids.some((id) => vectorHas.get(id))) bad.push("memory_vectors");
  if (countChunks(rowids, (n) => `SELECT COUNT(*) AS c FROM memories_fts WHERE rowid IN (${placeholders(n)})`, (c) => c)) bad.push("memories_fts");
  if (countChunks(ids, (n) => `SELECT COUNT(*) AS c FROM dedup_log WHERE content_head IS NOT NULL AND (loser_id IN (${placeholders(n)}) OR canonical_id IN (${placeholders(n)}))`, (c) => [...c, ...c])) bad.push("dedup_log (unscrubbed)");
  if (countChunks(plan.queueIds, (n) => `SELECT COUNT(*) AS c FROM distill_queue WHERE id IN (${placeholders(n)})`, (c) => c)) bad.push("distill_queue (deleted ids)");
  if (countChunks(srcs, (n) => `SELECT COUNT(*) AS c FROM distill_queue WHERE source_agent IN (${placeholders(n)})`, (c) => c)) bad.push("distill_queue (purged sources)");
  return bad;
}

/** The memories' rowids (the FTS table's key) — captured before the rows go. */
function rowidsOf(db: Database.Database, ids: readonly string[]): number[] {
  const out: number[] = [];
  for (const c of chunk(ids)) {
    for (const r of db.prepare(`SELECT rowid AS rid FROM memories WHERE id IN (${placeholders(c.length)})`).all(...c) as Array<{ rid: number }>) {
      out.push(r.rid);
    }
  }
  return out;
}

/**
 * The pre-purge backup — the space-delete path's shape: createBackup into
 * <stateDir>/backups under this command's own name family, then prune that
 * family to `backupRetention`. THROWS on failure; runPurgeTestMemories lets
 * nothing else run when it does.
 */
async function takePrePurgeBackup(
  db: Database.Database,
  stateDir: string,
  config: Record<string, unknown> | null,
  backup: PurgeTestMemoriesOptions["backup"],
  snapshotDir: string | undefined,
): Promise<string> {
  const backupDir = join(stateDir, "backups");
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = join(backupDir, `pre-purge-test-memories-${iso}.tar.gz`);
  const result = await (backup ?? createBackup)({ db, home: stateDir, outFile, snapshotDir });
  const retention = readNonNegativeConfig(config ?? {}, "backupRetention", DEFAULT_BACKUP_RETENTION);
  pruneBackupArtifacts(backupDir, retention, PRE_PURGE_BACKUP_PATTERN);
  return result.path ?? outFile;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const pad = (s: string, width: number): string => (s.length >= width ? s : s + " ".repeat(width - s.length));

/** Exact set equality, id by id (both sides are sorted by construction). The
 *  in-transaction guard compares the ids THEMSELVES — the 32-bit token is the
 *  operator's gate, not a proof that two sets are the same set. */
function sameSet(a: PurgeSet, b: PurgeSet): boolean {
  return (
    a.memoryIds.length === b.memoryIds.length &&
    a.queueIds.length === b.queueIds.length &&
    a.memoryIds.every((id, i) => id === b.memoryIds[i]) &&
    a.queueIds.every((id, i) => id === b.queueIds[i])
  );
}

/** Print the candidate list + totals. Shared by the dry run and the apply. */
function printPlan(plan: PurgePlan): void {
  const width = Math.max(24, ...plan.sources.map((s) => s.source.length));
  console.log("[hicortex] Test-run sources (timestamp-shaped agent names):");
  for (const s of plan.sources) {
    const range = s.firstDate === null ? "no memories yet" : s.firstDate === s.lastDate ? s.firstDate : `${s.firstDate} → ${s.lastDate}`;
    console.log(
      `[hicortex]   ${pad(s.source, width)}  ${String(s.memories).padStart(4)} memories (${s.lessons} lessons)  ${String(s.queued).padStart(3)} queued   ${range}`,
    );
  }
  console.log(`[hicortex] Totals: ${plan.sources.length} sources, ${plan.memories} memories (${plan.lessons} lessons), ${plan.queued} queued segments.`);
}

/**
 * Run `hicortex purge-test-memories`. Dry run by default (the candidate list,
 * the token, zero writes); with `apply` + the matching `confirmToken`, the
 * ordered deletion described in the module header. Every refusal is a
 * PurgeRefusedError whose "nothing was changed" is true.
 */
export async function runPurgeTestMemories(options: PurgeTestMemoriesOptions = {}): Promise<PurgeReport> {
  const stateDir = options.stateDir ?? HICORTEX_HOME;
  const config = options.config !== undefined ? options.config : readConfig(stateDir);

  // Server-mode only — client installs have no local DB.
  if (config?.mode === "client") {
    throw new PurgeRefusedError(
      "[hicortex] purge-test-memories is server-mode only (it needs the local DB). " +
        `This machine is a client of ${typeof config.serverUrl === "string" ? config.serverUrl : "a remote server"} — run it on the server.`,
    );
  }

  // Never create an empty store as a side effect of a maintenance command.
  const dbPath = resolveDbPath(options.dbPath);
  if (!existsSync(dbPath)) {
    throw new PurgeRefusedError(`[hicortex] purge-test-memories: no database at ${dbPath} — nothing to purge.`);
  }

  const apply = options.apply ?? false;
  const db = initDb(dbPath);
  try {
    if (!apply) {
      const plan = buildPurgePlan(db);
      console.log("[hicortex] purge-test-memories: dry run — nothing is written.");
      if (plan.sources.length === 0) console.log("[hicortex] No timestamp-shaped sources found.");
      else printPlan(plan);
      console.log(`[hicortex] Confirm token: ${plan.token}`);
      console.log(
        plan.sources.length === 0
          ? "[hicortex] 0 sources, 0 memories. Nothing to delete."
          : `[hicortex] ${plan.sources.length} sources, ${plan.memories} memories. Re-run with --apply --confirm ${plan.token} to delete.`,
      );
      return { dryRun: true, sources: plan.sources, memories: plan.memories, lessons: plan.lessons, queued: plan.queued, token: plan.token };
    }

    // --apply: the token is mandatory and must be the CURRENT plan's.
    const supplied = options.confirmToken?.trim().toLowerCase();
    if (!supplied) {
      throw new PurgeRefusedError(
        "[hicortex] purge-test-memories --apply needs --confirm <token>. Run the dry run first " +
          "(`hicortex purge-test-memories`) and pass the token it prints — it names the exact rows that will be deleted. Nothing was changed.",
      );
    }

    // Fail fast on a busy capture lock: the backup + deletion must not race a
    // nightly/capture run (the dedup posture).
    const acquireLock = options.acquireLock ?? acquireCaptureLock;
    const releaseLock = await acquireLock(stateDir, 0);
    if (!releaseLock) {
      throw new PurgeRefusedError(
        "[hicortex] purge-test-memories --apply: another capture/nightly run holds the lock — retry when it finishes. Nothing was changed.",
      );
    }

    try {
      const plan = buildPurgePlan(db);
      if (plan.token !== supplied) {
        throw new PurgeRefusedError(
          "[hicortex] purge-test-memories --apply: the confirm token does not match the current candidate set — " +
            "the store changed since that dry run (or the token was not copied from one). Nothing was changed. " +
            "Re-run the dry run and use the token it prints.",
        );
      }
      console.log(
        `[hicortex] purge-test-memories: APPLY — ${plan.sources.length} sources, ${plan.memories} memories (${plan.lessons} lessons), ${plan.queued} queued segments.`,
      );
      printPlan(plan);
      if (plan.memoryIds.length === 0 && plan.queueIds.length === 0) {
        console.log("[hicortex] Nothing to delete.");
        return { dryRun: false, sources: plan.sources, memories: 0, lessons: 0, queued: 0, token: plan.token };
      }

      // Backup FIRST — nothing else runs if it fails.
      let backupPath: string;
      try {
        backupPath = await takePrePurgeBackup(db, stateDir, config, options.backup, options.snapshotDir);
      } catch (err) {
        throw new PurgeRefusedError(
          `[hicortex] purge-test-memories --apply: the backup failed — nothing was deleted. Cause: ${errText(err)}`,
        );
      }
      console.log(`[hicortex] Backup written: ${backupPath}`);

      // ONE transaction: re-derive (must equal the confirmed plan, id for
      // id), delete by the CONFIRMED ids, verify, commit. Any throw rolls
      // everything back.
      let links: number;
      try {
        links = db.transaction((): number => {
          const live = buildPurgePlan(db);
          if (!sameSet(live, plan)) {
            throw new PurgeRefusedError(
              "[hicortex] purge-test-memories --apply: the store changed while the backup was taken — " +
                "the candidate set is no longer the one you confirmed. Nothing was deleted; re-run the dry run.",
            );
          }
          const rowids = rowidsOf(db, plan.memoryIds);
          const result = deleteMemoriesById(db, plan.memoryIds);
          if (result.memories !== plan.memoryIds.length) {
            throw new PurgeRefusedError(
              `[hicortex] purge-test-memories --apply: ${result.memories} of ${plan.memoryIds.length} confirmed memories were present — ` +
                "the deletion was rolled back and nothing changed. Do not re-run; report this.",
            );
          }
          deleteQueueRows(db, plan.queueIds);
          const remaining = verifyPurge(db, plan, rowids);
          if (remaining.length > 0) {
            throw new PurgeRefusedError(
              "[hicortex] purge-test-memories --apply: post-delete verification failed — rows still reference a " +
                `deleted memory (${remaining.join(", ")}). The deletion was rolled back and nothing changed. Do not re-run; report this.`,
            );
          }
          return result.links;
        })();
      } catch (err) {
        if (err instanceof PurgeRefusedError) throw err;
        throw new PurgeRefusedError(
          `[hicortex] purge-test-memories --apply: the deletion failed and was rolled back — nothing changed. Cause: ${errText(err)}`,
        );
      }

      console.log(
        `[hicortex] Deleted ${plan.memories} memories (${plan.lessons} lessons), ${links} link(s), ${plan.queued} queued segment(s) from ${plan.sources.length} sources.`,
      );
      console.log(
        "[hicortex] Verified: no memories remain under these sources, and no link, tag, vector, FTS, history or other sidecar row references a deleted memory.",
      );
      console.log(
        "[hicortex] dedup_log marker rows were kept (their text scrubbed) so a recapture cannot re-ingest those sessions.",
      );
      console.log(
        `[hicortex] To restore: stop the server, move ${dbPath} aside with its -wal/-shm files, extract the backup's ` +
          "hicortex.db into place, restart (README: Backups → Restore). This restores the WHOLE store to the backup moment.",
      );
      return {
        dryRun: false,
        sources: plan.sources,
        memories: plan.memories,
        lessons: plan.lessons,
        queued: plan.queued,
        token: plan.token,
        deleted: { memories: plan.memories, lessons: plan.lessons, queued: plan.queued, links },
        backupPath,
      };
    } finally {
      releaseLock();
    }
  } finally {
    db.close();
  }
}
