/**
 * #688 step 4 (PR T, fix round 1, addendum 2) — the HOME CREATION record:
 * `state.json` → `homeCreated: { at, version }`, written by the installer
 * when — and only when — it creates a home.
 *
 * WHY A RECORD OF ITS OWN (the coordinator's ruling): the licence-acceptance
 * record cannot be the marker for "created by the installer", because a user
 * can write it on an EXISTING home (`hicortex license accept`, later the
 * console's Accept) — an installation that accepted before the flip would
 * be read as new and lose its transition window. Acceptance goes back to
 * being only acceptance; the creation record says what it says.
 *
 * ONE writer and ONE reader, each defined exactly once in src, and they live
 * here — in a module of their own — so that the installer (the writer's only
 * caller, init.ts) and the enforcement module (the reader's only caller) share
 * one definition without importing each other: init importing the enforcement
 * module would close a cycle (enforcement → lease-store → init).
 *
 * PRESENCE IS THE MARKER (the same direction as the transition record's own
 * rule): a `homeCreated` key that is present but malformed still says
 * "created by the installer" — a corrupted file costs the window, never
 * grants one. The reader therefore answers BOTH questions: whether the key
 * is present, whatever its value's shape, and the validated record when it
 * parses. Nothing is logged for a malformed value (the enforcement module
 * deliberately stays silent about it).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadState, updateStateChecked } from "./state.js";

/** The record as it is stored in `state.json`. */
export interface HomeCreatedRecord {
  /** When the installer created this home. */
  at: string;
  /** The package version that created it. */
  version: string;
}

/** The reader's one answer: presence (whatever the value's shape) and the
 *  validated record when it parses. */
export interface HomeCreatedRead {
  present: boolean;
  record: HomeCreatedRecord | null;
}

/** True when a stored value IS the record: an object of a parseable `at`
 *  and a non-empty `version`. */
function isHomeCreatedRecord(value: unknown): value is HomeCreatedRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.at === "string" && !Number.isNaN(Date.parse(v.at)) && typeof v.version === "string" && v.version !== "";
}

/**
 * THE reader — the enforcement module's door. Returns whether the key is
 * present (a malformed value still counts: presence is the marker) and the
 * validated record when it parses. Never writes, never logs.
 */
export function readHomeCreatedRecord(stateDir: string): HomeCreatedRead {
  const stored = loadState(stateDir).homeCreated;
  if (stored === undefined) return { present: false, record: null };
  return { present: true, record: isHomeCreatedRecord(stored) ? stored : null };
}

/**
 * THE writer — the installer's, called from exactly one place (init.ts,
 * under its createdHome condition, and FIRST: ahead of the configuration,
 * see the order invariant there). Once, never over: a key that is already
 * present — valid or not — means nothing is written and the file stays
 * byte-identical. `at` is the caller's now; `version` is the package's own
 * version, from the source the installer already uses for it.
 *
 * **The write reports its outcome** (fix round 1, addendum 4): through the
 * state writer's checked variant, `wrote` is true only when the save
 * landed. A home whose creation record could not be written would be read
 * as "existed before" at the release and get a window it must not have — so
 * a failed save prints ONE line of this module's own and answers `wrote:
 * false` for the installer to carry as a note. Never a throw: the install
 * itself is complete either way.
 */
export function ensureHomeCreatedRecord(stateDir: string, at: Date, version: string): { wrote: boolean } {
  if (readHomeCreatedRecord(stateDir).present) return { wrote: false };
  let laid = false;
  const result = updateStateChecked((state) => {
    // The re-check under the writer's own read: never over a present key.
    if (state.homeCreated !== undefined) return;
    state.homeCreated = { at: at.toISOString(), version };
    laid = true;
  }, stateDir);
  if (!result.saved) {
    console.warn(
      `[hicortex] the home's creation record could not be written. Cause: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
    );
    return { wrote: false };
  }
  return { wrote: laid };
}

/** Whether the configuration file exists — the existence half of "an
 *  installation was here before" (the coordinator's tightened rule, fix
 *  round 1 addendum 3: only the configuration counts; the database and the
 *  state file do not, so a home started without the installer and without a
 *  configuration never gets a window — at any start). Pure presence. */
export function configFileExists(stateDir: string): boolean {
  return existsSync(join(stateDir, "config.json"));
}

/**
 * Did an INSTALLATION exist here? (fix round 1, addendum 5, ruling M) — true
 * when any of the configuration, the state file or the database exists under
 * the home. This is the installer's definition of "this run created the
 * installation" (its negation): the directory's own existence is NOT the
 * test, because an installation made into a directory that exists but is
 * empty — a mounted volume, the usual way to run a server in a container —
 * is still created by the run that fills it. ONE function, defined once:
 * the command-start capture and the installer's own fallback both call it,
 * and nothing else computes the rule.
 */
export function installationExists(home: string): boolean {
  return (
    existsSync(join(home, "config.json")) ||
    existsSync(join(home, "state.json")) ||
    existsSync(join(home, "hicortex.db"))
  );
}
