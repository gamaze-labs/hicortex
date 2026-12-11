/**
 * #688 step 4 (PR O, fix round 1) — the capture-admission GATE: the one
 * wiring the release that flips `LIMITS_ENFORCED` will use, at the three
 * seams a delivery from an agent beyond the edition's limit is refused (the
 * /distill intake, the /ingest endpoint, the hicortex_ingest tool).
 *
 * THE DRAIN IS NOT AN ENFORCEMENT POINT (a ruling, fix round 1): what the
 * intake admits is queued, and what is queued always distills — deleting a
 * user's queued work because of a limit is not acceptable, and the active
 * count can change between the intake and the drain anyway. An item queued
 * before the limits were in force distills whenever the drain reaches it.
 *
 * THE RULE being wired: an installation where the limits are in force and
 * that holds no key gets the Community edition — at most five ACTIVE agents
 * (active = captured in the last thirty days) and no space beyond the shared
 * one. An agent already inside the active set keeps capturing, whatever the
 * count. A delivery from an agent OUTSIDE the set, when the set is full, is
 * REFUSED: its sessions are never captured, not now and not later — an
 * accepted loss, ruled. A delivery that cannot be attributed to an agent is
 * always admitted. A key's lease raises or removes the limits from its first
 * verification.
 *
 * ONE RULE, ONE FUNCTION (fix round 1): the decision is editions.ts's own
 * `evaluateCaptureAdmission` — this module calls it, it does not recompose
 * `agentAddAllowed` beside it. This module owns the GATHERING only: the
 * predicate, the active window, the lease, the space count, and the refusal's
 * facts (one call of the limits resolver beside the decision, which returns
 * only the verdict).
 *
 * THE NOT-IN-FORCE PATH IS FREE (the hot-path condition): the ONE predicate is
 * asked first, and while the limits are not in force (the transition window,
 * a client or hosted home) it answers false without a single
 * read — so this gate resolves NOTHING (no active-agent query, no lease
 * read, no configuration read) until the predicate said yes. The
 * configuration arrives as a READER for exactly that reason (fix round 1):
 * an eager argument would be evaluated at the call site before the gate is
 * asked, putting a configuration parse on every POST of such a home.
 *
 * THE MANUAL-WRITE RULE (a ruling): a direct write records no sighting — an
 * agent known to the registry only through /ingest does not exist for the
 * count, so a manual write takes no agent slot. Below the cap such writes
 * are admitted; at the cap they are refused. `manual: true` judges exactly
 * that: against the cap, never against the set.
 *
 * Every dependency is injectable with the real one as the default — the
 * predicate through the seam's dependency object, the idiom the spaces
 * routes use for their limits source.
 */

import type Database from "better-sqlite3";
import { evaluateCaptureAdmission, resolveEditionLimits, type LeaseLimitClaims } from "./editions.js";
import { activeAgentIds } from "./observed-agents.js";
import { currentLeaseClaims } from "./lease-store.js";
import { configSpaceCount } from "./checkin-client.js";
import { enforcementOn } from "./enforcement.js";
import { hicortexHome } from "./paths.js";

/** The gate's answer: admitted, or the refusal's facts (the 200-skip body's
 *  numbers, so no seam computes them twice). */
export type CaptureAdmission =
  | { skip: false }
  | { skip: true; limit: true; edition: string; agentsUsed: number; agentsCap: number | null };

/** The gate's dependency set — every entry defaults to the real one, so a
 *  seam hands in nothing in production and a test hands in its own. */
export interface AdmissionDeps {
  /** The ONE predicate, no arguments (the configuration home is its
   *  default). Defaults to the real `enforcementOn`. */
  enforcementOn?: () => boolean;
  /** The verified lease's claims of the configuration home. */
  lease?: () => LeaseLimitClaims | null;
  /** The active-agent window over the database. */
  activeAgents?: (db: Database.Database) => Set<string>;
  /** The configuration's ACTIVE space count (the check-in's own reader). */
  spaceCount?: (config: Record<string, unknown> | null) => number;
  /** Whether the agent cap applies; defaults to the release constant
   *  (AGENT_LIMIT_ENFORCED, false). A test seam — no production caller sets it. */
  agentsEnforced?: () => boolean | undefined;
}

/**
 * A sentinel that can never be an agent id (ids are lowercase alphanumerics
 * with - or _, optionally one <harness>/ prefix): the manual write's seat at
 * the cap-only judgment — never in the active set, so the decision reduces
 * to `used < cap`, exactly the manual-write rule.
 */
const MANUAL_WRITE_SEAT = "\u0000manual";

/**
 * Judge one delivery. `agentId` null = un-attributable → always admitted
 * (the fail-open ruling); `manual` = a direct write → judged against the cap
 * only. The database and the configuration reader are the seam's own; both
 * are TOUCHED ONLY when the predicate said yes.
 */
export function resolveCaptureAdmission(
  input: {
    db: Database.Database;
    agentId: string | null;
    /** A direct write (the tool without an agent argument): no sighting, no
     *  slot — admitted below the cap, refused at it. */
    manual?: boolean;
    /** The configuration READER (its space count feeds the limits resolver).
     *  Called only after the predicate said yes — never when the limits are not in force. */
    readConfig: () => Record<string, unknown> | null;
  },
  deps: AdmissionDeps = {},
): CaptureAdmission {
  // The predicate, FIRST: while the limits are not in force it answers false
  // without a read, and this gate resolves nothing — that hot path is free.
  if (!(deps.enforcementOn ?? enforcementOn)()) return { skip: false };

  if (input.agentId === null && input.manual !== true) return { skip: false }; // un-attributable: admitted

  const active = (deps.activeAgents ?? activeAgentIds)(input.db);
  const lease = (deps.lease ?? (() => currentLeaseClaims(hicortexHome())))();
  const spaces = (deps.spaceCount ?? configSpaceCount)(input.readConfig());
  const seat = input.manual === true ? MANUAL_WRITE_SEAT : input.agentId!;
  // The frozen decision (editions.ts) — the rule lives in ONE function.
  const decision = evaluateCaptureAdmission({
    agentId: seat,
    activeAgentIds: active,
    activeSpaceCount: spaces,
    lease,
    enforced: true,
    agentsEnforced: deps.agentsEnforced?.(),
  });
  if (!decision.skip) return { skip: false };
  // The refusal's facts: the decision returns only the verdict, so ONE call
  // of the limits resolver beside it fills the 200-skip body's numbers.
  const limits = resolveEditionLimits({
    activeAgentCount: active.size,
    activeSpaceCount: spaces,
    lease,
    enforced: true,
    agentsEnforced: deps.agentsEnforced?.(),
  });
  return {
    skip: true,
    limit: true,
    edition: limits.edition,
    agentsUsed: limits.agents.used,
    agentsCap: limits.agents.cap,
  };
}

/** The refusal sentence of the manual-write tool — the facts of the gate's
 *  answer in ONE sentence that cannot read as an impossible fraction (an
 *  agent count above the cap is normal: the set may hold more than the cap
 *  after the window), followed by the remedy. */
export function agentLimitRefusalText(admission: Extract<CaptureAdmission, { skip: true }>): string {
  return (
    `Agent limit reached: this agent is new and the ${admission.edition} limit is ${admission.agentsCap} active agents ` +
    `(${admission.agentsUsed} active). ${AGENT_LIMIT_REMEDY}`
  );
}

/** The remedy sentence — the SAME words in the tool's refusal text and the
 *  client's run-summary line (Part 2's rule). */
export const AGENT_LIMIT_REMEDY =
  "Enter a license key with a higher agent limit (`hicortex license key <key>`), or wait until an inactive agent leaves the 30-day window.";
