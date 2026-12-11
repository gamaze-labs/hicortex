/**
 * Pure handlers for the spaces admin API (#642 AC-10 + #662): GET /spaces
 * (spaces, display names, members, per-space counts, the edition limit, the
 * observed unassigned agents), PUT /spaces/assign + PUT /spaces/unassign
 * (`{agent, space}`), and the #662 management verbs — POST /spaces (create),
 * PATCH /spaces/:id (edit), DELETE /spaces/:id (the explicit memory policy)
 * and POST /spaces/:id/rename. The marker-key-api.ts layout: validation +
 * plan/response shaping HERE, side-effect-free; the adapter in mcp-server.ts
 * (createSpacesAdminRoutes) owns the I/O — fresh config read, the backup,
 * the DB step (spaces-store.ts), persistConfigUpdates, the LIVE re-resolution
 * of the boot module vars, the one log line per write.
 *
 * The model rules these handlers enforce (the #642/#662 rulings):
 *   - a space EXISTS BY CONFIG PRESENCE, and this API is what writes that
 *     presence, live: create adds an entry, edit changes one, delete removes
 *     it (after its memories are moved to the shared pool or deleted —
 *     explicitly, never a default), rename re-stamps its id on every row.
 *     Assign to an unconfigured id is STILL a 404 naming that law, never a
 *     silent create;
 *   - the shared pool ('standard'/NULL) is a FIXED concept, never listed,
 *     never assignable, never creatable/editable/deletable/renamable — it is
 *     not a space;
 *   - the write API is STRICT: every id in the shared agent-id namespace,
 *     never purely numeric (integer keys escape config key order — intake
 *     precedence), an unknown body key is a 400 naming it, llm* fields stay
 *     config-file only. Every failure answers with NOTHING written;
 *   - assignment is a NAME IN A LIST: the patch edits ONLY the target
 *     entry's `members` array. The raw `spaces` map returned as the patch
 *     preserves every OTHER entry by reference (persistConfigUpdates
 *     replaces just the `spaces` key, so unrelated config keys are untouched
 *     by construction);
 *   - MEMBERSHIP IS PER AGENT, NEVER THE HARNESS (#661): the wire `agent`
 *     goes through normalizeAgentId — ONE `<harness>/` qualifier stripped,
 *     then sanitized — so `claude-code/atlas` and `hermes/atlas` are stored
 *     and removed as the same bare member `atlas`. The write path is STRICT:
 *     a value that would still need the hyphen rewrite after the strip is
 *     a 400 naming the id (never persisted as an id no row can match), and
 *     assign folds the mangled twin of the SAME wire value in the target
 *     entry only (the dead entry the pre-#661 path wrote for that click);
 *   - the reserved 'confidential' space is assignable and editable like any
 *     other — when it exists only MATERIALIZED (legacy
 *     confidentialAgents/confidentialPaths, no explicit spaces.confidential
 *     entry), the write SEEDS a raw entry from the resolved SpaceDef first:
 *     members + raw path strings ONLY, never llm/privacyLine (resolution
 *     re-derives both — llmConfidential* inheritance and the seeded
 *     confidential line must keep flowing). From that write on the explicit
 *     entry wins entirely, which is exactly the migration path the boot
 *     conflict-warning names. Its id is never renameable (source or target),
 *     and it deletes only when nothing can re-materialize or re-stamp it;
 *   - config key order IS intake precedence: a rename substitutes the key at
 *     its original position, never re-appends it.
 *
 * Auth/scope: the adapters mount bearer-only (the standard auth middleware;
 * page-shell exemptions do not apply to data routes) and exist only on the
 * daemon — server mode only by construction. Writable by any token holder
 * is inherent to the single-token model (#642 accepted risk).
 */

import { resolveSpaces, SPACE_NAME_MAX, activeSpaces, isArchivedSpace, type SpaceDef } from "./spaces.js";
import { isValidAgentId, normalizeAgentId, sanitizeAgentId, stripHarnessQualifier } from "./identity-store.js";
import { compilePathPattern } from "./classification.js";
import { resolveEditionLimits, type EditionLimits } from "./editions.js";

// ---------------------------------------------------------------------------
// Edition limit — the spaces-projection of the ONE resolver (editions.ts)
// ---------------------------------------------------------------------------

/**
 * The edition's space limit (#662 item 5): `{ used, cap }` as both read
 * payloads carry it (`GET /spaces` → `limits.spaces`, `fleet.spaces.limits`)
 * and as POST enforces it (403 at `cap !== null && used >= cap`).
 *
 * The spaces-projection of `resolveEditionLimits` (editions.ts) — filled by
 * #688 step 1; the cap is the edition's real number since the 0.30 flip
 * (`LIMITS_ENFORCED`), null when the caller passes `enforced: false`. A thin delegating
 * wrapper with this exact signature and output, so the admin routes'
 * `{used, cap}`-shaped injection (`deps.limits`, its create/unarchive
 * consumers and the default into `createSpacesAdminRoutes`) keeps working
 * unchanged: the space planners consume only this shape. The wrapper carries
 * no numbers of its own — one source of truth, not two.
 */
/**
 * #688 step 4 (PR O): the named spaces-projection of the ONE resolver —
 * `{ used, cap }` through `resolveEditionLimits` with the lease and the
 * switch the CALLER resolved. The admin routes' limits source is built on
 * this (the daemon hands it the configuration home's lease and the
 * predicate's answer), so every surface reports exactly the caps in force;
 * a test hands in its own claims.
 */
export function spacesLimitProjection(input: {
  used: number;
  lease?: import("./editions.js").LeaseLimitClaims | null;
  enforced?: boolean;
}): { used: number; cap: number | null } {
  return resolveEditionLimits({
    activeAgentCount: 0,
    activeSpaceCount: input.used,
    lease: input.lease ?? null,
    enforced: input.enforced,
  }).spaces;
}

/**
 * The edition's space limit, exactly as ever: `spacesLimitProjection` with
 * no lease and the switch's own value — which, since the 0.30 flip
 * (`LIMITS_ENFORCED` true), is the keyless Community cap (0 configured
 * spaces). Kept because its callers
 * (the admin routes' default, the tests) pass only `used`.
 */
export function resolveSpacesLimit(used: number): { used: number; cap: number | null } {
  return spacesLimitProjection({ used });
}

// ---------------------------------------------------------------------------
// GET /spaces
// ---------------------------------------------------------------------------

/** The counts the adapter folds out of SQL GROUP BY (spaceOf-normalized:
 *  NULL/''/'standard' count under 'standard'; the Record carries the raw
 *  space ids as its other keys). */
export interface SpacesGetDeps {
  /** The boot-resolved (or live-re-resolved) space list. */
  spaces: SpaceDef[];
  counts: {
    memory: Record<string, number>;
    /** The memory_type 'learnings' subset per space id (#662: the delete
     *  confirm must state memories AND lessons). */
    lessons: Record<string, number>;
    queued: Record<string, number>;
  };
  /** listObservedAgents output — ALREADY ordered last_seen DESC (newest
   *  activity first); the unassigned computation keeps that order. */
  observed: Array<{ agent: string; first_seen: string; last_seen: string }>;
  /** Space ids with an EFFECTIVE model (explicit per-space llm or the
   *  inherited llmConfidential* endpoint — the adapter resolves this from the
   *  boot spaceClients map / the confidential fields, so llmConfigured means
   *  "this space's work runs", not "spaces.<id>.llm* is set"). */
  llmConfigured: ReadonlySet<string>;
  /** The edition limits (resolveEditionLimits over the SAME resolved list —
   *  the adapter passes it in so the payload's `used` numbers are the list's
   *  length and the active-agent count; #688 step 1: `agents` joins
   *  `spaces` on the payload beside it). */
  limits: EditionLimits;
}

/**
 * GET's shaping: every configured space with its display name (null when
 * unset — surfaces fall back to the id), members, RAW path pattern strings,
 * memory count and its lessons subset (#662: the delete confirm must state
 * both), queued count, whether its work has a model, and — #668 — whether it
 * is ARCHIVED (a boolean on every space, active ones included); the edition
 * limits (`limits.spaces` passed in as the ACTIVE count by the adapter;
 * #688 step 1: `limits.agents` beside it, the active-agent count — both caps
 * null while the limits are not in force); plus the UNASSIGNED observed agents
 * (first-prompt discovery, AC-11) — ids that appear in NO ACTIVE space's
 * members (#668: an archived space's members have moved to the shared pool,
 * so they are unassigned like anyone else), newest activity first. The
 * shared pool is deliberately not listed (fixed concept, never a space).
 */
export function handleSpacesGet(deps: SpacesGetDeps): {
  status: 200;
  body: {
    spaces: Array<{
      id: string;
      name: string | null;
      members: string[];
      paths: string[];
      memoryCount: number;
      lessonCount: number;
      queuedCount: number;
      llmConfigured: boolean;
      /** #668: true while the space is archived (frozen); always present. */
      archived: boolean;
    }>;
    unassigned: string[];
    limits: { spaces: EditionLimits["spaces"]; agents: EditionLimits["agents"] };
  };
} {
  const assignedTo = new Map<string, void>();
  const spaces = deps.spaces.map((s) => {
    // #668: only ACTIVE spaces claim their members for the unassigned lane.
    if (!isArchivedSpace(s)) for (const m of s.members) assignedTo.set(m);
    return {
      id: s.id,
      name: s.name ?? null,
      members: s.members,
      paths: s.paths.map((p) => p.raw),
      memoryCount: deps.counts.memory[s.id] ?? 0,
      lessonCount: deps.counts.lessons[s.id] ?? 0,
      queuedCount: deps.counts.queued[s.id] ?? 0,
      llmConfigured: deps.llmConfigured.has(s.id),
      archived: s.archived === true,
    };
  });
  // deps.observed is last_seen DESC already; filter keeps that order (the
  // operator sees the freshest unknown workspace first).
  const unassigned = deps.observed
    .filter((o) => !assignedTo.has(o.agent))
    .map((o) => o.agent);
  return { status: 200, body: { spaces, unassigned, limits: { spaces: deps.limits.spaces, agents: deps.limits.agents } } };
}

// ---------------------------------------------------------------------------
// PUT /spaces/assign + /spaces/unassign
// ---------------------------------------------------------------------------

export interface SpacesMutationResult {
  status: number;
  body: Record<string, unknown>;
  /**
   * Present ONLY on a 200 that changed something: the NEW raw `spaces` map
   * for persistConfigUpdates (replaces ONLY the `spaces` key). Absent on the
   * idempotent no-ops — an already-member assign / not-a-member unassign
   * answers `{ok:true, idempotent:true}` and writes NOTHING.
   */
  patch?: { spaces: Record<string, unknown> };
  /** Present iff patch is: the applied pair, for the adapter's one log line. */
  applied?: { agent: string; space: string };
}

/**
 * THE strict member rule (#661), shared by assign/unassign (`agent`) and
 * create (`members[]`) so the two write paths can never drift: the wire
 * value is NORMALIZED into the bare member namespace (normalizeAgentId: ONE
 * `<harness>/` qualifier stripped, then sanitizeAgentId — the ?agent=
 * grammar). STRICT — reject, never mangle: the bare half must already BE a
 * valid id modulo case. A value that still needs the hyphen rewrite after
 * the strip (`My Project`, `claude-code/My Project` → `my-project`) cannot
 * be matched by the row it came from — the page's spaceMemberMatch only
 * lowercases and strips one prefix — so persisting it is exactly the
 * dead-entry bug (#661: `{ok:true}` + "Assigned", no chip, remove
 * unreachable, gates never applied). `claude-code/atlas` → `atlas`, `Atlas`
 * → `atlas`, `claude-code/Atlas` → `atlas`; `a/b/c`, `/atlas`, `hermes/`
 * → empty (normalizeAgentId refuses them). The caller names the field and
 * states that nothing was written.
 */
function strictMemberId(raw: string): { ok: true; id: string } | { ok: false; reason: "empty" | "rewrite"; normalized: string | null } {
  const bare = stripHarnessQualifier(raw);
  const id = normalizeAgentId(raw);
  if (!id) return { ok: false, reason: "empty", normalized: null };
  if (id !== bare.toLowerCase()) return { ok: false, reason: "rewrite", normalized: id };
  return { ok: true, id };
}

/** The rewrite case's tail, shared by both callers (one wording). */
const MEMBER_REWRITE_HINT =
  `assign the agent's id itself (lowercase alphanumerics with - or _, optionally one <harness>/ prefix). ` +
  `Nothing was written.`;

/**
 * Shared body validation, in order (each failure answers before any write):
 * 400 — not a JSON object, or `agent`/`space` not non-empty strings. The
 * agent then goes through strictMemberId (the #661 rule above); a value
 * that normalizes to nothing, or that would need the hyphen rewrite, is a
 * 400 naming the id (and, for a rewrite, what it would have become).
 *
 * `rawAgent` rides along so assign can derive the mangled twin of THIS wire
 * value (what the pre-#661 path persisted for the same click).
 */
function parseAgentSpaceBody(
  body: unknown,
): { ok: true; agent: string; space: string; rawAgent: string } | { ok: false; result: SpacesMutationResult } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      result: {
        status: 400,
        body: { error: 'Body must be a JSON object: {"agent": "<agent id>", "space": "<space id>"}' },
      },
    };
  }
  const e = body as Record<string, unknown>;
  if (typeof e.agent !== "string" || !e.agent.trim()) {
    return { ok: false, result: { status: 400, body: { error: "'agent' must be a non-empty string" } } };
  }
  if (typeof e.space !== "string" || !e.space.trim()) {
    return { ok: false, result: { status: 400, body: { error: "'space' must be a non-empty string" } } };
  }
  const member = strictMemberId(e.agent);
  if (!member.ok && member.reason === "empty") {
    return {
      ok: false,
      result: {
        status: 400,
        body: {
          error:
            `'agent' ${JSON.stringify(e.agent)} normalizes to an empty id — ids are lowercase alphanumerics with ` +
            `- or _ separators (the ?agent= namespace), optionally one <harness>/ prefix; the value carries no id-shaped content`,
        },
      },
    };
  }
  if (!member.ok) {
    return {
      ok: false,
      result: {
        status: 400,
        body: {
          error:
            `'agent' ${JSON.stringify(e.agent)} is not an agent id — it would have to be rewritten to "${member.normalized}" to become one; ` +
            MEMBER_REWRITE_HINT,
        },
      },
    };
  }
  return { ok: true, agent: member.id, space: e.space, rawAgent: e.agent };
}

/** The raw `spaces` map as a SHALLOW copy — every non-target entry keeps its
 *  original object reference (its values are preserved verbatim through the
 *  persist round-trip); a missing/garbage `spaces` key starts from {} (it
 *  matched no space at resolution, so nothing is lost). */
function rawSpacesCopy(config: Record<string, unknown> | null): Record<string, unknown> {
  const raw = config?.spaces;
  if (raw !== null && raw !== undefined && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

/**
 * Raw-key presence of a space entry in the config map — NOT resolution (a
 * materialized-only confidential has no entry; a garbage map has none). The
 * adapter's decision input at persist time for the destructive verbs.
 */
export function hasSpaceEntry(config: Record<string, unknown> | null, id: string): boolean {
  return Object.prototype.hasOwnProperty.call(rawSpacesCopy(config), id);
}

/**
 * The DELETE's patch: the raw `spaces` map minus `id`, every other entry by
 * reference. ONE implementation for both callers — the planner (its fresh
 * read) and the adapter's RE-READ at persist time. The two reads differ on
 * purpose: the backup + DB step take time, and persisting the plan's map
 * would silently overwrite any admin write that landed in that window
 * (persistConfigUpdates replaces the whole `spaces` key).
 */
export function spaceRemovalPatch(config: Record<string, unknown> | null, id: string): { spaces: Record<string, unknown> } {
  const spaces = rawSpacesCopy(config);
  delete spaces[id];
  return { spaces };
}

/**
 * The RENAME's patch: the key `from` substituted by `to` at its ORIGINAL
 * position — object key order is intake precedence (deriveIntakeSpace's
 * first match), so a re-added key at the end would silently change which
 * space claims a delivery first. Every entry by reference; the input is not
 * mutated. Same two-caller rule as spaceRemovalPatch.
 */
export function spaceRenamePatch(config: Record<string, unknown> | null, from: string, to: string): { spaces: Record<string, unknown> } {
  const renamed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawSpacesCopy(config))) {
    renamed[key === from ? to : key] = value;
  }
  return { spaces: renamed };
}

/**
 * The entry the patch edits: the existing raw entry when there is one, else a
 * SEED from the resolved SpaceDef (members + raw path strings only — never
 * llm/privacyLine: resolution re-derives both, and the seeded confidential
 * line + llmConfidential* inheritance must keep flowing after the write).
 * Reaches the materialized-legacy case (spaces.confidential absent while
 * confidentialAgents/Paths configured) and any raw entry the resolver had to
 * drop for shape (its drop was named at boot).
 */
function editableEntry(
  spaces: Record<string, unknown>,
  spaceId: string,
  def: SpaceDef,
): Record<string, unknown> {
  const existing = spaces[spaceId];
  if (existing !== null && existing !== undefined && typeof existing === "object" && !Array.isArray(existing)) {
    return { ...(existing as Record<string, unknown>) };
  }
  return { members: [...def.members], paths: def.paths.map((p) => p.raw) };
}

/**
 * The unknown-id 404 (#642 AC-10, hint updated for #662): the law is
 * unchanged — a space exists by config presence, so an unconfigured id is
 * never silently created — but the remedy is no longer "edit config.json and
 * restart": POST /spaces (or the console's Spaces overlay) creates it live.
 * `then` names the caller's next step.
 */
function noSuchSpace(space: string, then: string): SpacesMutationResult {
  return {
    status: 404,
    body: {
      error:
        `No such space '${space}' — spaces exist by config presence. ` +
        `Create it with POST /spaces or the console's Spaces overlay${then}.`,
    },
  };
}

/**
 * PUT /spaces/assign — see the module header for the rules. The bare
 * `agent` is stored. Hygiene (#661): the MANGLED TWIN of the same wire value
 * — `sanitizeAgentId(rawAgent)`, exactly what the pre-#661 path persisted
 * for this very click (`claude-code/atlas` → `claude-code-atlas`; for a bare
 * wire value the twin IS the agent, nothing to fold) — is dropped from the
 * TARGET entry's raw members (compared in the sanitized namespace, since
 * that is what resolution projects each raw member into). Then `agent` is
 * added unless the RESOLVED members already carry it. The call is a WRITE
 * whenever anything changed — twin dropped OR agent added, including "bare
 * id already a member but the twin is still present" — and the idempotent
 * no-op only when nothing did. No other space's entry is touched.
 */
export function handleSpacesAssign(
  body: unknown,
  config: Record<string, unknown> | null,
): SpacesMutationResult {
  const parsed = parseAgentSpaceBody(body);
  if (!parsed.ok) return parsed.result;
  const { agent, space, rawAgent } = parsed;

  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(space);
  if (!def) return noSuchSpace(space, ", then assign");
  const twin = sanitizeAgentId(rawAgent);
  const foldTwin = twin !== null && twin !== agent;
  if (def.members.includes(agent) && !foldTwin) {
    return { status: 200, body: { ok: true, idempotent: true } };
  }
  const spaces = rawSpacesCopy(config);
  const entry = editableEntry(spaces, space, def);
  let members = Array.isArray(entry.members) ? [...entry.members] : [];
  if (foldTwin) {
    members = members.filter((m) => !(typeof m === "string" && sanitizeAgentId(m) === twin));
  }
  if (!def.members.includes(agent)) members.push(agent);
  // The fold is a write even when the agent was already a member: the
  // entry's raw list changed (the dead twin left it).
  const changed = !def.members.includes(agent) || members.length !== (Array.isArray(entry.members) ? entry.members.length : 0);
  if (!changed) return { status: 200, body: { ok: true, idempotent: true } };
  spaces[space] = { ...entry, members };
  return { status: 200, body: { ok: true }, patch: { spaces }, applied: { agent, space } };
}

/** PUT /spaces/unassign — same validation; removing the agent from the raw
 *  entry's members: EVERY raw value that NORMALIZES to it (#661 — so a
 *  hand-written qualified `hermes/atlas` goes with the bare `atlas`), the
 *  roster namespace being bare by construction. The entry itself STAYS,
 *  possibly with an empty members list: a space exists by config presence,
 *  an empty roster is fine. */
export function handleSpacesUnassign(
  body: unknown,
  config: Record<string, unknown> | null,
): SpacesMutationResult {
  const parsed = parseAgentSpaceBody(body);
  if (!parsed.ok) return parsed.result;
  const { agent, space } = parsed;

  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(space);
  if (!def) return noSuchSpace(space, ", then unassign");
  if (!def.members.includes(agent)) {
    return { status: 200, body: { ok: true, idempotent: true } };
  }
  const spaces = rawSpacesCopy(config);
  const entry = editableEntry(spaces, space, def);
  const rawMembers = Array.isArray(entry.members) ? entry.members : [];
  const members = rawMembers.filter(
    (m) => !(typeof m === "string" && normalizeAgentId(m) === agent),
  );
  spaces[space] = { ...entry, members };
  return { status: 200, body: { ok: true }, patch: { spaces }, applied: { agent, space } };
}

// ---------------------------------------------------------------------------
// #662 — POST /spaces + PATCH /spaces/:id: create and edit, live apply
// ---------------------------------------------------------------------------

/** The privacy line's ceiling on the write API (the boot resolver only
 *  requires trimmed non-empty — a hand edit is not refused at boot). */
export const PRIVACY_LINE_MAX = 1000;

/** A space's NON-secret shape as the write API echoes it (create, edit, and
 *  the delete's `removed`): never an llm* value. `name`/`privacyLine` are
 *  null when unset — the id stands in / the pool default applies. */
export interface SpaceEntryEcho {
  id: string;
  name: string | null;
  members: string[];
  paths: string[];
  privacyLine: string | null;
}

/**
 * What the store holds under one space id — the adapter's count input to the
 * planners (countSpaceRows / spaceRowCounts answer this shape). Lessons are
 * the memory_type 'learnings' subset of `memories`.
 */
export interface SpaceStoredCounts {
  memories: number;
  lessons: number;
  queued: number;
}

/**
 * The plan a #662 write handler returns: validation + the whole shape of
 * the answer, side-effect-free. On success (`status` 200/201) `patch` is
 * the NEW raw `spaces` map for persistConfigUpdates (replaces ONLY the
 * `spaces` key; every other entry is preserved by reference — rawSpacesCopy)
 * and `changed` names the fields the adapter's log line mentions. The
 * delete/rename planners extend this with the execution inputs.
 */
export interface SpacesPlan {
  status: number;
  body: Record<string, unknown>;
  patch?: { spaces: Record<string, unknown> };
  changed?: string[];
}

const isJsonObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * THE id rule for every space id the write API accepts (create's `id` and
 * rename's `to`), in order: the shared agent-id namespace (isValidAgentId),
 * never 'standard' (the fixed shared pool), 'confidential' reserved where
 * the caller says so, never purely numeric — integer-like object keys
 * serialise BEFORE every string key, so a numeric id would escape the config
 * key order that deriveIntakeSpace's first-match precedence depends on (the
 * identity-store write rule). Returns the 400 text, or null when the id is
 * acceptable.
 */
function spaceIdError(raw: string, opts: { confidential: "allow" | "reserved" }): string | null {
  if (!isValidAgentId(raw)) {
    return (
      `'${raw}' is not a valid space id — ids match ^[a-z0-9][a-z0-9_-]*$ (lowercase alphanumerics ` +
      `with - or _, starting with a letter or digit, 1..64 chars), the same namespace as agent ids`
    );
  }
  if (raw === "standard") {
    return `'standard' is the fixed shared pool, never a space id`;
  }
  if (opts.confidential === "reserved" && raw === "confidential") {
    return `'confidential' is a reserved space id — the marker arm, the write boundary and the dedicated model routing are hard-wired to it`;
  }
  if (/^\d+$/.test(raw)) {
    return (
      `a purely numeric id ('${raw}') is refused — integer-like keys escape the config key order that ` +
      `intake precedence depends on; add a letter prefix`
    );
  }
  return null;
}

/** `name`: a trimmed non-empty string of at most SPACE_NAME_MAX chars (the
 *  create rule; edit's `name` is identical — there is no "clear name"). */
function nameError(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim() || v.trim().length > SPACE_NAME_MAX) {
    return `'name' must be a non-empty string of at most ${SPACE_NAME_MAX} characters (the display name)`;
  }
  return null;
}

/** `paths`: an array of strings, every entry COMPILING (strict — unlike the
 *  boot resolver, which only warns and drops), deduped on the raw string. */
function parsePaths(v: unknown): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: "'paths' must be an array of path patterns" };
  const paths: string[] = [];
  for (const p of v) {
    if (typeof p !== "string") {
      return { ok: false, error: `'paths' entries must be strings — ${JSON.stringify(p)} is not` };
    }
    if (!compilePathPattern(p)) {
      return {
        ok: false,
        error:
          `'paths' entry ${JSON.stringify(p)} does not compile — patterns are an absolute or ~/-anchored path, ` +
          `optionally with one * segment or a trailing /** (e.g. /srv/eng/**, ~/finance/*)`,
      };
    }
    if (!paths.includes(p)) paths.push(p);
  }
  return { ok: true, paths };
}

/** `privacyLine`: a trimmed non-empty string of at most PRIVACY_LINE_MAX chars. */
function parsePrivacyLine(v: unknown): { ok: true; line: string } | { ok: false; error: string } {
  if (typeof v !== "string" || !v.trim() || v.trim().length > PRIVACY_LINE_MAX) {
    return { ok: false, error: `'privacyLine' must be a non-blank string of at most ${PRIVACY_LINE_MAX} characters` };
  }
  return { ok: true, line: v.trim() };
}

/** Strict write API: a key outside the allowlist is a 400 naming it — a typo
 *  must surface, never be silently dropped (the `members` vs `member` trap). */
function unknownKeyError(e: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(e)) {
    if (!allowed.includes(key)) {
      return `unknown key '${key}' — accepted keys: ${allowed.join(", ")}`;
    }
  }
  return null;
}

/**
 * POST /spaces — create. Validation, in order, each a 400 naming the reason
 * and writing NOTHING: body shape → `id` (non-blank string → spaceIdError,
 * 'confidential' allowed: a marker-key-only install migrates onto an
 * explicit entry this way) → does not already resolve (configured OR
 * materialized: "already exists — edit it instead") → `name` (required) →
 * `members` (optional; each through strictMemberId, the #661 rule — a value
 * that still needs the rewrite is a 400 naming it and what it would become;
 * deduped) → `paths` (optional; parsePaths) → `privacyLine` (optional) → no
 * unknown keys (`llm*` are config-file only: this API never writes them) →
 * the edition cap (403 at `cap !== null && used >= cap`, the limit named).
 *
 * Success 201: the entry `{ name, members, paths, privacyLine? }` joins the
 * raw map (a missing/garbage `spaces` key starts from {}); every other
 * entry and config key is preserved by reference. The body carries
 * `reclaimed` — what the store already held under this id (a RETIRED id's
 * rows: unclaimed and invisible until now; zeros otherwise) — and, when
 * that is non-zero, a plain `note`: creating the id is the one deliberate
 * way to give those rows a home again (a rename onto such an id is refused
 * — see planSpaceRename), so the create reports the count instead of
 * absorbing it silently.
 */
export function planSpaceCreate(
  body: unknown,
  config: Record<string, unknown> | null,
  limits: { used: number; cap: number | null },
  /** What the store already holds under this id — a RETIRED id's rows
   *  (unclaimed, invisible to everyone until now) are re-claimed by the
   *  create and reported, never absorbed silently. */
  stored: SpaceStoredCounts,
): SpacesPlan {
  if (!isJsonObject(body)) {
    return {
      status: 400,
      body: {
        error:
          'Body must be a JSON object: {"id": "<space id>", "name": "<display name>", ' +
          '"members"?: ["<agent id>", …], "paths"?: ["<pattern>", …], "privacyLine"?: "<line>"}',
      },
    };
  }
  if (typeof body.id !== "string" || !body.id.trim()) {
    return { status: 400, body: { error: "'id' must be a non-empty string" } };
  }
  const id = body.id.trim();
  const idErr = spaceIdError(id, { confidential: "allow" });
  if (idErr) return { status: 400, body: { error: idErr } };
  if (resolveSpaces(config).byId.has(id)) {
    return { status: 400, body: { error: `Space '${id}' already exists — edit it instead (PATCH /spaces/${id})` } };
  }
  const nErr = nameError(body.name);
  if (nErr) return { status: 400, body: { error: nErr } };
  const name = (body.name as string).trim();

  const members: string[] = [];
  if (body.members !== undefined) {
    if (!Array.isArray(body.members)) {
      return { status: 400, body: { error: "'members' must be an array of agent ids" } };
    }
    for (const m of body.members) {
      if (typeof m !== "string") {
        return { status: 400, body: { error: `'members' entries must be strings — ${JSON.stringify(m)} is not` } };
      }
      const member = strictMemberId(m);
      if (!member.ok && member.reason === "empty") {
        return {
          status: 400,
          body: {
            error:
              `'members' entry ${JSON.stringify(m)} is not an agent id — it normalizes to nothing (ids are lowercase ` +
              `alphanumerics with - or _, optionally one <harness>/ prefix). Nothing was written.`,
          },
        };
      }
      if (!member.ok) {
        return {
          status: 400,
          body: {
            error:
              `'members' entry ${JSON.stringify(m)} is not an agent id — it would have to be rewritten to ` +
              `"${member.normalized}" to become one; ${MEMBER_REWRITE_HINT}`,
          },
        };
      }
      if (!members.includes(member.id)) members.push(member.id);
    }
  }

  let paths: string[] = [];
  if (body.paths !== undefined) {
    const parsed = parsePaths(body.paths);
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    paths = parsed.paths;
  }

  let privacyLine: string | undefined;
  if (body.privacyLine !== undefined) {
    const parsed = parsePrivacyLine(body.privacyLine);
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    privacyLine = parsed.line;
  }

  const unk = unknownKeyError(body, ["id", "name", "members", "paths", "privacyLine"]);
  if (unk) return { status: 400, body: { error: unk } };

  if (limits.cap !== null && limits.used >= limits.cap) {
    return {
      status: 403,
      body: {
        error:
          `Edition limit: ${limits.used} of ${limits.cap} spaces in use — this edition's space cap is reached; ` +
          `delete a space, or enter a license key with more spaces, to create another`,
      },
    };
  }

  const spaces = rawSpacesCopy(config);
  const entry: Record<string, unknown> = { name, members, paths };
  if (privacyLine !== undefined) entry.privacyLine = privacyLine;
  spaces[id] = entry;
  const space: SpaceEntryEcho = { id, name, members, paths, privacyLine: privacyLine ?? null };
  // The DELIBERATE re-claim path for a retired id's rows (#662 review): the
  // create is the one verb allowed to give those rows a home again, so it
  // says so with a count — never a silent absorption.
  const reclaimed = { memories: stored.memories, lessons: stored.lessons, queued: stored.queued };
  const reclaims = reclaimed.memories + reclaimed.queued > 0;
  const note = reclaims
    ? `this space re-claims ${reclaimed.memories} stored memories and ${reclaimed.queued} queued segments that were invisible — they are visible to its members from now on`
    : undefined;
  return {
    status: 201,
    body: { ok: true, space, reclaimed, ...(note ? { note } : {}) },
    patch: { spaces },
    changed: ["create"],
  };
}

/**
 * PATCH /spaces/:id — edit `{ name?, paths?, privacyLine? }` (partial: only
 * present keys change; at least one). `paths` REPLACES the whole list (`[]`
 * clears); `privacyLine: null` CLEARS the explicit line (the pool default
 * applies at resolution), a string sets it. The id itself and `members` are
 * NOT editable here (membership stays on assign/unassign; the id on
 * /rename) — either key is a 400 naming it. An entry's `llm*` fields are
 * never touched. Unknown key → 404 (noSuchSpace); 'standard' → 400.
 *
 * A MATERIALIZED-ONLY confidential space (legacy keys, no explicit entry) is
 * seeded from its resolved def first (editableEntry) so the explicit entry
 * wins from then on — the documented migration path.
 */
export function planSpacePatch(body: unknown, id: string, config: Record<string, unknown> | null): SpacesPlan {
  if (!isJsonObject(body)) {
    return { status: 400, body: { error: 'Body must be a JSON object: {"name"?: "<display name>", "paths"?: ["<pattern>", …], "privacyLine"?: "<line>" | null}' } };
  }
  if ("id" in body) {
    return { status: 400, body: { error: "'id' is not editable — the id is the key every memory row carries; use POST /spaces/<id>/rename" } };
  }
  if ("members" in body) {
    return { status: 400, body: { error: "'members' is not editable here — use PUT /spaces/assign or PUT /spaces/unassign" } };
  }
  const unk = unknownKeyError(body, ["name", "paths", "privacyLine"]);
  if (unk) return { status: 400, body: { error: unk } };
  if (!("name" in body) && !("paths" in body) && !("privacyLine" in body)) {
    return { status: 400, body: { error: "Nothing to edit — send at least one of name, paths, privacyLine" } };
  }
  const changed: string[] = [];
  let name: string | undefined;
  if ("name" in body) {
    const nErr = nameError(body.name);
    if (nErr) return { status: 400, body: { error: nErr } };
    name = (body.name as string).trim();
    changed.push("name");
  }
  let paths: string[] | undefined;
  if ("paths" in body) {
    const parsed = parsePaths(body.paths);
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    paths = parsed.paths;
    changed.push("paths");
  }
  let privacyLine: string | null | undefined;
  if ("privacyLine" in body) {
    if (body.privacyLine === null) privacyLine = null;
    else {
      const parsed = parsePrivacyLine(body.privacyLine);
      if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
      privacyLine = parsed.line;
    }
    changed.push("privacyLine");
  }

  if (id === "standard") {
    return { status: 400, body: { error: `'standard' is the fixed shared pool, never a space id` } };
  }
  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(id);
  if (!def) return noSuchSpace(id, "");

  const spaces = rawSpacesCopy(config);
  const entry = editableEntry(spaces, id, def);
  if (name !== undefined) entry.name = name;
  if (paths !== undefined) entry.paths = paths;
  if (privacyLine !== undefined) {
    if (privacyLine === null) delete entry.privacyLine;
    else entry.privacyLine = privacyLine;
  }
  spaces[id] = entry;
  // The echo is the entry's EFFECTIVE shape after the edit: the raw
  // privacyLine is whatever the entry now carries (set / cleared / untouched)
  // — a blank or wrong-typed leftover (which resolution drops) reads as null.
  const space: SpaceEntryEcho = {
    id,
    name: name ?? def.name ?? null,
    members: def.members,
    paths: paths ?? def.paths.map((p) => p.raw),
    privacyLine: typeof entry.privacyLine === "string" && entry.privacyLine.trim() ? entry.privacyLine : null,
  };
  return { status: 200, body: { ok: true, space }, patch: { spaces }, changed };
}

// ---------------------------------------------------------------------------
// #662 — DELETE /spaces/:id: the memory policy, explicit, never silent
// ---------------------------------------------------------------------------

/** The confidential guards (#642 decision on the reserved space): the
 *  adapter computes both from the FRESH config — resolveConfidentialMarkerKey
 *  reads the env override too, which is why this is not computed here. */
export interface SpaceDeleteGuards {
  /** Legacy confidentialAgents/confidentialPaths would re-materialize the space. */
  legacyKeysActive: boolean;
  /** A marker key is effective: marker deliveries would keep stamping it. */
  markerKeyActive: boolean;
}

/**
 * The removed entry's NON-secret echo, so it can be re-created by hand after
 * a restore (createBackup excludes config.json by design): SpaceEntryEcho
 * plus `hadLlm` — whether the entry carried llmBaseUrl + llmApiKey, as a
 * BOOLEAN (the values are secrets and never ride a response).
 */
export interface RemovedSpaceEcho extends SpaceEntryEcho {
  hadLlm: boolean;
}

/** A delete plan: on 200 the adapter executes `memories` (ONE transaction)
 *  and persists `patch` — in THAT order, after a backup. */
export interface SpaceDeletePlan extends SpacesPlan {
  memories?: "move" | "delete";
  removed?: RemovedSpaceEcho;
}

/**
 * DELETE /spaces/:id — body `{ memories: "move" | "delete", confirmExpose?: true }`.
 * The memory policy is REQUIRED with no default (a space removed while rows
 * still point at it would strand them: not shared, not visible, blocking
 * writes — normalizeStoredPrivacy). Validation, in order, each answered
 * with nothing done:
 *   - body not a JSON object, an unknown key, or `memories` not exactly
 *     "move" | "delete" → 400;
 *   - 'standard' → 400 (the shared pool is never a space); unknown id → 404;
 *   - the reserved 'confidential': refused while the legacy keys would
 *     re-materialize it, or while a marker key is effective (deliveries
 *     would keep stamping an id nobody belongs to, invisible to every agent
 *     AND exempt from the unknown-id warning) → 400 naming the blocker;
 *   - `confirmExpose: true` is REQUIRED for "move" whenever the space holds
 *     ≥ 1 memory OR queued segment: moving ANY space's rows into the shared
 *     pool makes them visible to every agent (every non-standard space is a
 *     restricted pool), and a queued segment the nightly would distill on
 *     the main model into shared memories is text that exposure covers too.
 *     With 0 memories and 0 queued rows move needs no confirmation.
 *
 * Success 200: `patch` is the raw map minus the id (every other entry by
 * reference); `removed` the entry's non-secret echo.
 */
export function planSpaceDelete(
  body: unknown,
  id: string,
  config: Record<string, unknown> | null,
  counts: { memories: number; lessons: number; queued: number },
  guards: SpaceDeleteGuards,
): SpaceDeletePlan {
  if (!isJsonObject(body)) {
    return { status: 400, body: { error: 'Body must be a JSON object: {"memories": "move" | "delete", "confirmExpose"?: true}' } };
  }
  const unk = unknownKeyError(body, ["memories", "confirmExpose"]);
  if (unk) return { status: 400, body: { error: unk } };
  if (body.memories !== "move" && body.memories !== "delete") {
    return {
      status: 400,
      body: {
        error:
          `'memories' is required with no default — pass "move" (the memories join the shared pool, keeping their ids, links and timestamps) ` +
          `or "delete" (they are removed, irreversibly)`,
      },
    };
  }
  const memories = body.memories;
  if (id === "standard") {
    return { status: 400, body: { error: `'standard' is the fixed shared pool, never a space id — it cannot be deleted` } };
  }
  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(id);
  if (!def) return noSuchSpace(id, "");

  if (id === "confidential") {
    if (guards.legacyKeysActive) {
      return {
        status: 400,
        body: {
          error:
            `Space 'confidential' cannot be deleted while the legacy confidentialAgents/confidentialPaths keys would ` +
            `re-materialize it — remove them from config.json first`,
        },
      };
    }
    if (guards.markerKeyActive) {
      return {
        status: 400,
        body: {
          error:
            `Space 'confidential' cannot be deleted while a confidential marker key is configured — marker deliveries would ` +
            `keep stamping 'confidential' into a space nobody belongs to; unset confidentialMarkerKey ` +
            `(and HICORTEX_CONFIDENTIAL_MARKER_KEY) first`,
        },
      };
    }
  }

  // The exposure gate counts QUEUED segments too: a space with no memories
  // yet and N queued rows (a new space before its first drain) carries
  // restricted text that the nightly would distill on the MAIN model into
  // shared memories — moving it is an exposure like any other.
  if (memories === "move" && counts.memories + counts.queued > 0 && body.confirmExpose !== true) {
    return {
      status: 400,
      body: {
        error:
          `Moving ${counts.memories} memories and ${counts.queued} queued segments of space '${id}' into the shared pool ` +
          `makes them visible to every agent — resend with confirmExpose: true to proceed.`,
      },
    };
  }

  const rawMap = rawSpacesCopy(config);
  const entry = isJsonObject(rawMap[id]) ? rawMap[id] : undefined;
  const removed: RemovedSpaceEcho = {
    id,
    name: def.name ?? null,
    members: def.members,
    paths: def.paths.map((p) => p.raw),
    privacyLine: typeof entry?.privacyLine === "string" && entry.privacyLine.trim() ? entry.privacyLine : null,
    hadLlm: typeof entry?.llmBaseUrl === "string" && typeof entry.llmApiKey === "string",
  };
  return {
    status: 200,
    body: { ok: true, id, memories },
    // The planner's patch reflects THIS read; the adapter re-derives it from
    // a fresh read at persist time (spaceRemovalPatch — the same helper).
    patch: spaceRemovalPatch(config, id),
    memories,
    removed,
  };
}

// ---------------------------------------------------------------------------
// #662 — POST /spaces/:id/rename: the id is the key every row carries
// ---------------------------------------------------------------------------

/** A rename plan: on 200 the adapter re-stamps `from → to` (ONE transaction)
 *  and persists `patch` — the raw map with the key substituted IN PLACE. */
export interface SpaceRenamePlan extends SpacesPlan {
  to?: string;
}

/**
 * POST /spaces/:id/rename — body `{ to }`. Separate from PATCH by design:
 * the id is the stamp on every memory and queue row, so a rename re-stamps
 * both tables in one transaction (the adapter, after a backup) and then the
 * config key is renamed IN PLACE — object key order is intake precedence
 * (deriveIntakeSpace's first match), so a re-added key at the end would
 * silently change which space claims a delivery first. Validation, in
 * order, each answered with nothing done:
 *   - body not a JSON object, an unknown key, `to` missing/not a non-blank
 *     string → 400;
 *   - `to` must pass the id rule with 'confidential' RESERVED (the marker
 *     arm, the write boundary and the dedicated model routing are
 *     hard-wired to it) → 400;
 *   - `to === id` → 400; `to` already resolves → 400 "already exists";
 *   - the source: 'standard' → 400, 'confidential' → 400 (it cannot be
 *     renamed), unknown → 404;
 *   - the target HOLDS STORED ROWS (a RETIRED id: rows stamped with it that
 *     no configured space claims — invisible to everyone, the boot
 *     warning's case) → 409 naming the counts. A rename would silently put
 *     those rows under the SOURCE's members — a membership the original
 *     space never had — so it is refused; `POST /spaces {id: <to>}` is the
 *     explicit re-claim path and reports the count.
 *
 * `target` is what the store holds under `to` (countSpaceRows — the
 * adapter's input, so this stays a pure function of data).
 *
 * DB-first ordering keeps a config-write failure recoverable without data
 * loss: the OLD id still exists in config (entry and settings intact) and
 * the rows sit under the new id, invisible until an entry claims it. Note
 * the interaction with the rule above: a re-run of that rename is REFUSED
 * (its target now holds rows, indistinguishable from a retired id's), so
 * the way out is the explicit re-claim — POST /spaces {id: <to>} (it reports
 * the count), then delete the now-empty source.
 */
export function planSpaceRename(
  body: unknown,
  id: string,
  config: Record<string, unknown> | null,
  target: SpaceStoredCounts,
): SpaceRenamePlan {
  if (!isJsonObject(body)) {
    return { status: 400, body: { error: 'Body must be a JSON object: {"to": "<new space id>"}' } };
  }
  const unk = unknownKeyError(body, ["to"]);
  if (unk) return { status: 400, body: { error: unk } };
  if (typeof body.to !== "string" || !body.to.trim()) {
    return { status: 400, body: { error: "'to' must be a non-empty string (the new space id)" } };
  }
  const to = body.to.trim();
  const toErr = spaceIdError(to, { confidential: "reserved" });
  if (toErr) return { status: 400, body: { error: toErr } };
  if (to === id) {
    return { status: 400, body: { error: `Space '${id}' already has that id — nothing to rename` } };
  }
  if (resolveSpaces(config).byId.has(to)) {
    return { status: 400, body: { error: `Space '${to}' already exists — a rename target must be a free id` } };
  }
  if (id === "standard") {
    return { status: 400, body: { error: `'standard' is the fixed shared pool, never a space id — it cannot be renamed` } };
  }
  if (id === "confidential") {
    return {
      status: 400,
      body: {
        error:
          `Space 'confidential' cannot be renamed: the confidential id is reserved — the marker arm, the write boundary ` +
          `and the dedicated model routing are hard-wired to it`,
      },
    };
  }
  if (!resolveSpaces(config).byId.has(id)) return noSuchSpace(id, "");

  // The planner's patch reflects THIS read; the adapter re-derives it from a
  // fresh read at persist time (spaceRenamePatch — the same helper).
  // The target is a free id — but the STORE may still hold rows under it (a
  // retired id). Re-stamping from→to would make the source's members the
  // readers of rows that belonged to a space they were never in, with no
  // count and no confirm — refused. The create is the explicit re-claim.
  if (target.memories + target.queued > 0) {
    return {
      status: 409,
      body: {
        error:
          `Space '${to}' holds ${target.memories} stored memories and ${target.queued} queued segments that no configured space claims — ` +
          `invisible to everyone today; a rename would silently put them under '${id}''s members. Create the id explicitly instead: ` +
          `POST /spaces {id: "${to}"} re-claims them and reports the count. Nothing was done.`,
      },
    };
  }

  // The planner's patch reflects THIS read; the adapter re-derives it from
  // a fresh read at persist time (spaceRenamePatch — the same helper).
  return { status: 200, body: { ok: true, from: id, to }, patch: spaceRenamePatch(config, id, to), to };
}

// ---------------------------------------------------------------------------
// #668 — POST /spaces/:id/archive | unarchive: freeze a space, restore it
// ---------------------------------------------------------------------------

/**
 * The #668 plan: on a 200 that changes something, `archived` is the state the
 * space is put in and `members` the agents the change moves (to the shared
 * pool on archive, back into the space on unarchive) — the adapter's log line
 * and the CLI name them. Absent on the idempotent no-op (an already-archived
 * archive / an already-active unarchive answers `{ok:true, idempotent:true}`
 * and writes NOTHING).
 */
export interface SpaceArchivePlan extends SpacesPlan {
  archived?: boolean;
  members?: string[];
}

/**
 * The ARCHIVE patch: the raw `spaces` map with `archived: true` set on `id`'s
 * entry and NOTHING else touched — every other field (members, paths, name,
 * privacyLine, llm*) rides through exactly as it was; a wrong-typed leftover
 * `archived` is overwritten with the one true spelling. Every other entry by
 * reference; the input is not mutated; key order is preserved (intake
 * precedence). A MATERIALIZED-ONLY entry (the legacy confidential space, no
 * explicit spaces.confidential) is seeded first from its resolved `def` —
 * members + raw path strings ONLY (editableEntry: never llm/privacyLine,
 * resolution re-derives both), so the explicit entry wins from then on, the
 * documented migration path. Same two-caller rule as spaceRemovalPatch: the
 * planner (its read) and the adapter's FRESH re-read at persist time.
 */
export function spaceArchivePatch(
  config: Record<string, unknown> | null,
  id: string,
  def: SpaceDef,
): { spaces: Record<string, unknown> } {
  const spaces = rawSpacesCopy(config);
  const entry = editableEntry(spaces, id, def);
  entry.archived = true;
  spaces[id] = entry;
  return { spaces };
}

/**
 * The UNARCHIVE patch: the raw map with the `archived` key DELETED from `id`'s
 * entry — the entry returns to its exact pre-archive shape (an entry that
 * never carried the key comes back unchanged). Every other entry by reference;
 * the input is not mutated. Same two-caller rule.
 */
export function spaceUnarchivePatch(
  config: Record<string, unknown> | null,
  id: string,
): { spaces: Record<string, unknown> } {
  const spaces = rawSpacesCopy(config);
  const existing = spaces[id];
  if (isJsonObject(existing)) {
    const entry = { ...existing };
    delete entry.archived;
    spaces[id] = entry;
  }
  return { spaces };
}

/** The strict `{}` body rule both verbs share: an empty object, nothing else.
 *  Returns the 400 text, or null when the body is acceptable. */
function parseEmptyBody(body: unknown, verb: "archive" | "unarchive"): string | null {
  if (!isJsonObject(body)) {
    return `Body must be an empty JSON object: {} — ${verb} takes no options`;
  }
  const keys = Object.keys(body);
  if (keys.length > 0) {
    return `unknown key '${keys[0]}' — ${verb} takes no options (send an empty object)`;
  }
  return null;
}

/**
 * POST /spaces/:id/archive — body `{}` ONLY (strict: any key is a 400 naming
 * it — there is nothing to configure). Validation, in order, each answered
 * with nothing done: body shape / an unknown key → 400; 'standard' → 400 (the
 * shared pool is never a space); unknown id → 404; ALREADY archived → 200
 * `{ok:true, idempotent:true}` with NO patch (no backup, no write). The
 * edition cap never refuses an archive — it FREES a slot (the active count
 * drops), so an archive is the way OUT of a full edition.
 *
 * 200: `patch` is spaceArchivePatch (ONLY the flag added — nothing else
 * touched, nothing moved, nothing deleted; the memories, links, tags and queue
 * rows are byte-identical, and invisible to every agent from the next read).
 * The body carries the space's counts (`counts` — the adapter's countSpaceRows,
 * so this stays a pure function of data) and `members`, the agents that move
 * to the shared pool — the confirm and the CLI name them.
 */
export function planSpaceArchive(
  body: unknown,
  id: string,
  config: Record<string, unknown> | null,
  counts: SpaceStoredCounts,
): SpaceArchivePlan {
  const bad = parseEmptyBody(body, "archive");
  if (bad) return { status: 400, body: { error: bad } };
  if (id === "standard") {
    return { status: 400, body: { error: `'standard' is the fixed shared pool, never a space id — it cannot be archived` } };
  }
  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(id);
  if (!def) return noSuchSpace(id, "");
  if (isArchivedSpace(def)) {
    return { status: 200, body: { ok: true, idempotent: true } };
  }
  return {
    status: 200,
    body: {
      ok: true,
      id,
      archived: true,
      memories: counts.memories,
      lessons: counts.lessons,
      queued: counts.queued,
      members: def.members,
    },
    // The planner's patch reflects THIS read; the adapter re-derives it from
    // a fresh read at persist time (spaceArchivePatch — the same helper).
    patch: spaceArchivePatch(config, id, def),
    changed: ["archived"],
    archived: true,
    members: def.members,
  };
}

/**
 * POST /spaces/:id/unarchive — body `{}` only. Validation, in order, each
 * answered with nothing done: body shape / an unknown key → 400; 'standard' →
 * 400; unknown id → 404; NOT archived (already active) → 200
 * `{ok:true, idempotent:true}` with NO patch — checked BEFORE the cap (an
 * active space has no slot to reclaim); then the edition cap: unarchive
 * re-claims a slot, so at `cap !== null && active >= cap` → 403 naming the
 * limit, nothing written. `limits.used` is the ACTIVE count the adapter
 * derives from the SAME read.
 *
 * 200: `patch` is spaceUnarchivePatch (the key DELETED — the entry returns to
 * its exact pre-archive shape); the body carries the counts and `members`,
 * the agents that move back into the space. Everything else resumes by
 * construction: visibility (the read gate), intake (the arms), consolidation
 * (the gates key off the flag), the drain (held items distill next run).
 */
export function planSpaceUnarchive(
  body: unknown,
  id: string,
  config: Record<string, unknown> | null,
  counts: SpaceStoredCounts,
  limits: { used: number; cap: number | null },
): SpaceArchivePlan {
  const bad = parseEmptyBody(body, "unarchive");
  if (bad) return { status: 400, body: { error: bad } };
  if (id === "standard") {
    return { status: 400, body: { error: `'standard' is the fixed shared pool, never a space id — it cannot be unarchived` } };
  }
  const resolved = resolveSpaces(config);
  const def = resolved.byId.get(id);
  if (!def) return noSuchSpace(id, "");
  if (!isArchivedSpace(def)) {
    return { status: 200, body: { ok: true, idempotent: true } };
  }
  if (limits.cap !== null && limits.used >= limits.cap) {
    return {
      status: 403,
      body: {
        error:
          `Edition limit: ${limits.used} of ${limits.cap} spaces in use — to unarchive '${id}' this edition needs a free slot; ` +
          `archive another space, or enter a license key with more spaces, first`,
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      id,
      archived: false,
      memories: counts.memories,
      lessons: counts.lessons,
      queued: counts.queued,
      members: def.members,
    },
    // The planner's patch reflects THIS read; the adapter re-derives it from
    // a fresh read at persist time (spaceUnarchivePatch — the same helper).
    patch: spaceUnarchivePatch(config, id),
    changed: ["unarchived"],
    archived: false,
    members: def.members,
  };
}
