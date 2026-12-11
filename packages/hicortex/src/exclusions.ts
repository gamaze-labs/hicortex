/**
 * The excluded list (#669, PR A) — folders and agents that are never part of
 * memory: nothing is captured from them, on the capturing machine or on the
 * server.
 *
 * STATE. `config.json` → `excluded: { paths: string[], agents: string[] }`,
 * written through persistConfigUpdates like the spaces (strict load, merge,
 * atomic save) by the admin routes in mcp-server.ts. This module is PURE: the
 * resolver, the matcher, the add/remove planners and the client's fetch — the
 * spaces-api.ts layout (validation and response shaping here, I/O in the
 * adapters).
 *
 * ONE PATTERN LANGUAGE, ONE ID NAMESPACE. Folder entries compile with the
 * space path compiler (compilePathPattern: absolute, `*` as one whole
 * segment, `~/`, trailing `/**`) and match with the same matcher
 * (matchesConfidentialPath: NFC, `\` → `/`, case-insensitive, separators
 * normalized, so a trailing slash never matters). Agent entries go through
 * normalizeAgentId (one leading `<harness>/` stripped, then sanitized) — the
 * harness-independent id the spaces use. Nothing is re-implemented.
 *
 * ONE DEVIATION FROM A SPACE PATH, ON PURPOSE: a folder entry always covers
 * its WHOLE SUBTREE. A space pattern without `/**` is exact-folder-only; for an
 * exclusion that would leak every sub-folder of the folder the user switched
 * off, which is the wrong direction to fail. `/work/client` therefore behaves
 * like `/work/client/**`.
 *
 * WHAT IT IS NOT. Exclusion is by the session's WORKING FOLDER — one per session
 * for Pi, OpenClaw and opencode (the session's cwd / directory), one per ENTRY
 * for Claude Code (every entry carries its own cwd, so a session that moves
 * folders is cut at the move) — not by the files a session reads or edits.
 * Symbolic links are not resolved (the match is on the path as the harness
 * recorded it), `.`/`..` segments in an entry are refused (a "successful"
 * entry must never silently fail to match; the recorded path is normalized
 * before matching), and a Windows drive path is refused as not a pattern.
 *
 * FAIL CLOSED ON AN UNREADABLE LIST — FOR ALL AGENTS. "No config file" (or
 * `"excluded": null`) is an empty list; a file
 * that is present but unreadable or unparseable, or an `excluded` value that is
 * malformed (not an object, `paths`/`agents` not arrays), is NOT — readers of
 * the list answer "unreadable" (the server: 503, nothing stored or queued; the
 * client and the server-mode nightly: capture nothing and hold every cursor),
 * never "nothing excluded". Operator note: while config.json is unreadable,
 * /distill, /ingest, capture and the inbox drain are stopped for EVERY agent, not
 * just the excluded ones — that is the cost of failing closed; fix the file and
 * everything resumes on the next request/run. Bad individual ENTRIES are dropped
 * and reported in `dropped`, as before.
 *
 * WHAT MATCHES. A delivery is excluded when its workspace path matches a
 * folder entry, or when one of its agent ids is listed: the id the Agents list
 * shows (captureSightingId: the workspace folder name, else the normalized
 * source agent) or the normalized source agent itself. Hermes and OpenClaw
 * carry no workspace path, so there only the agent id can match.
 */

import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { compilePathPattern, matchesConfidentialPath, type ConfidentialPathPattern } from "./classification.js";
import { normalizeAgentId } from "./identity-store.js";
import { captureSightingId } from "./observed-agents.js";
import { fetchNoRedirect, RedirectedError } from "./request.js";

/** The config key. */
export const EXCLUDED_CONFIG_KEY = "excluded";

/** The list as the API serves it and the client fetches it. */
export interface ExcludedList {
  paths: string[];
  agents: string[];
}

/** The resolved list: compiled patterns for matching, the raw lists for display. */
export interface ResolvedExclusions {
  /** Raw folder entries as stored, in order, deduped. */
  paths: string[];
  /** Normalized agent ids, in order, deduped. */
  agents: string[];
  /** Subtree-compiled patterns, aligned with `paths`. */
  patterns: ConfidentialPathPattern[];
  /** Stored entries that did not resolve (hand-edited typos), by raw value. */
  dropped: string[];
}

/** What a delivery or session looks like to the matcher. */
export interface ExclusionSubject {
  /** The session's workspace path, or null when the harness has none. */
  workspacePath: string | null | undefined;
  /** The raw source agent (`claude-code/atlas`, `hermes/alice`, …). */
  sourceAgent: unknown;
}

const NO_EXCLUSIONS: ResolvedExclusions = Object.freeze({ paths: [], agents: [], patterns: [], dropped: [] }) as ResolvedExclusions;

/** A folder entry compiled for exclusion: the space compiler, subtree forced. */
export function compileExcludedPath(raw: string): ConfidentialPathPattern | null {
  // `.` and `..` segments would compile (they are literal segments to the space
  // compiler) and then never match a real recorded path — a success that
  // protects nothing. Refused here, so the API says 400 and a hand-edited entry
  // is dropped and named.
  if (raw.replace(/\\/g, "/").split("/").some((seg) => seg === "." || seg === "..")) return null;
  const compiled = compilePathPattern(raw);
  return compiled ? { ...compiled, subtree: true } : null;
}

/**
 * Resolve the `excluded` config value. Absent/malformed → nothing excluded and
 * nothing dropped (the zero-change default). Entries that do not resolve are
 * dropped and named in `dropped` — the write API refuses them, so they can only
 * come from a hand edit.
 */
export function resolveExclusions(config: Record<string, unknown> | null | undefined): ResolvedExclusions {
  const raw = config?.[EXCLUDED_CONFIG_KEY];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return NO_EXCLUSIONS;
  const stored = raw as { paths?: unknown; agents?: unknown };
  const paths: string[] = [];
  const patterns: ConfidentialPathPattern[] = [];
  const agents: string[] = [];
  const dropped: string[] = [];
  if (Array.isArray(stored.paths)) {
    for (const entry of stored.paths) {
      if (typeof entry !== "string") {
        dropped.push(String(entry));
        continue;
      }
      const compiled = compileExcludedPath(entry);
      if (!compiled) {
        dropped.push(entry);
      } else if (!paths.includes(entry)) {
        paths.push(entry);
        patterns.push(compiled);
      }
    }
  }
  if (Array.isArray(stored.agents)) {
    for (const entry of stored.agents) {
      const id = typeof entry === "string" ? normalizeAgentId(entry) : null;
      if (!id) dropped.push(String(entry));
      else if (!agents.includes(id)) agents.push(id);
    }
  }
  return { paths, agents, patterns, dropped };
}

/** The list as a reader gets it: resolved, or unreadable (fail closed). */
export type ExclusionsRead =
  | { ok: true; res: ResolvedExclusions }
  | { ok: false; reason: "unreadable_config" | "malformed_excluded" };

/**
 * Resolve the list from an already-parsed config. `config` null means NO FILE
 * (an empty list). A present-but-malformed `excluded` value is `ok: false`.
 */
export function checkExclusions(config: Record<string, unknown> | null | undefined): ExclusionsRead {
  const raw = config?.[EXCLUDED_CONFIG_KEY];
  // `"excluded": null` reads as ABSENT (an empty list): null is how a config
  // says "no value" (persistConfigUpdates deletes a key given null, and hand
  // edits that clear a key leave it). Every OTHER malformed shape — a string, an
  // array, a number, a boolean, `paths`/`agents` that are not arrays — stays
  // unreadable.
  if (raw === undefined || raw === null) return { ok: true, res: NO_EXCLUSIONS };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "malformed_excluded" };
  const stored = raw as { paths?: unknown; agents?: unknown };
  if (stored.paths !== undefined && !Array.isArray(stored.paths)) return { ok: false, reason: "malformed_excluded" };
  if (stored.agents !== undefined && !Array.isArray(stored.agents)) return { ok: false, reason: "malformed_excluded" };
  return { ok: true, res: resolveExclusions(config) };
}

/**
 * Read the list straight from `config.json`. ENOENT is an empty list (a home
 * without a config); a file that is present but unreadable, unparseable or not
 * an object is `unreadable_config`; then `checkExclusions` judges the value.
 * The ONE reader the per-request backstops and the server-mode nightly use, so
 * a corrupt file can never read as "nothing excluded".
 */
export function readExclusionsFromFile(configPath: string): ExclusionsRead {
  let text: string;
  try {
    text = readFileSync(configPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, res: NO_EXCLUSIONS };
    return { ok: false, reason: "unreadable_config" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "unreadable_config" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "unreadable_config" };
  return checkExclusions(parsed as Record<string, unknown>);
}

/** The matcher's view of a recorded workspace: `\` → `/`, `.`/`..` resolved. */
function normalizeWorkspace(p: string): string {
  return posix.normalize(p.replace(/\\/g, "/"));
}

/** Is this delivery/session excluded? Pure; an empty list excludes nothing. */
export function isExcluded(res: ResolvedExclusions, subject: ExclusionSubject): boolean {
  if (res.patterns.length === 0 && res.agents.length === 0) return false;
  const workspace = subject.workspacePath ? normalizeWorkspace(subject.workspacePath) : null;
  if (workspace !== null && matchesConfidentialPath(workspace, res.patterns)) return true;
  if (res.agents.length === 0) return false;
  const ids = [captureSightingId(workspace, subject.sourceAgent), normalizeAgentId(subject.sourceAgent)];
  return ids.some((id) => id !== null && res.agents.includes(id));
}

/** The matcher a capture run holds: a list reduced to one predicate. */
export function exclusionMatcher(list: ExcludedList | ResolvedExclusions): (subject: ExclusionSubject) => boolean {
  const res = "patterns" in list ? list : resolveExclusions({ [EXCLUDED_CONFIG_KEY]: list });
  return (subject) => isExcluded(res, subject);
}

/**
 * The matcher the drain holds for a QUEUED row (#843): a row stores the
 * delivery's `workspace_path` (a linked worktree's translated main-worktree
 * path) and, when that was translated, the original folder as
 * `workspace_origin`. The row is excluded when the agent, the path or the
 * origin matches.
 */
export function exclusionRowMatcher(
  list: ExcludedList | ResolvedExclusions,
): (row: { source_agent: string | null; workspace_path: string | null; workspace_origin?: string | null }) => boolean {
  const matches = exclusionMatcher(list);
  return (row) =>
    matches({ workspacePath: row.workspace_path, sourceAgent: row.source_agent }) ||
    (typeof row.workspace_origin === "string" && row.workspace_origin !== "" && matches({ workspacePath: row.workspace_origin, sourceAgent: row.source_agent }));
}

// ---------------------------------------------------------------------------
// The admin API's pure handlers (GET / add / remove)
// ---------------------------------------------------------------------------

export interface ExcludedMutationResult {
  status: number;
  body: Record<string, unknown>;
  /** The config patch to persist (replaces ONLY the `excluded` key). Absent on a no-op or a refusal. */
  patch?: Record<string, unknown>;
}

/**
 * GET /excluded. An unreadable list answers 503 (never 200-empty: a client that
 * read "nothing excluded" would send what the operator asked to keep off the
 * wire; a 503 makes it capture nothing).
 */
export function handleExcludedGet(read: ExclusionsRead): { status: 200; body: ExcludedList & { dropped: string[] } } | { status: 503; body: { error: string } } {
  if (!read.ok) {
    return {
      status: 503,
      body: {
        error:
          read.reason === "unreadable_config"
            ? "config.json is present but unreadable or not valid JSON — the excluded list cannot be read; nothing is captured until it is fixed"
            : "config.json has a malformed 'excluded' value (expected {paths: [...], agents: [...]}) — nothing is captured until it is fixed",
      },
    };
  }
  const r = read.res;
  return { status: 200, body: { paths: r.paths, agents: r.agents, dropped: r.dropped } };
}

const BODY_HELP = 'Body must be a JSON object with exactly one of {"path": "<absolute folder pattern>"} or {"agent": "<agent id>"}';

type Parsed =
  | { ok: true; kind: "path"; value: string }
  | { ok: true; kind: "agent"; value: string }
  | { ok: false; result: ExcludedMutationResult };

const refuse = (error: string): { ok: false; result: ExcludedMutationResult } => ({ ok: false, result: { status: 400, body: { error } } });

function parseBody(body: unknown): Parsed {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return refuse(BODY_HELP);
  const e = body as Record<string, unknown>;
  const keys = Object.keys(e);
  const unknown = keys.filter((k) => k !== "path" && k !== "agent");
  if (unknown.length > 0) return refuse(`${BODY_HELP}; unknown field ${JSON.stringify(unknown[0])}`);
  if (keys.length !== 1) return refuse(BODY_HELP);
  if (typeof e.path === "string") {
    const value = e.path.trim();
    if (!value) return refuse("'path' must be a non-empty string");
    if (!compileExcludedPath(value)) {
      return refuse(
        `'path' ${JSON.stringify(value)} is not a folder pattern — use an absolute path without . or .. segments (/home/alice/client), ` +
          `~/ for any user's home, * as a whole segment, or a trailing /** (a folder always covers its subfolders; Windows drive paths are not supported). Nothing was written.`,
      );
    }
    return { ok: true, kind: "path", value };
  }
  if (typeof e.agent === "string") {
    const raw = e.agent.trim();
    if (!raw) return refuse("'agent' must be a non-empty string");
    const id = normalizeAgentId(raw);
    if (!id) {
      return refuse(
        `'agent' ${JSON.stringify(raw)} is not an agent id — ids are lowercase alphanumerics with - or _ separators, ` +
          `optionally one <harness>/ prefix. Nothing was written.`,
      );
    }
    return { ok: true, kind: "agent", value: id };
  }
  return refuse(BODY_HELP);
}

/** The 409 a write gets over a malformed stored `excluded` (it would silently replace what is there). */
export function handleExcludedWriteRefusal(): ExcludedMutationResult {
  return {
    status: 409,
    body: { error: "config.json has a malformed 'excluded' value — fix or remove it by hand before changing the list. Nothing was written." },
  };
}

function refuseMalformed(config: Record<string, unknown> | null): ExcludedMutationResult | null {
  return checkExclusions(config).ok ? null : handleExcludedWriteRefusal();
}

/** The equivalence a REMOVE uses to find a folder entry: the matcher's own normalization plus trailing slashes. */
function pathKey(raw: string): string {
  return raw.trim().normalize("NFC").replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
}

function rawListOf(config: Record<string, unknown> | null, field: "paths" | "agents"): string[] {
  const stored = config?.[EXCLUDED_CONFIG_KEY];
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return [];
  const list = (stored as Record<string, unknown>)[field];
  return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
}

/**
 * PUT /excluded/add — one entry, validated before anything is written.
 * Idempotent: an entry already present (same folder after normalization, same
 * normalized agent id) answers 200 with `idempotent: true` and no patch. The
 * answer echoes the entry as STORED (the normalized agent id), so the operator
 * reads exactly what will match.
 */
export function handleExcludedAdd(body: unknown, config: Record<string, unknown> | null): ExcludedMutationResult {
  const parsed = parseBody(body);
  if (!parsed.ok) return parsed.result;
  const malformed = refuseMalformed(config);
  if (malformed) return malformed;
  const paths = rawListOf(config, "paths");
  const agents = rawListOf(config, "agents");
  if (parsed.kind === "path") {
    if (paths.some((p) => pathKey(p) === pathKey(parsed.value))) {
      return { status: 200, body: { ok: true, idempotent: true, path: parsed.value } };
    }
    return {
      status: 200,
      body: { ok: true, path: parsed.value },
      patch: { [EXCLUDED_CONFIG_KEY]: { paths: [...paths, parsed.value], agents } },
    };
  }
  if (agents.some((a) => normalizeAgentId(a) === parsed.value)) {
    return { status: 200, body: { ok: true, idempotent: true, agent: parsed.value } };
  }
  return {
    status: 200,
    body: { ok: true, agent: parsed.value },
    patch: { [EXCLUDED_CONFIG_KEY]: { paths, agents: [...agents, parsed.value] } },
  };
}

/**
 * PUT /excluded/remove — the one-step undo. Removes every stored entry that is
 * the same folder (normalization above) or normalizes to the same agent id;
 * 404 naming what was asked when nothing matched. Stops FUTURE exclusion only:
 * nothing already stored is touched either way.
 */
export function handleExcludedRemove(body: unknown, config: Record<string, unknown> | null): ExcludedMutationResult {
  const parsed = parseBody(body);
  if (!parsed.ok) return parsed.result;
  const malformed = refuseMalformed(config);
  if (malformed) return malformed;
  const paths = rawListOf(config, "paths");
  const agents = rawListOf(config, "agents");
  if (parsed.kind === "path") {
    const kept = paths.filter((p) => pathKey(p) !== pathKey(parsed.value));
    if (kept.length === paths.length) {
      return { status: 404, body: { error: `${JSON.stringify(parsed.value)} is not in the excluded folders` } };
    }
    return { status: 200, body: { ok: true, path: parsed.value }, patch: { [EXCLUDED_CONFIG_KEY]: { paths: kept, agents } } };
  }
  const kept = agents.filter((a) => normalizeAgentId(a) !== parsed.value);
  if (kept.length === agents.length) {
    return { status: 404, body: { error: `agent ${JSON.stringify(parsed.value)} is not in the excluded agents` } };
  }
  return { status: 200, body: { ok: true, agent: parsed.value }, patch: { [EXCLUDED_CONFIG_KEY]: { paths, agents: kept } } };
}

// ---------------------------------------------------------------------------
// The capturing machine's fetch
// ---------------------------------------------------------------------------

/** What a capture run learns about the server's excluded list. */
export type ExclusionFetch =
  | { kind: "list"; list: ExcludedList }
  /** HTTP 404: a server that predates the list. The run proceeds, saying so once. */
  | { kind: "unsupported" }
  /** Anything else (unreachable, 401, 5xx, a body that is not the list): capture NOTHING this run. */
  | { kind: "failed"; reason: string; /** Set when the answer was a refused redirect: its status (callers may say so once). */ redirectStatus?: number };

const FETCH_TIMEOUT_MS = 10_000;

/**
 * GET /excluded on the server a client posts to. Fail closed by contract: only a
 * 200 with a well-formed list is a list, only a 404 is "unsupported"; every
 * other outcome — including a refused redirect and a malformed body — is
 * `failed`, and the caller captures nothing and holds every cursor. The reason
 * is a closed phrase (status or error class): never the body, never a name.
 * `fetchImpl` is injectable so tests never touch the network.
 */
export async function fetchExcludedList(
  serverUrl: string,
  authToken: string | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<ExclusionFetch> {
  let resp: Response;
  try {
    resp = await fetchNoRedirect(
      `${serverUrl}/excluded`,
      {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      },
      { base: serverUrl, fetch: fetchImpl },
    );
  } catch (err) {
    if (err instanceof RedirectedError) return { kind: "failed", reason: "redirect", redirectStatus: err.status };
    return { kind: "failed", reason: err instanceof Error ? err.name : "network error" };
  }
  if (resp.status === 404) return { kind: "unsupported" };
  if (!resp.ok) return { kind: "failed", reason: `HTTP ${resp.status}` };
  let body: unknown;
  try {
    body = await resp.json();
  } catch {
    return { kind: "failed", reason: "unreadable answer" };
  }
  const b = body as { paths?: unknown; agents?: unknown } | null;
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (b === null || typeof b !== "object" || !strings(b.paths) || !strings(b.agents)) {
    return { kind: "failed", reason: "unexpected answer" };
  }
  return { kind: "list", list: { paths: b.paths, agents: b.agents } };
}

/**
 * The one `hicortex status` line for an unreadable list (nothing when the list
 * is readable).
 */
export function excludedStatusLine(read: ExclusionsRead): string | null {
  if (read.ok) return null;
  // The mode is unknown when config.json cannot be parsed, so the line says what
  // holds for either reading: exclusion cannot be checked here; a server that
  // reads this config refuses deliveries, and capture from this installation
  // stops.
  const why = read.reason === "unreadable_config" ? "config.json cannot be read" : "config.json has a malformed 'excluded' value";
  return `Excluded:     UNREADABLE — ${why}; exclusion cannot be checked here. A server that reads this config refuses /distill and /ingest, and capture from this installation is stopped until config.json is fixed`;
}
