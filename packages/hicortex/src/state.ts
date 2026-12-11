/**
 * Centralized state management — single ~/.hicortex/state.json file.
 *
 * Replaces 4 separate state files used by previous versions:
 *   - nightly-last-run.txt   → state.lastNightly
 *   - last-consolidated.txt  → state.lastConsolidated
 *   - tier.json              → state.tier
 *   - license-validated.txt  → state.tier.validatedAt (subsumed)
 *
 * Why one file:
 *   - Atomic writes (write to temp + rename)
 *   - Easier debugging (one file to inspect)
 *   - No filesystem chatter from multiple separate writes
 *   - Single migration path going forward
 *
 * #749: several processes write this file (the daemon, the nightly, commands
 * run by hand), so the ONE write primitive takes a lock around the
 * read-modify-write and a temporary name of its own per write — see
 * `withStateLock` and `saveStateChecked`.
 *
 * Note: ~/.hicortex/config.json is intentionally NOT merged here. Config is
 * user-edited and tracked separately from machine state.
 */

import { hicortexHome } from "./paths.js";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  renameSync,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import type { LicenseInfo, ModuleIndex, ResolutionBandStat } from "./types.js";
import { acquireStateLockSync, StateLockError } from "./state-lock.js";

const HICORTEX_HOME = hicortexHome();
const STATE_FILE = "state.json";

// ---------------------------------------------------------------------------
// The writer's lock and its two numbers (#749)
// ---------------------------------------------------------------------------

/** The state writer's lock: one per state directory, leaf-level — nothing
 *  takes another lock while holding it (the capture and check-in locks are
 *  different files and never nest inside it). */
const STATE_LOCK_FILE = "state.lock";

/**
 * The stale-by-age limit: 60 seconds. A DEAD holder is recognised by its
 * process id at once — the age limit only matters when an id was recycled
 * (the file names a live process that never wrote it) or when a holder is
 * paused for longer than anyone would wait. A read-modify-write holds the
 * lock for milliseconds, so 60 s is far above the longest real hold, and
 * still clears a wedged lock long before the next nightly needs the file.
 */
const STATE_LOCK_TTL_MS = 60_000;

/**
 * The synchronous wait bound: 500 ms in TOTAL. The daemon writes state on
 * its request paths (the token meter after each synchronous distill), and a
 * synchronous wait blocks its event loop — every request would wait with
 * it. A read-modify-write takes milliseconds, so 500 ms is about a hundred
 * times the longest real hold; past it the write proceeds WITHOUT the lock
 * (see `withStateLock`) rather than blocking the daemon any longer.
 */
const STATE_LOCK_WAIT_MS = 500;

/**
 * The write-section depths, keyed by the RESOLVED state directory — one
 * directory reached by two spellings (a relative and an absolute one) is
 * one write section for its own process (#749 fix round 1). One depth per
 * outermost write, whether it holds the lock or proceeded without it: a
 * nested save inside an updater neither waits again nor repeats the line —
 * the bound and the line belong to the WRITE, not to each save call.
 */
const stateWriteDepths = new Map<string, number>();

/**
 * The sweep age for a crashed writer's temporary file: one hour. A real
 * write holds the lock for milliseconds and its temporary lives for
 * microseconds between the write and the rename; one older than an hour
 * belongs to a writer that died in that gap, and nothing else ever removes
 * it (one small file per crash, for ever). A writer paused for an hour is
 * stale anyway — its rename will fail into the existing warn. Swept only
 * UNDER the lock, so two sweepers never race and the unlocked path (a busy
 * lock's fallback) removes nothing it cannot vouch for.
 */
const STATE_TMP_SWEEP_AGE_MS = 60 * 60 * 1000;

/**
 * The temporaries THIS module creates: `state.json.tmp-<pid>-<hex>`. The
 * old shared name `state.json.tmp` deliberately does NOT match — a leftover
 * of the pre-#749 primitive is never ours to remove.
 */
const STATE_TMP_PATTERN = /^state\.json\.tmp-\d+-[0-9a-f]+$/;

/**
 * Best-effort sweep of crashed writers' temporaries — called only while
 * HOLDING the state lock. A failure to list, stat or unlink is silent: the
 * sweep is housekeeping, never a reason to fail a write.
 */
function sweepStaleTemporaries(stateDir: string): void {
  try {
    const cutoff = Date.now() - STATE_TMP_SWEEP_AGE_MS;
    for (const name of readdirSync(stateDir)) {
      if (!STATE_TMP_PATTERN.test(name)) continue;
      try {
        if (statSync(join(stateDir, name)).mtimeMs < cutoff) unlinkSync(join(stateDir, name));
      } catch {
        /* raced or unreadable — best effort */
      }
    }
  } catch {
    /* unreadable directory — best effort */
  }
}

/**
 * Run `fn` under the state writer's lock (#749). When the lock cannot be
 * had within the bounded wait, the write proceeds WITHOUT it and ONE line
 * says so — today's behaviour, stated rather than assumed: skipping the
 * write would lose this process's update silently, and the file is written
 * whole either way (a temporary name owned by the write + rename, below).
 * Re-entrant within the process: an updater that itself writes state never
 * waits on its own hold — and never waits again inside a write that
 * already gave up on the lock.
 */
function withStateLock<T>(stateDir: string, fn: () => T): T {
  const key = resolve(stateDir);
  const depth = stateWriteDepths.get(key) ?? 0;
  if (depth > 0) {
    // Nested save inside an updater: the outermost write owns the wait (or
    // the bypass) and the line — never one per save call.
    stateWriteDepths.set(key, depth + 1);
    try {
      return fn();
    } finally {
      const d = (stateWriteDepths.get(key) ?? 1) - 1;
      if (d <= 0) stateWriteDepths.delete(key);
      else stateWriteDepths.set(key, d);
    }
  }
  let release: (() => void) | null;
  let lockFault: StateLockError | null = null;
  try {
    release = acquireStateLockSync(stateDir, {
      file: STATE_LOCK_FILE,
      ttlMs: STATE_LOCK_TTL_MS,
      waitMs: STATE_LOCK_WAIT_MS,
    });
  } catch (err) {
    // #822: the lock file cannot be created (full or read-only disk, ...).
    // The caller does NOT hold the lock; this write proceeds unguarded as it
    // does for a busy lock (skipping it would lose the update silently, and
    // the file write itself fails loudly if the disk really is unwritable),
    // but the line names the real cause instead of claiming "busy".
    if (!(err instanceof StateLockError)) throw err;
    lockFault = err;
    release = null;
  }
  if (!release) {
    if (lockFault) {
      // #822: a distinct diagnostic on the ERROR channel — the warn channel's
      // line-per-failure contracts belong to the write's own callers (the
      // checked variant prints nothing, the creation record has its own
      // line), and a lock file that cannot be created usually means the
      // write cannot land either. Named for what it is: not "busy".
      console.error(`[hicortex] state.lock unavailable — ${lockFault.message} — writing state.json without the lock`);
    } else {
      console.warn(
        `[hicortex] state.lock busy for over ${STATE_LOCK_WAIT_MS} ms — writing state.json without the lock`,
      );
    }
    // Mark the bypass so the saves inside this write do not each wait out
    // the bound again — one wait and one line per write, not per save.
    stateWriteDepths.set(key, 1);
    try {
      return fn();
    } finally {
      stateWriteDepths.delete(key);
    }
  }
  stateWriteDepths.set(key, 1);
  try {
    sweepStaleTemporaries(stateDir); // under the hold — see its comment
    return fn();
  } finally {
    stateWriteDepths.delete(key);
    release();
  }
}

/** Persisted tier information — reflects the last successful validation. */
export interface PersistedTier {
  /** Tier name from the validation API response. */
  tier: LicenseInfo["tier"];
  /** ISO timestamp of when this tier was validated against the API. */
  validatedAt: string;
  /** Cached features object — used by features.ts and offline fallback. */
  features: LicenseInfo["features"];
}

export interface HicortexState {
  /** ISO timestamp of the last nightly transcript scan watermark. */
  lastNightly?: string;
  /** ISO timestamp of the last consolidation pipeline run. */
  lastConsolidated?: string;
  /** Last-known license tier (replaces tier.json + license-validated.txt). */
  tier?: PersistedTier;
  /** Anonymous telemetry UUID — generated once, never linked to personal info. */
  telemetryId?: string;
  /** Cached MODULE_INDEX from domain curation (generated during consolidation). */
  moduleIndex?: ModuleIndex;
  /**
   * Resume cursor for `hicortex relink` — highest memories.rowid whose batch
   * has been fully committed. Absent/0 = never run (or reset). Cleared is not
   * required on completion; a finished run simply leaves the cursor at the
   * max rowid processed.
   */
  relinkCursor?: number;
  /**
   * Resume cursor for `hicortex classify-domains` — highest memories.rowid
   * whose batch has been fully committed. Absent/0 = never run (or reset).
   * Same discipline as relinkCursor.
   */
  domainCursor?: number;
  /**
   * #206-B: the retired supersession stage's cursor key
   * (`supersessionCursor`) is deliberately NOT modeled here anymore. The
   * stage (3.7, #191 Phase B) is retired into the reconsolidation pass, the
   * whole-corpus backfill was complete before retirement, and nothing reads
   * the key — pre-#206-B installs keep their stale value on disk, left to
   * rot unread (no migration, no deletion). Do not repurpose the name.
   */
  /**
   * Resume cursor for the nightly's reconsolidation stage (#384) — highest
   * memories.rowid whose candidates have been evaluated (or infra-skipped)
   * with all their CONFIRMED work applied. Absent/0 = never run. Same
   * advance-past-considered-candidates discipline (formerly the retired
   * supersessionCursor's),
   * with one addition (#439): confirmed merges and rewrite groups apply at
   * the candidate boundary — the END of the iteration that confirmed them —
   * and the cursor advances past a candidate only when that apply landed.
   * A deferral (budget refusal at the rewrite call, deadline at the
   * boundary, backup failure, lock-busy merge surviving the final drain)
   * holds the cursor BELOW the current candidate, so the hold is bounded to
   * ONE candidate's pairs: next run re-detects and re-judges exactly those
   * (dup-over-loss — a confirmed resolution is never silently dropped by the
   * cursor passing it). The ONE cross-candidate window is the lock-busy
   * retry list (plus deadline/backup-dropped tails re-queued at their
   * boundary): while any retry merge is pending, every persisted checkpoint
   * clamps below its earliest contributor, so a killed or stopped run can
   * never strand a confirmed merge behind the cursor (fix round, #440).
   */
  reconsolidationCursor?: number;
  /**
   * #439 scan high-water for the reconsolidation stage — the highest
   * memories.rowid any run has ENTERED, never held back by un-applied work
   * (unlike reconsolidationCursor, which holds below deferred applies).
   * Seeds the re-judged/new verdict split: a verdict call on a candidate
   * at/below this mark is a re-judgment of previously judged work. Absent =
   * never run; persisted alongside the cursor at every checkpoint.
   */
  reconsolidationScannedRowid?: number;
  /**
   * Resume cursor for `hicortex classify-types` (#216) — highest memories.rowid
   * whose batch has been fully committed. Absent/0 = never run (or reset).
   * Same discipline as domainCursor: advances per committed batch so an
   * interruption never loses more than the in-flight batch.
   */
  typeCursor?: number;
  /**
   * Resume cursor for `hicortex rescore-importance` (#425) — highest live
   * memories.rowid re-judged under the current rubric. Absent/0 = never run
   * (or reset). Advances per committed batch (LLM calls are 10 rows each
   * inside a `--batch` slice); an infra error holds it at the last fully
   * committed slice so a re-run resumes cleanly.
   */
  rescoreImportanceCursor?: number;
  /**
   * LLM token usage accrued this billing period (#246). Period reset is
   * monthly: when `periodStart` is in a previous calendar month, the totals
   * reset to 0 + a new periodStart (handled in nightly.ts after each run).
   * The fair-use cap (`config.llmTokensPerMonth`) consults `.total` before
   * each consolidation to throttle when over budget. Absent = no usage
   * recorded yet (treated as 0 by the throttle).
   */
  llmTokensThisPeriod?: {
    prompt: number;
    completion: number;
    total: number;
    /** ISO timestamp of the start of the current accrual period. */
    periodStart: string;
  };
  /**
   * Total tokens consumed by the previous nightly's consolidation (#246).
   * Used as the ESTIMATE for the next run's fair-use check (this-period total
   * + last-run total > cap → throttle). 0/absent on the first metered run,
   * which means the first run is never throttled (correct: no baseline yet).
   */
  llmTokensLastRun?: number;
  /**
   * Cumulative per-band verdict statistics for the unified resolution pass
   * (#392), keyed by cosine band label ("0.75-0.8", …, ">=0.92" — labels
   * derive from the live floor/ceiling at write time). Accumulated across
   * runs, never reset: labeled calibration evidence for moving the
   * floor/ceiling boundaries later. The deterministic zone persists its own
   * band; the reconsolidation stage persists the judged bands. Never written
   * on dry runs. The per-run snapshot lives in the stage report
   * (`stages.reconsolidation.band_stats`).
   */
  resolutionBandStats?: Record<string, ResolutionBandStat>;
  /**
   * #578 — the weekly quality-grade stage's ISO-week cursor ("YYYY-Www",
   * UTC). Set to the week a pass COMPLETED (the supersessionCursor
   * advance-past-confirmed-work convention): a capped, deadlined, or failed
   * pass holds the cursor so the ungraded remainder retries on the next
   * nightly — dup-over-loss, never a hole in the trend. Absent = the stage
   * has never completed a week.
   */
  qualityGradeWeek?: string;
  /**
   * #688 step 4 (PR M) — the recorded licence acceptance. The check-in only
   * READS it (the writers are a later pull request's): `version` is the one
   * acceptance string the wire knows, `at` is when the operator accepted —
   * it proves the acceptance happened and NEVER rides the wire. The check-in
   * never WRITES state.json at all (its own state is checkin.json), so this
   * field reaches the wire unchanged by any attempt.
   */
  licenseAccepted?: { version: string; at: string };
  /**
   * #688 step 4 (PR T, fix round 1, addendum 2) — the HOME CREATION record:
   * written by the installer, once, when it creates a home (the same
   * createdHome condition as the acceptance record above). Its PRESENCE —
   * whatever the value's shape — is the marker that tells an
   * installer-created home (no transition window: enforced from the start)
   * from one that existed before. What the owner answered about the licence
   * plays no part. Reader and writer live in src/home-record.ts.
   */
  homeCreated?: { at: string; version: string };
  /**
   * #688 step 4 (PR T) — the enforcement TRANSITION record: an installation
   * that existed before the limits arrive is enforced `effectiveAt` (exactly
   * `firstStart` plus thirty days) onwards. Written ONCE by the enforcement
   * module's writer (src/enforcement.ts) at the daemon's boot and the
   * nightly's start, never overwritten; the creation record above is the
   * marker that tells an installer-created home (no transition record —
   * enforced from the start) from a pre-existing one.
   */
  enforcement?: { firstStart: string; effectiveAt: string };
  /**
   * #758 — the record of the takeover of a relocated database's directory:
   * its PRESENCE is what tells a migrated installation from one that never
   * needed it (a later boot never unities the leftover state file again, and
   * never copies again anything the record already took over), and the
   * digests are what tell a silent leftover twin from a deliberate later
   * edit. Written by the daemon's boot through the ONE checked state write
   * (src/daemon-home.ts, which owns the shape and its meaning).
   */
  filesBesideDatabase?: import("./daemon-home.js").FilesBesideDatabaseRecord;
}

/**
 * Load the state file. Returns an empty state if the file is missing
 * or corrupted (callers should handle missing fields with defaults).
 */
export function loadState(stateDir: string = HICORTEX_HOME): HicortexState {
  const path = join(stateDir, STATE_FILE);
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as HicortexState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Atomically write the state file. Uses write-to-temp + rename so a crash
 * during write cannot leave a half-written state.json on disk.
 *
 * THE one write primitive of this file (#688 step 4, PR T, fix round 1):
 * every exported writer below delegates here. It REPORTS its outcome and
 * prints nothing — the policy (the warn line) belongs to the caller, so a
 * caller that needs to know whether its write landed (the enforcement
 * transition record) can know, while `saveState`/`updateState` keep exactly
 * the behaviour they always had. The best-effort temp cleanup on a failed
 * rename is the repo's other writers' discipline (no half-written leftover
 * masquerading as state).
 *
 * #749: the write runs under the writer's lock (`withStateLock`), and the
 * temporary name is owned by THIS write — the process id and a random
 * suffix, as the lease and check-in stores already do. Never one name
 * shared by every writer: with a shared name, a concurrent writer's rename
 * could publish this write's partial output, and a crashed writer's
 * leftover would be renamed into place by the next writer.
 */
function saveStateChecked(state: HicortexState, stateDir: string = HICORTEX_HOME): { saved: boolean; error?: unknown } {
  return withStateLock(stateDir, () => {
    const tmp = join(
      stateDir,
      `${STATE_FILE}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
    );
    try {
      mkdirSync(stateDir, { recursive: true });
      const path = join(stateDir, STATE_FILE);
      writeFileSync(tmp, JSON.stringify(state, null, 2));
      renameSync(tmp, path);
      return { saved: true };
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      return { saved: false, error: err };
    }
  });
}

/**
 * Atomically write the state file; warn (unchanged wording, unchanged
 * behaviour) when the write fails. The write itself runs under the writer's
 * lock (#749).
 */
export function saveState(
  state: HicortexState,
  stateDir: string = HICORTEX_HOME,
): void {
  const result = saveStateChecked(state, stateDir);
  if (!result.saved) {
    // Warn-and-continue is kept on purpose (#749, criterion 4): callers of
    // this shape (the nightly's watermark, the cursors) treat state as a
    // best-effort accompaniment of work that already succeeded — a failed
    // state write must not fail the surrounding operation, and the next run
    // re-derives what it can. Callers that need the answer use
    // `updateStateChecked`, which reports it.
    console.warn(
      `[hicortex] Failed to save state: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
    );
  }
}

/**
 * Read-modify-write helper. The updater receives the current state and
 * returns the next state (or void if it mutates in place).
 *
 * #749: the READ moves inside the writer's lock — lock → read → update →
 * write → release — so two processes writing different fields at the same
 * time end with both fields present (before, each read the same content and
 * the last rename won, silently dropping the other's fields). The save
 * inside the hold is re-entrant: it never waits on this process's own hold.
 */
export function updateState(
  updater: (state: HicortexState) => HicortexState | void,
  stateDir: string = HICORTEX_HOME,
): HicortexState {
  return withStateLock(stateDir, () => {
    const current = loadState(stateDir);
    const result = updater(current);
    const next = result ?? current;
    saveState(next, stateDir);
    return next;
  });
}

/**
 * The reporting variant of `updateState` (#688 step 4, PR T, fix round 1):
 * the same read-modify-write through the same primitive, answering whether
 * the save LANDED — `{ state, saved }`, with `error` beside it when it did
 * not — and printing nothing (the caller owns the failure line). For every
 * other caller `updateState`/`saveState` behave exactly as before. Like
 * `updateState`, the whole read-modify-write runs under the writer's lock
 * (#749) — and a caller that must not lose its write reads `saved`/`error`
 * here rather than relying on a warn line.
 */
export function updateStateChecked(
  updater: (state: HicortexState) => HicortexState | void,
  stateDir: string = HICORTEX_HOME,
): { state: HicortexState; saved: boolean; error?: unknown } {
  return withStateLock(stateDir, () => {
    const current = loadState(stateDir);
    const result = updater(current);
    const next = result ?? current;
    const save = saveStateChecked(next, stateDir);
    return { state: next, saved: save.saved, ...(save.error !== undefined ? { error: save.error } : {}) };
  });
}

// ---------------------------------------------------------------------------
// One-time legacy migration
// ---------------------------------------------------------------------------

const LEGACY_FILES = [
  "nightly-last-run.txt",
  "last-consolidated.txt",
  "license-validated.txt",
  "tier.json",
] as const;

/**
 * One-time migration from the 4 legacy state files to state.json.
 *
 * Behaviour:
 *   1. If state.json already exists, do nothing (and clean up any leftover
 *      legacy files from a previously interrupted migration).
 *   2. Otherwise, read whichever legacy files exist, build a HicortexState,
 *      write state.json, and delete the legacy files.
 *
 * Idempotent: safe to call on every boot.
 * Returns true if migration ran, false if state.json already existed.
 */
export function migrateLegacyState(stateDir: string = HICORTEX_HOME): boolean {
  const statePath = join(stateDir, STATE_FILE);

  if (existsSync(statePath)) {
    cleanupLegacyFiles(stateDir);
    return false;
  }

  const state: HicortexState = {};
  let foundAny = false;

  // 1. nightly-last-run.txt → state.lastNightly
  const ln = readLegacyText(stateDir, "nightly-last-run.txt");
  if (ln) {
    state.lastNightly = ln;
    foundAny = true;
  }

  // 2. last-consolidated.txt → state.lastConsolidated
  const lc = readLegacyText(stateDir, "last-consolidated.txt");
  if (lc) {
    state.lastConsolidated = lc;
    foundAny = true;
  }

  // 3. tier.json → state.tier (full object)
  const tierRaw = readLegacyText(stateDir, "tier.json");
  if (tierRaw) {
    try {
      state.tier = JSON.parse(tierRaw) as PersistedTier;
      foundAny = true;
    } catch {
      // Corrupted tier.json — ignore
    }
  }

  // 4. license-validated.txt → state.tier.validatedAt (only if no tier yet)
  //    (subsumed by tier.json when it exists)
  if (!state.tier) {
    const lv = readLegacyText(stateDir, "license-validated.txt");
    if (lv) {
      // We have a validation timestamp but no tier object — preserve as
      // a placeholder so offline grace can still work. The features module
      // will re-validate on next boot to get the full features back.
      // We deliberately don't fabricate features here.
      foundAny = true;
    }
  }

  if (foundAny) {
    saveState(state, stateDir);
    cleanupLegacyFiles(stateDir);
    console.log("[hicortex] Migrated legacy state files to ~/.hicortex/state.json");
    return true;
  }

  return false;
}

const STALE_THRESHOLD_HOURS = 30;

export interface LastNightlyInfo {
  /** Raw timestamp string as stored. */
  timestamp: string;
  /** True when the stored value is not a parseable date. */
  invalid: boolean;
  ageHours?: number;
  /** Human age, e.g. "just now", "5h ago", "2d ago". */
  ageStr?: string;
  /** True when older than the missed-a-night threshold (30h). */
  stale?: boolean;
}

/**
 * Last nightly run for status display, shared by `hicortex status` and
 * `hicortex nightly --status`. Read-only: prefers state.json but falls
 * back to the pre-migration nightly-last-run.txt so upgraded installs
 * report correctly before their first nightly performs the migration.
 * Returns null when no run has ever been recorded.
 */
export function describeLastNightly(
  stateDir: string = HICORTEX_HOME,
): LastNightlyInfo | null {
  const ts =
    loadState(stateDir).lastNightly ??
    readLegacyText(stateDir, "nightly-last-run.txt");
  if (!ts) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return { timestamp: ts, invalid: true };
  const ageHours = Math.round((Date.now() - d.getTime()) / (60 * 60 * 1000));
  const ageStr =
    ageHours < 1 ? "just now" :
    ageHours < 24 ? `${ageHours}h ago` :
    `${Math.round(ageHours / 24)}d ago`;
  return {
    timestamp: ts,
    invalid: false,
    ageHours,
    ageStr,
    stale: ageHours > STALE_THRESHOLD_HOURS,
  };
}

function readLegacyText(stateDir: string, name: string): string | null {
  try {
    const raw = readFileSync(join(stateDir, name), "utf-8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

function cleanupLegacyFiles(stateDir: string): void {
  for (const name of LEGACY_FILES) {
    try {
      unlinkSync(join(stateDir, name));
    } catch {
      // File didn't exist — fine
    }
  }
}
