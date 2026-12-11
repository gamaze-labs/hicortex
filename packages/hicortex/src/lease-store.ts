/**
 * #688 step 2 (PR E) — the on-disk lease store, the clock high-water, and
 * the ONE read model.
 *
 * Storage: a separate small file `<stateDir>/lease.json` — NOT state.json
 * (that file carries the large moduleIndex; a security artifact with its own
 * writers and lifecycle gets its own corruption/IO surface — the
 * capture-cursors.ts precedent) and NOT the DB (client mode has no DB, and
 * the CLI must read this without opening the store).
 *
 *   { "v": 1, "key_id": "hck-…", "lease": "hcl1.…", "last_verified_at": "…",
 *     "distrusted_skids": [], "revoked_keys": [], "updated_at": "…" }
 *
 * Writers — exactly THREE code paths, all in this module:
 * `importLeaseToken` (the `hicortex license import` command — whose RUNNER
 * takes the check-in's single-flight lock around the whole synchronous call,
 * #688 step 4 PR N fix round 1), `applyCheckinReply` (the pure function the
 * check-in client calls), and `clearLeaseStore` (the `license key --clear`
 * command). There is no daemon write path, and none is needed: every reader
 * re-reads the file per decision, so an import while the daemon runs takes
 * effect at the next gated read, like a config edit.
 *
 * Protection: atomic write (temp + rename, the state.ts idiom), symlink-safe
 * (the rename REPLACES a planted link, never writes through it — the
 * identity-store.ts discipline), mode 0600 on create (the file carries the
 * key id, which is a credential for obtaining leases — config.json's
 * default-mode posture is deliberately not followed here). A corrupt or
 * unreadable file reads as ABSENT with one warn: fail-closed to the keyless
 * defaults — the signed lease inside is self-protecting, and losing the
 * advisory distrust lists to corruption only re-admits keys the server
 * re-revokes at the next check-in.
 *
 * THE CLOCK HIGH-WATER (`last_verified_at`) is advanced by exactly those
 * writers and NEVER by the read path: `currentLeaseClaims` /
 * `currentLeaseStatus` are called per gate decision, and a per-request read
 * that wrote would make every gated read a file write. It advances to the
 * issue time of the record that verified (the server's clock — the local
 * clock is exactly what the floor exists to distrust) and never decreases
 * (max discipline, compared as instants).
 *
 * THE BINDING GUARD (#688 step 4, PR N): a lease belongs to the key it names.
 * Both read-model entry points bind the store to the configuration's
 * `licenseKey` (when the row is a well-formed key id — the configuration path
 * injectable like the clock and the trust set): a store whose key id differs
 * yields NO claims (the keyless row) and the status says `unbound`, naming
 * both ids. Fixing the configuration row revives the lease byte-identically —
 * nothing is deleted. A configuration that cannot be read or parsed leaves
 * the lease STANDING (fail-open, one warn): the signature is the security,
 * and an installation that cannot read its own configuration has a bigger
 * problem than its edition.
 *
 * The READ MODEL implements the expired-floor split: a verified lease → its
 * claims; expired WITH a floor edition → that edition's table row via
 * `{edition}` (no limits — the step-1 resolver applies the table); expired
 * without, or any other refusal → null (the keyless row). NOTHING is EVER
 * DELETED: the store keeps an expired lease — diagnostics can show WHY the
 * install dropped, and the next check-in replaces it.
 *
 * No in-process cache in v1: one file read + one Ed25519 check per call
 * (microseconds, far below the SQL the same request already runs); the
 * durable "cache" is the token itself. Every surface — daemon, nightly,
 * CLI, status, doctor — calls this ONE function: one clock, one source of
 * truth.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  KEY_ID_PATTERN,
  verifyLeaseToken,
  type LeaseRefusal,
  type SigningKey,
  type VerifiedCheckinReply,
} from "./lease-format.js";
import { SHIPPED_SIGNING_KEYS } from "./lease-keys.js";
import type { LeaseLimitClaims } from "./editions.js";
import { persistConfigUpdates } from "./init.js";

const LEASE_FILE = "lease.json";
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// The store shape
// ---------------------------------------------------------------------------

/** The persisted store, `<stateDir>/lease.json`. */
export interface LeaseStore {
  v: 1;
  /** The key id this installation is bound to (from the verified lease). */
  key_id: string | null;
  /** The lease token (the full `hcl1` envelope), or null once revoked. */
  lease: string | null;
  /** The clock high-water — see the module header. */
  last_verified_at: string | null;
  /** Signer-key ids to refuse forever (delivered by a signed reply). */
  distrusted_skids: string[];
  /** Key ids the issuer revoked; importing one of these is refused. */
  revoked_keys: string[];
  /** Write time of this file (diagnostics only). */
  updated_at: string;
}

/** A fresh, empty store (keyless — reads as the free row everywhere). */
export function emptyLeaseStore(now: Date = new Date()): LeaseStore {
  return {
    v: 1,
    key_id: null,
    lease: null,
    last_verified_at: null,
    distrusted_skids: [],
    revoked_keys: [],
    updated_at: now.toISOString(),
  };
}

/** Build a store with EXACTLY the §3.1 field order, whatever the input's. */
function makeStore(fields: {
  keyId: string | null;
  lease: string | null;
  lastVerifiedAt: string | null;
  distrustedSkids: readonly string[];
  revokedKeys: readonly string[];
  updatedAt: string;
}): LeaseStore {
  return {
    v: 1,
    key_id: fields.keyId,
    lease: fields.lease,
    last_verified_at: fields.lastVerifiedAt,
    distrusted_skids: [...new Set(fields.distrustedSkids)].sort(),
    revoked_keys: [...new Set(fields.revokedKeys)].sort(),
    updated_at: fields.updatedAt,
  };
}

/** Once-per-process warn flag: a broken file errors on every read, and the
 *  read must keep working — one warn line, then silence. */
let warnedBrokenStore = false;

function warnBroken(detail: string): void {
  if (warnedBrokenStore) return;
  warnedBrokenStore = true;
  console.warn(`[hicortex] lease store unreadable — treating it as absent (the keyless defaults apply). ${detail}`);
}

/**
 * Read the store. NEVER THROWS: absent → null (silent — keyless is the
 * normal state), corrupt/unreadable/shape-invalid → null with ONE warn
 * (fail-closed). The read path must not take a request down with it.
 */
export function readLeaseStore(stateDir: string): LeaseStore | null {
  let raw: string;
  try {
    raw = readFileSync(join(stateDir, LEASE_FILE), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    warnBroken(`Cause: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warnBroken(`Cause: not valid JSON (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnBroken("Cause: not a JSON object");
    return null;
  }
  const v = parsed as Record<string, unknown>;
  const stringList = (value: unknown): string[] | null =>
    Array.isArray(value) && value.every((e) => typeof e === "string") ? (value as string[]) : null;
  const distrusted = stringList(v.distrusted_skids);
  const revoked = stringList(v.revoked_keys);
  if (
    v.v !== 1 ||
    !(typeof v.key_id === "string" || v.key_id === null) ||
    !(typeof v.lease === "string" || v.lease === null) ||
    !(typeof v.last_verified_at === "string" || v.last_verified_at === null) ||
    distrusted === null ||
    revoked === null ||
    typeof v.updated_at !== "string"
  ) {
    warnBroken("Cause: not the lease-store shape");
    return null;
  }
  return makeStore({
    keyId: v.key_id,
    lease: v.lease,
    lastVerifiedAt: v.last_verified_at,
    distrustedSkids: distrusted,
    revokedKeys: revoked,
    updatedAt: v.updated_at,
  });
}

/**
 * Persist the store ATOMICALLY and SAFELY: a fresh temp file (mode 0600 —
 * the key id inside is a credential for obtaining leases) renamed over the
 * target. The rename is the symlink guarantee: a link planted at the target
 * is REPLACED, never written through. THROWS on failure — a write the
 * caller believes succeeded must never be silently skipped (the callers are
 * the two writers; a failed import or check-in apply surfaces to the
 * operator).
 */
export function writeLeaseStore(stateDir: string, store: LeaseStore): void {
  mkdirSync(stateDir, { recursive: true });
  const target = join(stateDir, LEASE_FILE);
  const tmp = join(stateDir, `.lease.json.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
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

// ---------------------------------------------------------------------------
// The read model
// ---------------------------------------------------------------------------

/** Read-model options: the clock and the trust set are injectable (never
 *  environment-overridable); the shipped anchors are the default. The
 *  binding guard's configuration path is injectable the same way. */
export interface LeaseReadOpts {
  now?: Date;
  trustedKeys?: readonly SigningKey[];
  /** The configuration file the binding guard reads the bound key from —
   *  default `<stateDir>/config.json` (the one config every install has). */
  configPath?: string;
}

/** Once-per-process warn flag: a broken configuration errors on every read,
 *  and the read must keep working — one warn line, then silence. */
let warnedUnreadableConfig = false;

/** The bound key id the configuration names, when its `licenseKey` row is a
 *  well-formed key id. An ABSENT configuration is no bound key (silent — the
 *  lease applies as before); a configuration that exists but cannot be read
 *  or parsed is NO bound key either, with ONE warn — the lease stands
 *  (fail-open: the signature is the security, not the row). */
function boundKeyId(stateDir: string, configPath?: string): string | null {
  const path = configPath ?? join(stateDir, "config.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (!warnedUnreadableConfig) {
      warnedUnreadableConfig = true;
      console.warn(
        `[hicortex] the configuration could not be read — the stored license stands. Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!warnedUnreadableConfig) {
      warnedUnreadableConfig = true;
      console.warn(
        `[hicortex] the configuration is not valid JSON — the stored license stands. Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = (parsed as Record<string, unknown>).licenseKey;
  // The guard binds only on a PRESENT, VALID key id: no row, or a row that is
  // not a key id (a retired value), leaves the lease applying as before.
  return typeof value === "string" && KEY_ID_PATTERN.test(value) ? value : null;
}

/** The richer status: claims plus everything a diagnostic surface (step 4's
 *  status/doctor/console lines) needs to explain the current state. */
export interface LeaseStatus {
  /** A lease token is present in the store. */
  present: boolean;
  /** The projection the resolver consumes (null = the keyless row). */
  claims: LeaseLimitClaims | null;
  /** The lease's named edition, when a token is present (even unverifiable). */
  edition: string | null;
  /**
   * #688 step 4 (PR P): the edition this lease drops to at its end
   * (`after_edition` — what a trial drops to); on the expired arm, the floor
   * the read model projects. Null when the lease names none. ADDITIVE: the
   * field exists so the licence surfaces state the drop without re-deriving
   * it; no existing answer changes.
   */
  afterEdition: string | null;
  /** The lease's expiry instant, when the token verified. */
  expiresAt: string | null;
  /** Whole days from the effective now to expiry (negative once past). */
  daysRemaining: number | null;
  /** True when verification refused with `expired`. */
  expired: boolean;
  /** Why verification refused, when it did. */
  refusal: LeaseRefusal | null;
  keyId: string | null;
  distrustedSkids: string[];
  revokedKeys: string[];
  lastVerifiedAt: string | null;
  /** The key id the configuration binds this installation to (null when it
   *  names none — or cannot be read, in which case the lease stands). */
  boundKeyId: string | null;
  /** True when a lease is held but belongs to a key other than the bound one:
   *  it yields no claims, and fixing the configuration row revives it. */
  unbound: boolean;
}

/**
 * Verify the stored lease against the store's own distrust list and clock
 * high-water. Shared by both read-model entry points; never throws (a
 * malformed token is a typed refusal, not an exception).
 */
function verifyStored(store: LeaseStore, opts: LeaseReadOpts): ReturnType<typeof verifyLeaseToken> | null {
  if (store.lease === null) return null;
  return verifyLeaseToken(store.lease, {
    trustedKeys: opts.trustedKeys ?? SHIPPED_SIGNING_KEYS,
    distrustedSkids: new Set(store.distrusted_skids),
    now: opts.now ?? new Date(),
    lastVerifiedAt: store.last_verified_at,
  });
}

/**
 * The floor projection: an expired lease that named a floor edition still
 * yields CLAIMS (that edition's table row — the resolver applies it, no
 * lease limits); every other refusal yields null (the keyless row). This is
 * the other half of the expired-floor split — `LeaseLimitClaims` has no
 * floor field by design, so the split lives here, not in the resolver.
 */
function claimsOf(verified: ReturnType<typeof verifyLeaseToken> | null): LeaseLimitClaims | null {
  if (verified === null) return null;
  if (verified.ok) return verified.claims;
  if (verified.refusal === "expired" && verified.floorEdition !== undefined) {
    return { edition: verified.floorEdition };
  }
  return null;
}

/**
 * THE one read model: what limits apply right now. Read → re-verify (with
 * the store's distrust list and the rollback floor) → project. Null means
 * keyless (the free row); a floor-edition expiry means the floor's row.
 * Never writes, never throws.
 */
export function currentLeaseClaims(
  stateDir: string,
  opts: LeaseReadOpts = {},
): LeaseLimitClaims | null {
  const store = readLeaseStore(stateDir);
  if (store === null) return null;
  // The binding guard: a store bound to another key than the configuration's
  // yields no claims — the keyless row. Nothing is deleted; fixing the
  // configuration row revives the lease byte-identically.
  const bound = boundKeyId(stateDir, opts.configPath);
  if (bound !== null && store.key_id !== bound) return null;
  return claimsOf(verifyStored(store, opts));
}

/** The read model's full answer (see `LeaseStatus`) — the seed of the
 *  status/doctor/console lines of a later step; `hicortex license show` prints
 *  it today. Never writes, never throws. */
export function currentLeaseStatus(stateDir: string, opts: LeaseReadOpts = {}): LeaseStatus {
  const now = opts.now ?? new Date();
  const store = readLeaseStore(stateDir);
  const bound = boundKeyId(stateDir, opts.configPath);
  if (store === null) {
    return {
      present: false,
      claims: null,
      edition: null,
      afterEdition: null,
      expiresAt: null,
      daysRemaining: null,
      expired: false,
      refusal: null,
      keyId: null,
      distrustedSkids: [],
      revokedKeys: [],
      lastVerifiedAt: null,
      boundKeyId: bound,
      unbound: false,
    };
  }
  const verified = verifyStored(store, opts);
  const unbound = bound !== null && store.key_id !== bound;
  const claims = unbound ? null : claimsOf(verified);
  const expired = verified !== null && !verified.ok && verified.refusal === "expired";
  const expiresAt = verified?.ok ? verified.expiresAt : null;
  let daysRemaining: number | null = null;
  if (expiresAt !== null) {
    // The effective now the verification used (floor included) — the same
    // clock the expiry was judged by.
    const floor = store.last_verified_at !== null ? Date.parse(store.last_verified_at) : NaN;
    const issued = verified?.ok ? Date.parse(verified.payload.issued_at) : NaN;
    const effective = Math.max(now.getTime(), ...[floor, issued].filter((t) => !Number.isNaN(t)));
    daysRemaining = Math.floor((Date.parse(expiresAt) - effective) / DAY_MS);
  }
  return {
    present: store.lease !== null,
    claims,
    edition: verified?.ok ? verified.payload.edition : null,
    afterEdition:
      verified === null
        ? null
        : verified.ok
          ? (verified.payload.after_edition ?? null)
          : (verified.floorEdition ?? null),
    expiresAt,
    daysRemaining,
    expired,
    refusal: verified !== null && !verified.ok ? verified.refusal : null,
    keyId: store.key_id,
    distrustedSkids: store.distrusted_skids,
    revokedKeys: store.revoked_keys,
    lastVerifiedAt: store.last_verified_at,
    boundKeyId: bound,
    unbound,
  };
}

// ---------------------------------------------------------------------------
// The writers
// ---------------------------------------------------------------------------

/** The max-never-decreases discipline for the clock high-water, as
 *  instants. A non-parseable candidate is ignored (a corrupt value must not
 *  poison the floor). */
function advanceHighWater(current: string | null, candidate: string | null): string | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return Date.parse(candidate) >= Date.parse(current) ? candidate : current;
}

/**
 * Apply a VERIFIED check-in reply to a store — the pure writer the check-in
 * client of a later step calls after `verifyCheckinReply` succeeds. Returns
 * the NEXT store; persists nothing (the caller writes when its own
 * transaction completes). Rules (spec §2.5):
 *   - `revoke_skids` unions into the distrust list — it applies to every
 *     install that receives it, permanently;
 *   - `revoke_keys` applies only when it names THIS store's key id: the
 *     lease is cleared and the revocation recorded forever, so later
 *     imports of that key's tokens are refused. Revocation wins over a
 *     simultaneously delivered lease (a reply that both revokes a key and
 *     issues for it is contradictory; the refusal stands);
 *   - the embedded lease is adopted only when it VERIFIED (an expired one
 *     keeps the current lease — nothing is deleted);
 *   - the high-water advances to the reply's issue time, never decreasing.
 * Passing a reply that did not verify is a programming error and throws.
 */
export function applyCheckinReply(
  store: LeaseStore,
  reply: VerifiedCheckinReply,
  now: Date = new Date(),
): LeaseStore {
  if (!reply.ok) {
    throw new Error(`applyCheckinReply expects a VERIFIED reply, got refusal "${reply.refusal}"`);
  }
  const revoked = store.key_id !== null && reply.payload.revoke_keys.includes(store.key_id);
  const next = makeStore({
    keyId: store.key_id,
    lease: revoked ? null : store.lease,
    lastVerifiedAt: advanceHighWater(store.last_verified_at, reply.payload.issued_at),
    distrustedSkids: [...store.distrusted_skids, ...reply.payload.revoke_skids],
    revokedKeys: revoked && store.key_id !== null ? [...store.revoked_keys, store.key_id] : store.revoked_keys,
    updatedAt: now.toISOString(),
  });
  if (!revoked && reply.lease !== null && reply.lease.ok) {
    next.lease = reply.payload.lease;
    next.key_id = reply.lease.payload.key_id;
  }
  return next;
}

/** Import options: the clock and trust set are injectable (tests); the
 *  config path defaults to `<stateDir>/config.json` (the one config file
 *  every install has — the manual path installs the key too, so an offline
 *  install never pastes it separately). */
export interface LeaseImportOpts extends LeaseReadOpts {
  configPath?: string;
}

/** An import's outcome: the verified claims, or the typed refusal that
 *  stopped it (with `revoked_key` — a STORE-level refusal the pure verifier
 *  cannot know: this installation's recorded revocation list). */
export type LeaseImportResult =
  | { ok: true; claims: LeaseLimitClaims; keyId: string; expiresAt: string | null }
  | { ok: false; refusal: LeaseRefusal | "revoked_key"; detail?: string };

/**
 * The manual import path — `hicortex license import` (the emailed/offline
 * artifact and the outage fallback; the air-gapped install's only path).
 * SYNCHRONOUS, and unchanged from its merged shape: the package's exported
 * signatures are a contract for the issuing service, whose tests compile
 * these sources. The check-in's single-flight lock is taken by the COMMAND
 * that runs this (#688 step 4, PR N, fix round 1 — license-cli.ts's
 * `runLicenseImport`), held around the whole call, so no check-in can
 * read-modify-write the lease store while an import runs. Verify against the
 * shipped anchors plus the store's own distrust list, then, on success:
 * persist the token, bind the store to the lease's key id, set
 * `config.licenseKey` to it (through the strict config-persist helper —
 * never a raw rewrite; a malformed config aborts the import with nothing
 * written), advance the high-water, and answer the claims. A refusal changes
 * NOTHING: no store write, no config write.
 */
export function importLeaseToken(
  stateDir: string,
  token: string,
  opts: LeaseImportOpts = {},
): LeaseImportResult {
  const store = readLeaseStore(stateDir) ?? emptyLeaseStore(opts.now ?? new Date());
  const verified = verifyLeaseToken(token, {
    trustedKeys: opts.trustedKeys ?? SHIPPED_SIGNING_KEYS,
    distrustedSkids: new Set(store.distrusted_skids),
    now: opts.now ?? new Date(),
    lastVerifiedAt: store.last_verified_at,
  });
  if (!verified.ok) {
    return verified.detail === undefined
      ? { ok: false, refusal: verified.refusal }
      : { ok: false, refusal: verified.refusal, detail: verified.detail };
  }
  if (store.revoked_keys.includes(verified.payload.key_id)) {
    return {
      ok: false,
      refusal: "revoked_key",
      detail: `key ${verified.payload.key_id} was revoked by the issuer and can no longer be installed here`,
    };
  }
  // Config first, store second — and if the STORE write then fails, the key
  // id is set with no lease: the installation reads as KEYLESS (a key grants
  // nothing locally; only a verified lease does), and re-running the import
  // repairs it. Pinned by a test. The order is deliberate: a strict-load
  // failure (a malformed config.json) aborts the import with nothing
  // written, and config errors are the failure an operator can actually
  // cause.
  //
  // PERMISSIONS ASYMMETRY — CLOSED (#688 step 4, PR M): this write once
  // landed in config.json with the DEFAULT permissions while the store file
  // was already owner-only (the key id is a credential for obtaining
  // leases), and the asymmetry was recorded here as a coordinator decision
  // left open. It is closed: every writer of config.json now routes through
  // init.ts's owner-only primitive (created 0600, every rewrite tightening a
  // wider mode), so both files carry the same posture.
  persistConfigUpdates(opts.configPath ?? join(stateDir, "config.json"), {
    licenseKey: verified.payload.key_id,
  });
  writeLeaseStore(
    stateDir,
    makeStore({
      keyId: verified.payload.key_id,
      lease: token,
      lastVerifiedAt: advanceHighWater(store.last_verified_at, verified.payload.issued_at),
      distrustedSkids: store.distrusted_skids,
      revokedKeys: store.revoked_keys,
      updatedAt: (opts.now ?? new Date()).toISOString(),
    }),
  );
  return {
    ok: true,
    claims: verified.claims,
    keyId: verified.payload.key_id,
    expiresAt: verified.expiresAt,
  };
}

/**
 * Clear the store — `hicortex license key --clear`: the lease and the store's
 * key binding go; the distrust list and the revocation list STAY (a signer
 * key once distrusted stays distrusted, and a key the issuer revoked is not
 * un-revoked by the operator removing it here — the key was removed, not
 * revoked, so a later import of that key's token still succeeds). The clock
 * high-water stays too: a cleared installation that re-enters a key must not
 * accept a lease issued before the last thing it verified. The caller removes
 * the configuration's key row (the ONE configuration writer); this writer
 * runs FIRST, so a failure between the two leaves a configured key with no
 * lease — keyless, waiting for the next check-in — never a lease without its
 * configuration row.
 */
export function clearLeaseStore(stateDir: string, now: Date = new Date()): void {
  const store = readLeaseStore(stateDir) ?? emptyLeaseStore(now);
  writeLeaseStore(
    stateDir,
    makeStore({
      keyId: null,
      lease: null,
      lastVerifiedAt: store.last_verified_at,
      distrustedSkids: store.distrusted_skids,
      revokedKeys: store.revoked_keys,
      updatedAt: now.toISOString(),
    }),
  );
}

/** The store's path — exposed for tests that assert on the file itself. */
export function leaseStorePath(stateDir: string): string {
  return join(stateDir, LEASE_FILE);
}
