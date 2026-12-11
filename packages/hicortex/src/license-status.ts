/**
 * #688 step 4 (PR P) — the ONE licence read model: the object every surface
 * (`hicortex status`, `hicortex doctor`, /dashboard/data, /account) consumes.
 * Nobody else derives a licence state, a date or a wording: the surfaces
 * print, the payload carries, this module decides.
 *
 * THE INPUTS (all injectable, the production gatherer reading the real
 * files): the configuration (is a key present, which mode), the lease read
 * model (`currentLeaseStatus` of the configuration home), the record of the
 * last check-in (checkin.json), the acceptance record, the transition
 * record, the predicate's answer — and, for the counts, the active-agent set
 * and the configuration's active spaces, RESOLVED ONLY IN THE ACTIVE STATE
 * (while the limits are off no surface pays for a count).
 *
 * THE STATE, one line each (the closed vocabulary):
 *   unknown    a licence file (the lease store, the state file, the check-in
 *              record) exists but cannot be read — fail-soft, `reason` names
 *              which; every other field of a payload is served unchanged.
 *   none       no key configured and no lease stored — the keyless row.
 *   pending    a key configured, no lease stored — waiting for the first
 *              check-in to bring one.
 *   trial      a verified lease that names an after-edition (what it drops
 *              to) — the free trial.
 *   free       a verified lease of the registered edition — a free key.
 *   paid       a verified lease of any other edition — a paid key.
 *   expired    the stored lease refused with `expired` (a floor edition, when
 *              it named one, still yields its claims).
 *   revoked    the store's key id is on its own revocation list.
 *   unverified a lease is present but does not verify for any other reason.
 *   unbound    a lease is held but belongs to a key other than the configured
 *              one (the binding guard: it yields no claims until the
 *              configuration row is fixed).
 *
 * THE THREE STATES OF THE LIMITS decide what may be SAID about them:
 *   off      the limits are not enforced (the switch is false — a reverted
 *            release — or a client or hosted home) — no cap, no "used of" count, no date is
 *            printed anywhere, and the WORDS never say "off", "unlimited" or
 *            "no limit" either (the payload's machine-readable
 *            enforcement.state keeps "off"; the facts — a key present, the
 *            last check-in, the lease's own line — are shown, nothing else).
 *   grace    the switch is on and a keyless installation's transition record
 *            lies in the future — NO caps; ONE line everywhere the licence
 *            is shown: "Space limits start on <date>: Community — the
 *            default space. Register a free key before then and nothing
 *            changes." (not shown while a key is pending: such an
 *            installation has already asked for a key)
 *   active   the switch is on and no window is open (or a lease is held) —
 *            the space cap in force, as "used of cap"; the agent count is shown
 *            without a cap (agents are counted, not limited).
 *
 * A CLIENT-mode home has no licence of its own: the lines carry the pointer,
 * never a keyless state for the client machine. A HOSTED-mode home shows no
 * wording that implies the self-hosted editions — one line: the licence
 * comes with the plan.
 *
 * THE WORDS are B.2's (the spec's reference wording, smoothed where noted):
 * one line per outcome, the same words everywhere; numbers and dates come
 * from the stored lease, never from the note. The check-in COMMAND keeps its
 * own diagnosis lines (they name the class — the spec's diagnosis path);
 * this module's `lines` are what the surfaces print. B.2's attempt table,
 * row by row: no answer → "could not be reached"; `unknown_key` → "does not
 * know this key"; `rate_limited`, `bad_request`, `method_not_allowed`,
 * `payload_too_large`, `internal`, `store_unavailable` → "could not answer";
 * an internal failure → the command's own two sentences, picked by the
 * record's `sent` (#764 round 2's ruling); a reply that did not verify →
 * "could not be verified"; and the address refusal `bad_address` (which the
 * daemon DOES persist — the configured check-in address is not an https
 * address) → the command's own sentence, without its bracketed class.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { KEY_ID_PATTERN } from "./lease-format.js";
import { currentLeaseStatus, leaseStorePath, type LeaseStatus } from "./lease-store.js";
import { readCheckinStore, type CheckinRecord } from "./checkin-store.js";
import { licenseAcceptedRecord, LICENSE_URL, LICENSE_WHATS_CHANGED_URL, LICENSE_CONTACT_URL, LICENSE_REGISTER_URL, type LicenseAcceptanceRecord } from "./license-acceptance.js";
import { enforcementOn, readEnforcementRecord, type EnforcementRecord } from "./enforcement.js";
import { resolveEditionLimits } from "./editions.js";
import { activeAgentIds } from "./observed-agents.js";
import { configSpaceCount } from "./checkin-client.js";
import { hicortexHome } from "./paths.js";
import {
  longDate,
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
  withTriesAgain,
  installLimitLines,
  trialEndedLine,
  trialDropLine,
  KEY_ENTRY_TRIAL_NOTE,
} from "./date-words.js";

// ---------------------------------------------------------------------------
// The object
// ---------------------------------------------------------------------------

/** The state vocabulary (see the module header, one line per state). */
export type LicenseState =
  | "unknown"
  | "none"
  | "pending"
  | "trial"
  | "free"
  | "paid"
  | "expired"
  | "revoked"
  | "unverified"
  | "unbound";

/** Why an `unknown` state is unknown — a closed vocabulary, never the file's
 *  content (the fail-soft rule: the reason names WHICH file, not what is in
 *  it). */
export type LicenseUnknownReason =
  | "config_unreadable"
  | "lease_unreadable"
  | "state_unreadable"
  | "checkin_unreadable"
  | "read_failed";

/** The three states of the limits (see the module header). */
export type EnforcementSurfaceState = "off" | "grace" | "active";

/** The ONE object every surface consumes. The payload's `license` block is
 *  this object verbatim (additive fields included); `status` prints its
 *  `lines`, `doctor` judges on its fields. */
export interface LicenseBlock {
  state: LicenseState;
  /** Set only when state is "unknown" — which file could not be read. */
  reason?: LicenseUnknownReason;
  /** The lease's named edition (the floor edition on the expired arm). */
  edition: string | null;
  /** A well-formed key id is configured. */
  keyPresent: boolean;
  /** The configured key id, first eight and last four characters — never the
   *  whole id on any surface. */
  keyIdMasked: string | null;
  expiresAt: string | null;
  daysRemaining: number | null;
  /** What a trial drops to (the lease's after-edition; the floor on the
   *  expired arm). */
  afterEdition: string | null;
  /** Why the stored lease did not verify, when it did not (doctor names it). */
  refusal: string | null;
  /** The lease store's clock high-water (doctor's clock check). */
  lastVerifiedAt: string | null;
  checkin: { lastOkAt: string | null; lastError: string | null; lastAttemptAt: string | null };
  /** The accepted licence version, or null. */
  licenseAccepted: string | null;
  enforcement: { state: EnforcementSurfaceState; effectiveAt: string | null };
  /** The caps in force — null used and cap outside the Active state (the
   *  counts are resolved only there). */
  limits: {
    agents: { used: number | null; cap: number | null };
    spaces: { used: number | null; cap: number | null };
  };
  /** B.2's lines, ready to print — the same words everywhere. */
  lines: string[];
  /** #688 step 4 (PR Q, ruling I): the licence text's ONE public address,
   *  from LICENSE_URL — the console links it in the acceptance overlay; the
   *  page holds no address literal. */
  licenseTextUrl: string;
  /** The website's changelog page (LICENSE_WHATS_CHANGED_URL) — the console's
   *  what-changed banner links it. */
  whatsChangedUrl: string;
  /** The website's contact page (LICENSE_CONTACT_URL) — the plan overlay's
   *  Enterprise action links it. */
  contactUrl: string;
  /** The website's free-key sign-up page (LICENSE_REGISTER_URL) — the plan
   *  overlay's Registered action links it. */
  registerUrl: string;
  /** Where a key is entered (KEY_ENTRY_TRIAL_NOTE, the CLI's own words): the console's key form shows it; the page holds no copy. */
  keyEntryNote: string;
  /** The home's mode, from the same configuration read as keyPresent. */
  client: boolean;
  hosted: boolean;
}

// ---------------------------------------------------------------------------
// The words (B.2) — composed HERE from the leaf's one definition each
// ---------------------------------------------------------------------------

/** `business` → `Business` (the line's own capitalization of edition ids). */
function editionLabel(edition: string): string {
  return edition.charAt(0).toUpperCase() + edition.slice(1);
}

/** The client-mode pointer — the one licence line a client ever prints. */
export const CLIENT_LICENSE_POINTER = "License managed on the server — the key and its limits live there";

/** The hosted-mode line: the licence comes with the plan, nothing else. */
export const HOSTED_LICENSE_LINE = "This installation's license comes with its plan.";

/**
 * Fix round 1, item 4: the keyless-installation sentences, defined HERE (one
 * definition — the dead fallbacks in status.ts and doctor.ts are gone) and
 * ruled by the limits' state. While the limits are off NOTHING applies, so
 * the line states the fact only; in Grace the fact stands beside the grace
 * line; in the Active state alone the post-trial row applies and may be
 * said (the clause's words live in the leaf, date-words.ts).
 */
export const NO_KEY_LINE = "No key configured.";
export const NO_KEY_LINE_ACTIVE = `No key configured — ${FREE_ROW_APPLIES}.`;

/** The grace line — ONE line, everywhere the licence is shown, while the
 *  window is open. The date is the transition record's. It names the SPACE
 *  limits only (agents are counted, not limited): what a keyless installation
 *  runs as when the window ends is Community — the default space. */
export function graceLine(effectiveAt: string): string {
  return `Space limits start on ${longDate(effectiveAt)}: Community — the default space. Register a free key before then and nothing changes.`;
}

/**
 * A key id as every surface may show it: the first eight and last four
 * characters — never the whole id. An id too short to mask shows only its
 * first eight (the pattern's ids are long; the guard keeps the rule true
 * regardless).
 */
export function maskKeyId(value: string): string {
  return value.length >= 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : `${value.slice(0, 8)}…`;
}

/** The lease's own line (B.2's first row): dated, never-ending, or a trial. */
function leaseOwnLine(lease: LeaseStatus): string | null {
  if (lease.claims === null) return null; // nothing held that applies
  const edition = editionLabel(lease.edition ?? lease.claims.edition);
  // Fix round 1b, item 1: the ONE rendering rule — the leaf's — so the
  // command's line and this line are the same words by construction (a
  // trial counts its days; a far-dated lease names the day).
  return leaseDaysLine(
    edition,
    lease.daysRemaining,
    lease.expiresAt,
    lease.afterEdition !== null && lease.daysRemaining !== null,
  );
}

/** B.2's line for the last VERIFIED reply, by its note. Null = quiet (the
 *  lease's own line follows). */
function noteLine(record: CheckinRecord, lease: LeaseStatus): string[] | null {
  if (record.revoked || record.note === "revoked") {
    return [REVOKED_LINE];
  }
  if (record.note === "install_limit") {
    return installLimitLines(lease.claims !== null);
  }
  if (record.note === "trial_ended") {
    return [trialEndedLine(editionLabel(lease.afterEdition ?? "registered"))];
  }
  if (record.note === "trial_active" && lease.edition !== null) {
    // Fix round 1, item 6: the long date, the same formatter as every other
    // line (it printed 2027-01-01 while the rest said 1 January 2027).
    return [trialDropLine(editionLabel(lease.edition), lease.daysRemaining, lease.expiresAt, editionLabel(lease.afterEdition ?? "registered"))];
  }
  return null; // no note, `renewed`, or an unknown note: the lease's own line
}

/** The failures whose line says the service "could not answer". */
const COULD_NOT_ANSWER: ReadonlySet<string> = new Set([
  "bad_request",
  "method_not_allowed",
  "payload_too_large",
  "rate_limited",
  "internal",
  "store_unavailable",
]);

/** B.2's line for the last attempt that did not bring a verified reply —
 *  WITHOUT the class (the surfaces print the line only; the command's
 *  diagnosis lines, which name the class, live in the check-in client). The
 *  bodies are the leaf's one definition each; only the try-again clause is
 *  appended here, the way the surfaces say it. */
function attemptLine(record: CheckinRecord): string[] | null {
  const failure = record.failure ?? "unexpected";
  if (failure === "unreachable") {
    return [withTriesAgain(SERVICE_UNREACHABLE)];
  }
  if (failure === "unknown_key") {
    return [SERVICE_UNKNOWN_KEY];
  }
  if (failure === "bad_address") {
    // Fix round 1, item 7: the address refusal DOES persist (the configured
    // check-in address is not an https address, so no call is made and the
    // failure is recorded) — the command's own sentence, without its
    // bracketed class: one wording, the same words everywhere.
    return [ADDRESS_REFUSED];
  }
  // #764 round 2, the coordinator's ruling: the COMMAND's two sentences are
  // the one wording for the surfaces too, picked by the record's own `sent`
  // (written for this class only). A record without the field — written
  // before it existed — shows the SENT sentence: between the two, saying a
  // request was sent when it was not is the harmless direction.
  if (failure === "unexpected") {
    return record.sent === false ? [UNEXPECTED_NOT_SENT] : [withTriesAgain(UNEXPECTED_SENT)];
  }
  if (COULD_NOT_ANSWER.has(failure)) {
    return [withTriesAgain(SERVICE_COULD_NOT_ANSWER)];
  }
  if (failure === "malformed" || failure === "bad_version" || failure === "bad_typ" || failure === "bad_alg"
    || failure === "unknown_skid" || failure === "distrusted_skid" || failure === "bad_signature"
    || failure === "bad_payload" || failure === "key_mismatch" || failure === "expired") {
    return [ANSWER_UNVERIFIED];
  }
  // What truly never persists: `no_key` and `busy` return before any record
  // is written, and `state_unreadable` must leave the file alone — pinned by
  // tests that drive the real attempt path and read the record afterwards.
  return null;
}

// ---------------------------------------------------------------------------
// The gatherer — injectable, the production reads as defaults
// ---------------------------------------------------------------------------

/** Everything the read model reads, injectable; the production gatherer
 *  supplies the real files of the configuration home. */
export interface LicenseStatusDeps {
  now?: Date;
  /** The home's configuration, or null when absent/unreadable. */
  readConfig: () => Record<string, unknown> | null;
  /** The lease read model of the configuration home. */
  readLease: () => LeaseStatus;
  /** True when the lease store FILE exists (absent is normal; present but
   *  unreadable is the fail-soft `unknown`). */
  leaseStorePresent: () => boolean;
  /** The check-in record: "absent" (normal), "unreadable" (fail-soft), or
   *  the record (possibly null inside a readable store). */
  readCheckin: () => { kind: "absent" } | { kind: "unreadable" } | { kind: "ok"; record: CheckinRecord | null };
  /** The acceptance record (null when none). */
  readAcceptance: () => LicenseAcceptanceRecord | null;
  /** True when the state file is absent or parseable (fail-soft otherwise). */
  stateReadable: () => boolean;
  /** The ONE predicate. */
  predicate: () => boolean;
  /** The transition record. */
  readEnforcementRecord: () => EnforcementRecord | null;
  /** The active-agent count — asked ONLY in the Active state. */
  activeAgents?: () => number;
  /** The configuration's active space count — asked ONLY in the Active state. */
  activeSpaces?: () => number;
  /** Fix round 1, item 2: true when the configuration file EXISTS but cannot
   *  be read or parsed (an ABSENT configuration is the normal keyless case,
   *  not this). Defaults to false. */
  configUnreadable?: () => boolean;
}

/** The state of the stored lease + key, per the module header's vocabulary. */
function deriveState(input: {
  lease: LeaseStatus;
  keyPresent: boolean;
}): LicenseState {
  const { lease } = input;
  if (lease.unbound) return "unbound";
  if (lease.keyId !== null && lease.revokedKeys.includes(lease.keyId)) return "revoked";
  if (lease.present) {
    if (lease.refusal === "expired") return "expired";
    if (lease.refusal !== null) return "unverified";
    if (lease.afterEdition !== null) return "trial";
    return lease.edition === "registered" ? "free" : "paid";
  }
  return input.keyPresent ? "pending" : "none";
}

/** The reasons in plain words (the surfaces print them; never the file's
 *  content). */
const REASON_WORDS: Record<LicenseUnknownReason, string> = {
  config_unreadable: "the configuration file cannot be read",
  lease_unreadable: "the lease store cannot be read",
  state_unreadable: "the state file cannot be read",
  checkin_unreadable: "the check-in record cannot be read",
  read_failed: "the licence state could not be read",
};

/** Build the ONE object. Pure over the deps — no file is touched that the
 *  deps do not name, and the counts are asked for only in the Active state.
 *  A CLIENT home returns after its ONE configuration read (no lease, no
 *  record, no database — the licence lives on the server); a HOSTED home
 *  the same (its licence comes with its plan). */
export function buildLicenseStatus(deps: LicenseStatusDeps): LicenseBlock {
  const now = deps.now ?? new Date();
  const config = deps.readConfig();
  const c = config ?? {};
  const keyValue = typeof c.licenseKey === "string" ? c.licenseKey : "";
  const keyPresent = keyValue !== "" && KEY_ID_PATTERN.test(keyValue);
  const client = c.mode === "client";
  const hosted = c.hostedMode === true;

  // The early returns: no licence-file read on a client (the pointer is the
  // whole truth there) or on a hosted tenant (the plan is the licence).
  if (client || hosted) {
    const url = typeof c.serverUrl === "string" && c.serverUrl !== "" ? c.serverUrl : null;
    const lines = client
      ? [url !== null ? `${CLIENT_LICENSE_POINTER} (at ${url})` : CLIENT_LICENSE_POINTER]
      : [HOSTED_LICENSE_LINE];
    return {
      state: "none",
      edition: null,
      keyPresent: false,
      keyIdMasked: null,
      expiresAt: null,
      daysRemaining: null,
      afterEdition: null,
      refusal: null,
      lastVerifiedAt: null,
      checkin: { lastOkAt: null, lastError: null, lastAttemptAt: null },
      licenseAccepted: null,
      enforcement: { state: "off", effectiveAt: null },
      limits: { agents: { used: null, cap: null }, spaces: { used: null, cap: null } },
      lines,
      licenseTextUrl: LICENSE_URL,
      whatsChangedUrl: LICENSE_WHATS_CHANGED_URL,
      contactUrl: LICENSE_CONTACT_URL,
      registerUrl: LICENSE_REGISTER_URL,
      keyEntryNote: KEY_ENTRY_TRIAL_NOTE,
      client,
      hosted,
    };
  }

  const lease = deps.readLease();
  const checkinRead = deps.readCheckin();
  const acceptance = deps.readAcceptance();
  const record = checkinRead.kind === "ok" ? checkinRead.record : null;

  // Fail-soft (the coordinator's rule): a licence file that exists but
  // cannot be read never fails a surface — the block goes to "unknown" with
  // the closed-vocabulary reason, and every other field stays knowable.
  let reason: LicenseUnknownReason | undefined;
  // Fix round 1, item 2: a configuration that EXISTS but cannot be read is
  // UNKNOWN, not "no key" — the key lives in that file, and "no key" is a
  // fact the surfaces cannot know. Decided BEFORE the other reasons.
  if ((deps.configUnreadable ?? (() => false))()) {
    reason = "config_unreadable";
  } else if (deps.leaseStorePresent() && lease.present === false && lease.keyId === null && lease.lastVerifiedAt === null) {
    reason = "lease_unreadable";
  } else if (!deps.stateReadable()) {
    reason = "state_unreadable";
  } else if (checkinRead.kind === "unreadable") {
    reason = "checkin_unreadable";
  }

  // The three states of the limits, from the predicate and the record —
  // grace only ever describes a KEYLESS window still open.
  const on = deps.predicate();
  const transition = deps.readEnforcementRecord();
  const enforcementState: EnforcementSurfaceState = !on
    ? "off"
    : lease.claims === null && transition !== null && now.getTime() < Date.parse(transition.effectiveAt)
      ? "grace"
      : "active";

  // The counts: resolved ONLY in the Active state (while the limits are off
  // no surface pays for a count).
  let limits: LicenseBlock["limits"] = {
    agents: { used: null, cap: null },
    spaces: { used: null, cap: null },
  };
  if (enforcementState === "active" && deps.activeAgents !== undefined && deps.activeSpaces !== undefined) {
    const used = deps.activeAgents();
    const spaces = deps.activeSpaces();
    const resolved = resolveEditionLimits({
      activeAgentCount: used,
      activeSpaceCount: spaces,
      lease: lease.claims,
      enforced: true,
    });
    limits = {
      agents: { used, cap: resolved.agents.cap },
      spaces: { used: spaces, cap: resolved.spaces.cap },
    };
  }

  const state = reason !== undefined ? "unknown" : deriveState({ lease, keyPresent });

  // ---- The lines (B.2), decided once ----
  const lines: string[] = [];
  if (reason !== undefined) {
    lines.push(`The license state could not be read — ${REASON_WORDS[reason]}.`);
  } else {
    const fromRecord =
      record !== null
        ? record.ok
          ? noteLine(record, lease)
          : attemptLine(record)
        : null;
    if (fromRecord !== null) lines.push(...fromRecord);
    // Then the lease's own line — unless the record's line already covers it
    // (trial_active carries the drop, trial_ended names the floor, and
    // install_limit's standing sentence already says the held lease stands).
    if (record === null || !(record.ok && (record.note === "trial_active" || record.note === "trial_ended" || record.note === "install_limit"))) {
      const own = leaseOwnLine(lease);
      if (own !== null) lines.push(own);
      else if (state === "expired" && lease.afterEdition !== null) {
        lines.push(trialEndedLine(editionLabel(lease.afterEdition)));
      }
    }
    if (lines.length === 0) {
      if (state === "pending") lines.push("Key entered — waiting for the first check-in.");
      else if (state === "none") lines.push(enforcementState === "active" ? NO_KEY_LINE_ACTIVE : NO_KEY_LINE);
    }
    // The grace line: ONE line, everywhere the licence is shown, while the
    // window is open. It speaks of limits BECAUSE they are starting — the
    // only state besides Active that may.
    // Not while a key is pending: the line tells the reader to register a key, and
    // this installation has entered one (its first check-in sets its edition).
    if (enforcementState === "grace" && transition !== null && state !== "pending") lines.push(graceLine(transition.effectiveAt));
  }

  return {
    state,
    ...(reason !== undefined ? { reason } : {}),
    edition: lease.edition ?? lease.claims?.edition ?? null,
    keyPresent,
    // First eight and last four characters — never the whole id on any
    // surface. A key id too short to mask shows only its first eight (the
    // pattern's ids are long; the guard keeps the rule true regardless).
    keyIdMasked: keyPresent ? maskKeyId(keyValue) : null,
    expiresAt: lease.expiresAt,
    daysRemaining: lease.daysRemaining,
    afterEdition: lease.afterEdition,
    refusal: lease.refusal,
    lastVerifiedAt: lease.lastVerifiedAt,
    checkin: {
      lastOkAt: record !== null && record.ok ? record.at : null,
      lastError: record !== null && !record.ok ? (record.failure ?? "unexpected") : null,
      lastAttemptAt: record !== null ? record.at : null,
    },
    licenseAccepted: acceptance !== null ? acceptance.version : null,
    enforcement: {
      state: enforcementState,
      effectiveAt: enforcementState === "off" ? null : (transition?.effectiveAt ?? null),
    },
    limits,
    lines,
    licenseTextUrl: LICENSE_URL,
    whatsChangedUrl: LICENSE_WHATS_CHANGED_URL,
    contactUrl: LICENSE_CONTACT_URL,
    registerUrl: LICENSE_REGISTER_URL,
    keyEntryNote: KEY_ENTRY_TRIAL_NOTE,
    client,
    hosted,
  };
}

// ---------------------------------------------------------------------------
// The never-fail rule's shared helpers (fix round 1, item 3)
// ---------------------------------------------------------------------------

/** The canonical unknown block: the closed reason, ONE line, every licence
 *  field empty, `enforcement`/`limits` in the off shape (nothing may be
 *  claimed from a state that could not be read). */
export function unknownLicenseBlock(reason: LicenseUnknownReason): LicenseBlock {
  return {
    state: "unknown",
    reason,
    edition: null,
    keyPresent: false,
    keyIdMasked: null,
    expiresAt: null,
    daysRemaining: null,
    afterEdition: null,
    refusal: null,
    lastVerifiedAt: null,
    checkin: { lastOkAt: null, lastError: null, lastAttemptAt: null },
    licenseAccepted: null,
    enforcement: { state: "off", effectiveAt: null },
    limits: { agents: { used: null, cap: null }, spaces: { used: null, cap: null } },
    lines: [`The license state could not be read — ${REASON_WORDS[reason]}.`],
    licenseTextUrl: LICENSE_URL,
    whatsChangedUrl: LICENSE_WHATS_CHANGED_URL,
    contactUrl: LICENSE_CONTACT_URL,
    registerUrl: LICENSE_REGISTER_URL,
    keyEntryNote: KEY_ENTRY_TRIAL_NOTE,
    client: false,
    hosted: false,
  };
}

/** Once per process: the never-fail warn, carrying the error's NAME only —
 *  never its message, never a path (nothing a reader saw goes to the log). */
let warnedLicenseReadFailed = false;

/**
 * The structural never-fail rule, as ONE wrapper used by the two handlers
 * (`/dashboard/data`, `/account`) and the production gatherer alike: produce
 * the licence block inside; ANY throw answers the unknown block with the
 * closed reason `read_failed`. No error text goes on the wire.
 */
export function safeLicenseBlock(read: () => LicenseBlock): LicenseBlock {
  try {
    return read();
  } catch (err) {
    if (!warnedLicenseReadFailed) {
      warnedLicenseReadFailed = true;
      console.warn(`[hicortex] the license state could not be read (${err instanceof Error ? err.name : "Error"}) — serving the unknown state`);
    }
    return unknownLicenseBlock("read_failed");
  }
}

// ---------------------------------------------------------------------------
// The production gatherer — the real files of the configuration home
// ---------------------------------------------------------------------------

/**
 * Read the licence of a home into the ONE object. FAIL-SOFT everywhere (a
 * corrupt file yields the "unknown" state, never a throw), read per call —
 * no cache that outlives a request. The database handle is OPTIONAL and
 * asked for only in the Active state (the counts); a null handle means no
 * counts (the CLI's client path never opens a store).
 */
export function gatherLicenseStatus(opts: {
  now?: Date;
  home?: string;
  db?: () => Database.Database | null;
} = {}): LicenseBlock {
  const home = opts.home ?? hicortexHome();
  const now = opts.now ?? new Date();
  let configUnreadable = false;
  // Item 3: ONE outer catch makes the gatherer TOTAL — a licence read that
  // fails answers the unknown block (shared helper, warn once, the error's
  // NAME only) instead of throwing, so `status` and `doctor` are covered by
  // the same never-fail rule as the two endpoints.
  return safeLicenseBlock(() => buildLicenseStatus({
    now,
    readConfig: () => {
      try {
        const parsed = JSON.parse(readFileSync(join(home, "config.json"), "utf-8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
        // Fix round 1b, item 3: a file that parses to null, an array, a
        // string or a number is not a configuration — the surfaces cannot
        // know whether a key is configured, so it answers unknown, not
        // "no key".
        configUnreadable = true;
        return null;
      } catch (err) {
        // Item 2: absent (ENOENT) is the normal keyless case; anything else
        // — unreadable, or not valid JSON — is a configuration the surfaces
        // cannot know, and the block answers unknown for it.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") configUnreadable = true;
        return null;
      }
    },
    configUnreadable: () => configUnreadable,
    readLease: () => currentLeaseStatus(home, { now }),
    leaseStorePresent: () => existsSync(leaseStorePath(home)),
    readCheckin: () => {
      const read = readCheckinStore(home);
      if (read.kind === "absent") return { kind: "absent" as const };
      if (read.kind === "unreadable") return { kind: "unreadable" as const };
      return { kind: "ok" as const, record: read.store.lastCheckin };
    },
    readAcceptance: () => licenseAcceptedRecord(home),
    stateReadable: () => {
      try {
        JSON.parse(readFileSync(join(home, "state.json"), "utf-8"));
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT";
      }
    },
    // ON when the limits apply now, or when they would apply at the end of the
    // keyless transition window that is open: inside the window the predicate
    // alone answers false, which hid the window's own state (grace) from every
    // surface. The window's end is asked of the same predicate, so a client or
    // hosted home stays off.
    predicate: () => {
      if (enforcementOn(home, now)) return true;
      const record = readEnforcementRecord(home);
      return record !== null && enforcementOn(home, new Date(Date.parse(record.effectiveAt)));
    },
    readEnforcementRecord: () => readEnforcementRecord(home),
    // The counts, asked for ONLY in the Active state (buildLicenseStatus
    // guards the ask; a null database handle means none).
    activeAgents: () => {
      const db = opts.db?.() ?? null;
      return db !== null ? activeAgentIds(db).size : 0;
    },
    activeSpaces: () => configSpaceCount(safeReadConfig(home)),
  }));
}

function safeReadConfig(home: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(join(home, "config.json"), "utf-8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The limits' three-valued state of a home — `off`, `grace` or `active` — from
 * the SAME read model every surface prints (PR R, release-checklist item 7:
 * the daemon's check-in timer line takes its state here; one helper, so the
 * daemon never reaches into the payload's shape itself). Total, like the
 * gatherer it wraps.
 */
export function licenseLimitsState(home?: string): LicenseBlock["enforcement"]["state"] {
  return gatherLicenseStatus(home === undefined ? {} : { home }).enforcement.state;
}
