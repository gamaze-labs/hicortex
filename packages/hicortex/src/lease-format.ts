/**
 * #688 step 2 (PR D) — the lease and check-in-reply formats, the `hcl1`
 * envelope, and the ONE pure verifier.
 *
 * THE FORMAT RULES (binding, issue #688 spec §1/§2 — a format mistake here
 * outlives everything, because every future verifier must accept what this
 * release accepts):
 *
 *   - THE SIGNATURE IS THE SECURITY; THE BYTES ARE THE CONTRACT. The
 *     envelope carries the exact payload bytes that were signed, and the
 *     verifier checks the signature over those RAW bytes. It NEVER
 *     re-serialises the payload before checking — a re-serialising verifier
 *     would break on any harmless JSON variance (key order, whitespace),
 *     while a raw-bytes verifier cannot (AC-D7 pins this).
 *   - Canonical serialisation (`canonicalLeaseBytes`) is a SIGNER-side
 *     discipline only: it exists so two signer implementations (the issuing
 *     service's automated and administrative paths, a later step of #688)
 *     emit identical bytes for identical claims. Nothing here requires a
 *     token to be canonical — only signed over its own bytes.
 *   - TWO signed record types, ONE envelope, ONE verifier core. The *lease*
 *     and the *check-in reply* share the envelope, the same trust set and
 *     the same signature check; they are told apart by `typ`, and each
 *     verifier refuses the other type (token-confusion guard, `bad_typ`).
 *   - UNKNOWN PAYLOAD FIELDS ARE IGNORED, never refused — forward
 *     compatibility, so a later format addition does not strand older
 *     installs (the `v` and `alg` fields carry the format's own evolution).
 *     The KNOWN fields carry the opposite rule: `valid_until` and `limits`
 *     are REQUIRED to be present (see `parseLeaseBody`) — optional semantics
 *     live in the value (`null`, `{}`), never in the field's absence. A
 *     declared optional field (the reply's `note`) is therefore not about
 *     permission — an undeclared extra verifies too — but about signer and
 *     verifier AGREEING on the field: the canonical serialisers write it,
 *     the parsers carry it, and a later step's signer never emits a field
 *     this module has never heard of.
 *   - THE DECODER IS BOUNDED, twice: a token string longer than
 *     `MAX_TOKEN_LENGTH` (128 KiB) is refused before any other work at all,
 *     and a payload above `MAX_PAYLOAD_BYTES` (64 KiB — ample for any record
 *     this format carries) is `malformed`, so a hostile token string cannot
 *     force unbounded decode-and-parse work.
 *   - FREE VS PAID IS DATA, NOT CODE PATHS. A never-expiring lease carries
 *     `valid_until: null` and never fails the clock; a time-limited one
 *     carries a canonical timestamp, and the grace period lives INSIDE that
 *     window (set by the issuer) — the package needs no separate grace
 *     constant. A lease that names a floor edition (`after_edition`) says
 *     what the install drops to when the window has passed; a lease without
 *     one drops to the keyless default when it expires.
 *
 * Purity: no fs, no net, no clock reads. `now`, the trusted key set and the
 * distrust list are ALWAYS parameters — there is deliberately no
 * environment override for a trust anchor (the repo's dependency-injection
 * pattern covers testing). The only `node:crypto` imports are
 * `createPublicKey` and `verify`: this module can CHECK a signed record and
 * is structurally incapable of producing one (the #696 guard test pins
 * this).
 *
 * Timestamps are canonical UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`, exactly what
 * `Date.prototype.toISOString()` produces) and are validated by round-trip
 * — anything `Date.parse` would happily accept but `toISOString` does not
 * reproduce (epoch numbers, date-only strings, non-`Z` offsets, missing
 * milliseconds) is a typed `bad_payload` refusal. All clock comparisons are
 * INSTANT-based (epoch ms), never string-based, so the canonical form is a
 * validity rule, not a hidden ordering dependency.
 */

import { createPublicKey, verify } from "node:crypto";
import type { LeaseLimitClaims } from "./editions.js";

// ---------------------------------------------------------------------------
// Constants and shapes
// ---------------------------------------------------------------------------

/** The envelope header segment — the format's own prefix (`hcl1`). */
export const ENVELOPE_HEADER = "hcl1";

/** The lease/reply payload format version this release reads. */
export const LEASE_FORMAT_VERSION = 1;

/**
 * The one algorithm this release reads. A future algorithm adds a new value
 * here (and a `v` bump for anything incompatible) — never a second format.
 */
export const LEASE_ALG = "Ed25519";

/** The paste-once install key shape (`hck-` + 32 lowercase hex). */
export const KEY_ID_PATTERN = /^hck-[0-9a-f]{32}$/;

/** The signer-key id shape (`hcxs` + a number, e.g. the shipped anchors). */
export const SKID_PATTERN = /^hcxs[0-9]+$/;

/** An Ed25519 raw public key is 32 bytes; a raw signature is 64 bytes. */
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/**
 * The payload-size cap (security review of #688 step 2): the decoder has no
 * business accepting arbitrarily large input — a real lease is a few hundred
 * bytes and a real reply smaller, so sixty-four kilobytes is ample for any
 * record this format will ever carry, and the cap bounds the decode + parse
 * work a hostile token string can force. Anything longer is `malformed`.
 */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * The whole-token length pre-guard (re-review round 2 of #688 step 2): the
 * payload cap above fires only AFTER the payload segment has been decoded
 * and re-encoded, so an absurdly long token still pays one linear pass
 * first. This bound refuses the whole string BEFORE any other work — before
 * the split. 128 KiB is deliberately ample rather than tight: a payload at
 * `MAX_PAYLOAD_BYTES` implies a base64url segment of about 87 thousand
 * characters, so every token a legal payload can produce stays far below
 * this bound and the pre-guard never shadows the payload rule — it exists
 * purely to make garbage of absurd length cheap to refuse.
 */
export const MAX_TOKEN_LENGTH = 128 * 1024;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One trusted public half: `id` is the `skid` a payload names, `alg` the one
 * algorithm this format reads, `x` the RAW 32-byte public key as base64url
 * (the JWK-OKP import form — Node builds a KeyObject from it directly).
 */
export interface SigningKey {
  id: string;
  alg: "Ed25519";
  x: string;
}

/** A verified-lease payload, §2.2 of the spec — everything but the bytes. */
export interface LeasePayload {
  typ: "lease";
  v: 1;
  /** The install key this lease belongs to (`hck-…`). */
  key_id: string;
  /** Which trusted public half signed this (`hcxs…`). */
  skid: string;
  alg: "Ed25519";
  /**
   * The edition id. Unknown ids are tolerated by the step-1 resolver's
   * ladder (the `community` numbers apply, explicit limits still win), so a
   * lease from a newer issuer degrades gracefully on an older install.
   */
  edition: string;
  /**
   * Explicit limits, winning field-by-field over the table row for the
   * edition. May be `{}` (pure table fallback). A `null` value means
   * explicitly unlimited; absent falls back to the table.
   */
  limits: { agents?: number | null; spaces?: number | null };
  /** Server issue time; also the clock-rollback floor (see `verifyLeaseToken`). */
  issued_at: string;
  /**
   * REQUIRED (present as `null` — never expires, the free non-time-limited
   * case — or as a canonical timestamp): absence is a typed refusal, never a
   * default, so a signer that silently drops an undefined field cannot mint
   * a lease that reads as never-expiring.
   */
  valid_until: string | null;
  /**
   * The floor edition for AFTER expiry: when this lease's window has passed,
   * the verifier's failure arm carries it back and the read model projects
   * that edition's table row (no lease limits). Absent on leases whose
   * expiry drops the install to the keyless default.
   */
  after_edition?: string;
}

/** Every way a token can be refused — typed, so callers print the reason. */
export type LeaseRefusal =
  | "malformed"
  | "bad_version"
  | "bad_typ"
  | "bad_alg"
  | "unknown_skid"
  | "distrusted_skid"
  | "bad_signature"
  | "bad_payload"
  | "expired"
  | "key_mismatch";

/**
 * A lease verification. The success arm carries the payload, the step-1
 * claims projection, and the expiry instant; the failure arm carries the
 * typed refusal and — when the lease named one and the refusal is `expired`
 * — the floor edition, so the READ MODEL (lease-store.ts) can project the
 * post-expiry edition instead of the keyless default. `LeaseLimitClaims`
 * deliberately has no floor field: a null claim would always land on the
 * keyless row, so the split lives here and in the read model, not in the
 * resolver's ladder.
 */
export type VerifiedLease =
  | { ok: true; payload: LeasePayload; claims: LeaseLimitClaims; expiresAt: string | null }
  | { ok: false; refusal: LeaseRefusal; detail?: string; floorEdition?: string };

/** A check-in reply payload, §2.5 of the spec (the client that sends for
 *  one is a later step — this module pins only the wire format). */
export interface CheckinReplyPayload {
  typ: "checkin-reply";
  v: 1;
  /** Must echo the requester's own key id — a mismatch refuses the reply. */
  key_id: string;
  skid: string;
  alg: "Ed25519";
  issued_at: string;
  /** The renewed/new lease token (a nested envelope), or null (nothing to issue). */
  lease: string | null;
  /** Signer-key ids to stop trusting, permanently (a leaked signer key is
   *  untrusted globally — this is how a key switch or a compromise reaches
   *  installs with no release). */
  revoke_skids: string[];
  /** Install-key ids revoked by the issuer; only the entry naming THIS
   *  install's key id has local effect. */
  revoke_keys: string[];
  /**
   * Optional human-readable note from the issuer (a reason, a contact
   * pointer). DECLARED here — carried by the verifier and written LAST by
   * the canonical serialiser when present, absent when not — so signer and
   * verifier agree on it instead of a signer adding a field the verifier
   * has never heard of. (Unknown fields are ignored, not refused — see the
   * module header — so an undeclared extra would verify; declaring it is
   * about agreement between the two sides, not about permission.)
   */
  note?: string;
}

/**
 * A reply verification. The embedded lease is verified standalone (its
 * nested signature is independently checkable — that independence is what
 * makes an emailed/offline lease usable as a fallback import): `lease` is a
 * full `VerifiedLease` — including an `expired` failure arm, which is a
 * timing artifact of delivery, not a bad reply — or null when the reply
 * carried none. Any OTHER failure of the embedded lease (a wrong signature,
 * a bad payload, an unknown or distrusted signer id) refuses the reply
 * whole: the issuer must not deliver a lease this install cannot verify.
 */
export type VerifiedCheckinReply =
  | { ok: true; payload: CheckinReplyPayload; lease: VerifiedLease | null }
  | { ok: false; refusal: LeaseRefusal; detail?: string };

/** Shared verification inputs — always injected, never read from the
 *  environment (a trust anchor is not a preference). */
export interface VerifyOpts {
  /** The trust set to resolve `skid` against (the shipped anchors by
   *  default; tests inject their own). */
  trustedKeys: readonly SigningKey[];
  /** Locally recorded signer-key ids that must never verify again, checked
   *  BEFORE the signature so a distrusted key's valid signatures are
   *  refused too. */
  distrustedSkids: ReadonlySet<string>;
  /** The caller's clock. */
  now: Date;
  /**
   * The store's clock high-water (lease-store.ts) — the rollback floor for
   * the LEASE clock. Consumed by `verifyLeaseToken` only; a reply carries
   * no validity window, so it ignores this field.
   */
  lastVerifiedAt?: string | null;
}

export interface VerifyCheckinReplyOpts extends VerifyOpts {
  /** The install's own key id; a reply naming any other id is refused whole. */
  expectedKeyId: string;
}

// ---------------------------------------------------------------------------
// The envelope
// ---------------------------------------------------------------------------

/** A decoded envelope: the exact payload bytes, the signature, and the
 *  parsed payload object (already JSON — a token whose payload is not a
 *  JSON object does not decode). */
export interface DecodedEnvelope {
  payloadBytes: Buffer;
  sig: Buffer;
  raw: unknown;
}

/**
 * Decode `hcl1.<base64url(payload JSON bytes)>.<base64url(signature)>`.
 * Returns null (→ `malformed`) for anything that is not exactly that:
 * wrong segment count, a foreign header, an empty segment, non-canonical
 * base64url (padded `=` or mixed-alphabet input decodes to the same bytes
 * but is a DIFFERENT token string — forbidden so token strings stay stable
 * for comparison, dedup and exclusion), a signature that is not 64 raw
 * bytes, or a payload that is not a JSON object.
 */
export function decodeEnvelope(token: string): DecodedEnvelope | null {
  if (typeof token !== "string") return null;
  // The pre-guard: refuse before the split, so no work at all is spent on
  // an absurdly long string (see MAX_TOKEN_LENGTH).
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payloadSeg, sigSeg] = parts;
  if (header !== ENVELOPE_HEADER) return null;
  if (payloadSeg.length === 0 || sigSeg.length === 0) return null;
  // Canonical base64url ONLY: decode → re-encode must reproduce the segment.
  if (Buffer.from(payloadSeg, "base64url").toString("base64url") !== payloadSeg) return null;
  if (Buffer.from(sigSeg, "base64url").toString("base64url") !== sigSeg) return null;
  const payloadBytes = Buffer.from(payloadSeg, "base64url");
  const sig = Buffer.from(sigSeg, "base64url");
  if (sig.length !== SIGNATURE_BYTES) return null;
  if (payloadBytes.length > MAX_PAYLOAD_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(payloadBytes.toString("utf-8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return { payloadBytes, sig, raw };
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

/** A canonical UTC timestamp (`toISOString()` form), or null when the value
 *  is not one. Round-trip enforced: `Date.parse` alone accepts epoch
 *  numbers (not strings anyway), date-only strings, non-`Z` offsets and
 *  missing milliseconds — none of them reproduce themselves through
 *  `toISOString`, so none of them pass. */
function canonicalTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  let roundTrip: string;
  try {
    roundTrip = new Date(ms).toISOString();
  } catch {
    return null;
  }
  return roundTrip === value ? value : null;
}

/** A limits value: a non-negative integer, or `null` (explicitly
 *  unlimited). Anything else — a string, a fraction, a negative number — is
 *  a `bad_payload` refusal: a signed-but-garbage lease is refused, never
 *  clamped. (Non-finite numbers cannot appear here: JSON serialisation
 *  writes them as `null`, which the issuer-side validation of a later step
 *  must refuse BEFORE serialising — the bytes cannot express the
 *  difference, so only the signer can stop it.) */
function validLimitValue(value: unknown): boolean {
  return value === null ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0);
}

/** A non-empty string field (edition ids, floor editions, key lists). */
function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The envelope-level, pre-signature guards shared by both record types:
 *  the type guard, the version, the algorithm, and the two id shapes. */
function checkEnvelopeFields(
  raw: Record<string, unknown>,
  expectedTyp: "lease" | "checkin-reply",
): { refusal: LeaseRefusal; detail: string } | { skid: string; keyId: string } {
  if (raw.typ !== expectedTyp) {
    return { refusal: "bad_typ", detail: `expected a "${expectedTyp}" record, got ${JSON.stringify(raw.typ)}` };
  }
  if (raw.v !== LEASE_FORMAT_VERSION) {
    return { refusal: "bad_version", detail: `unsupported format version ${JSON.stringify(raw.v)}` };
  }
  if (raw.alg !== LEASE_ALG) {
    return { refusal: "bad_alg", detail: `unsupported algorithm ${JSON.stringify(raw.alg)}` };
  }
  if (typeof raw.skid !== "string" || !SKID_PATTERN.test(raw.skid)) {
    return { refusal: "bad_payload", detail: `skid ${JSON.stringify(raw.skid)} is not a well-formed signer-key id` };
  }
  if (typeof raw.key_id !== "string" || !KEY_ID_PATTERN.test(raw.key_id)) {
    return { refusal: "bad_payload", detail: `key_id ${JSON.stringify(raw.key_id)} is not a well-formed hck- id` };
  }
  return { skid: raw.skid, keyId: raw.key_id };
}

/** Resolve `skid` against the trust set and check the signature over the
 *  RAW payload bytes. Order (each step fail-closed): the distrust list
 *  BEFORE the trust set (a distrusted id is refused even if this install
 *  never knew the key), the trust set next (an id this release does not
 *  know is `unknown_skid` — an older install refuses a newer key until it
 *  upgrades, by design), the signature last — over the exact bytes, with
 *  the key the payload NAMES. An id that resolves but was signed by a
 *  different key therefore fails `bad_signature`, not `unknown_skid`. */
function checkSignature(
  skid: string,
  payloadBytes: Buffer,
  sig: Buffer,
  opts: VerifyOpts,
): { refusal: LeaseRefusal; detail: string } | null {
  if (opts.distrustedSkids.has(skid)) {
    return { refusal: "distrusted_skid", detail: `signer key "${skid}" is on the local distrust list` };
  }
  const signer = opts.trustedKeys.find((k) => k.id === skid);
  if (!signer) {
    return { refusal: "unknown_skid", detail: `signer key "${skid}" is not in the trusted set` };
  }
  const xBytes = Buffer.from(signer.x, "base64url");
  if (signer.x.length === 0 || xBytes.toString("base64url") !== signer.x || xBytes.length !== PUBLIC_KEY_BYTES) {
    // The id resolved, but the anchor itself is unusable (a malformed
    // trust-set entry) — it cannot verify anything, so it resolves to
    // nothing. The shipped set's shape test keeps this unreachable.
    return { refusal: "unknown_skid", detail: `trusted-set entry for "${skid}" is not a raw 32-byte public key` };
  }
  let ok = false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: signer.x },
      format: "jwk",
    });
    ok = verify(null, payloadBytes, key, sig);
  } catch {
    ok = false;
  }
  if (!ok) {
    return { refusal: "bad_signature", detail: "the signature does not verify over the payload bytes" };
  }
  return null;
}

/**
 * The effective instant every expiry is judged against:
 * `max(now, issued_at, lastVerifiedAt)` — the clock-rollback floor. A clock
 * rolled back to keep an expiring lease alive is lifted to at least the
 * issuer's own time and to the last recorded verification, while a clock
 * that advances normally changes nothing (the lease still expires on
 * schedule). Instant-based (epoch ms), never string-based.
 */
function effectiveNowMs(issuedAt: string, opts: VerifyOpts): number {
  let eff = opts.now.getTime();
  const issued = Date.parse(issuedAt);
  if (!Number.isNaN(issued) && issued > eff) eff = issued;
  if (typeof opts.lastVerifiedAt === "string") {
    const last = Date.parse(opts.lastVerifiedAt);
    if (!Number.isNaN(last) && last > eff) eff = last;
  }
  return eff;
}

/** The failure-arm constructor (keeps `floorEdition` out of every other arm). */
function refused(refusal: LeaseRefusal, detail?: string): VerifiedLease {
  return detail === undefined ? { ok: false, refusal } : { ok: false, refusal, detail };
}

// ---------------------------------------------------------------------------
// The lease verifier
// ---------------------------------------------------------------------------

/**
 * Verify a lease token. Pure; never throws — every bad input is a typed
 * refusal:
 *
 *   malformed → not a well-formed envelope (see `decodeEnvelope`);
 *   bad_typ / bad_version / bad_alg → the type guard and the format guards;
 *   bad_payload → malformed id shapes (pre-signature) or a malformed body
 *                 (post-signature: editions, limits, timestamps, ordering);
 *   distrusted_skid / unknown_skid / bad_signature → trust and signature;
 *   expired → the window has passed, judged against the effective instant;
 *             carries `floorEdition` iff the lease named one.
 *
 * `valid_until: null` never reaches the expiry comparison — a never-expiring
 * lease survives any clock state.
 */
export function verifyLeaseToken(token: string, opts: VerifyOpts): VerifiedLease {
  const decoded = decodeEnvelope(token);
  if (!decoded) return refused("malformed", "not a well-formed hcl1 envelope");
  const raw = decoded.raw as Record<string, unknown>;

  const envelope = checkEnvelopeFields(raw, "lease");
  if ("refusal" in envelope) return refused(envelope.refusal, envelope.detail);

  const signature = checkSignature(envelope.skid, decoded.payloadBytes, decoded.sig, opts);
  if (signature) return refused(signature.refusal, signature.detail);

  const body = parseLeaseBody(raw);
  if (!body.ok) return refused("bad_payload", body.detail);

  const payload = body.payload;
  if (payload.valid_until !== null) {
    const validUntil = Date.parse(payload.valid_until);
    if (validUntil < effectiveNowMs(payload.issued_at, opts)) {
      const failure: VerifiedLease = {
        ok: false,
        refusal: "expired",
        detail: `the lease's validity ended at ${payload.valid_until}`,
      };
      if (payload.after_edition !== undefined) failure.floorEdition = payload.after_edition;
      return failure;
    }
  }
  return {
    ok: true,
    payload,
    claims: toLimitClaims(payload),
    expiresAt: payload.valid_until,
  };
}

/** Post-signature body validation: the fields the signature now vouches
 *  for. Returns the typed payload or the `bad_payload` detail.
 *
 *  REQUIRED FIELDS (security review of #688 step 2): `valid_until` and
 *  `limits` must be PRESENT — the first as `null` or a canonical timestamp,
 *  the second as an object (it may be `{}`). In a permanent format the
 *  verifier is the only place this can be enforced, and a signer whose
 *  serialisation silently drops an undefined field would otherwise mint a
 *  lease that reads as NEVER-expiring — exactly the bug the rule guards
 *  against. Absence is a typed `bad_payload` refusal, never a default. */
function parseLeaseBody(
  raw: Record<string, unknown>,
): { ok: true; payload: LeasePayload } | { ok: false; detail: string } {
  if (!nonEmptyString(raw.edition)) {
    return { ok: false, detail: `edition ${JSON.stringify(raw.edition)} is not a non-empty string` };
  }
  if (raw.after_edition !== undefined && !nonEmptyString(raw.after_edition)) {
    return { ok: false, detail: `after_edition ${JSON.stringify(raw.after_edition)} is not a non-empty string` };
  }
  if (raw.limits === undefined) {
    return { ok: false, detail: "limits is required — present as an object (it may be {})" };
  }
  const limits: { agents?: number | null; spaces?: number | null } = {};
  if (raw.limits === null || typeof raw.limits !== "object" || Array.isArray(raw.limits)) {
    return { ok: false, detail: `limits ${JSON.stringify(raw.limits)} is not an object` };
  }
  {
    const entries = raw.limits as Record<string, unknown>;
    for (const field of ["agents", "spaces"] as const) {
      if (entries[field] === undefined) continue;
      if (!validLimitValue(entries[field])) {
        return { ok: false, detail: `limits.${field} ${JSON.stringify(entries[field])} is not a non-negative integer or null` };
      }
      limits[field] = entries[field] as number | null;
    }
    // Unknown keys inside limits are ignored like unknown payload fields.
  }
  const issuedAt = canonicalTimestamp(raw.issued_at);
  if (!issuedAt) {
    return { ok: false, detail: `issued_at ${JSON.stringify(raw.issued_at)} is not a canonical UTC timestamp` };
  }
  if (raw.valid_until === undefined) {
    return { ok: false, detail: "valid_until is required — present as null or a canonical UTC timestamp" };
  }
  let validUntil: string | null = null;
  if (raw.valid_until !== null) {
    validUntil = canonicalTimestamp(raw.valid_until);
    if (!validUntil) {
      return { ok: false, detail: `valid_until ${JSON.stringify(raw.valid_until)} is not a canonical UTC timestamp` };
    }
  }
  if (validUntil !== null && Date.parse(validUntil) < Date.parse(issuedAt)) {
    return { ok: false, detail: `valid_until ${validUntil} precedes issued_at ${issuedAt}` };
  }
  const payload: LeasePayload = {
    typ: "lease",
    v: LEASE_FORMAT_VERSION,
    key_id: raw.key_id as string,
    skid: raw.skid as string,
    alg: LEASE_ALG,
    edition: raw.edition as string,
    limits,
    issued_at: issuedAt,
    valid_until: validUntil,
  };
  if (raw.after_edition !== undefined) payload.after_edition = raw.after_edition as string;
  return { ok: true, payload };
}

// ---------------------------------------------------------------------------
// The check-in-reply verifier
// ---------------------------------------------------------------------------

/**
 * Verify a check-in reply against the install's own key id. The reply's own
 * envelope/signature guards the revocation lists it carries; the embedded
 * lease is then verified standalone (see `VerifiedCheckinReply`).
 *
 * `key_mismatch` refuses the reply WHOLE in both of its forms: a reply
 * whose `key_id` does not echo `expectedKeyId`, and a reply whose embedded
 * lease names a different key id than the reply itself — the issuer must
 * never be able to deliver another subscription's validly-signed lease into
 * this store. NOTHING is applied on any refusal (application is the store
 * writer's job, lease-store.ts).
 */
export function verifyCheckinReply(token: string, opts: VerifyCheckinReplyOpts): VerifiedCheckinReply {
  const decoded = decodeEnvelope(token);
  if (!decoded) return { ok: false, refusal: "malformed", detail: "not a well-formed hcl1 envelope" };
  const raw = decoded.raw as Record<string, unknown>;

  const envelope = checkEnvelopeFields(raw, "checkin-reply");
  if ("refusal" in envelope) return { ok: false, refusal: envelope.refusal, detail: envelope.detail };

  const signature = checkSignature(envelope.skid, decoded.payloadBytes, decoded.sig, opts);
  if (signature) return { ok: false, refusal: signature.refusal, detail: signature.detail };

  const issuedAt = canonicalTimestamp(raw.issued_at);
  if (!issuedAt) {
    return { ok: false, refusal: "bad_payload", detail: `issued_at ${JSON.stringify(raw.issued_at)} is not a canonical UTC timestamp` };
  }
  const stringList = (
    value: unknown,
    field: string,
  ): { ok: true; list: string[] } | { ok: false; detail: string } => {
    if (value === undefined || value === null) return { ok: true, list: [] };
    if (!Array.isArray(value) || value.some((e) => typeof e !== "string")) {
      return { ok: false, detail: `${field} ${JSON.stringify(value)} is not an array of strings` };
    }
    return { ok: true, list: value as string[] };
  };
  const revokeSkids = stringList(raw.revoke_skids, "revoke_skids");
  if (!revokeSkids.ok) return { ok: false, refusal: "bad_payload", detail: revokeSkids.detail };
  const revokeKeys = stringList(raw.revoke_keys, "revoke_keys");
  if (!revokeKeys.ok) return { ok: false, refusal: "bad_payload", detail: revokeKeys.detail };
  if (raw.lease !== null && raw.lease !== undefined && typeof raw.lease !== "string") {
    return { ok: false, refusal: "bad_payload", detail: `lease ${JSON.stringify(raw.lease)} is not a token or null` };
  }
  if (raw.note !== undefined && typeof raw.note !== "string") {
    return { ok: false, refusal: "bad_payload", detail: `note ${JSON.stringify(raw.note)} is not a string` };
  }
  const reply: CheckinReplyPayload = {
    typ: "checkin-reply",
    v: LEASE_FORMAT_VERSION,
    key_id: envelope.keyId,
    skid: envelope.skid,
    alg: LEASE_ALG,
    issued_at: issuedAt,
    lease: (raw.lease as string | null | undefined) ?? null,
    revoke_skids: revokeSkids.list,
    revoke_keys: revokeKeys.list,
  };
  if (raw.note !== undefined) reply.note = raw.note as string;

  // The echo: this reply must be about THIS install's key.
  if (reply.key_id !== opts.expectedKeyId) {
    return {
      ok: false,
      refusal: "key_mismatch",
      detail: `the reply names key ${reply.key_id}, expected ${opts.expectedKeyId}`,
    };
  }

  // The embedded lease must belong to the same key — read its key_id from
  // the decoded envelope without verifying it first, so a foreign lease is
  // refused as a mismatch even when its own signature is perfectly valid.
  let leaseResult: VerifiedLease | null = null;
  if (reply.lease !== null) {
    const nested = decodeEnvelope(reply.lease);
    if (!nested) {
      return { ok: false, refusal: "malformed", detail: "the embedded lease is not a well-formed hcl1 envelope" };
    }
    const nestedRaw = nested.raw as Record<string, unknown>;
    if (nestedRaw.key_id !== reply.key_id) {
      return {
        ok: false,
        refusal: "key_mismatch",
        detail: `the embedded lease names key ${JSON.stringify(nestedRaw.key_id)}, the reply names ${reply.key_id}`,
      };
    }
    leaseResult = verifyLeaseToken(reply.lease, opts);
    if (!leaseResult.ok && leaseResult.refusal !== "expired") {
      return {
        ok: false,
        refusal: leaseResult.refusal,
        detail: `the embedded lease does not verify: ${leaseResult.detail ?? leaseResult.refusal}`,
      };
    }
  }

  return { ok: true, payload: reply, lease: leaseResult };
}

// ---------------------------------------------------------------------------
// The projections
// ---------------------------------------------------------------------------

/**
 * The step-1 projection: what a VERIFIED lease proves, reduced to
 * `LeaseLimitClaims` (editions.ts — the resolver's lease interface point).
 * `limits` rides along only when the lease set at least one field, so a
 * `{}`-limits lease is a pure table fallback. This function NEVER sees an
 * unverified payload: callers project only the success arm.
 */
export function toLimitClaims(payload: LeasePayload): LeaseLimitClaims {
  const hasAgents = payload.limits?.agents !== undefined;
  const hasSpaces = payload.limits?.spaces !== undefined;
  if (!hasAgents && !hasSpaces) return { edition: payload.edition };
  const limits: { agents?: number | null; spaces?: number | null } = {};
  if (hasAgents) limits.agents = payload.limits!.agents;
  if (hasSpaces) limits.spaces = payload.limits!.spaces;
  return { edition: payload.edition, limits };
}

/**
 * The canonical payload bytes — SIGNER-side discipline (the issuing service
 * of a later step imports this so both implementations emit identical bytes
 * for identical claims; this package uses it only to document the form).
 * Field order is fixed by construction, so a payload parsed from a token
 * (any key order in the source JSON) serialises to the same bytes (AC-D6).
 * `after_edition` is written only when set; an unset limit field is written
 * as absent (`JSON.stringify` drops undefined), so `{}` stays `{}`.
 */
export function canonicalLeaseBytes(payload: LeasePayload): Buffer {
  const literal: Record<string, unknown> = {
    typ: "lease",
    v: LEASE_FORMAT_VERSION,
    key_id: payload.key_id,
    skid: payload.skid,
    alg: LEASE_ALG,
    edition: payload.edition,
    limits: {
      agents: payload.limits?.agents,
      spaces: payload.limits?.spaces,
    },
    issued_at: payload.issued_at,
    valid_until: payload.valid_until,
  };
  if (payload.after_edition !== undefined) literal.after_edition = payload.after_edition;
  return canonicalJsonBytes(literal);
}

/**
 * The check-in reply's canonical bytes — the mirror of `canonicalLeaseBytes`
 * for the second record type (a later step's issuing service signs exactly
 * these bytes): the reply's fixed field order is the one the reply section
 * of the step 2 specification gives — record type, version, key id,
 * signer-key id, algorithm, issue time, the embedded lease (or null), the
 * two revocation lists — with the optional `note` LAST when present and
 * absent when not. Pure, no cryptography (it stays inside the crypto-import
 * allowlist the guard test enforces).
 */
export function canonicalCheckinReplyBytes(payload: CheckinReplyPayload): Buffer {
  const literal: Record<string, unknown> = {
    typ: "checkin-reply",
    v: LEASE_FORMAT_VERSION,
    key_id: payload.key_id,
    skid: payload.skid,
    alg: LEASE_ALG,
    issued_at: payload.issued_at,
    lease: payload.lease,
    revoke_skids: payload.revoke_skids,
    revoke_keys: payload.revoke_keys,
  };
  if (payload.note !== undefined) literal.note = payload.note;
  return canonicalJsonBytes(literal);
}

/** The one serialisation discipline both canonical builders share: a fixed
 *  field order by construction, optional-last, `JSON.stringify` bytes. */
function canonicalJsonBytes(literal: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(literal), "utf-8");
}
