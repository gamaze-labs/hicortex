/**
 * #688 step 4 (PR M) — the check-in client: the one call that ASKS the
 * issuing service for a signed reply.
 *
 * The package could already VERIFY a signed reply and apply it to the lease
 * store (step 2), but nothing asked for one. This module is the asking side,
 * in three pieces the daemon and the command share:
 *
 *   - `runCheckin(deps)` — ONE attempt, SINGLE-FLIGHT under `checkin.lock`
 *     (state-lock.ts — the capture lock generalized; two check-ins at the
 *     same instant serialize instead of dropping each other's writes): build
 *     the six-field payload, POST it to `<address>/check-in`, and act on
 *     exactly one answer shape (200 with `{"reply": "<token>"}`); verify
 *     against the injected trust set plus the store's own distrust list,
 *     apply through the frozen `applyCheckinReply`, and record the outcome
 *     in checkin.json. Anything else — every unsigned error answer, a body
 *     that is not the service's shape, a reply that does not verify, no
 *     answer at all — changes NOTHING: the class is recorded and the next
 *     scheduled fire does the asking again. The client never retries inside
 *     a window; a 429's `retry-after` is advice it declines.
 *   - `scheduleCheckins(deps)` — the daemon's timer, restart-proof: at boot
 *     it reads the LAST recorded attempt (checkin.json) and arms either the
 *     short boot delay (no attempt, or one that ended
 *     `CHECKIN_FIRE_FLOOR_MS` ago or earlier) or the remainder of the
 *     interval; after every fire it re-arms at the full interval. Both with
 *     jitter, so a fleet of installs does not hit the service in one
 *     synchronized wave.
 *   - `formatCheckinOutcome(outcome)` — the outcome's human line(s), the ONE
 *     wording every surface prints (the command, the daemon's log line).
 *
 * Nothing here ENFORCES anything (the enforcement switch is a later step's,
 * and only the predicate's own module reads it), and the shipped trust set
 * is the owner's three public halves (#805) — an answer signed by any other
 * key is refused `unknown_skid`; before any key is issued there is nothing
 * to verify and nothing changes.
 *
 * The check-in's state is a file of its OWN — checkin.json
 * (checkin-store.ts) — never state.json, which the daemon and the nightly
 * read-modify-write without a lock; state.json is only READ (the licence
 * acceptance). CHANNEL SEPARATION: the request's `install_id` is a dedicated
 * random identifier in checkin.json — never the config's `agentId` and never
 * the statistics ping's identifier, so the key channel and the statistics
 * channel stay separate in both directions (pinned by the guard family's own
 * channel-separation scan).
 *
 * Every dependency is injected — the transport (so no test needs a network),
 * the clock, the trust set, the counts, the lock, the timers, the randomness
 * — the repository's pure-core-thin-I/O discipline. The production transport
 * is undici's own fetch with an `EnvHttpProxyAgent` dispatcher (the standard
 * proxy environment variables are honoured on the ONE call the package makes
 * to the licensing service), made for the attempt and closed after it.
 */

import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetch as undiciFetch, EnvHttpProxyAgent } from "undici";
import type Database from "better-sqlite3";
import { KEY_ID_PATTERN, verifyCheckinReply, type LeaseRefusal, type SigningKey, type VerifiedCheckinReply } from "./lease-format.js";
import {
  leaseDaysLine,
  FREE_ROW_APPLIES,
  SERVICE_UNREACHABLE,
  SERVICE_UNKNOWN_KEY,
  SERVICE_COULD_NOT_ANSWER,
  ANSWER_UNVERIFIED,
  ADDRESS_REFUSED,
  REVOKED_LINE,
  UNEXPECTED_SENT,
  UNEXPECTED_NOT_SENT,
  triesAgainLine,
  installLimitLines,
  trialEndedLine,
  trialDropLine,
} from "./date-words.js";
import { SHIPPED_SIGNING_KEYS } from "./lease-keys.js";
import {
  applyCheckinReply,
  currentLeaseStatus,
  emptyLeaseStore,
  readLeaseStore,
  writeLeaseStore,
  type LeaseStore,
} from "./lease-store.js";
import { loadState } from "./state.js";
import { LICENSE_ACCEPTANCE_VERSION as LICENSE_ACCEPTED_STRING } from "./license-acceptance.js";
import { activeAgentIds } from "./observed-agents.js";
import { activeSpaces, resolveSpaces } from "./spaces.js";
import { acquireCheckinLock, StateLockError } from "./state-lock.js";
import {
  readCheckinStore,
  writeCheckinStore,
  type CheckinRecord,
  type CheckinStore,
} from "./checkin-store.js";

// ---------------------------------------------------------------------------
// Calibration-style constants (one value, one definition, one provenance)
// ---------------------------------------------------------------------------

/** The check-in interval: once a day. The service's rate window (60 s per
 *  address) is invisible at this cadence. */
export const CHECKIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The jitter around every armed fire, both signs: a fleet of installs that
 *  all booted from the same image must not check in as one wave. */
export const CHECKIN_JITTER_MS = 60 * 60 * 1000;

/** How stale the last recorded attempt must be before boot arms the SHORT
 *  delay: below this, the remainder of the interval is honoured instead (a
 *  restart must not turn one daily check-in into one per boot). */
export const CHECKIN_FIRE_FLOOR_MS = 6 * 60 * 60 * 1000;

/** The boot delay's ceiling: no attempt recorded (or one at/older than the
 *  floor) arms after a random 0–5 minutes, so a fleet restart spreads the
 *  catch-up asks without delaying any single install's first lease by a day. */
export const CHECKIN_BOOT_DELAY_MAX_MS = 5 * 60 * 1000;

/** The one attempt's whole-call timeout. A licensing service that does not
 *  answer in ten seconds is not answering; the next fire asks again. */
export const CHECKIN_TIMEOUT_MS = 10_000;

/** The answer-body bound: the reply token is a few hundred bytes, so 256 KB
 *  is deliberately ample — and a body past it is `unexpected`, never read to
 *  the end (the production transport stops reading at the bound). */
export const CHECKIN_MAX_ANSWER_BYTES = 256 * 1024;

/** Where the issuing service lives; overridable per install with the
 *  `checkinUrl` config key. `https` for every host except a loopback one
 *  (localhost, 127.0.0.0/8, ::1), which may use `http` — a local test or a
 *  soak machine must be able to point at a loopback copy of the service
 *  without a certificate rig. */
export const DEFAULT_CHECKIN_URL = "https://keys.hicortex.gamaze.com";

/** The single-flight lock: a different FILE from the nightly's `capture.lock`
 *  (the two never block each other), an age limit far beyond one attempt
 *  (which the 10 s timeout bounds), and a wait that lets a hand-run check-in
 *  sit out a coincidental overlap with the daemon's timer instead of being
 *  refused. Moved to state-lock.ts (the lock module) when the manual lease
 *  import joined the lock's holders — re-exported here under the names this
 *  module always used. */
export { CHECKIN_LOCK_FILE, CHECKIN_LOCK_TTL_MS, CHECKIN_LOCK_WAIT_MS } from "./state-lock.js";

// ---------------------------------------------------------------------------
// The payload — exactly six fields, in the wire's order
// ---------------------------------------------------------------------------

/** The request body, §"the wire": six fields, no more, no fewer. */
export interface CheckinPayload {
  key_id: string;
  install_id: string;
  v: string;
  agents: number;
  spaces: number;
  license_accepted: string | null;
}

/**
 * Build the payload. `licenseAccepted` takes state.json's RAW stored value and
 * normalizes it here: exactly `{version: "Hicortex License 1.0", at: <ISO>}`
 * sends the literal string, every other shape (absent, a plain string, a
 * stored date, a different version, a malformed `at`) sends `null`. No date
 * ever rides the wire — `at` proves the acceptance happened, it is not sent.
 */
export function buildCheckinPayload(input: {
  keyId: string;
  installId: string;
  version: string;
  agents: number;
  spaces: number;
  /** state.json's raw `licenseAccepted` value. */
  licenseAccepted: unknown;
}): CheckinPayload {
  return {
    key_id: input.keyId,
    install_id: input.installId,
    v: input.version,
    agents: input.agents,
    spaces: input.spaces,
    license_accepted: acceptedLicenseString(input.licenseAccepted),
  };
}

/** The literal acceptance string, or null (see `buildCheckinPayload`). */
function acceptedLicenseString(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== LICENSE_ACCEPTED_STRING) return null;
  if (typeof value.at !== "string" || Number.isNaN(Date.parse(value.at))) return null;
  return LICENSE_ACCEPTED_STRING;
}

// ---------------------------------------------------------------------------
// The installation identifier — its own, on both channels
// ---------------------------------------------------------------------------

/** The stored id's length bounds (the service's own request validation): a
 *  value outside them is replaced by a fresh one before use, so a corrupted
 *  or hand-mangled field can never make the request unrepresentable. */
const INSTALL_ID_MIN_CHARS = 8;
const INSTALL_ID_MAX_CHARS = 64;

/** A stored identifier that can be sent; null when out of bounds (a fresh
 *  one is then made and kept — under the lock, so two first attempts can
 *  never make two identifiers). */
function usableInstallId(store: CheckinStore): string | null {
  const current = store.installId;
  if (typeof current === "string" && current.length >= INSTALL_ID_MIN_CHARS && current.length <= INSTALL_ID_MAX_CHARS) {
    return current;
  }
  return null;
}

/**
 * The identifier EVERY attempt uses — installation IDENTITY, not licence
 * state (the coordinator's ruling, fix round 2): created on first need,
 * PERSISTED to checkin.json at once, and then sent by the probe, the switch
 * and the daily check-in alike. Before the ruling, an attempt that reached
 * the service without switching (a refused probe) carried a fresh identifier
 * and recorded nothing — so each retry counted as a new installation against
 * the key's sharing limit, and a user retrying three times locked their own
 * key out. "Nothing is written before a verified reply" keeps applying to
 * the licence state (the configuration key, the lease, the outcome record) —
 * never to the identifier.
 *
 * Caller's invariant: the check-in's lock is held (every caller reaches here
 * under it), so two first attempts can never make two identifiers, and the
 * immediate write cannot race another writer of the file. An UNREADABLE file
 * never reaches this function — that attempt fails `state_unreadable` and
 * the file is left alone.
 */
function ensureInstallId(deps: CheckinDeps, read: ReturnType<typeof readCheckinStore>): string {
  if (read.kind === "store") {
    const usable = usableInstallId(read.store);
    if (usable !== null) return usable;
  }
  const installId = randomUUID();
  // Persisted BEFORE the request goes out: the outcome record is licence
  // state and may never be written; the identifier is identity and is. A
  // readable store with an out-of-bounds value keeps its last record — only
  // the unusable identifier is replaced.
  writeCheckinStore(deps.stateDir, {
    v: 1,
    installId,
    lastCheckin: read.kind === "store" ? read.store.lastCheckin : null,
  });
  return installId;
}

// ---------------------------------------------------------------------------
// The counts — the same numbers the limits resolver consumes
// ---------------------------------------------------------------------------

/** The two counts the request carries: non-negative whole numbers. */
export interface CheckinCounts {
  agents: number;
  spaces: number;
}

/**
 * Read the counts from an OPEN database and the config: the active-agent
 * count (`activeAgentIds`, the edition limit's own `used` source) and the
 * active-space count (the spaces module's own reader, archived excluded) —
 * the same functions the limits resolver consumes, so the service is told
 * exactly what the install would itself enforce against.
 */
export function readCheckinCounts(
  db: Database.Database,
  config: Record<string, unknown> | null,
): CheckinCounts {
  return {
    agents: activeAgentIds(db).size,
    spaces: configSpaceCount(config),
  };
}

/** The active-space count from the config alone — the spaces module's own
 *  reader needs no database, so an installation whose store does not exist
 *  yet still reports its true (configured) number. */
export function configSpaceCount(config: Record<string, unknown> | null): number {
  return activeSpaces(resolveSpaces(config).spaces).length;
}

// ---------------------------------------------------------------------------
// The version — read the way `hicortex --version` reads it
// ---------------------------------------------------------------------------

/**
 * The installed package version, from the package.json next to the running
 * code (the `--version` handler's own read). Unreadable (a source-tree run
 * under a loader without `__dirname`) degrades to the literal "unknown" —
 * still a valid `v` on the wire, never a thrown boot.
 */
export function checkinVersion(): string {
  try {
    return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")).version as string;
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------------------
// The transport — injectable; the production choice is undici + proxy env
// ---------------------------------------------------------------------------

/** One call's exact shape: the method, the headers, the body, the timeout. */
export interface CheckinCall {
  url: string;
  method: "POST";
  headers: { "content-type": string };
  body: string;
  timeoutMs: number;
}

/** The transport's answer: the service answered (status + body + the headers
 *  worth naming), the body was past the bound, or there was no answer at all
 *  (no route, a name that does not resolve, a timeout, a broken connection). */
export type CheckinTransportResult =
  | { kind: "answered"; status: number; headers: Record<string, string>; body: string }
  | { kind: "too-large" }
  | { kind: "no-answer" };

export type CheckinTransport = (call: CheckinCall) => Promise<CheckinTransportResult>;

/** What the production transport needs from an HTTP stack (so tests can pin
 *  the production choice by identity without opening a connection). */
export interface CheckinHttp {
  fetch(url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    dispatcher: unknown;
    /** Redirects are ERRORS, never followed (see `makeCheckinTransport`). */
    redirect: "error";
  }): Promise<{
    status: number;
    headers: { get(name: string): string | null };
    body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> } } | null;
  }>;
  newAgent(): { close(): Promise<void> | void };
}

/** The production HTTP stack: undici's own fetch with an EnvHttpProxyAgent —
 *  the standard proxy environment variables are honoured on the one call the
 *  package makes to the licensing service. */
export const PRODUCTION_CHECKIN_HTTP: CheckinHttp = {
  fetch: (url, init) => undiciFetch(url, init as Parameters<typeof undiciFetch>[1]),
  newAgent: () => new EnvHttpProxyAgent(),
};

/**
 * Build the transport. The agent is made for the attempt and closed after it.
 * The call's options are exactly the method, the headers, the body, the
 * signal, the dispatcher and `redirect: "error"` — nothing that weakens
 * certificate checking. REDIRECTS ARE ERRORS, never followed: a 307/308
 * would re-send the whole body (the key id and the installation identifier)
 * to wherever a server or proxy points, including plain http — bypassing the
 * address rule — so the fetch refuses them and the outcome is `unreachable`
 * (fix round 1, review finding A). The answer's body is read up to
 * `CHECKIN_MAX_ANSWER_BYTES` and no further; a longer body is refused
 * without being buffered.
 */
export function makeCheckinTransport(http: CheckinHttp = PRODUCTION_CHECKIN_HTTP): CheckinTransport {
  return async (call) => {
    const agent = http.newAgent();
    try {
      const response = await http.fetch(call.url, {
        method: call.method,
        headers: call.headers,
        body: call.body,
        signal: AbortSignal.timeout(call.timeoutMs),
        dispatcher: agent,
        redirect: "error",
      });
      const read = await readBounded(response.body, CHECKIN_MAX_ANSWER_BYTES);
      if (!read.ok) return { kind: "too-large" };
      // Only the advice header is surfaced, and deliberately never acted on:
      // the client does not retry inside a window, so retry-after changes
      // nothing — it is carried for the record's closed vocabulary only.
      const headers: Record<string, string> = {};
      const retryAfter = response.headers.get("retry-after");
      if (retryAfter !== null) headers["retry-after"] = retryAfter;
      return { kind: "answered", status: response.status, headers, body: read.text };
    } catch {
      return { kind: "no-answer" };
    } finally {
      await Promise.resolve(agent.close()).catch(() => {
        /* the attempt is over either way */
      });
    }
  };
}

/** Read a body up to `max` bytes; past it, stop reading and refuse. */
async function readBounded(
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> } } | null,
  max: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  if (body === null) return { ok: true, text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value!.length;
    if (size > max) {
      // Stop reading at the bound: the peer's stream is cancelled best-effort
      // and the over-long body is refused without being buffered.
      reader.cancel?.().catch(() => {
        /* the peer's stream is not ours to wait on */
      });
      return { ok: false };
    }
    chunks.push(value!);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf-8") };
}

// ---------------------------------------------------------------------------
// Outcomes, failures, notes — the record's closed vocabularies
// ---------------------------------------------------------------------------

/** The service's own error answers, by the status that carries them. */
export type CheckinServiceError =
  | "bad_request"
  | "unknown_key"
  | "method_not_allowed"
  | "payload_too_large"
  | "rate_limited"
  | "internal"
  | "store_unavailable";

const SERVICE_ANSWERS: ReadonlyMap<number, CheckinServiceError> = new Map([
  [400, "bad_request"],
  [404, "unknown_key"],
  [405, "method_not_allowed"],
  [413, "payload_too_large"],
  [429, "rate_limited"],
  [500, "internal"],
  [503, "store_unavailable"],
]);

/** Every failure class the record can hold: `unreachable` (no answer),
 *  `unexpected` (anything that is not the service's own answer — including a
 *  local failure to read the counts), `bad_address` (the configured check-in
 *  address is neither https nor a loopback http address), the service's error
 *  classes, and the verifier's typed refusals. TWO classes are OUTCOME
 *  classes but never recorded ones: `busy` (another check-in held the lock —
 *  the holder owns the record) and `state_unreadable` (checkin.json exists
 *  but cannot be understood — the file that would hold the record is exactly
 *  the file left alone). */
export type CheckinFailure =
  | "unreachable"
  | "unexpected"
  | "bad_address"
  | "busy"
  | "state_unreadable"
  | "no_key"
  | CheckinServiceError
  | LeaseRefusal;

/** The service's note vocabulary; an unknown note string is recorded as
 *  `unknown` (a closed vocabulary, never a free-text echo of the wire). */
const KNOWN_NOTES: ReadonlySet<string> = new Set(["install_limit", "renewed", "trial_active", "trial_ended", "revoked"]);

/** The raw note an unknown note may keep beside it: at most 64 characters of
 *  printable text (U+0020–U+007E) — for support, never more. */
const NOTE_RAW_MAX_CHARS = 64;

function printableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/** The normalized note, plus the bounded raw string of an unknown one. */
function normalizeNote(raw: string | undefined): { note: string | null; noteRaw?: string } {
  if (raw === undefined) return { note: null };
  if (KNOWN_NOTES.has(raw)) return { note: raw };
  const bounded = raw.length <= NOTE_RAW_MAX_CHARS && printableAscii(raw) ? raw : undefined;
  return { note: "unknown", ...(bounded !== undefined ? { noteRaw: bounded } : {}) };
}

/** The lease the store now holds, as the outcome's line needs it. */
export interface CheckinLeaseView {
  edition: string;
  validUntil: string | null;
  /** Whole days from the effective now to expiry (the read model's own
   *  number, floor semantics, rollback floor included). */
  daysRemaining: number | null;
  /** The edition the install drops to when this lease's window passed — the
   *  trial's shape (a Business lease naming an after-edition IS the trial). */
  afterEdition: string | null;
}

/**
 * One attempt's outcome. The failure arm carries `sent` — whether a request
 * went out — because the COMMAND's exit table separates "no attempt was
 * made" (a refused address, no honest counts) from "no verified reply"
 * (everything that asked and did not get one). The success arm carries
 * everything the outcome line and the record need; and NOTHING in either
 * ever carries the key, an address, or a response body.
 */
export type CheckinOutcome =
  | {
      ok: true;
      /** When the attempt ended (the injected clock). */
      at: string;
      /** The signed note, normalized; null when the reply carried none. */
      note: string | null;
      /** The raw note string of an unknown note (bounded), for support. */
      noteRaw?: string;
      /** True only when a lease arrived and verified. */
      lease: boolean;
      /** True when the reply revoked this installation's key. */
      revoked: boolean;
      /** The lease the store now holds (the arrived one, or the verified one
       *  a reply without a lease left standing); null when keyless. */
      leaseView: CheckinLeaseView | null;
      /** Whether the store holds a lease token after the apply. */
      holdsLease: boolean;
    }
  | { ok: false; at: string; failure: CheckinFailure; sent: boolean };

// ---------------------------------------------------------------------------
// One attempt — single-flight under the lock
// ---------------------------------------------------------------------------

export interface CheckinDeps {
  stateDir: string;
  config: Record<string, unknown> | null;
  now(): Date;
  /** Defaults to `checkinVersion()` (the `--version` read). */
  version?: string;
  transport: CheckinTransport;
  /** Always injected at the call site in tests; defaults to the shipped
   *  anchors. A trust anchor is never an environment override. */
  trustedKeys?: readonly SigningKey[];
  /** The counts, read at attempt time. Null = no honest numbers (a database
   *  that cannot be opened) — the request is then NOT made; the failure is
   *  recorded as `unexpected` and no made-up number ever rides the wire. */
  readCounts(): Promise<CheckinCounts | null>;
  /** The single-flight lock, injectable like every other dependency (the
   *  capture code injects `acquireLock`; same seam). */
  acquireLock?: (stateDir: string) => Promise<(() => void) | null>;
}

/** The configured key id, when `config.licenseKey` matches the id shape —
 *  null otherwise (keyless installations check in nowhere). */
export function configuredKeyId(config: Record<string, unknown> | null): string | null {
  const value = config?.licenseKey;
  return typeof value === "string" && KEY_ID_PATTERN.test(value) ? value : null;
}

/** A loopback host, by the URL parser's own hostname (never a string
 *  search): `localhost` exactly (no subdomain), `::1` (the parser keeps the
 *  IPv6 brackets in `hostname`, so both spellings), or an IPv4 address in
 *  127.0.0.0/8. A look-alike domain (`127.0.0.1.example.com`) is not an IP
 *  address and never passes. */
function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost") return true;
  if (hostname === "::1" || hostname === "[::1]") return true;
  if (isIP(hostname) === 4) {
    const firstOctet = Number(hostname.split(".")[0]);
    return firstOctet === 127;
  }
  return false;
}

/**
 * The check-in address: the `checkinUrl` override when it is an https
 * address — or an http address whose host is loopback — else the default.
 * Anything else (http on any other host, a scheme that is neither, a value
 * that does not parse, a non-string) is REFUSED — null — and no call is
 * made; the failure is recorded `bad_address`. An empty string reads as
 * unset (the config family's clear-spelling).
 */
export function resolveCheckinUrl(config: Record<string, unknown> | null): string | null {
  const override = config?.checkinUrl;
  if (override === undefined || override === null || override === "") return DEFAULT_CHECKIN_URL;
  if (typeof override !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(override);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:") return override.replace(/\/+$/, "");
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return override.replace(/\/+$/, "");
  return null;
}

/**
 * ONE attempt, single-flight. Never throws for an expected failure — every
 * refusal, every unreachable service, every bad body is an outcome. Not
 * acquiring the lock within the wait is `busy`: no request, nothing written,
 * nothing recorded (the holder of the lock owns the record). An unexpected
 * error (a local I/O failure mid-attempt) is recorded as `unexpected` and
 * RETURNED when the record landed (fix round 1, finding B: an attempt that
 * was sent must answer by the table, never as a thrown error); only when the
 * record itself could not be written is the failure RETHROWN — wrapped so
 * the command can still answer by the table (`sent` decides 3 or 1).
 */
export async function runCheckin(deps: CheckinDeps): Promise<CheckinOutcome> {
  const keyId = configuredKeyId(deps.config);
  if (keyId === null) {
    // A REAL outcome now (PR T2): the daemon's timer is armed in server mode
    // whatever the boot-time configuration held and re-reads the
    // configuration at every tick, so a keyless tick is the scheduler's
    // normal case — the class is in the closed vocabulary, recorded nowhere
    // and printed nowhere (no attempt happened, so no outcome is written;
    // the scheduler answers its own no-attempt silence before calling).
    return { ok: false, at: deps.now().toISOString(), failure: "no_key", sent: false };
  }

  // The lock is held for the WHOLE attempt — taken before the lease store and
  // checkin.json are read, released after they are written — so the
  // identifier is made AND PERSISTED under it (two first attempts can never
  // make two identifiers; fix round 2: identity, not licence state) and every
  // read-modify-write of the check-in's files is serialized, including a
  // refused address's or a counts failure's record.
  const acquire = deps.acquireLock ?? acquireCheckinLock;
  let release: (() => void) | null;
  try {
    release = await acquire(deps.stateDir);
  } catch (err) {
    // #822: the lock file cannot be created (full or read-only disk, ...).
    // No lock held, so no attempt: an unsent `unexpected`, with the cause on
    // stderr (nothing is recorded — the record is written under the lock).
    if (!(err instanceof StateLockError)) throw err;
    console.error(`[hicortex] check-in not attempted — ${err.message}`);
    return { ok: false, at: deps.now().toISOString(), failure: "unexpected", sent: false };
  }
  if (release === null) {
    return { ok: false, at: deps.now().toISOString(), failure: "busy", sent: false };
  }

  // Whether the request went out — the exit table's divider between "no
  // attempt was made" and "no verified reply" when an internal error strikes.
  const progress = { sent: false };
  try {
    return await attemptUnderLock(deps, keyId, progress);
  } catch (err) {
    const failure: CheckinOutcome = { ok: false, at: deps.now().toISOString(), failure: "unexpected", sent: progress.sent };
    try {
      const read = readCheckinStore(deps.stateDir);
      if (read.kind === "unreadable") {
        // The file that would hold the record is the one left alone.
        throw err;
      }
      const id = read.kind === "store" ? usableInstallId(read.store) ?? randomUUID() : randomUUID();
      recordOutcome(deps, id, failure);
      return failure; // recorded → answered, never rethrown
    } catch {
      // The record could not be written: rethrow, carrying the outcome so
      // the command answers by the table instead of a bare exit 1.
      throw new CheckinInternalError(err instanceof Error ? err.message : String(err), failure);
    }
  } finally {
    release();
  }
}

/** The failure arm of the outcome — what an internal error carries. */
export type CheckinFailureOutcome = Extract<CheckinOutcome, { ok: false }>;

/** An unexpected internal failure whose outcome could NOT be recorded — the
 *  rethrow carries the outcome so `sent` still decides the exit code. */
export class CheckinInternalError extends Error {
  readonly outcome: CheckinFailureOutcome;
  constructor(message: string, outcome: CheckinFailureOutcome) {
    super(message);
    this.name = "CheckinInternalError";
    this.outcome = outcome;
  }
}

/** The production lock: `checkin.lock`, 15-minute age limit, 15-second wait —
 *  the state-lock module's own named lock since the manual import joined its
 *  holders (kept under this name for every importer). */
export { acquireCheckinLock as defaultAcquireCheckinLock } from "./state-lock.js";

/** One ask's classified answer: a failure outcome, or a 200 body that is the
 *  service's reply shape. */
type AskAnswer = { kind: "failed"; outcome: CheckinFailureOutcome } | { kind: "reply"; token: string };

/**
 * The ASK half of an attempt — everything from the check-in state's read to
 * the classified answer, shared by the applied attempt (`runCheckin`) and the
 * key path's probe (`enterLicenseKey` below): the SAME request the daemon
 * makes (the same installation identifier, the same counts), asked with
 * `keyId`. `record` decides whether a classified FAILURE is written into
 * checkin.json: the applied attempt records every outcome; the key path
 * records nothing but a successful switch (the installation's key did not
 * change, so the record's story would be a lie). The IDENTIFIER is not the
 * record's business: it is ensured and persisted whatever the outcome (see
 * `ensureInstallId`). `state_unreadable` is never recorded — the file that
 * would hold the record is the one left alone.
 */
async function askForReply(
  deps: CheckinDeps,
  keyId: string,
  progress: { sent: boolean },
  record: boolean,
): Promise<{ installId: string; answer: AskAnswer }> {
  // The check-in's own file FIRST (amendment 2): a file that exists but
  // cannot be understood fails the attempt outright — no request, the file
  // left exactly as it is, nothing recorded. The identifier is never made
  // again while the file exists.
  const read = readCheckinStore(deps.stateDir);
  if (read.kind === "unreadable") {
    return {
      installId: "",
      answer: { kind: "failed", outcome: { ok: false, at: deps.now().toISOString(), failure: "state_unreadable", sent: false } },
    };
  }
  // Identity, not licence state: made and persisted here (under the lock),
  // whatever the attempt's outcome turns out to be — a refused probe that
  // counts as a NEW installation would lock the user's own key out.
  const installId = ensureInstallId(deps, read);

  const failure = (kind: CheckinFailure, sent: boolean): AskAnswer => {
    const outcome: CheckinFailureOutcome = { ok: false, at: deps.now().toISOString(), failure: kind, sent };
    if (record) recordOutcome(deps, installId, outcome);
    return { kind: "failed", outcome };
  };

  const address = resolveCheckinUrl(deps.config);
  if (address === null) {
    return { installId, answer: failure("bad_address", false) };
  }
  const counts = await deps.readCounts();
  if (counts === null) {
    // The database could not be opened: what `hicortex status` does in that
    // case (names the error, shows no numbers) is the request's rule too — no
    // request with made-up numbers.
    return { installId, answer: failure("unexpected", false) };
  }

  const payload = buildCheckinPayload({
    keyId,
    installId,
    version: deps.version ?? checkinVersion(),
    agents: counts.agents,
    spaces: counts.spaces,
    licenseAccepted: loadState(deps.stateDir).licenseAccepted,
  });

  progress.sent = true; // the request is going out — from here the table's
                        // "no verified reply" arm applies, whatever fails next
  const answer = await deps.transport({
    url: `${address}/check-in`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    timeoutMs: CHECKIN_TIMEOUT_MS,
  });

  if (answer.kind === "no-answer") {
    return { installId, answer: failure("unreachable", true) };
  }
  if (answer.kind === "too-large") {
    return { installId, answer: failure("unexpected", true) };
  }

  // The only answer acted on: 200 with {"reply": "<token>"}.
  if (answer.status === 200) {
    const token = parseReplyToken(answer.body);
    if (token !== null) {
      return { installId, answer: { kind: "reply", token } };
    }
    return { installId, answer: failure("unexpected", true) };
  }

  // The service's own unsigned answers, each carrying exactly its class.
  const expected = SERVICE_ANSWERS.get(answer.status);
  if (expected !== undefined && parseErrorClass(answer.body) === expected) {
    return { installId, answer: failure(expected, true) };
  }
  return { installId, answer: failure("unexpected", true) };
}

async function attemptUnderLock(deps: CheckinDeps, keyId: string, progress: { sent: boolean }): Promise<CheckinOutcome> {
  const { installId, answer } = await askForReply(deps, keyId, progress, true);
  if (answer.kind === "failed") return answer.outcome;
  return applyVerifiedPath(deps, keyId, answer.token, installId);
}

// ---------------------------------------------------------------------------
// Entering a key — probe first, switch on proof (#688 step 4, PR N)
// ---------------------------------------------------------------------------

/** The result of entering a key: which arm of the command's table the attempt
 *  landed in, with the outcome whose lines every surface prints. */
export type LicenseKeyResult =
  /** No request went out (busy, a refused address, the state file, no honest
   *  counts) — the exit table's 1 arm. */
  | { kind: "no-attempt"; outcome: CheckinOutcome }
  /** The service was asked and nothing was switched: an unverified answer, a
   *  service error, or a VERIFIED refusal (install_limit, revoked) — the 2/3
   *  arm, decided by the outcome. */
  | { kind: "asked"; outcome: CheckinOutcome }
  /** A verified reply carrying a lease was applied: the configuration key and
   *  the store were written together, under the lock, and the outcome is
   *  recorded — the 0 arm. */
  | { kind: "switched"; outcome: CheckinOutcome }
  /** The switch LANDED (the configuration and the store are written) but the
   *  outcome record could not be persisted — the command says the key was
   *  switched and only the record failed; the exit code is unchanged (a
   *  verified reply was applied). */
  | { kind: "switched-unrecorded"; outcome: CheckinOutcome }
  /** The configuration was written and the STORE write then failed: the key is
   *  set and no lease is held (keyless until the next successful check-in) —
   *  the loud line's arm, exit 3. */
  | { kind: "key-without-lease" };

/** The switch's one outside write: the configuration's key row. Injected so
 *  this module never imports the installer (whose execute step calls back into
 *  the command family) — the ONLY configuration writer is the injected
 *  callback, and it runs FIRST, before the store. */
export interface LicenseKeyApply {
  writeConfigKey(keyId: string): void;
}

/**
 * Enter a key — the probe-first flow, ONE function shared by the command and
 * the installer's question. The whole thing runs under the check-in lock (the
 * same lock, the same wait as any attempt), in two steps:
 *
 *   1. PROBE — one check-in WITH the new key: the same request the daemon
 *      makes (the same installation identifier, the same counts), the reply
 *      verified with the new key as the expected key. No configuration write,
 *      no store write, and nothing recorded: this ask is a REAL check-in for
 *      the service (the check that verifies a fresh free key IS its first
 *      use — the trial starts there), but the installation's key has not
 *      changed, so its record keeps telling the truth.
 *   2. SWITCH — only on a verified reply that carries a lease (and does not
 *      revoke the key being entered): read the store as it is NOW, write the
 *      configuration key, then `applyCheckinReply(storeNow, reply)` through
 *      the lease store's writer, and record the outcome as any applied
 *      attempt is. A refusal, an unverified answer, an unreachable service —
 *      everything else changes nothing.
 *
 * Between the two writes: if the store write fails after the configuration
 * was written, the key is set with no lease held and the result is
 * `key-without-lease` — the command says so loudly and the next successful
 * check-in repairs the store.
 */
export async function enterLicenseKey(
  deps: CheckinDeps,
  keyId: string,
  apply: LicenseKeyApply,
): Promise<LicenseKeyResult> {
  const acquire = deps.acquireLock ?? acquireCheckinLock;
  let release: (() => void) | null;
  try {
    release = await acquire(deps.stateDir);
  } catch (err) {
    // #822: as in runCheckin — no lock held, nothing probed or switched.
    if (!(err instanceof StateLockError)) throw err;
    console.error(`[hicortex] license key not entered — ${err.message}`);
    return { kind: "no-attempt", outcome: { ok: false, at: deps.now().toISOString(), failure: "unexpected", sent: false } };
  }
  if (release === null) {
    return { kind: "no-attempt", outcome: { ok: false, at: deps.now().toISOString(), failure: "busy", sent: false } };
  }
  try {
    // The probe: the same ask an attempt makes, recording nothing.
    const progress = { sent: false };
    const { installId, answer } = await askForReply(deps, keyId, progress, false);
    if (answer.kind === "failed") {
      return { kind: answer.outcome.sent ? "asked" : "no-attempt", outcome: answer.outcome };
    }

    const now = deps.now();
    const storeNow = readLeaseStore(deps.stateDir) ?? emptyLeaseStore(now);
    const verified = verifyReplyToken(deps, keyId, answer.token, storeNow);
    if (!verified.ok) {
      // The answer could not be verified (a key the shipped set does not
      // name, or no key issued yet).
      return { kind: "asked", outcome: { ok: false, at: deps.now().toISOString(), failure: verified.refusal, sent: true } };
    }
    const leaseArrived = verified.lease !== null && verified.lease.ok;
    // A reply that revokes the key being entered while issuing for it is
    // contradictory (the verifier's own rule): the refusal stands and nothing
    // is switched — recorded, like every refusal the probe meets, as nothing.
    if (!leaseArrived || verified.payload.revoke_keys.includes(keyId)) {
      const revoked = replyRevoked(verified, keyId, storeNow);
      return { kind: "asked", outcome: verifiedOutcome(deps, verified, leaseArrived, revoked) };
    }

    // The switch: the configuration FIRST, then the frozen apply through the
    // store's writer — a key with no lease reads keyless, never the reverse.
    apply.writeConfigKey(keyId);
    try {
      writeLeaseStore(deps.stateDir, applyCheckinReply(storeNow, verified, now));
    } catch {
      // Between the two writes. The failure is recorded best-effort (the
      // record is the check-in's own file, not the one that just failed);
      // the loud line is the command's answer either way.
      try {
        recordOutcome(deps, installId, { ok: false, at: deps.now().toISOString(), failure: "unexpected", sent: true });
      } catch {
        /* the loud line stands on its own */
      }
      return { kind: "key-without-lease" };
    }
    // The switch has landed — a failure from here on is a RECORD failure,
    // never "nothing was switched": the key is in the configuration and the
    // lease is in the store, and the operator must be told exactly that.
    const outcome = verifiedOutcome(deps, verified, leaseArrived, false);
    try {
      return { kind: "switched", outcome: recordOutcome(deps, installId, outcome) };
    } catch {
      return { kind: "switched-unrecorded", outcome };
    }
  } finally {
    release();
  }
}

/** `{"reply": "<string>"}` — the one 200 body shape; null for anything else. */
function parseReplyToken(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const reply = (parsed as Record<string, unknown>).reply;
  return typeof reply === "string" ? reply : null;
}

/** `{"error": "<class>"}` — null unless the body is exactly that shape. */
function parseErrorClass(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const error = (parsed as Record<string, unknown>).error;
  return typeof error === "string" ? error : null;
}

/** Verify a reply token the way an applied attempt does: the store's own
 *  distrust list and clock high-water ride the verification, and the reply
 *  must name `keyId` — the key the attempt asked with. */
function verifyReplyToken(
  deps: CheckinDeps,
  keyId: string,
  token: string,
  leaseStore: LeaseStore,
): VerifiedCheckinReply {
  return verifyCheckinReply(token, {
    trustedKeys: deps.trustedKeys ?? SHIPPED_SIGNING_KEYS,
    distrustedSkids: new Set(leaseStore.distrusted_skids),
    now: deps.now(),
    lastVerifiedAt: leaseStore.last_verified_at,
    expectedKeyId: keyId,
  });
}

/** `revoked` is true when the reply revoked THIS installation's key — the one
 *  it asked with, or the one the store already holds (the frozen apply clears
 *  a held lease by the store's own key id; a FIRST check-in whose key is
 *  already revoked has no held lease to clear, but the record, the line and
 *  the exit code must still say revoked). */
function replyRevoked(verified: Extract<VerifiedCheckinReply, { ok: true }>, keyId: string, leaseStore: LeaseStore): boolean {
  return (
    verified.payload.revoke_keys.includes(keyId) ||
    (leaseStore.key_id !== null && verified.payload.revoke_keys.includes(leaseStore.key_id))
  );
}

/**
 * The success-arm outcome for a VERIFIED reply — applied or not. The numbers
 * and dates the line needs come from the lease the store holds NOW (the
 * frozen read model, one source of truth): for an applied reply that is the
 * store the apply just wrote; for a reply that was only probed, the store as
 * it stands.
 */
function verifiedOutcome(
  deps: CheckinDeps,
  verified: Extract<VerifiedCheckinReply, { ok: true }>,
  leaseArrived: boolean,
  revoked: boolean,
): CheckinOutcome {
  const trustedKeys = deps.trustedKeys ?? SHIPPED_SIGNING_KEYS;
  const status = currentLeaseStatus(deps.stateDir, { trustedKeys, now: deps.now() });
  const leaseView: CheckinLeaseView | null = leaseArrived && verified.lease !== null && verified.lease.ok
    ? {
        edition: verified.lease.payload.edition,
        validUntil: verified.lease.expiresAt,
        daysRemaining: status.daysRemaining,
        afterEdition: verified.lease.payload.after_edition ?? null,
      }
    : status.present && status.edition !== null
      ? {
          edition: status.edition,
          validUntil: status.expiresAt,
          daysRemaining: status.daysRemaining,
          afterEdition: null,
        }
      : null;
  const { note, noteRaw } = normalizeNote(verified.payload.note);
  return {
    ok: true,
    at: deps.now().toISOString(),
    note,
    ...(noteRaw !== undefined ? { noteRaw } : {}),
    lease: leaseArrived,
    revoked,
    leaseView,
    holdsLease: status.present,
  };
}

/** Verify, apply, and answer the success arm — §"applying a verified reply",
 *  exactly: an absent store starts from `emptyLeaseStore`. */
function applyVerifiedPath(
  deps: CheckinDeps,
  keyId: string,
  token: string,
  installId: string,
): CheckinOutcome {
  const now = deps.now();
  const leaseStore = readLeaseStore(deps.stateDir) ?? emptyLeaseStore(now);
  const verified = verifyReplyToken(deps, keyId, token, leaseStore);
  if (!verified.ok) {
    // The record names the typed refusal; nothing changed anywhere.
    return recordOutcome(deps, installId, { ok: false, at: deps.now().toISOString(), failure: verified.refusal, sent: true });
  }
  const revoked = replyRevoked(verified, keyId, leaseStore);
  const leaseArrived = verified.lease !== null && verified.lease.ok;
  writeLeaseStore(deps.stateDir, applyCheckinReply(leaseStore, verified, now));
  return recordOutcome(deps, installId, verifiedOutcome(deps, verified, leaseArrived, revoked));
}

/**
 * Write the record into checkin.json (never state.json), keeping the
 * installation identifier made under the lock. `busy` and `state_unreadable`
 * never reach here — one is not recorded at all, the other must leave the
 * file alone.
 */
function recordOutcome(deps: CheckinDeps, installId: string, outcome: CheckinOutcome): CheckinOutcome {
  const record: CheckinRecord = outcome.ok
    ? {
        at: outcome.at,
        ok: true,
        note: outcome.note,
        ...(outcome.noteRaw !== undefined ? { noteRaw: outcome.noteRaw } : {}),
        lease: outcome.lease,
        revoked: outcome.revoked,
      }
    : {
        at: outcome.at,
        ok: false,
        failure: outcome.failure,
        // #764 round 2: `sent` rides the record for the `unexpected` class
        // ONLY — the one wording that depends on it, and the surfaces print
        // from this record. Every other failure is byte-for-byte as before.
        ...(outcome.failure === "unexpected" ? { sent: outcome.sent } : {}),
      };
  writeCheckinStore(deps.stateDir, { v: 1, installId, lastCheckin: record });
  return outcome;
}

// ---------------------------------------------------------------------------
// The outcome's line(s) — one wording, every surface
// ---------------------------------------------------------------------------

/** The failures whose line says the service "could not answer": the service's
 *  own error classes (beyond the two with their own wording). `unexpected`
 *  has its own two lines, split by `sent` (fix round 1, finding C) — the
 *  service cannot be blamed for a check-in that never left the machine.
 *  Everything else on the failure arm is a verifier refusal. */
const COULD_NOT_ANSWER: ReadonlySet<string> = new Set([
  "bad_request",
  "method_not_allowed",
  "payload_too_large",
  "rate_limited",
  "internal",
  "store_unavailable",
]);

/** `business` → `Business` (the line's own capitalization of edition ids). */
function editionLabel(edition: string): string {
  return edition.charAt(0).toUpperCase() + edition.slice(1);
}

/** The lease's own line — the leaf's ONE rendering rule (fix round 1b,
 *  item 1: a far-dated lease names the day again, in this file and the read
 *  model through the same code). */
function leaseLine(view: CheckinLeaseView): string {
  return leaseDaysLine(editionLabel(view.edition), view.daysRemaining, view.validUntil);
}

/** The trial's line: `withDate` is the trial_active shape (it names the day
 * the install drops); without it, the first-use shape. Both are the leaf's
 * one rendering — the drop shape is its own builder. */
function trialLine(view: CheckinLeaseView, withDate: boolean): string {
  if (!withDate) return leaseDaysLine(editionLabel(view.edition), view.daysRemaining, view.validUntil, true);
  return trialDropLine(editionLabel(view.edition), view.daysRemaining, view.validUntil, editionLabel(view.afterEdition ?? "registered"));
}

/**
 * The outcome's line(s) — the words every surface prints. Each FAILURE line
 * that asked the service ends with the try-again sentence; the verified
 * lines stand on their own (the install did its asking; there is nothing to
 * retry), and `busy` stands alone (another check-in is running right now).
 */
export function formatCheckinOutcome(
  outcome: CheckinOutcome,
  /** Fix round 1b, item 2: the limits' THREE-VALUED state, passed in by the
   *  caller (the read model owns its derivation; importing it here would
   *  cycle — it imports FROM this module). The free-row clause is spoken in
   *  the Active state only. Defaults to "off" — the fact-only line. */
  limits: "off" | "grace" | "active" = "off",
): string[] {
  if (!outcome.ok) {
    if (outcome.failure === "busy") {
      return ["Another check-in is running. Nothing was sent. (busy)"];
    }
    if (outcome.failure === "bad_address") {
      return [`${ADDRESS_REFUSED} (bad_address)`, triesAgainLine()];
    }
    if (outcome.failure === "state_unreadable") {
      return [
        "The check-in file exists but cannot be read. Nothing was sent, and the file was left alone. (state_unreadable)",
        triesAgainLine(),
      ];
    }
    // The sentence bodies are the leaf's one definition each; the command's
    // own addition is the bracketed CLASS (the spec's diagnosis path). The
    // `unexpected` pair is the leaf's too (#764 round 2: the command's two
    // sentences became the ONE wording for the surfaces as well — the record
    // now says which of the two applies).
    const head =
      outcome.failure === "unreachable"
        ? `${SERVICE_UNREACHABLE} (unreachable)`
        : outcome.failure === "unknown_key"
          ? `${SERVICE_UNKNOWN_KEY} (unknown_key)`
          : outcome.failure === "unexpected"
            ? outcome.sent
              ? `${UNEXPECTED_SENT} (unexpected)`
              : `${UNEXPECTED_NOT_SENT} (unexpected)`
            : COULD_NOT_ANSWER.has(outcome.failure)
              ? `${SERVICE_COULD_NOT_ANSWER} (${outcome.failure})`
              : `${ANSWER_UNVERIFIED} (${outcome.failure})`;
    if (outcome.failure === "unexpected" && !outcome.sent) {
      // The local cause (if any) is named in the warn line, never the key;
      // nothing was sent, so there is nothing to try again about.
      return [head];
    }
    return [head, triesAgainLine()];
  }
  if (outcome.revoked) {
    return [REVOKED_LINE];
  }
  if (outcome.note === "install_limit") {
    return installLimitLines(outcome.holdsLease);
  }
  if (outcome.note === "trial_ended") {
    return [trialEndedLine(editionLabel("registered"))];
  }
  const view = outcome.leaseView;
  if (view === null) {
    // A verified reply that left the install keyless (nothing to issue, no
    // note) — the honest line is the state, not a fabricated edition. Fix
    // round 1b, item 2: the clause is ONE definition (the leaf's) spoken in
    // the ACTIVE state only — never in Off (nothing applies), never in
    // Grace (the window is still open).
    return [limits === "active" ? `No license is held — ${FREE_ROW_APPLIES}.` : "No license is held."];
  }
  if (outcome.note === "trial_active") {
    return [trialLine(view, true)];
  }
  if (view.edition === "business" && view.afterEdition !== null) {
    return [trialLine(view, false)];
  }
  return [leaseLine(view)];
}

/** The command's exit code for an outcome (§4 of amendment 1): 0 = a
 *  verified reply was applied; 1 = no attempt was made (no key, client mode,
 *  `busy`, the address is refused, the database cannot be opened,
 *  `state_unreadable`); 2 = the service answered with a verified refusal;
 *  3 = no verified reply. */
export function checkinExitCode(outcome: CheckinOutcome): number {
  if (outcome.ok) {
    const verifiedRefusal = outcome.revoked || outcome.note === "install_limit" || outcome.note === "trial_ended";
    return verifiedRefusal ? 2 : 0;
  }
  return outcome.sent ? 3 : 1;
}

// ---------------------------------------------------------------------------
// The cadence — restart-proof
// ---------------------------------------------------------------------------

/** A timer the daemon's shutdown can clear. */
export interface CheckinTimerHandle {
  clear(): void;
}

/** The production timer: a timeout that does not keep the process alive. */
export function defaultCheckinDelay(fn: () => void, ms: number): CheckinTimerHandle {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return { clear: () => clearTimeout(timer) };
}

/** Once per process: a configured key value the key path ignores. */
let warnedRetiredKeyValue = false;

/**
 * The one-time boot warn (§6): a `licenseKey` that is a non-empty value
 * failing the id shape gates nothing and checks in nowhere — the operator
 * is told once, never shown the value.
 */
export function warnOnRetiredCheckinKeyValue(config: Record<string, unknown> | null): void {
  const value = config?.licenseKey;
  if (typeof value !== "string" || value === "" || KEY_ID_PATTERN.test(value)) return;
  if (warnedRetiredKeyValue) return;
  warnedRetiredKeyValue = true;
  console.warn(
    "[hicortex] config licenseKey holds a value the key path ignores — no check-ins run until it is replaced (hicortex license key <key>)",
  );
}

export interface ScheduleCheckinDeps {
  /**
   * The configuration AS IT IS NOW, from the configuration home — the
   * licence family's one home (PR T2). Called at boot (the one-time retired
   * warn and the client-mode decision use its FIRST answer) and at EVERY
   * TICK: the key id, the check-in address and the space count all come from
   * the current answer, never from a boot-time snapshot — a key entered by
   * hand on a running daemon is seen without a restart, and a removed key
   * stops checking in. Distinguishes ABSENT from UNREADABLE: an unreadable
   * configuration at tick time means NO attempt and ONE line (never a
   * fallback to any earlier answer).
   */
  readConfig(): CheckinConfigRead;
  stateDir: string;
  /** One attempt, with the configuration the tick just read. */
  attempt(config: Record<string, unknown>): Promise<CheckinOutcome>;
  /**
   * The limits' three-valued state for the tick's one line — the read model's
   * own answer, injected (this module cannot import it: the read model
   * imports from here). Called only AFTER an attempt, once per line; absent
   * means "off" (the fact-only line). PR R, checklist item 7: without it the
   * free-row clause of the Active state never reached the daemon's own line.
   */
  limitsState?(): "off" | "grace" | "active";
  now(): Date;
  random(): number;
  delay(fn: () => void, ms: number): CheckinTimerHandle;
}

/** The reader's three answers: a configuration, no file at all, or a file
 *  that cannot be read as one. */
export type CheckinConfigRead =
  | { kind: "config"; config: Record<string, unknown> }
  | { kind: "absent" }
  | { kind: "unreadable" };

/**
 * Read the configuration home's `config.json` for the check-in — the
 * family's own fail-soft reader (never throws, never repairs): absent is
 * absent (a keyless installation — silent, the normal case); a file that
 * exists but cannot be read or parsed as an object is UNREADABLE (one line,
 * no attempt — an operator's problem, not a fallback's excuse). The daemon's
 * boot-time strict read keeps its own louder contract; this is the tick-time
 * one.
 */
export function readCheckinConfig(home: string): CheckinConfigRead {
  let raw: string;
  try {
    raw = readFileSync(join(home, "config.json"), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unreadable" };
    return { kind: "config", config: parsed as Record<string, unknown> };
  } catch {
    return { kind: "unreadable" };
  }
}

/** Once-per-process warn flag for the tick-time unreadable configuration. */
let warnedUnreadableConfig = false;

/**
 * Arm the daemon's check-in timer. Client mode (the reader's FIRST answer)
 * arms nothing; **in server mode the timer is armed whatever that answer
 * holds** (PR T2): the configuration is re-read at every tick, so a key
 * entered after boot is seen without a restart. Returns the handle for the
 * shutdown handler to clear, or null when nothing is armed.
 *
 * Every tick: read again. No configuration, client mode or no valid key → no
 * attempt and no line (a keyless tick is the normal case); an UNREADABLE
 * configuration → no attempt and ONE line (once per process, the family's
 * own idiom) — never a fallback to an earlier answer, so a removed key stops
 * checking in and a broken one stops loudly. A valid key → the attempt, with
 * THAT configuration.
 *
 * The boot decision reads the LAST recorded attempt from checkin.json, so a
 * restart is just another reader: no attempt (or one that ended
 * `CHECKIN_FIRE_FLOOR_MS` ago or earlier) arms the short catch-up delay; a
 * fresher one arms the remainder of the interval. After every fire —
 * including one whose attempt failed, or was `busy`, or made no attempt —
 * the timer re-arms at the full interval, the jitter re-rolled.
 */
export function scheduleCheckins(deps: ScheduleCheckinDeps): CheckinTimerHandle | null {
  const boot = deps.readConfig();
  const bootConfig = boot.kind === "config" ? boot.config : {};
  warnOnRetiredCheckinKeyValue(bootConfig);
  if (bootConfig.mode === "client") return null;

  let handle: CheckinTimerHandle | null = null;
  let cleared = false;

  /** Uniform jitter in [-CHECKIN_JITTER_MS, +CHECKIN_JITTER_MS]. */
  const jitter = (): number => (deps.random() * 2 - 1) * CHECKIN_JITTER_MS;

  const armNext = (ms: number): void => {
    if (cleared) return;
    handle = deps.delay(() => {
      handle = null;
      void (async () => {
        try {
          const read = deps.readConfig();
          if (read.kind === "unreadable") {
            // No attempt, ONE line per process, never a fallback key.
            if (!warnedUnreadableConfig) {
              warnedUnreadableConfig = true;
              console.warn(
                "[hicortex] license check-in: the configuration could not be read — no attempt was made.",
              );
            }
          } else if (read.kind === "config" && configuredKeyId(read.config) !== null && read.config.mode !== "client") {
            const outcome = await deps.attempt(read.config);
            // One line per attempt — the outcome's own words, never the key.
            console.log(`[hicortex] license check-in: ${formatCheckinOutcome(outcome, deps.limitsState?.() ?? "off").join(" ")}`);
          }
          // Absent, client mode or no valid key: no attempt, nothing written,
          // nothing printed — the keyless tick is the timer's normal case.
        } catch (err) {
          // Fail-soft always: the tick's error is logged and swallowed; the
          // serving paths are untouched. (The record was already written by
          // runCheckin's own catch — the attempt records `unexpected`
          // itself before rethrowing.)
          console.error(
            `[hicortex] license check-in: the attempt failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          armNext(CHECKIN_INTERVAL_MS + jitter());
        }
      })();
    }, ms);
  };

  const read = readCheckinStore(deps.stateDir);
  const last = read.kind === "store" ? read.store.lastCheckin : null;
  const lastMs = last !== null && !Number.isNaN(Date.parse(last.at)) ? Date.parse(last.at) : null;
  const nowMs = deps.now().getTime();
  const elapsed = lastMs === null ? Number.POSITIVE_INFINITY : nowMs - lastMs;
  // A record in the FUTURE (a clock set backwards) counts as "no attempt
  // recorded": the short boot arm, not 24 h plus the skew (fix round 1,
  // finding E — a far-future-dated record must not starve the check-in).
  if (elapsed >= CHECKIN_FIRE_FLOOR_MS || elapsed < 0) {
    armNext(deps.random() * CHECKIN_BOOT_DELAY_MAX_MS);
  } else {
    armNext(Math.max(0, CHECKIN_INTERVAL_MS - elapsed + jitter()));
  }

  return {
    clear: () => {
      cleared = true;
      handle?.clear();
      handle = null;
    },
  };
}
