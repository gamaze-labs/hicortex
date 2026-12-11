/**
 * #642 AC-11 — the observed-agents store, completed by #688 step 1 (PR B)
 * into THE agent registry. #785 (the owner's ruling, 4 December 2026) set
 * the one writer: ONLY CAPTURE. A folder counts as an agent when it
 * actually captures; a read carrying `?agent=` records nothing — no row is
 * created, nothing is refreshed (the read seam in mcp-server.ts resolves
 * membership from the sanitized id alone and touches no store).
 *
 * Before #785, every gated read upserted the self-asserted `agent` param
 * ("first-prompt discovery"). That made the registry writable by any bearer
 * holder with an unbounded stream of names, and — once the edition limits
 * switch on — let reads consume the agent cap and lock a real new agent out
 * of capture. Discovery now begins at the first capture (the first nightly
 * or first pushed delivery), not at the first prompt.
 *
 * The capture sighting ladder (`recordCaptureSighting`, one upsert per
 * /distill delivery; per-workspace identity lives in `workspace_path`,
 * never in `source_agent`, which is raw harness-qualified provenance and a
 * constant for some harnesses):
 *   - `workspace_path` present and its basename sanitizes to a valid id →
 *     that id (the #600 rule — the sanitized basename, the same grammar
 *     `workspaceAgentId` applies on the client);
 *   - `workspace_path` present but the basename sanitizes to NOTHING (only
 *     symbols/non-ASCII) → records NOTHING, never falling back to
 *     `source_agent`: the delivery is un-attributable and the fail-open rule
 *     governs it (not counted, never refused); a fallback would mint a junk
 *     id or fold such workspaces into a harness constant;
 *   - no `workspace_path` → `normalizeAgentId(source_agent)`; null too →
 *     nothing.
 *
 * Storage-style module (the db.ts/storage.ts layout): recordObservedAgent is
 * the raw upsert (throws on store errors like any storage fn) and
 * recordCaptureSighting the fail-soft CAPTURE-seam wrapper — a store hiccup
 * must never break the delivery itself (a sighting is advisory metadata,
 * not a gate input), so it normalizes, swallows store errors with ONE
 * lifetime warn, and hands back the normalized id so the caller resolves
 * attribution from the SAME value it recorded.
 *
 * Rows that READS created before #785 are left as they are (no migration,
 * no deletion — the rule until 0.30.0 ships keeps every migration
 * additive). They stop being refreshed, so they age out of
 * `activeAgentIds`'s window on their own.
 */

import { basename } from "node:path";
import type Database from "better-sqlite3";
import { normalizeAgentId, sanitizeAgentId } from "./identity-store.js";
import { AGENT_ACTIVITY_WINDOW_DAYS } from "./editions.js";

/** One observed workspace/agent: firstSeen is its discovery time (its first
 *  CAPTURE — never rewritten), lastSeen its most recent capture (the
 *  dashboard's "newest first" ordering). */
export interface ObservedAgent {
  agent: string;
  first_seen: string;
  last_seen: string;
}

/**
 * Upsert one observed agent: first_seen is PRESERVED on conflict (discovery
 * is a fact about the past), last_seen always advances to now. One
 * INSERT ... ON CONFLICT statement — no read-modify-write race window between
 * two concurrent reads of the same agent.
 */
export function recordObservedAgent(db: Database.Database, agent: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO observed_agents (agent, first_seen, last_seen) VALUES (?, ?, ?)
     ON CONFLICT(agent) DO UPDATE SET last_seen = excluded.last_seen`,
  ).run(agent, now, now);
}

/**
 * Every observed agent, newest activity first (last_seen DESC, agent ASC as
 * the deterministic tiebreak — ISO timestamps share ms, not everybody sleeps
 * between prompts). The GET /spaces adapter feeds this straight into the
 * unassigned computation.
 */
export function listObservedAgents(db: Database.Database): ObservedAgent[] {
  return db
    .prepare(
      `SELECT agent, first_seen, last_seen FROM observed_agents
       ORDER BY last_seen DESC, agent ASC`,
    )
    .all() as ObservedAgent[];
}

// ---------------------------------------------------------------------------
// #688 step 1 (PR B) — the capture-side sighting + the active-agent window
// ---------------------------------------------------------------------------

/** Once-per-process warn flag for the CAPTURE seam (its own flag so a log
 *  reader can tell which seam's store hiccup it was). */
let warnedCaptureStoreFailure = false;

/**
 * The capture sighting ladder, pure: which agent id a /distill delivery
 * attributes to, or null when it is un-attributable (records nothing). See
 * the module header for the reasoning — the basename of `workspace_path` is
 * the per-workspace identity (#600 rule: `sanitizeAgentId(basename(path))`,
 * the same grammar the client's workspaceAgentId applies); `source_agent`
 * is the FALLBACK only, because it is raw harness-qualified provenance
 * (`claude-code/<project>`, `hermes/<profile>`) or a harness constant.
 */
export function captureSightingId(
  workspacePath: string | null,
  sourceAgent: unknown,
): string | null {
  if (workspacePath !== null) {
    // Present-but-unsanitizable records NOTHING — no fallback to source_agent
    // (#688 finding 14: the delivery is un-attributable; minting a junk id or
    // folding such workspaces into a harness constant would be worse).
    return sanitizeAgentId(basename(workspacePath));
  }
  return normalizeAgentId(sourceAgent);
}

/**
 * One capture-side sighting per /distill delivery (#688 step 1): resolves the
 * ladder and upserts. Called at the intake seam AFTER the capture-pause
 * branch, so a deliberately paused bundle does not refresh activity. Fail-soft
 * exactly like the read seam — the sighting is advisory, so a store hiccup
 * warns ONCE per process and never fails the delivery that triggered it.
 * Returns the id recorded (null = un-attributable, nothing recorded).
 */
export function recordCaptureSighting(
  db: Database.Database,
  workspacePath: string | null,
  sourceAgent: unknown,
): string | null {
  const id = captureSightingId(workspacePath, sourceAgent);
  if (!id) return null;
  try {
    recordObservedAgent(db, id);
  } catch (err) {
    if (!warnedCaptureStoreFailure) {
      warnedCaptureStoreFailure = true;
      console.warn(
        `[hicortex] observed-agents store unavailable at the capture seam — agent counting paused ` +
          `(capture is unaffected). Cause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return id;
}

/**
 * The ACTIVE agents (#688 step 1): registry rows with `last_seen` inside the
 * window (default AGENT_ACTIVITY_WINDOW_DAYS, editions.ts — a release-managed
 * constant; ISO-string comparison, sound because every writer stores
 * `new Date().toISOString()`). THE source of truth for the edition agent
 * limit's `used` number and the check-in payload's agent count — the same
 * number from the same function on every surface. `now` is injectable so
 * window boundaries are testable; ids come back already normalized by
 * construction (both seams normalize before they upsert).
 */
export function activeAgentIds(
  db: Database.Database,
  windowDays: number = AGENT_ACTIVITY_WINDOW_DAYS,
  now: Date = new Date(),
): ReadonlySet<string> {
  const cutoff = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const rows = db
    .prepare("SELECT agent FROM observed_agents WHERE last_seen >= ?")
    .all(cutoff) as Array<{ agent: string }>;
  return new Set(rows.map((r) => r.agent));
}
