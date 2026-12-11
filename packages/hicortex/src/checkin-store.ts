/**
 * #688 step 4 (PR M, amendment 1) — the check-in's own state file,
 * `<stateDir>/checkin.json`, written only by the check-in client:
 *
 *   { "v": 1, "installId": "<random UUID, made once>", "lastCheckin": { … } }
 *
 * WHY A FILE OF ITS OWN (and not state.json): state.json is
 * read-modify-written by the daemon and by the nightly without a lock, so a
 * check-in that wrote there could overwrite a field another process had just
 * written (a lost update), or lose its own record the same way. A file only
 * the check-in writes excludes that by construction — the check-in holds
 * `checkin.lock` (state-lock.ts) for the whole attempt, so even its own two
 * callers (the daemon's timer and the hand-run command) serialize.
 *
 * The writer follows the lease store's discipline exactly: atomic (a
 * temporary file with a name unique to the write — process id plus a random
 * suffix — then rename, so the symlink at the target is REPLACED, never
 * written through), mode 0600 (the installation identifier is keyed to the
 * licence channel).
 *
 * THE IDENTIFIER IS STABLE WHILE THE FILE EXISTS (amendment 2, and the
 * coordinator's ruling of fix round 2): an ABSENT file means the identifier
 * is made AND PERSISTED AT ONCE by the attempt that first needs it (under
 * the check-in's lock — a first check-in, or a lost file; a lost file counts
 * the installation as new against the key's sharing limit, an accepted
 * loss). Persisting immediately is what makes the identifier installation
 * IDENTITY rather than licence state: a probe that reaches the service
 * without switching must not count as a new installation, or a user retrying
 * would lock their own key out against the sharing limit. A file that
 * EXISTS but cannot be read or understood (a read error, text that is not
 * JSON, JSON without a valid `v` and `installId`) is NEVER rewritten,
 * renamed or deleted, and NEVER answered with a fresh identifier: the
 * attempt fails `state_unreadable` (the class lives in checkin-client.ts)
 * and the operator looks at the file. Only a READABLE file whose identifier
 * is outside 8–64 characters gets a new one — that stored value could never
 * have been sent anyway (the replacement is persisted at once, keeping the
 * file's own last record).
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const CHECKIN_FILE = "checkin.json";

/**
 * The last attempt's outcome. Closed vocabularies only: never the key, never
 * an address, never a response body or an error message. The success arm
 * carries the signed note (or null), whether a verified lease arrived, and
 * whether the reply revoked this installation's key; the failure arm carries
 * the class. An UNKNOWN note is recorded as `"unknown"` with the bounded raw
 * string beside it as `noteRaw` (at most 64 characters of printable text,
 * U+0020–U+007E — otherwise it is not kept).
 */
export interface CheckinRecord {
  /** When the attempt ended (ISO, the injected clock). */
  at: string;
  ok: boolean;
  note?: string | null;
  /** The raw note string of an unknown note, for support (bounded). */
  noteRaw?: string;
  lease?: boolean;
  revoked?: boolean;
  failure?: string;
  /** Whether the request left the machine — written FOR THE CLASS
   *  `unexpected` ONLY (#764 round 2): that is the one class whose wording
   *  says what the installation did rather than what the service answered,
   *  and the surfaces print from THIS record, so they need the fact. Every
   *  other recorded failure is byte-for-byte as before (its wording never
   *  depended on it). A record written before this field existed carries
   *  none and is shown with the sent sentence. */
  sent?: boolean;
}

/** The persisted store, `<stateDir>/checkin.json`. */
export interface CheckinStore {
  v: 1;
  /** The installation identifier — made once, kept, never the config's
   *  agentId and never the statistics ping's identifier. */
  installId: string;
  lastCheckin: CheckinRecord | null;
}

/** A fresh store for a given (already-made) identifier. */
export function emptyCheckinStore(installId: string): CheckinStore {
  return { v: 1, installId, lastCheckin: null };
}

/** Once-per-process warn flag: a broken file errors on every read, and the
 *  read must keep working — one warn line, then silence. */
let warnedBrokenStore = false;

function warnBroken(detail: string): void {
  if (warnedBrokenStore) return;
  warnedBrokenStore = true;
  console.warn(`[hicortex] check-in state unreadable — the file was left alone and nothing was sent. ${detail}`);
}

/** The read's three answers: the file is absent (a first check-in), the file
 *  exists but cannot be understood (the attempt fails `state_unreadable`),
 *  or the store. The detail on `unreadable` names the CAUSE — never any
 *  content of the file. */
export type CheckinStoreRead =
  | { kind: "absent" }
  | { kind: "unreadable"; detail: string }
  | { kind: "store"; store: CheckinStore };

/**
 * Read the store. NEVER THROWS, and never repairs: absent → `absent` (silent
 * — a first check-in is the normal state); a file that exists but cannot be
 * read or is not the store's shape → `unreadable` with ONE warn (fail-closed
 * — the file is the operator's to look at, not ours to replace).
 */
export function readCheckinStore(stateDir: string): CheckinStoreRead {
  let raw: string;
  try {
    raw = readFileSync(checkinStorePath(stateDir), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    const detail = `Cause: ${err instanceof Error ? err.message : String(err)}`;
    warnBroken(detail);
    return { kind: "unreadable", detail };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = `Cause: not valid JSON (${err instanceof Error ? err.message : String(err)})`;
    warnBroken(detail);
    return { kind: "unreadable", detail };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnBroken("Cause: not a JSON object");
    return { kind: "unreadable", detail: "not a JSON object" };
  }
  const value = parsed as Record<string, unknown>;
  const record = value.lastCheckin;
  const recordOk =
    record === undefined ||
    record === null ||
    (typeof record === "object" && !Array.isArray(record) &&
      typeof (record as Record<string, unknown>).at === "string" &&
      typeof (record as Record<string, unknown>).ok === "boolean");
  if (value.v !== 1 || typeof value.installId !== "string" || !recordOk) {
    warnBroken("Cause: not the check-in-store shape");
    return { kind: "unreadable", detail: "not the check-in-store shape" };
  }
  return { kind: "store", store: { v: 1, installId: value.installId, lastCheckin: record as CheckinRecord | null } };
}

/**
 * Persist the store ATOMICALLY and SAFELY (the lease store's writer is the
 * model): a fresh temp file — its name UNIQUE to this write (process id plus
 * a random suffix, so two writers can never rename each other's half-written
 * file) — with mode 0600, renamed over the target. The rename is the symlink
 * guarantee. THROWS on failure — a write the caller believes succeeded must
 * never be silently skipped.
 */
export function writeCheckinStore(stateDir: string, store: CheckinStore): void {
  mkdirSync(stateDir, { recursive: true });
  const target = checkinStorePath(stateDir);
  const tmp = join(stateDir, `.checkin.json.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw err;
  }
}

/** The store's path — exposed for tests that assert on the file itself. */
export function checkinStorePath(stateDir: string): string {
  return join(stateDir, CHECKIN_FILE);
}
