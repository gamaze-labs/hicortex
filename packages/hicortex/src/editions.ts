/**
 * #688 step 1 — the edition table and the ONE limits resolver.
 *
 * THE single definition of editions and their limits (issue #688, design rule
 * 1): a pure, synchronous, total module — no fs, no db, no net, no imports at
 * runtime — so every surface (the daemon's payloads, the console, the nightly,
 * the hosted reader, later steps' lease store and display) derives the same
 * answer from the same table. Nothing else may read this table directly
 * except through `resolveEditionLimits`; `resolveSpacesLimit`
 * (spaces-api.ts) is its spaces-projection, a thin delegating wrapper.
 *
 * The lease rules (step 2 fills the lease; the interface point is here):
 *   - no lease → the `community` row (a keyless install);
 *   - a VERIFIED lease carries `limits` and they win FIELD-BY-FIELD over the
 *     table row for the named edition, so limits can change without a release
 *     (the table ships public pricing defaults only);
 *   - a lease naming an UNKNOWN edition resolves to the `community` label but
 *     keeps its explicit limits — an install older than a new edition keeps
 *     working, which is exactly why limits ride the lease;
 *   - editions differ by LIMITS, never by features: the output is numbers and
 *     nothing else, and nothing in this module gates a capability.
 *
 * Enforcement is ON (`LIMITS_ENFORCED` is true since the 0.30 flip); a caller
 * that passes `enforced: false` — the transition window, a client or hosted
 * home — still gets `cap: null` with `used` intact (#662's precedent — "never
 * a number in the page"). A null cap refuses nothing: `planSpaceCreate` /
 * `planSpaceUnarchive` test `cap !== null && used >= cap`, and the console's
 * Create lock never engages on null.
 */

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

/**
 * RULED (#688, coordinator decision 2026-12-01): the Community space cap —
 * 0 CONFIGURED spaces for a keyless install once enforcement is on. 0
 * because the pricing text's "default space" IS the shared pool, which is
 * not a space object ("two spaces" for Registered maps to cap 2 on
 * configured spaces, so "default space" maps to 0); the accepted consequence
 * is that a keyless install keeps every space it has but cannot create or
 * unarchive one.
 */
export const COMMUNITY_SPACES_CAP = 0;

/** One edition's default limits. `null` = unlimited (no cap). */
export interface EditionLimitSpec {
  agents: number | null;
  spaces: number | null;
}

/** The edition ids, in ascending order of entitlement. */
export type EditionId = "community" | "registered" | "business" | "enterprise";

/**
 * The default limits per edition — public pricing information, the defaults a
 * lease can override field-by-field. Enterprise is by quote: its row is
 * formally unlimited, but a real Enterprise lease always carries explicit
 * limits anyway (OPEN assumption, spec §10: Enterprise resolves only through
 * a lease).
 */
export const EDITIONS: Readonly<Record<EditionId, EditionLimitSpec>> = {
  community: { agents: 5, spaces: COMMUNITY_SPACES_CAP },
  registered: { agents: 15, spaces: 2 },
  business: { agents: 50, spaces: null },
  enterprise: { agents: null, spaces: null },
};

// ---------------------------------------------------------------------------
// The lease interface point (step 2 fills it)
// ---------------------------------------------------------------------------

/**
 * THE step-2 interface point: whatever a VERIFIED lease proves, reduced to
 * what limits need. Step 2's lease-store output satisfies this structurally —
 * no key material, no signature, no dates live here; this is the claims
 * projection only. Step 1 always passes `null` (no key exists yet).
 */
export interface LeaseLimitClaims {
  /** The lease's edition id. Unknown ids are tolerated (see the ladder). */
  edition: string;
  /** Explicit limits that win field-by-field over the table row. */
  limits?: { agents?: number | null; spaces?: number | null };
}

/** The resolved answer: one edition label and `{used, cap}` per dimension. */
export interface EditionLimits {
  /** The resolved label: the lease's edition when the table knows it, else
   *  `community` (an unknown edition resolves down, never up). */
  edition: EditionId;
  agents: { used: number; cap: number | null };
  spaces: { used: number; cap: number | null };
}

// ---------------------------------------------------------------------------
// The enforcement switch and the activity window
// ---------------------------------------------------------------------------

/**
 * The enforcement switch (#662 precedent: a dormant seam shipped first and
 * flipped in a later release — this one). While false the resolver reports `cap: null` on every
 * dimension for every branch of the ladder — behavior byte-identical to
 * pre-#688, nothing locked on any surface. TRUE since the flip (0.30): the
 * table/lease numbers ride as real caps — whether they BITE for a given home
 * is the enforcement module's question (the 30-day window of an installation that
 * existed before, the keyed lease, client/hosted homes never). Reverting the
 * release is this one constant.
 */
export const LIMITS_ENFORCED = true;

/**
 * The agent count is METERED, not enforced: the resolver reports the active-agent
 * `used` count and `cap: null` ("counted, no cap") whatever the edition or the
 * lease says, so no surface can say an agent is over a limit and the capture
 * admission never refuses on the agent count. The space limit is unaffected —
 * it still rides `LIMITS_ENFORCED`. The per-edition agent numbers in `EDITIONS`
 * stay as the table's published figures; flipping this constant to true is the
 * one change that would make them bite again.
 */
export const AGENT_LIMIT_ENFORCED = false;

/**
 * RULED (#688, coordinator decision 2026-12-01): the activity window is a
 * RELEASE-MANAGED CONSTANT, not a config key — 30 days of activity keep an
 * agent inside the active-agent count (`activeAgentIds`, observed-agents.ts).
 * The repo moved that family of knobs off the config file (calibration.ts
 * precedent); the window is part of the edition definition, public, and
 * changes only with a release, which is safe precisely because lease limits
 * override the table.
 */
export const AGENT_ACTIVITY_WINDOW_DAYS = 30;

// ---------------------------------------------------------------------------
// The ONE resolver
// ---------------------------------------------------------------------------

/**
 * Resolve the installation's edition limits. PURE and synchronous — a
 * function of its inputs alone; the only I/O is upstream (the SQL in
 * `activeAgentIds`, the config read for spaces). NEVER throws on malformed
 * claims: a non-string edition or a garbage limit field reads as absent, so
 * the ladder always answers.
 *
 * Resolution ladder:
 *  1. no lease → the `community` row;
 *  2. lease present → its `limits` fields win FIELD-BY-FIELD over the table
 *     row for the named edition (a `null` claim means explicitly unlimited;
 *     an absent/invalid field falls back to the table value);
 *  3. lease naming an unknown edition → label `community`, explicit limits
 *     still winning; no explicit limits → the community numbers;
 *  4. `enforced: false` (passed by a caller whose limits are not in force —
 *     the transition window, a client or hosted home; the default is
 *     LIMITS_ENFORCED, true since the 0.30 flip) → both caps come back
 *     `null` with `used` intact.
 */
export function resolveEditionLimits(input: {
  /** The active-agent count (`activeAgentIds(db).size` — the COUNT, not the
   *  set; membership is the adding predicate's own input). */
  activeAgentCount: number;
  /** The ACTIVE space count (archived excluded — `activeSpaces(...).length`). */
  activeSpaceCount: number;
  /** The verified lease's claims, or null/absent in step 1 (no key exists). */
  lease?: LeaseLimitClaims | null;
  /** Defaults to LIMITS_ENFORCED. */
  enforced?: boolean;
  /** Whether the agent cap applies — defaults to AGENT_LIMIT_ENFORCED (false:
   *  agents are counted, not limited). A seam so the refusal machinery that
   *  stays behind the constant remains testable; no production caller sets it. */
  agentsEnforced?: boolean;
}): EditionLimits {
  const lease = input.lease ?? null;
  const tableRow = leaseRow(lease);
  const enforced = input.enforced ?? LIMITS_ENFORCED;
  return {
    edition: tableRow.edition,
    agents: {
      used: input.activeAgentCount,
      cap: enforced && (input.agentsEnforced ?? AGENT_LIMIT_ENFORCED) ? tableRow.spec.agents : null,
    },
    spaces: {
      used: input.activeSpaceCount,
      cap: enforced ? tableRow.spec.spaces : null,
    },
  };
}

/** The table row a lease selects: its named edition when the table knows it,
 *  else community (label included — the ladder's step 3). Never throws. */
function leaseRow(lease: LeaseLimitClaims | null): { edition: EditionId; spec: EditionLimitSpec } {
  if (!lease) return { edition: "community", spec: EDITIONS.community };
  const named = typeof lease.edition === "string" && lease.edition in EDITIONS
    ? (lease.edition as EditionId)
    : "community";
  const base = EDITIONS[named];
  const claims = lease.limits;
  return {
    edition: named,
    spec: {
      agents: overrideCap(base.agents, claims?.agents),
      spaces: overrideCap(base.spaces, claims?.spaces),
    },
  };
}

/**
 * Field-by-field override: a claim of `null` is an explicit unlimited (it
 * WINS over the table), a non-negative integer wins as the number, and
 * anything else (absent, NaN, negative, fractional, non-number) reads as
 * absent — the table value stands. Never throws, never lets a malformed
 * claim put NaN on the wire.
 */
function overrideCap(tableValue: number | null, claim: number | null | undefined): number | null {
  if (claim === null) return null;
  if (typeof claim === "number" && Number.isInteger(claim) && claim >= 0) return claim;
  return tableValue;
}

// ---------------------------------------------------------------------------
// The adding predicate (the one thing a later enforcement step calls)
// ---------------------------------------------------------------------------

/**
 * May this agent still ADD? The "only adding stops" law as a predicate: at or
 * beyond the cap, agents already inside the active set keep capturing,
 * editing, reading — only ids OUTSIDE the set are refused.
 *
 *  - `cap === null` → always true (unlimited, or the limits not in force);
 *  - `agentId === null` (an un-attributable delivery) → true — fail-open
 *    (OPEN DECISION 4: refusing them risks bricking legacy clients with held
 *    cursors; the count is honest metering, not an adversarial boundary);
 *  - an id already in the active set → true, whatever the count;
 *  - else `used < cap`.
 */
export function agentAddAllowed(
  agentId: string | null,
  activeAgentIds: ReadonlySet<string>,
  limits: EditionLimits,
): boolean {
  const cap = limits.agents.cap;
  if (cap === null) return true;
  if (agentId === null) return true;
  if (activeAgentIds.has(agentId)) return true;
  return limits.agents.used < cap;
}

// ---------------------------------------------------------------------------
// The capture-admission decision (#688 step 2 — pure, UNWIRED)
// ---------------------------------------------------------------------------

/** The inputs of the capture-admission decision. `activeAgentIds` is the
 *  WINDOWED set the caller already resolved (`activeAgentIds(db)`,
 *  observed-agents.ts — the window is the caller's, the predicate is
 *  clock-free); `activeSpaceCount` feeds the ONE resolver so the decision
 *  rests on the same `EditionLimits` every other surface computes. */
export interface CaptureAdmissionInput {
  /** The delivery's normalized agent id, or null when un-attributable. */
  agentId: string | null;
  /** The active-agent window (membership AND the count — one input). */
  activeAgentIds: ReadonlySet<string>;
  /** The ACTIVE space count (archived excluded), as everywhere else. */
  activeSpaceCount: number;
  /** The verified lease's claims (lease-store.ts), or null (keyless). */
  lease?: LeaseLimitClaims | null;
  /** Defaults to LIMITS_ENFORCED. */
  enforced?: boolean;
  /** Defaults to AGENT_LIMIT_ENFORCED (see resolveEditionLimits). */
  agentsEnforced?: boolean;
}

/**
 * May this delivery be captured? The composition of `agentAddAllowed` with
 * the lease claims and the active-agent window — the decision the later
 * enforcement step of #688 wires at the three gate seams (the /distill
 * intake after the capture-pause branch, /ingest and the explicit-mark
 * path, the queue drain). The answer is the capture-pause precedent's
 * 200-skip shape: `{skip: true, limit: true}` — a 4xx would hold the
 * client's cursor and retry the same segment forever.
 *
 * NAMED CONSEQUENCE (inherited from step 1 §6, an unsettled decision for
 * the wiring step): the client advances its per-session cursor on ANY 200,
 * so a segment refused here is never captured later — not on retry, not
 * after an upgrade raises the cap. Nothing in step 2 calls this function;
 * that decision belongs to the step that flips the switch.
 */
export function evaluateCaptureAdmission(input: CaptureAdmissionInput): { skip: false } | { skip: true; limit: true } {
  const limits = resolveEditionLimits({
    activeAgentCount: input.activeAgentIds.size,
    activeSpaceCount: input.activeSpaceCount,
    lease: input.lease ?? null,
    enforced: input.enforced,
    agentsEnforced: input.agentsEnforced,
  });
  return agentAddAllowed(input.agentId, input.activeAgentIds, limits)
    ? { skip: false }
    : { skip: true, limit: true };
}
