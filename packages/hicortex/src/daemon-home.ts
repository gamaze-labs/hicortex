/**
 * #758 — the daemon's home is the configuration home, also with a relocated
 * database. When HICORTEX_DB_PATH (or a --db-path) puts the database
 * somewhere else than the configuration home, the daemon used to keep its
 * state, and read the configuration it runs on, beside the DATABASE — two
 * state files and two configurations for one installation. One decision is
 * now taken at boot, before anything is read, with three outcomes:
 *
 * 1. HOME — the state directory is the configuration home. This is the
 *    outcome when nothing beside the database needs taking over, and always
 *    after the migration has run once. When the database's directory IS the
 *    home (every installation we know of), nothing is read, nothing is
 *    written and no line is logged.
 * 2. CONFLICT — at least one configuration or identity file exists in BOTH
 *    places with different bytes, and no migration has run. The daemon runs
 *    entirely on today's layout for that boot; nothing is copied, united or
 *    renamed, and no record is written. All or nothing, by ruling: there is
 *    no per-file mixing, ever.
 * 3. MIGRATE — no conflict, and something beside the database is to be taken
 *    over. The state directory is the home, and the migration below runs
 *    before anything is read.
 *
 * Everything here is PURE over an injected world ({@link DaemonHomeIo}): no
 * file access, no clock, no console inside the functions — the caller (the
 * daemon's boot, the doctor, the fix command) owns the side effects and the
 * log lines, which it renders from the reports through
 * {@link daemonHomeReportLines}. The real adapter is
 * {@link createDaemonHomeIo}, a factory: building it touches nothing, so the
 * daemon constructs it at boot and every test gets a fresh one.
 *
 * The files in play are `config.json` and the files the identity store reads:
 * the section files at the top of `identity/` and those under
 * `identity/agents/<id>/` (the store's own filter — `.md`, a valid section
 * name, never a symbolic link). The state file is handled by itself: its keys
 * are united through ONE write of the state writer, never file-copied.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, copyFileSync, renameSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { isValidSectionName } from "./identity-store.js";
import { updateStateChecked, type HicortexState } from "./state.js";

// ---------------------------------------------------------------------------
// The record — ONE key of HicortexState (declared in state.ts)
// ---------------------------------------------------------------------------

/**
 * What the takeover of a relocated database's directory did, written once
 * into the home's state file under `filesBesideDatabase`. Its PRESENCE is
 * what tells a migrated installation from one that never needed it: a later
 * boot never unities the leftover state file again, and never copies again
 * anything the record already took over. The digests are what tell a silent
 * leftover twin from a deliberate later edit.
 */
export interface FilesBesideDatabaseRecord {
  /** The database's directory the takeover ran against. */
  dir: string;
  /** ISO timestamp of when the migration ran. */
  at: string;
  /**
   * What happened to the state file beside the database: united (renamed to
   * `renamedTo` when that succeeded — the rename failing leaves the leftover,
   * still recorded), or left because it could not be read.
   */
  state?: { united: true; renamedTo?: string } | { leftBecauseUnreadable: true };
  /** Each configuration/identity file taken over: its path relative to the
   *  directory, its digest at that moment, and whether it was copied or was
   *  already byte-identical in the home. */
  files: Array<{ rel: string; digest: string; copied: boolean }>;
}

// ---------------------------------------------------------------------------
// The injected world
// ---------------------------------------------------------------------------

/**
 * Every file access the decision, the migration, the after-check and the fix
 * need. The real one is {@link createDaemonHomeIo}; tests inject an
 * in-memory world with counters.
 */
export interface DaemonHomeIo {
  exists(path: string): boolean;
  /** Raw bytes — digests and byte-comparison never go through text. */
  readBytes(path: string): Buffer;
  /**
   * Write `from`'s bytes to `<root>/<rel>`, creating the parent directories,
   * THROUGH the gate (#758 fix rounds 3–5 + the reviewer's addendum): the
   * write happens only when the gate's answer is ok — the destination is
   * built from exactly the components the gate examined — and the answer
   * names the link (or the reason) when it is not. There is no other way to
   * write into either tree, so nothing can bypass the rule.
   */
  copyInto(root: string, rel: string, from: string): WriteDestination;
  /** Rename `from` to `<root>/<rel>`, through the same gate. */
  renameInto(root: string, rel: string, from: string): WriteDestination;
  /** True when the path is a symbolic link (never followed, never copied). */
  isSymlink(path: string): boolean;
  /** True when the path is a REGULAR file — a directory named like a
   *  section file or like config.json is never a file to take over (the
   *  identity store's own isFile rule). */
  isFile(path: string): boolean;
  /** The path's REAL path — the file system's own resolution, symlinks and
   *  "." / ".." segments included — or null when the path does not exist.
   *  The one notion of "the same directory" rests on it: the same directory
   *  can be spelled twice (a trailing slash, a symbolic link, a ".."
   *  segment) and must still answer "home", never "migrate". */
  realpath(path: string): string | null;
  /** True when the two paths are ONE file — the same device and inode (a
   *  hard link, a bind mount, a case-insensitive file system can name one
   *  file from two directories the real paths of which differ). False when
   *  they are two files, null when either path does not exist. The
   *  migration's last-line guard: the daemon never merges, copies over or
   *  renames its own live file, whatever the spelling. */
  sameFile(a: string, b: string): boolean | null;
  /**
   * The identity files under `<dir>/identity/` the store reads, as paths
   * RELATIVE to the directory ("identity/user.md",
   * "identity/agents/nova/rules.md"). Symbolic links are included in the
   * listing and marked by {@link DaemonHomeIo.isSymlink} — the caller names
   * them and copies nothing.
   */
  listIdentityFiles(dir: string): string[];
  /**
   * The ONE state write: a read-modify-write of the home's state file, the
   * `updateStateChecked` shape. Reports whether the save landed.
   */
  writeState(updater: (state: HicortexState) => HicortexState | void): { saved: boolean; error?: unknown };
  /** The clock — one injectable `now` for the record's timestamp and the
   *  dated file names. */
  now(): Date;
}

// ---------------------------------------------------------------------------
// Reports — data, never lines; daemonHomeReportLines renders them
// ---------------------------------------------------------------------------

/** One configuration or identity file that exists in both places with
 *  different bytes. For `config.json`, the NAMES of the differing top-level
 *  keys — never a value; `configUnparseable` says so when either file is not
 *  JSON. */
export interface ConflictFile {
  rel: string;
  dbPath: string;
  homePath: string;
  differingConfigKeys?: string[];
  configUnparseable?: boolean;
}

/** The decision's answer. */
export type DaemonHomeDecision =
  | { outcome: "home" }
  | { outcome: "conflict"; files: ConflictFile[] }
  | {
      outcome: "migrate";
      /** The files to take over, config.json first, then the identity files. */
      files: Array<{ rel: string; dbPath: string; homePath: string; identical?: boolean; symlink?: boolean }>;
      /** A state.json exists beside the database. */
      hasStateFile: boolean;
    };

/** One rendered step of the migration (data; the caller turns it into a line). */
export type MigrationStep =
  | { kind: "copied"; rel: string; dbPath: string; homePath: string }
  | { kind: "identical"; rel: string; dbPath: string; homePath: string }
  | { kind: "symlink"; rel: string; dbPath: string }
  | { kind: "copy-failed"; rel: string; dbPath: string; homePath: string; error: unknown }
  | { kind: "read-failed"; rel: string; dbPath: string; homePath: string; error: unknown }
  | { kind: "same-file"; rel: string; dbPath: string; homePath: string }
  | { kind: "state-same-file"; dbPath: string }
  | { kind: "home-link"; rel: string; dbPath: string; homePath: string; linkPath: string }
  | { kind: "state-key-copied"; key: string }
  | { kind: "state-keys-kept-home"; keys: string[] }
  | { kind: "state-meter"; detail: string }
  | { kind: "state-unreadable"; dbPath: string }
  | { kind: "state-saved" }
  | { kind: "state-save-failed"; error: unknown }
  | { kind: "state-renamed"; dbPath: string; to: string }
  | { kind: "state-rename-failed"; dbPath: string; to: string; error: unknown };

export interface MigrationReport {
  kind: "migrated";
  /** The steps in the order they happened; the record IS the durable part. */
  steps: MigrationStep[];
  /** True when the sequence completed (no failed copy, no failed state write). */
  completed: boolean;
}

/** The after-migration check's findings, one per line. */
export interface AfterMigrationFinding {
  rel: string;
  dbPath: string;
  homePath?: string;
  /** The link that stood in the way (a parent directory or the final path). */
  linkPath?: string;
  /** changed-leftover · both-places-differ · leftover-state · symlink · copied-once · copy-failed · unknown · home-link */
  what: "changed-leftover" | "both-places-differ" | "leftover-state" | "symlink" | "copied-once" | "copy-failed" | "unknown" | "home-link";
}

export interface AfterMigrationReport {
  kind: "after-migration";
  findings: AfterMigrationFinding[];
}

/** The fix command's report. */
export interface FixReport {
  kind: "fix";
  choice: "beside-database" | "home";
  /** One entry per replaced file: both paths and the backup's name. */
  replaced: Array<{ rel: string; fromPath: string; toPath: string; backupPath: string }>;
  /** One entry per file NOT replaced, and WHY in its own words: a link names
   *  the link; anything else says what happened (a destination that cannot
   *  be written or checked) — never "symbolic link" for a plain failure. */
  refused?: Array<{ rel: string; reason: "link" | "unresolvable-root" | "bad-rel" | "write-failed"; linkPath?: string; step: "backup" | "temporary" | "replacement"; receiving: "home" | "beside-database" }>;
  /** D equal to H: nothing to do. */
  noop: boolean;
}

export type DaemonHomeReport = MigrationReport | AfterMigrationReport | FixReport | { kind: "conflict"; files: ConflictFile[] };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A plain RELATIVE path: not empty, not absolute, no ".." segment — a
 *  hand-edited record can never make the module read outside the two
 *  directories it was given. */
function isPlainRelPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || rel === "" || rel.startsWith("/")) return false;
  return rel.split("/").every((segment) => segment !== "..");
}

/** The shapes a record's `state` entry may take. */
function isKnownStateShape(state: unknown): boolean {
  if (typeof state !== "object" || state === null) return false;
  const s = state as Record<string, unknown>;
  const united = s.united === true;
  const unreadable = s.leftBecauseUnreadable === true;
  if (!united && !unreadable) return false;
  if (s.renamedTo !== undefined && typeof s.renamedTo !== "string") return false;
  return true;
}

/**
 * #758 fix round 2, part A — ONE shape guard for the takeover record. The
 * record is read from the home's state file, where any text may sit; on
 * main an unknown key harms nobody, so a record of the wrong shape must
 * stop nothing here either. A value that fails this guard is treated as
 * ABSENT by every arm that reads a record (the decision, the check after a
 * migration, the fix command, the doctor's check), and the boot then
 * decides from the files that are really there, exactly as on a first
 * start. The warn names WHAT was wrong, by shape — never a value — and
 * fires once per process.
 */
export function isWellFormedRecord(value: unknown): value is FilesBesideDatabaseRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (typeof r.dir !== "string" || r.dir === "") return false;
  if (typeof r.at !== "string" || r.at === "") return false;
  if (!Array.isArray(r.files)) return false;
  for (const entry of r.files) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    if (!isPlainRelPath((entry as Record<string, unknown>).rel)) return false;
  }
  if (r.state !== undefined && !isKnownStateShape(r.state)) return false;
  return true;
}

/** What was wrong with a malformed record, by shape — for the warn line. */
function recordShapeProblem(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not an object";
  const r = value as Record<string, unknown>;
  if (typeof r.dir !== "string" || r.dir === "") return "'dir' is missing or not a string";
  if (typeof r.at !== "string" || r.at === "") return "'at' is missing or not a string";
  if (!Array.isArray(r.files)) return "'files' is missing or not an array";
  for (const entry of r.files) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "a 'files' entry is not an object";
    const rel = (entry as Record<string, unknown>).rel;
    if (typeof rel !== "string" || rel === "") return "a 'files' entry has no 'rel'";
    if (!isPlainRelPath(rel)) return "a 'files' entry's 'rel' is not a plain relative path";
  }
  if (r.state !== undefined && !isKnownStateShape(r.state)) return "'state' is not one of the two known shapes";
  return "its shape is wrong";
}

/** Once per process: a malformed record is ignored with one line. */
let warnedMalformedRecord = false;

/** The test seam for the once-per-process warn (the refused-marker precedent). */
export function resetDaemonHomeWarnings(): void {
  warnedMalformedRecord = false;
}

/** The guard every arm reads a record through: a well-formed record passes,
 *  anything else is absent — with the one warn line. */
function guardedRecord(value: FilesBesideDatabaseRecord | undefined): FilesBesideDatabaseRecord | undefined {
  if (value === undefined) return undefined;
  if (isWellFormedRecord(value)) return value;
  if (!warnedMalformedRecord) {
    warnedMalformedRecord = true;
    console.warn(
      `[hicortex] The takeover record in the home's state file is malformed (${recordShapeProblem(value)}) — it is ignored, and this boot decides from the files that are there.`,
    );
  }
  return undefined;
}

/**
 * #758 fix rounds 3–5 — the ONE gate for every write into a tree. The
 * destination that is WRITTEN is built from what was CHECKED: the helper
 * takes the root and the RELATIVE path, starts from the root's real
 * location (so the root itself may still be reached through a link, and a
 * trailing slash, a doubled slash or a "./" in its spelling changes
 * nothing), asks lstat of every component it passes, and returns a path
 * made of exactly the components it examined. Nothing anywhere compares a
 * destination built one way with a root built another way — and the gate
 * FAILS CLOSED: a rel that is empty, absolute, or climbs with ".." (or
 * carries an empty or "." segment), and a root whose real location cannot
 * be read, are each a REFUSAL, never "no link found". "Unchecked" is not
 * representable in the answer.
 */
export type WriteDestination =
  | { ok: true; path: string }
  | { ok: false; reason: "link" | "unresolvable-root" | "bad-rel" | "write-failed"; linkPath?: string };

/**
 * #758 fix round 5 — the two roots are resolved ONCE, where the boot's
 * decision starts: path.resolve first (a trailing slash, a doubled slash, a
 * "./" or a ".." in the environment's spelling are folded away), then the
 * real location when the root exists (a root reached through a link keeps
 * working — its resolved root is simply its real location). Every arm
 * receives only these resolved roots; nothing inside an arm resolves or
 * normalises a path again. A root that does not exist keeps its resolved
 * spelling (the gates refuse it closed).
 */
export function resolveDaemonHomeRoots(io: DaemonHomeIo, home: string, dbDir: string): { home: string; dbDir: string } {
  const resolveRoot = (root: string): string => {
    const resolved = resolvePath(root);
    return io.realpath(resolved) ?? resolved;
  };
  return { home: resolveRoot(home), dbDir: resolveRoot(dbDir) };
}

/** A rel the gate will walk: plain relative, no climbing, no odd segments. */
function isWalkableRel(rel: string): boolean {
  if (rel === "" || rel.startsWith("/")) return false;
  return rel.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function writeDestination(
  io: Pick<DaemonHomeIo, "isSymlink" | "realpath">,
  root: string,
  rel: string,
  finalMayBeLink: boolean,
): WriteDestination {
  if (!isWalkableRel(rel)) return { ok: false, reason: "bad-rel" };
  const realRoot = io.realpath(root);
  if (realRoot === null) return { ok: false, reason: "unresolvable-root" };
  const parts = rel.split("/");
  const fileName = parts.pop() as string;
  let current = realRoot;
  for (const part of parts) {
    current = `${current}/${part}`;
    if (io.isSymlink(current)) return { ok: false, reason: "link", linkPath: current };
  }
  const path = `${current}/${fileName}`;
  // The FINAL component is the caller's own rule: a copy refuses a link
  // there; the fix command replaces one.
  if (!finalMayBeLink && io.isSymlink(path)) return { ok: false, reason: "link", linkPath: path };
  return { ok: true, path };
}

/**
 * The ONE notion of "the same directory" (#758 fix round 1): the two paths
 * are equal as strings, or both exist and resolve to the same REAL path —
 * a home named with a trailing slash, or a database reached through a
 * symbolic link to the home, or a path with a ".." segment, is still the
 * home's own directory, and the answer is the home's outcome with nothing
 * read or written (never a self-migration that would rename the home's own
 * state file).
 */
function sameDirectory(io: DaemonHomeIo, a: string, b: string): boolean {
  if (a === b) return true;
  const realA = io.realpath(a);
  const realB = io.realpath(b);
  return realA !== null && realB !== null && realA === realB;
}

/** The date in a dated file NAME — local time, like the operator's clock
 *  that reads it (the record's own timestamp stays ISO/UTC). */
const ymd = (now: Date): string =>
  `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;

/** The period a meter record belongs to (its calendar month — the meter is
 *  monthly, and two periodStart timestamps inside one month are one period). */
const periodOf = (value: unknown): string =>
  typeof value === "object" && value !== null && typeof (value as { periodStart?: unknown }).periodStart === "string"
    ? ((value as { periodStart: string }).periodStart.slice(0, 7))
    : "";

/** Both files' bytes, or null when either is absent. */
function bothBytes(io: DaemonHomeIo, a: string, b: string): { a: Buffer; b: Buffer } | null {
  if (!io.exists(a) || !io.exists(b)) return null;
  try {
    return { a: io.readBytes(a), b: io.readBytes(b) };
  } catch {
    return null;
  }
}

/** The differing top-level keys of two JSON objects — NAMES only, never a
 *  value. Null when either side is not JSON (the caller says so instead). */
function differingConfigKeys(a: string, b: string): string[] | null {
  let parsedA: unknown;
  let parsedB: unknown;
  try {
    parsedA = JSON.parse(a);
    parsedB = JSON.parse(b);
  } catch {
    return null;
  }
  if (typeof parsedA !== "object" || parsedA === null || typeof parsedB !== "object" || parsedB === null) return null;
  const keys = new Set([...Object.keys(parsedA), ...Object.keys(parsedB)]);
  const out: string[] = [];
  for (const key of keys) {
    if (JSON.stringify((parsedA as Record<string, unknown>)[key]) !== JSON.stringify((parsedB as Record<string, unknown>)[key])) {
      out.push(key);
    }
  }
  return out;
}

/** Every configuration and identity file that exists in a directory, config.json
 *  first then the identity files in the io's order. Symlinks are marked. */
function filesIn(dir: string, io: DaemonHomeIo): Array<{ rel: string; path: string; symlink: boolean }> {
  const out: Array<{ rel: string; path: string; symlink: boolean }> = [];
  const configPath = join(dir, "config.json");
  // A REGULAR file only: a directory named config.json is not a
  // configuration (the read would throw and stop the boot).
  if (io.exists(configPath) && io.isFile(configPath)) out.push({ rel: "config.json", path: configPath, symlink: io.isSymlink(configPath) });
  for (const rel of io.listIdentityFiles(dir)) {
    const path = join(dir, rel);
    if (io.exists(path) && io.isFile(path)) out.push({ rel, path, symlink: io.isSymlink(path) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/**
 * Decide the boot's outcome. `home` and `dbDir` are absolute paths; `record`
 * is the home's `filesBesideDatabase` (absent when no migration ran). When
 * the two paths are the same directory the answer is `home` and NOTHING is
 * read — the layout every installation we know of runs must cost nothing.
 */
export function decideDaemonHome(input: {
  home: string;
  dbDir: string;
  record?: FilesBesideDatabaseRecord;
  io: DaemonHomeIo;
}): DaemonHomeDecision {
  const record = guardedRecord(input.record);
  if (sameDirectory(input.io, input.home, input.dbDir)) return { outcome: "home" };

  const inDb = filesIn(input.dbDir, input.io);
  const inHome = new Map(filesIn(input.home, input.io).map((f) => [f.rel, f]));

  if (!record) {
    // No migration has run (or the record is not readable as one): differing
    // bytes are the conflict, all or nothing.
    const conflicts: ConflictFile[] = [];
    for (const file of inDb) {
      if (file.symlink) continue;
      const twin = inHome.get(file.rel);
      if (!twin || twin.symlink) continue;
      const bytes = bothBytes(input.io, file.path, twin.path);
      if (!bytes || bytes.a.equals(bytes.b)) continue;
      const conflict: ConflictFile = { rel: file.rel, dbPath: file.path, homePath: twin.path };
      if (file.rel === "config.json") {
        let keys: string[] | null = null;
        try {
          keys = differingConfigKeys(bytes.a.toString("utf-8"), bytes.b.toString("utf-8"));
        } catch {
          keys = null;
        }
        if (keys === null) conflict.configUnparseable = true;
        else conflict.differingConfigKeys = keys;
      }
      conflicts.push(conflict);
    }
    if (conflicts.length > 0) return { outcome: "conflict", files: conflicts };

    const toTakeOver = inDb.map((f) => {
      const twin = inHome.get(f.rel);
      const bytes = twin && !twin.symlink && !f.symlink ? bothBytes(input.io, f.path, twin.path) : null;
      return {
        rel: f.rel,
        dbPath: f.path,
        homePath: join(input.home, f.rel),
        ...(bytes && bytes.a.equals(bytes.b) ? { identical: true } : {}),
        ...(f.symlink ? { symlink: true } : {}),
      };
    });
    const hasStateFile = input.io.exists(join(input.dbDir, "state.json"));
    if (toTakeOver.length > 0 || hasStateFile) {
      return { outcome: "migrate", files: toTakeOver, hasStateFile };
    }
  }

  // A record present, or nothing to take over: the home is the home for good.
  return { outcome: "home" };
}

// ---------------------------------------------------------------------------
// The migration
// ---------------------------------------------------------------------------

/** The state union of D's parseable keys into the home's state, per the
 *  design's rules — a key only in D is copied; a key in both keeps the
 *  home's; the monthly meter is the one exception (the larger total at the
 *  same period, else the newer period, each with its llmTokensLastRun). */
function uniteStates(
  homeState: Record<string, unknown>,
  dbState: Record<string, unknown>,
  steps: MigrationStep[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...homeState };
  const keptHome: string[] = [];
  let takenLastRun = false;
  // The meter's companion: when the home has NEITHER the meter nor its
  // llmTokensLastRun, the leftover's last-run rides with the meter it
  // belongs to (the rule that it never travels alone binds the case where
  // the home HAS a meter — the companion of a different meter).
  const homeHasMeter = "llmTokensThisPeriod" in homeState;
  for (const [key, value] of Object.entries(dbState)) {
    if (key === "llmTokensLastRun" && (homeHasMeter || takenLastRun)) continue; // rides with its own meter only
    if (!(key in next)) {
      next[key] = value;
      steps.push({ kind: "state-key-copied", key });
      continue;
    }
    if (key === "llmTokensThisPeriod") {
      const homeMeter = next[key] as { total?: unknown; periodStart?: unknown } | undefined;
      const dbPeriod = periodOf(value);
      const homePeriod = periodOf(homeMeter);
      let takeDb: boolean;
      if (dbPeriod === homePeriod) {
        takeDb = Number((value as { total?: unknown }).total ?? 0) > Number(homeMeter?.total ?? 0);
        steps.push({
          kind: "state-meter",
          detail: `The monthly meter: both files carry the period ${dbPeriod} — the record with the larger total is kept, with its llmTokensLastRun`,
        });
      } else {
        takeDb = dbPeriod > homePeriod;
        steps.push({
          kind: "state-meter",
          detail: `The monthly meter: the periods differ (${dbPeriod} beside the database, ${homePeriod} in the home) — the newer period is kept, with its llmTokensLastRun`,
        });
      }
      if (takeDb) {
        next[key] = value;
        next.llmTokensLastRun = dbState.llmTokensLastRun;
        takenLastRun = true;
      }
      // Either way the winning file also supplied its llmTokensLastRun; the
      // losing file's last-run never rides along.
      continue;
    }
    keptHome.push(key);
  }
  if (keptHome.length > 0) steps.push({ kind: "state-keys-kept-home", keys: keptHome });
  return next;
}

/**
 * Run the migration (outcome 3): copies, the ONE state write that unities
 * the leftover's keys and lays the record, then the rename — in that order.
 * A failed copy stops the sequence at that file (the next boot continues
 * without doing anything twice); a failed state write leaves the leftover in
 * place (its keys are not lost, and with no record the next boot retries);
 * a failed rename leaves the leftover while the record still stops any later
 * union. The originals of config.json and the identity files stay beside the
 * database — they are what an older version reads after a rollback.
 */
export function migrateDaemonHome(input: {
  home: string;
  dbDir: string;
  decision: Extract<DaemonHomeDecision, { outcome: "migrate" }>;
  io: DaemonHomeIo;
}): MigrationReport {
  const steps: MigrationStep[] = [];
  const taken: Array<{ rel: string; digest: string; copied: boolean }> = [];
  let completed = true;

  for (const file of input.decision.files) {
    if (file.symlink) {
      steps.push({ kind: "symlink", rel: file.rel, dbPath: file.dbPath });
      continue;
    }
    // The last-line guard (#758 fix round 1, part A2): a path spelling the
    // directory comparison cannot see — a hard link, a bind mount, a
    // case-insensitive file system — must never make the migration copy a
    // file over itself. The same device and inode means ONE file: nothing
    // to copy, logged once, recorded so later boots stay silent.
    if (input.io.sameFile(file.dbPath, file.homePath) === true) {
      steps.push({ kind: "same-file", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath });
      try {
        taken.push({ rel: file.rel, digest: digestOf(input.io.readBytes(file.dbPath)), copied: false });
      } catch {
        /* unreadable: nothing recorded — a later boot says so */
      }
      continue;
    }
    let digest = "";
    try {
      // The digest INSIDE its own try: a file that cannot be read here (a
      // permission lost between the decision and the migration) is a failed
      // step with one line — never a throw out of the daemon's start.
      digest = digestOf(input.io.readBytes(file.dbPath));
    } catch (error) {
      steps.push({ kind: "read-failed", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath, error });
      completed = false;
      return { kind: "migrated", steps, completed };
    }
    if (file.identical) {
      steps.push({ kind: "identical", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath });
      taken.push({ rel: file.rel, digest, copied: false });
      continue;
    }
    // The HOME's side of the copy is guarded too (#758 fix round 2, part B):
    // the platform's copy FOLLOWS a link at the destination, so a home-side link
    // would have the copy land on the link's target — a file outside both
    // directories. lstat semantics: a dangling link counts (nothing exists
    // at the path, and the copy would create the file at the target). Copy
    // NOTHING, name the link and the file not copied, record nothing — so
    // the check after a migration keeps reporting that file on later boots.
    const dest = input.io.copyInto(input.home, file.rel, file.dbPath);
    if (!dest.ok) {
      if (dest.reason === "link") {
        steps.push({ kind: "home-link", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath, linkPath: dest.linkPath ?? dest.reason });
      } else {
        // A write that failed or a destination that cannot be checked stops
        // the sequence AT THAT FILE (the next boot continues); a link only
        // refuses this one file and the sequence goes on.
        steps.push({ kind: "copy-failed", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath, error: new Error(`the destination cannot be written (${dest.reason})`) });
        completed = false;
        return { kind: "migrated", steps, completed };
      }
      completed = false;
      continue;
    }
    steps.push({ kind: "copied", rel: file.rel, dbPath: file.dbPath, homePath: file.homePath });
    taken.push({ rel: file.rel, digest, copied: true });
  }

  const statePath = join(input.dbDir, "state.json");
  // The same last-line guard for the state file: if the leftover and the
  // home's state.json are ONE file, the migration does nothing about the
  // state at all — no union, no record entry, no rename (renaming would
  // move the home's own live state file aside and leave an empty one).
  const stateIsSameFile = input.decision.hasStateFile && input.io.sameFile(statePath, join(input.home, "state.json")) === true;
  if (stateIsSameFile) steps.push({ kind: "state-same-file", dbPath: statePath });
  // Parse the leftover ONCE, outside the write: the decision below and the
  // updater inside it must agree on what the file is.
  let dbState: Record<string, unknown> | null = null;
  if (input.decision.hasStateFile && !stateIsSameFile) {
    try {
      const value = JSON.parse(input.io.readBytes(statePath).toString("utf-8")) as unknown;
      dbState = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
    } catch {
      dbState = null;
    }
  }
  const unreadable = input.decision.hasStateFile && !stateIsSameFile && dbState === null;
  if (unreadable) steps.push({ kind: "state-unreadable", dbPath: statePath });

  // The ONE state write: the union (when the leftover parses) AND the record,
  // together — an interruption after a union can never leave it unrecorded.
  // The union's LINES are computed inside the write's updater (it owns the
  // read-modify-write) but join the report ONLY when the save landed — a
  // failed write united nothing, and the report must not claim it did.
  const pendingSteps: MigrationStep[] = [];
  const write = input.io.writeState((current) => {
    const base = current as Record<string, unknown>;
    const next = dbState ? uniteStates(base, dbState, pendingSteps) : { ...base };
    const rec: FilesBesideDatabaseRecord = {
      dir: input.dbDir,
      at: input.io.now().toISOString(),
      // No state file beside the database, or the same file as the home's →
      // no state entry at all (nothing was done about the state).
      ...(input.decision.hasStateFile && !stateIsSameFile
        ? { state: dbState ? ({ united: true } as const) : ({ leftBecauseUnreadable: true } as const) }
        : {}),
      files: taken,
    };
    next.filesBesideDatabase = rec;
    return next as HicortexState;
  });

  if (!write.saved) {
    steps.push({ kind: "state-save-failed", error: write.error });
    pendingSteps.length = 0;
    // No record landed and nothing was united — the leftover stays so its
    // keys are not lost; the next boot runs the sequence again.
    return { kind: "migrated", steps, completed: false };
  }
  steps.push(...pendingSteps);
  steps.push({ kind: "state-saved" });

  // The leftover's rename — AFTER the union and its record are durable. The
  // name is added to the record by one follow-up write only when it landed
  // (the record's PRESENCE, not the name, is what stops a later union).
  if (dbState) {
    const stamp = ymd(input.io.now());
    let name = `state.json.merged-${stamp}`;
    for (let n = 2; input.io.exists(join(input.dbDir, name)); n++) name = `state.json.merged-${stamp}-${n}`;
    const dest = input.io.renameInto(input.dbDir, name, statePath);
    if (!dest.ok) {
      const why = dest.reason === "link" ? `${dest.linkPath} is a symbolic link` : dest.reason === "write-failed" ? "the write failed (a full disk, a lost permission)" : `the destination could not be checked (${dest.reason === "bad-rel" ? "the path is not a plain relative one" : "the root's real location could not be read"})`;
      steps.push({ kind: "state-rename-failed", dbPath: statePath, to: name, error: why });
      // The leftover stays; the record already written stops any later union.
    } else {
      steps.push({ kind: "state-renamed", dbPath: statePath, to: name });
      const renamedTo = name;
      input.io.writeState((current) => {
        const rec = (current as { filesBesideDatabase?: FilesBesideDatabaseRecord }).filesBesideDatabase;
        if (rec?.state && "united" in rec.state) rec.state.renamedTo = renamedTo;
        return current;
      });
    }
  }

  return { kind: "migrated", steps, completed };
}

// ---------------------------------------------------------------------------
// The check after a migration
// ---------------------------------------------------------------------------

/**
 * What later boots do about the files that stayed beside the database: a
 * recorded file whose digest is unchanged is a silent leftover; an unknown
 * file the home lacks is copied once and recorded; a changed or doubled file
 * is warned about, never adopted; a leftover state file is reported, never
 * united a second time. Never a flip back — that would serve the identity
 * from before the migration and run on an empty state file.
 */
export function checkFilesBesideDatabase(
  input: {
    home: string;
    dbDir: string;
    record: FilesBesideDatabaseRecord;
    io: DaemonHomeIo;
    /** Default true (the daemon's boot copies and records). The doctor passes
     *  false: it repairs nothing, so an unknown file is REPORTED as one,
     *  never copied — the daemon's next boot does the copying. */
    act?: boolean;
  },
): AfterMigrationReport {
  const record = guardedRecord(input.record);
  if (!record) return { kind: "after-migration", findings: [] };
  const findings: AfterMigrationFinding[] = [];
  const known = new Map(record.files.map((f) => [f.rel, f]));
  const inDb = filesIn(input.dbDir, input.io);
  const added: Array<{ rel: string; digest: string }> = [];

  for (const file of inDb) {
    if (file.symlink) {
      findings.push({ rel: file.rel, dbPath: file.path, what: "symlink" });
      continue;
    }
    const recorded = known.get(file.rel);
    const homePath = join(input.home, file.rel);
    const homeHas = input.io.exists(homePath);
    if (recorded) {
      let digest = "";
      try {
        digest = digestOf(input.io.readBytes(file.path));
      } catch {
        continue;
      }
      if (digest !== recorded.digest) {
        findings.push({ rel: file.rel, dbPath: file.path, homePath, what: "changed-leftover" });
      }
      continue;
    }
    if (!homeHas) {
      if (input.act === false) {
        findings.push({ rel: file.rel, dbPath: file.path, homePath, what: "unknown" });
        continue;
      }
      // The same gate as the migration's copy: the destination is its answer.
      const dest = input.io.copyInto(input.home, file.rel, file.path);
      if (!dest.ok) {
        findings.push({ rel: file.rel, dbPath: file.path, homePath, linkPath: dest.linkPath ?? dest.reason, what: dest.reason === "link" ? "home-link" : "copy-failed" });
        continue;
      }
      findings.push({ rel: file.rel, dbPath: file.path, homePath, what: "copied-once" });
      added.push({ rel: file.rel, digest: digestOf(input.io.readBytes(file.path)) });
      continue;
    }
    const bytes = bothBytes(input.io, file.path, homePath);
    if (bytes && !bytes.a.equals(bytes.b)) {
      findings.push({ rel: file.rel, dbPath: file.path, homePath, what: "both-places-differ" });
    }
  }

  if (input.io.exists(join(input.dbDir, "state.json"))) {
    findings.push({ rel: "state.json", dbPath: join(input.dbDir, "state.json"), what: "leftover-state" });
  }

  if (added.length > 0) {
    input.io.writeState((current) => {
      const rec = guardedRecord((current as { filesBesideDatabase?: FilesBesideDatabaseRecord }).filesBesideDatabase);
      if (rec) {
        rec.files = [...rec.files.filter((f) => !added.some((a) => a.rel === f.rel)), ...added.map((a) => ({ rel: a.rel, digest: a.digest, copied: true }))];
      }
      return current;
    });
  }

  return { kind: "after-migration", findings };
}

// ---------------------------------------------------------------------------
// The fix
// ---------------------------------------------------------------------------

/**
 * `hicortex doctor --keep-files beside-database|home`: for every
 * configuration and identity file that exists in both places with different
 * bytes, the chosen side's bytes replace the other's — the overwritten file
 * kept first as `<name>.bak-<date>` beside itself (a second one the same day
 * gets -2), each replacement one atomic write (temp + rename), the record's
 * digests updated where a record exists. Nothing is deleted and nothing is
 * asked. With the database's directory equal to the home it does nothing and
 * says so.
 */
export function keepFiles(input: {
  home: string;
  dbDir: string;
  choice: "beside-database" | "home";
  record?: FilesBesideDatabaseRecord;
  io: DaemonHomeIo;
}): FixReport {
  if (sameDirectory(input.io, input.home, input.dbDir)) return { kind: "fix", choice: input.choice, replaced: [], refused: [], noop: true };

  const stamp = ymd(input.io.now());
  const replaced: FixReport["replaced"] = [];
  const inDb = filesIn(input.dbDir, input.io);

  const refused: FixReport["refused"] = [];
  for (const file of inDb) {
    if (file.symlink) continue;
    const other = join(input.home, file.rel);
    const bytes = bothBytes(input.io, file.path, other);
    if (!bytes || bytes.a.equals(bytes.b)) continue;
    const winner = input.choice === "beside-database" ? file.path : other;
    const loser = input.choice === "beside-database" ? other : file.path;
    // The RECEIVING side's path runs through the gate before anything is
    // written: no temporary file, no backup, no replacement may land on a
    // path below a link (the final component MAY be a link — the command
    // replaces one, by the user's explicit choice).
    const receivingRoot = input.choice === "beside-database" ? input.home : input.dbDir;
    const receiving = input.choice === "beside-database" ? "home" : "beside-database";
    // Every write of the replacement goes through the gated methods, in the
    // receiving tree, by relative name, in the order backup → temporary →
    // replacement. A refusal at the FIRST leaves nothing beside the file; at
    // the SECOND the backup already sits beside it; at the THIRD the backup
    // and the .temporary both do. Nothing is deleted and the file itself is
    // untouched — a stray backup or temporary is a dated name the next run's
    // collision loop skips past.
    let backupRel = `${file.rel}.bak-${stamp}`;
    for (let n = 2; input.io.exists(join(receivingRoot, backupRel)); n++) backupRel = `${file.rel}.bak-${stamp}-${n}`;
    const backup = input.io.copyInto(receivingRoot, backupRel, loser);
    if (!backup.ok) {
      refused.push({ rel: file.rel, reason: backup.reason, ...(backup.linkPath !== undefined ? { linkPath: backup.linkPath } : {}), step: "backup", receiving });
      continue;
    }
    const tmp = input.io.copyInto(receivingRoot, `${file.rel}.tmp`, winner);
    if (!tmp.ok) {
      refused.push({ rel: file.rel, reason: tmp.reason, ...(tmp.linkPath !== undefined ? { linkPath: tmp.linkPath } : {}), step: "temporary", receiving });
      continue;
    }
    const final = input.io.renameInto(receivingRoot, file.rel, tmp.path);
    if (!final.ok) {
      refused.push({ rel: file.rel, reason: final.reason, ...(final.linkPath !== undefined ? { linkPath: final.linkPath } : {}), step: "replacement", receiving });
      continue;
    }
    replaced.push({ rel: file.rel, fromPath: winner, toPath: loser, backupPath: join(receivingRoot, backupRel) });
  }

  {
    const record = guardedRecord(input.record);
    if (!record) return { kind: "fix", choice: input.choice, replaced, refused, noop: false };
    input.io.writeState((current) => {
      const rec = (current as { filesBesideDatabase?: FilesBesideDatabaseRecord }).filesBesideDatabase ?? record;
      for (const entry of rec.files) {
        const path = join(input.dbDir, entry.rel);
        if (!input.io.exists(path)) continue;
        try {
          entry.digest = digestOf(input.io.readBytes(path));
        } catch {
          /* unreadable: the digest stays; the after-check will say so */
        }
      }
      (current as { filesBesideDatabase?: FilesBesideDatabaseRecord }).filesBesideDatabase = rec;
      return current;
    });
  }

  return { kind: "fix", choice: input.choice, replaced, refused, noop: false };
}

// ---------------------------------------------------------------------------
// The lines
// ---------------------------------------------------------------------------

const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The one-command fix, as the module's lines name it. */
const FIX_COMMAND = "hicortex doctor --keep-files beside-database   (or: --keep-files home)";

/**
 * Turn a report into its log lines — the module's one rendering, so the
 * daemon's boot, the doctor and the fix command all say the same things.
 * Conflict lines name every file with both paths, config.json's differing
 * key NAMES (never a value), and the fix command.
 */
export function daemonHomeReportLines(report: DaemonHomeReport): string[] {
  const FIX = FIX_COMMAND;
  if (report.kind === "conflict") {
    const lines = [
      `[hicortex] Files exist in BOTH the configuration home and beside the database with different contents — this run uses today's layout (everything beside the database), nothing was copied or united.`,
    ];
    for (const file of report.files) {
      const keys = file.configUnparseable
        ? "config.json differs, and at least one of the two files is not JSON"
        : file.differingConfigKeys && file.differingConfigKeys.length > 0
          ? `config.json differs in these keys: ${file.differingConfigKeys.join(", ")}`
          : undefined;
      lines.push(`[hicortex]   ${file.rel}: ${file.dbPath} ≠ ${file.homePath}${keys ? ` — ${keys}` : ""}`);
    }
    lines.push(`[hicortex] Resolve it with one command, then restart: ${FIX}`);
    return lines;
  }
  if (report.kind === "migrated") {
    const lines: string[] = [];
    for (const step of report.steps) {
      switch (step.kind) {
        case "copied":
          lines.push(`[hicortex] Taken over from beside the database: ${step.rel} — copied ${step.dbPath} → ${step.homePath} (the original stays for a rollback)`);
          break;
        case "identical":
          lines.push(`[hicortex] Already identical in both places: ${step.rel} — the home's ${step.homePath} is used`);
          break;
        case "symlink":
          lines.push(`[hicortex] A symbolic link is not copied: ${step.dbPath}`);
          break;
        case "copy-failed":
          lines.push(`[hicortex] ${step.rel} could not be copied (${step.dbPath} → ${step.homePath}): ${errText(step.error)} — stopped there; the next start continues`);
          break;
        case "read-failed":
          lines.push(`[hicortex] ${step.rel} could not be read (${step.dbPath}): ${errText(step.error)} — stopped there; the next start continues`);
          break;
        case "same-file":
          lines.push(`[hicortex] ${step.rel} beside the database and the home's copy are ONE file (${step.dbPath}) — nothing copied`);
          break;
        case "home-link":
          lines.push(`[hicortex] ${step.linkPath} is a symbolic link, so nothing is written below it — ${step.rel} (${step.dbPath}) was NOT copied to ${step.homePath}, and the link is left alone. Resolve it with: ${FIX_COMMAND}`);
          break;
        case "state-same-file":
          lines.push(`[hicortex] The state file beside the database and the home's are ONE file (${step.dbPath}) — nothing united, nothing renamed`);
          break;
        case "state-key-copied":
          lines.push(`[hicortex] State key taken over from beside the database: ${step.key}`);
          break;
        case "state-keys-kept-home":
          lines.push(`[hicortex] State keys present in both, kept the home's value: ${step.keys.join(", ")}`);
          break;
        case "state-meter":
          lines.push(`[hicortex] ${step.detail}`);
          break;
        case "state-unreadable":
          lines.push(`[hicortex] The state file beside the database could not be read — left alone: ${step.dbPath}`);
          break;
        case "state-saved":
          lines.push(`[hicortex] The home's state file now holds the united state and the takeover record`);
          break;
        case "state-save-failed":
          lines.push(`[hicortex] The united state could not be saved to the home: ${errText(step.error)} — nothing was renamed; the next start retries`);
          break;
        case "state-renamed":
          lines.push(`[hicortex] The state file beside the database was renamed: ${step.dbPath} → ${step.to}`);
          break;
        case "state-rename-failed":
          lines.push(`[hicortex] The state file beside the database could not be renamed (${step.dbPath} → ${step.to}): ${errText(step.error)} — it stays, and is never united again`);
          break;
      }
    }
    return lines;
  }
  if (report.kind === "after-migration") {
    const lines: string[] = [];
    for (const finding of report.findings) {
      switch (finding.what) {
        case "changed-leftover":
          lines.push(`[hicortex] A file taken over from beside the database has CHANGED since: ${finding.rel} (${finding.dbPath}) — the home's copy is in use; resolve it with: ${FIX}`);
          break;
        case "both-places-differ":
          lines.push(`[hicortex] A file exists in both places with different contents: ${finding.rel} (${finding.dbPath} ≠ ${finding.homePath}) — the home's is in use; resolve it with: ${FIX}`);
          break;
        case "leftover-state":
          lines.push(`[hicortex] A state file remains beside the database (${finding.dbPath}) — it was already united and is never united again; resolve it with: ${FIX}`);
          break;
        case "symlink":
          lines.push(`[hicortex] A symbolic link beside the database is not copied: ${finding.dbPath}`);
          break;
        case "copied-once":
          lines.push(`[hicortex] Taken over from beside the database: ${finding.rel} — copied ${finding.dbPath} → ${finding.homePath}`);
          break;
        case "copy-failed":
          lines.push(`[hicortex] Could not copy ${finding.rel} (${finding.dbPath} → ${finding.homePath}) — retried at the next start`);
          break;
        case "unknown":
          lines.push(`[hicortex] A file beside the database the home does not have: ${finding.rel} (${finding.dbPath}) — the daemon copies it at its next start`);
          break;
        case "home-link":
          lines.push(`[hicortex] ${finding.linkPath ?? finding.homePath} is a symbolic link, so nothing is written below it — ${finding.rel} (${finding.dbPath}) is not copied to ${finding.homePath}, and the link is left alone. Resolve it with: ${FIX_COMMAND}`);
          break;
      }
    }
    return lines;
  }
  // The fix command's report.
  if (report.noop) {
    return [`[hicortex] The database's directory is the configuration home — nothing to keep, nothing to do.`];
  }
  const lines: string[] = [];
  for (const r of report.refused ?? []) {
    // What is true about what is left, per the step that was refused.
    const left = r.step === "backup" ? "nothing was left beside the file" : r.step === "temporary" ? "the backup already made was left beside the file" : "the backup and the temporary copy already made were left beside the file";
    const why =
      r.reason === "link"
        ? `the ${r.step} step was refused: the ${r.receiving === "home" ? "home's" : "database's"} side of its path runs through the symbolic link ${r.linkPath}, and nothing is written below a link — resolve the link, then re-run`
        : r.reason === "write-failed"
          ? `the write at the ${r.step} step failed (a full disk, a lost permission) — clear it, then re-run`
          : `the destination at the ${r.step} step could not be checked (${r.reason === "bad-rel" ? "the path is not a plain relative one" : "the root's real location could not be read"})`;
    lines.push(`[hicortex] NOT replaced: ${r.rel} — ${why}; ${left}.`);
  }
  if (report.replaced.length === 0 && lines.length > 0) return lines;
  if (report.replaced.length === 0) {
    return [`[hicortex] No configuration or identity file differs between the two places — nothing to do.`];
  }
  lines.push(
    ...report.replaced.map(
      (r) => `[hicortex] Kept ${report.choice === "beside-database" ? "the file beside the database" : "the home's file"}: ${r.rel} — ${r.fromPath} → ${r.toPath} (the overwritten file was kept as ${r.backupPath})`,
    ),
  );
  lines.push(`[hicortex] The daemon takes the new layout at its next start.`);
  return lines;
}

// ---------------------------------------------------------------------------
// The real adapter
// ---------------------------------------------------------------------------

/** List the identity files under `<dir>/identity/` exactly as the store
 *  reads them: `.md` files whose stem passes the section-name rule, at the
 *  top level and one level under `agents/<id>/` (the store reads a directory
 *  of section files in both places, with the same filter). Symbolic links
 *  are included in the listing — the caller names them and copies nothing. */
function realListIdentityFiles(dir: string): string[] {
  const out: string[] = [];
  const sectionFilesOf = (d: string, prefix: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return; // no such dir: nothing the store reads there
    }
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const stem = entry.slice(0, -".md".length);
      if (!isValidSectionName(stem)) continue;
      // REGULAR files only — a directory named like a section file is never
      // a file to take over (the store's own lstat/isFile rule).
      let st;
      try {
        st = lstatSync(join(d, entry));
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      out.push(`identity/${prefix}${entry}`);
    }
  };
  const identityDir = join(dir, "identity");
  sectionFilesOf(identityDir, "");
  const agentsDir = join(identityDir, "agents");
  let agents: string[];
  try {
    agents = readdirSync(agentsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    agents = [];
  }
  for (const agent of agents) sectionFilesOf(join(agentsDir, agent), `agents/${agent}/`);
  return out;
}

/**
 * The real {@link DaemonHomeIo}: fs-based, built at boot (never at import),
 * with the state write going through the state writer's ONE checked
 * read-modify-write against the configuration home.
 */
export function createDaemonHomeIo(home: string): DaemonHomeIo {
  // The gate needs only these two members; the adapter hands itself to it.
  const self: Pick<DaemonHomeIo, "isSymlink" | "realpath"> = {
    isSymlink: (path) => {
      try {
        return lstatSync(path).isSymbolicLink();
      } catch {
        return false;
      }
    },
    realpath: (path) => {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    },
  };
  return {
    isSymlink: self.isSymlink,
    realpath: self.realpath,
    exists: (path) => existsSync(path),
    readBytes: (path) => readFileSync(path),
    copyInto: (root, rel, from) => {
      const dest = writeDestination(self, root, rel, false);
      if (!dest.ok) return dest;
      try {
        mkdirSync(dirname(dest.path), { recursive: true });
        copyFileSync(from, dest.path);
        return dest;
      } catch {
        return { ok: false, reason: "write-failed" };
      }
    },
    renameInto: (root, rel, from) => {
      const dest = writeDestination(self, root, rel, true);
      if (!dest.ok) return dest;
      try {
        renameSync(from, dest.path);
        return dest;
      } catch {
        return { ok: false, reason: "write-failed" };
      }
    },
    isFile: (path) => {
      try {
        return lstatSync(path).isFile();
      } catch {
        return false;
      }
    },
    sameFile: (a, b) => {
      try {
        const sa = statSync(a);
        const sb = statSync(b);
        return sa.dev === sb.dev && sa.ino === sb.ino;
      } catch {
        return null;
      }
    },
    listIdentityFiles: (dir) => realListIdentityFiles(dir),
    writeState: (updater) => {
      const result = updateStateChecked(updater, home);
      return { saved: result.saved, ...(result.error !== undefined ? { error: result.error } : {}) };
    },
    now: () => new Date(),
  };
}
