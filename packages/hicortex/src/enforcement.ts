/**
 * #688 step 4 (PR T) — the enforcement TRANSITION record, and the ONE
 * predicate every seam and surface will later ask.
 *
 * THE RULE: an installation that existed before the limits arrive is
 * enforced from thirty days after its first start on the release that brings
 * them, whether or not a key was ever registered. A key registered inside
 * the window applies its own limits from the moment its lease verifies. An
 * installation created by the installer on that release, or later, is
 * enforced from the start — the installer writes a HOME CREATION record
 * (src/home-record.ts) when it creates a home, and that record is the
 * marker; what the owner answered about the licence plays no part. An
 * installation that existed before is a home with a configuration file and
 * no creation record.
 *
 * NAMED EDGES, accepted — nothing is built against them:
 *   - A home created by an installer built before this release — a
 *     pre-release — carries the creation record and counts as new.
 *   - Deleting the transition record — or, on a home the installer created,
 *     the creation record — earns the window again. The same class as every
 *     local bypass of a limit checked on the owner's own machine.
 *   - A corrupted transition record costs the window, never grants a new
 *     one: it stays as it is and reads as no window (the writer never
 *     writes over a present `enforcement` key, whatever its shape).
 *   - A server run without the installer and without a configuration file —
 *     configured by the environment alone, or recall-only — counts as new
 *     at the release that brings the limits (the tightened rule's cost: the
 *     configuration file is the existence marker, so a home that never had
 *     one never gets a window, at any start).
 *   - The window is measured on the machine's own clock, against one fixed
 *     instant. A clock step backwards across `effectiveAt` re-opens the
 *     window and a step forwards closes it early; neither re-arms the record,
 *     which is never rewritten. The same class as every local bypass.
 *
 * THE REMAINING WRITE happens once per home, at the first start on the
 * release that brings the limits, and is an unlocked read-modify-write of
 * the state file (#749's class) — #749 fixes it there too.
 *
 * This module WRITES one record and ANSWERS one question; the seams and
 * the surfaces consult the predicate, and `LIMITS_ENFORCED` (editions.ts) is
 * true since the 0.30 flip — the record's window is what keeps an existing
 * installation unenforced for its first thirty days.
 *
 * ONE HOME for the whole licence family (PR T2): every directory parameter
 * here DEFAULTS to the configuration home, so a seam of a later pull
 * request calls with no directory and cannot pass a wrong one — the daemon
 * no longer looks beside a relocated database. The writer additionally
 * accepts the database's directory for ONE purpose: the existence half of
 * "existed before" also looks for a configuration THERE (an installation
 * that relocated its database still gets its window). That second place is
 * an existence check only — nothing is ever written in it. The writer is
 * GATED on that switch: with the option `enforced: false` — the shipped
 * constant is true since the 0.30 flip — a real installation gets no read
 * and no write from `ensureEnforcementRecord`; the window starts at the first
 * start on the release that brings the limits. On a real installation this
 * changes one thing only on that release: the first start of the daemon or
 * of the nightly over an existing home writes one record into state.json.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS_ENFORCED } from "./editions.js";
import { currentLeaseClaims } from "./lease-store.js";
import { configFileExists, readHomeCreatedRecord } from "./home-record.js";
import { loadState, migrateLegacyState, updateStateChecked } from "./state.js";
import { readStrictBoolean } from "./config-read.js";
import { hicortexHome } from "./paths.js";
import type { SigningKey } from "./lease-format.js";

/** The transition window: an installation that existed before the limits
 *  arrive is enforced this many days after its first start on the release
 *  that brings them. One constant, release-managed. */
export const TRANSITION_GRACE_DAYS = 30;

const DAY_MS = 86_400_000;

/** The record as it is stored in `state.json`. */
export interface EnforcementRecord {
  /** The first start on the release that brings the limits. */
  firstStart: string;
  /** Exactly `firstStart` plus the grace — from this instant the limits are
   *  in force for a keyless installation. */
  effectiveAt: string;
}

/** The record for a first start, `effectiveAt` exactly thirty days on. */
function recordFor(firstStart: Date): EnforcementRecord {
  return {
    firstStart: firstStart.toISOString(),
    effectiveAt: new Date(firstStart.getTime() + TRANSITION_GRACE_DAYS * DAY_MS).toISOString(),
  };
}

/** True when a stored value IS the record: an object of two parseable dates
 *  whose distance is exactly the grace. A record of any other shape is not
 *  "an old record with a typo" — it is no record (see `readEnforcementRecord`). */
function isEnforcementRecord(value: unknown): value is EnforcementRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.firstStart !== "string" || typeof v.effectiveAt !== "string") return false;
  const first = Date.parse(v.firstStart);
  const effective = Date.parse(v.effectiveAt);
  return !Number.isNaN(first) && !Number.isNaN(effective) && recordFor(new Date(first)).effectiveAt === v.effectiveAt;
}

/** The home's mode, from ONE read of its configuration (PR T2): both "is it
 *  a client" and "is it hosted" are answered from the same answer, so a
 *  question never reads the file twice and the two can never disagree. */
interface HomeMode {
  client: boolean;
  hosted: boolean;
}

/**
 * Read the home's mode. Nothing is ever enforced on a CLIENT (fix round 1,
 * ruling E) and nothing local is ever enforced on a HOSTED tenant (PR T2:
 * their limits come from the hosted plan) — so the writer and the predicate
 * both ask this. An absent or malformed configuration is neither — and such
 * a file is one the writer's existence rule reads anyway. `hostedMode` is
 * read strictly, exactly as the daemon's boot gate reads it.
 */
function readHomeMode(stateDir: string): HomeMode {
  try {
    const config = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf-8")) as Record<string, unknown>;
    return {
      client: config.mode === "client",
      hosted: readStrictBoolean(config, "hostedMode") === true,
    };
  } catch {
    /* absent or unparsable — neither */
    return { client: false, hosted: false };
  }
}

/** Once-per-process warn flag: a malformed record errors on every read, and
 *  the read must keep working — one warn line, then silence. */
let warnedMalformedRecord = false;

/**
 * Read the record (the configuration home by default), or null when there
 *  is none. A record of the wrong shape —
 * not an object with two parseable dates, or `effectiveAt` not exactly thirty
 * days after `firstStart` — reads as ABSENT, with ONE warn per process, and
 * the file is left untouched. Absent means "no window": the predicate then
 * answers "enforced" for a keyless installation — the safe direction for the
 * limits (an installation that cannot read its own transition record does
 * not get a gratuitous grace period; it stays as it is until an operator
 * looks at it — the writer never replaces it).
 */
export function readEnforcementRecord(stateDir: string = hicortexHome()): EnforcementRecord | null {
  const stored = loadState(stateDir).enforcement;
  if (stored === undefined) return null;
  if (isEnforcementRecord(stored)) return stored;
  if (!warnedMalformedRecord) {
    warnedMalformedRecord = true;
    console.warn(
      "[hicortex] the enforcement transition record is malformed — treating it as absent (no window). The file was left alone.",
    );
  }
  return null;
}

/** The one failure line this module prints for its write — the next start
 *  tries again, and nothing in the line but the cause. */
function writeFailedLine(cause: unknown): void {
  console.warn(
    `[hicortex] the enforcement transition record could not be written — the next start tries again. Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
}

/**
 * Write the transition record, ONCE, never over it.
 *
 * **Gated on the switch** (fix round 1, ruling A): the first statement. While
 * `opts.enforced ?? LIMITS_ENFORCED` is false the function returns before any
 * read, write or line — this code starts no clock before the release that
 * brings the limits, and neither caller passes the option.
 *
 * **Never over a present key, whatever its shape** (fix round 1, item C): the
 * state is read FIRST; an `enforcement` key that is present — well-formed,
 * malformed, `null`, anything but absent — means NO write at all, the state
 * writer is never entered, and the file keeps its bytes, its inode and its
 * modification time. A corrupted record costs the window; it never grants a
 * fresh one.
 *
 * Idempotent by construction; two writers racing (the daemon's boot and the
 * nightly's start) end with ONE record — never two, and never a later start
 * moving a record that was there when it read — settled by the updater's own
 * re-check under the state writer's read. What the race does NOT decide is
 * WHICH of two simultaneous first starts' clocks the file carries (the write
 * is an unlocked read-modify-write, #749's class; fixed there).
 *
 * WHEN it writes, and when it does not: only over an installation that
 * existed before — a home with a configuration file and NO creation record
 * (written by the installer only when it creates a home; its presence is
 * the marker, whatever its value's shape). A home the installer
 * created therefore gets NO record — enforced from the start; a client-mode
 * installation gets none either (nothing is ever enforced on a client); and
 * a home with no configuration file — the database and the state file no
 * longer count — never gets a window, at any start.
 *
 * **The write reports its outcome** (fix round 1, item D): through the state
 * writer's checked variant, `wrote` is true only when the save landed; a
 * failed save prints this module's one line (never the generic one) and
 * never throws — the boot and the nightly go on, and the next start tries
 * again.
 */
export function ensureEnforcementRecord(
  stateDir: string = hicortexHome(),
  now: Date = new Date(),
  opts: { enforced?: boolean; databaseDir?: string } = {},
): { wrote: boolean } {
  try {
    // The switch, first: no clock before the release that brings the limits.
    if ((opts.enforced ?? LIMITS_ENFORCED) === false) return { wrote: false };

    if (readHomeMode(stateDir).client) return { wrote: false };

    // "Existed before" (the coordinator's tightened rule, fix round 1
    // addendum 3, and PR T2's second place): a configuration file — in the
    // home, OR beside the database — and no creation record. Only the
    // configuration counts, and the second place is an EXISTENCE CHECK
    // ONLY: nothing is ever written there, not even a state file created —
    // the record is always laid in the home. The creation record's PRESENCE
    // is the marker, whatever its value's shape (a corrupted file costs the
    // window, never grants one).
    if (readHomeCreatedRecord(stateDir).present) return { wrote: false };
    if (!configFileExists(stateDir) && (opts.databaseDir === undefined || !configFileExists(opts.databaseDir))) {
      return { wrote: false };
    }

    // The one-time legacy migration runs BEFORE this module creates
    // state.json (PR R, found by flipping the switch): the daemon's boot lays
    // the record ahead of its own migration call, and a migration that finds
    // state.json present does nothing and then deletes the legacy files — an
    // installation that still held only those files would lose its nightly
    // watermark, consolidation stamp and tier. Idempotent, and reached only
    // on the path that is about to write (the switched-off path never gets here).
    migrateLegacyState(stateDir);

    // Present means present: no write over any shape of the key, and the
    // state writer is never entered (the file keeps its inode and mtime).
    if (loadState(stateDir).enforcement !== undefined) return { wrote: false };

    let laid = false;
    const result = updateStateChecked((state) => {
      // The race re-check: the same condition, under the writer's own read.
      if (state.enforcement !== undefined) return;
      state.enforcement = recordFor(now);
      laid = true;
    }, stateDir);
    if (!result.saved) {
      writeFailedLine(result.error);
      return { wrote: false };
    }
    return { wrote: laid };
  } catch (err) {
    // The belt: anything the checked path let escape is still one warn line,
    // never a throw — the boot and the nightly go on.
    writeFailedLine(err);
    return { wrote: false };
  }
}

/**
 * Are the limits in force for this installation, now? The one answer every
 * seam and surface asks — of the configuration home (the default), where
 * the commands and the installer write every record the answer reads. Every
 * seam and surface consults it; the switch (`LIMITS_ENFORCED`) is true since
 * the 0.30 flip, and the `enforced` option exists so the whole matrix —
 * including the switched-off answer — can be tested.
 *
 * A client-mode home is NOT APPLICABLE (fix round 1, ruling E): enforcement
 * is server-side only, the answer is false there whatever the record, the
 * lease or the switch — a later seam must not be able to ask it wrongly.
 *
 * Keyed: a verified lease's claims rule from the moment the lease verifies
 * (the merged read model, binding guard included — an expired lease that
 * names a floor edition still yields claims, so a keyed installation stays
 * enforced; one that does not yields none, and the record's rule applies
 * again: an installation drops back into its window if the window is still
 * open). Keyless: enforced from `effectiveAt` — or immediately when there is
 * no record at all.
 *
 * `trustedKeys` is the read model's own injection seam, passed straight
 * through: the shipped set is the owner's three public halves (#805), and
 * a trust anchor is never an environment override — tests hand theirs in,
 * production rides the shipped set.
 */
export function enforcementOn(
  stateDir: string = hicortexHome(),
  now: Date = new Date(),
  opts: { enforced?: boolean; trustedKeys?: readonly SigningKey[] } = {},
): boolean {
  const enforced = opts.enforced ?? LIMITS_ENFORCED; // the shipped constant is true (the 0.30 flip); tests pass the option
  if (!enforced) return false;
  // Not applicable on a client, and never local on a hosted tenant (their
  // limits come from the hosted plan) — ONE read of the home's
  // configuration answers both.
  const mode = readHomeMode(stateDir);
  if (mode.client || mode.hosted) return false;
  // The keyed arm is judged with the SAME clock the question was asked
  // about: an expiry is "has the window passed" — a read model defaulted to
  // its own wall clock would answer a different question than the caller
  // asked (and would keep an expired lease alive until the wall clock
  // caught up).
  if (currentLeaseClaims(stateDir, { now, trustedKeys: opts.trustedKeys }) !== null) return true; // keyed: the lease's limits rule now
  const record = readEnforcementRecord(stateDir);
  return record === null || now.getTime() >= Date.parse(record.effectiveAt);
}
