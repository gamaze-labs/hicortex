/**
 * spaces-cli — `hicortex space …` (#642 AC-13 + #662): the CLI consumer of the
 * spaces admin API. The console's Spaces overlay is the other consumer — one
 * API, two interfaces (the owner's ruling); this module speaks to the SAME
 * endpoints the page does. Every write applies LIVE on the server (the
 * membership writes and the create/edit/delete/rename routes persist and
 * re-resolve in place) — nothing here needs a config.json edit or a restart.
 *
 *   hicortex space list                      every configured space (members,
 *                                            counts, llm posture) + the unassigned
 *                                            observed agents
 *   hicortex space create <id> --name <n>    create a space (optional:
 *                                            --members a,b --paths p1,p2
 *                                            --privacy-line <s>)
 *   hicortex space edit <id> …               edit display name / paths / privacy
 *                                            line (--name <n> --paths p1,p2
 *                                            --privacy-line <s>
 *                                            --clear-privacy-line; ≥ 1 flag)
 *   hicortex space rename <old> <new>        rename a space's id (re-stamps its
 *                                            memories + queue rows; backup first)
 *   hicortex space delete <id> --move|       delete a space: --move sends its
 *               --delete [--confirm-expose]  memories to the shared pool
 *                                            (--confirm-expose confirms the
 *                                            exposure), --delete removes them;
 *                                            backup first
 *   hicortex space archive <id>              freeze a space (#668): memories
 *                                            stay, invisible to every agent,
 *                                            out of consolidation, members to
 *                                            the shared pool; backup first
 *   hicortex space unarchive <id>            restore an archived space (#668):
 *                                            visible again, members back,
 *                                            consolidation resumes; backup first
 *   hicortex space assign <agent> <space>    add an agent to a space
 *   hicortex space unassign <agent> <space>  remove an agent (it drops to shared-only)
 *   hicortex space <name>                    the ONE-COMMAND form, run INSIDE a
 *                                            workspace: derives the local agent id
 *                                            (workspaceAgentId — the #600 sanitized
 *                                            basename grammar) and assigns it to <name>
 *
 * The subcommand words are RESERVED: a space named `create` is only
 * addressable through the explicit forms (`hicortex space assign <agent>
 * create`). Lists (--members / --paths) are comma-separated and sent RAW —
 * the server folds members to their bare agent ids and dedupes (one rule, one
 * place); `--paths ""` clears the list. The server's own 400/403/404/500 text
 * (the exposure refusal, the edition limit, the unknown id, the "retry the
 * delete" state) always surfaces VERBATIM — this CLI never auto-confirms,
 * never retries, never rewrites a refusal.
 *
 * identity-cli.ts layout: pure URL/token resolution + formatters (unit-tested
 * without a server), authed fetch with a 5 s timeout, SpacesCliError for every
 * expected user-facing failure (cli.ts prints .message + exits 1), and a
 * describeSpacesFailure that distinguishes a down server from an HTTP error —
 * 401 points at the config token (`hicortex status`), unreachable points at
 * the daemon, a body-less 404 names the pre-spaces server.
 */

import { workspaceAgentId } from "./learnings-identity.js";
import { loadConfig } from "./identity-cli.js";
import { fetchNoRedirect, RedirectedError } from "./request.js";
import { basename } from "node:path";

const DEFAULT_PORT = 8787;
const REQUEST_TIMEOUT_MS = 5000;

/** Thrown for any expected, user-facing failure. cli.ts prints .message + exits 1. */
export class SpacesCliError extends Error {}

export interface SpacesServerTarget {
  baseUrl: string;
  authToken?: string;
}

/**
 * Resolve the server URL + token from a parsed config object. Pure + exported
 * so it is unit-testable without a live config. Mirrors identity-cli.ts
 * resolveIdentityTarget (client mode → serverUrl; server mode →
 * http://127.0.0.1:<port>; token from authToken) — the same rules every CLI
 * consumer of the daemon follows.
 */
export function resolveSpacesTarget(config: Record<string, unknown>): SpacesServerTarget {
  const baseUrl =
    config.mode === "client" && typeof config.serverUrl === "string"
      ? (config.serverUrl as string).replace(/\/+$/, "")
      : `http://127.0.0.1:${(config.port as number | undefined) ?? DEFAULT_PORT}`;
  const authToken = typeof config.authToken === "string" ? (config.authToken as string) : undefined;
  return { baseUrl, authToken };
}

/** A space's non-secret shape as the write API echoes it (#662). */
export interface SpaceEntryEcho {
  id: string;
  name: string | null;
  members: string[];
  paths: string[];
  privacyLine: string | null;
}

/** The GET /spaces response (handleSpacesGet's body, AC-10 + #662). */
export interface SpacesListResponse {
  spaces: Array<{
    id: string;
    name?: string | null;
    members: string[];
    paths: string[];
    memoryCount: number;
    /** #662: the memory_type 'learnings' subset (absent on older servers). */
    lessonCount?: number;
    queuedCount: number;
    llmConfigured: boolean;
    /** #668: true while the space is archived (absent on older servers). */
    archived?: boolean;
  }>;
  unassigned: string[];
  limits?: { spaces: { used: number; cap: number | null } };
}

/** POST /spaces body (the raw lists ride as sent; the server folds them). */
export interface SpaceCreateBody {
  id: string;
  name: string;
  members?: string[];
  paths?: string[];
  privacyLine?: string;
}

/** PATCH /spaces/:id body — partial; a present key changes, `privacyLine:
 *  null` clears the explicit line. */
export interface SpacePatchBody {
  name?: string;
  paths?: string[];
  privacyLine?: string | null;
}

/** DELETE /spaces/:id result (the server's 200 body). `backupScope` (#662):
 *  what the backup does NOT hold (the space's settings) — printed after the
 *  result; optional, an older server sends none. */
export interface SpaceDeleteResult {
  ok: true;
  id: string;
  memories: "move" | "delete";
  moved?: { memories: number; lessons: number; queued: number };
  deleted?: { memories: number; lessons: number; queued: number; links: number };
  backupPath: string;
  backupScope?: string;
  removed: SpaceEntryEcho & { hadLlm: boolean };
}

/** POST /spaces/:id/rename result. `backupScope` as on delete. */
export interface SpaceRenameResult {
  ok: true;
  from: string;
  to: string;
  restamped: { memories: number; queued: number };
  backupPath: string;
  backupScope?: string;
}

function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Human-readable failure. status === null ⇒ the fetch itself threw (server
 * unreachable — actionable: config, status, daemon). 404 = the server
 * predates the /spaces API — UNLESS it carried an error text (a real
 * unknown-space 404 from a spaces-aware server), which then surfaces as-is:
 * the predates hint is a fallback for a body-less 404, never a mask for the
 * server's own reason. 401 = token trouble. Mirrors identity-cli
 * describeFailure's discipline.
 */
function describeSpacesFailure(status: number | null, bodyError?: string): string {
  const suffix = bodyError ? `: ${bodyError}` : "";
  if (status === null) {
    return (
      "server unreachable (connection refused or timed out) — check the config " +
      "(hicortex status shows the server URL), is the daemon running?" + suffix
    );
  }
  if (status === 404 && !bodyError) {
    return `HTTP 404 — /spaces not found; the server predates spaces (needs the #642 release)`;
  }
  if (status === 401) {
    return `HTTP 401 — unauthorized; check authToken in the config (hicortex status shows the current token)${suffix}`;
  }
  return `server returned HTTP ${status}${suffix}`;
}

async function readBodyError(resp: Response): Promise<string | undefined> {
  try {
    const j = (await resp.json()) as { error?: unknown };
    return typeof j?.error === "string" ? j.error : undefined;
  } catch {
    return undefined;
  }
}

/** #752 addition A: a refused redirect explains itself (its message names
 *  the configured address and the fix); every other transport failure keeps
 *  the closed vocabulary. */
function describeSpacesTransportFailure(err: unknown): string {
  return err instanceof RedirectedError ? err.message : describeSpacesFailure(null);
}
/** GET /spaces. Throws SpacesCliError with a clear message on any failure. */
export async function getSpaces(target: SpacesServerTarget): Promise<SpacesListResponse> {
  let resp: Response;
  try {
    resp = await fetchNoRedirect(`${target.baseUrl}/spaces`, {
      headers: authHeaders(target.authToken),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }, { base: target.baseUrl });
  } catch (err) {
    throw new SpacesCliError(`GET /spaces failed — ${describeSpacesTransportFailure(err)}`);
  }
  if (!resp.ok) {
    throw new SpacesCliError(`GET /spaces failed — ${describeSpacesFailure(resp.status, await readBodyError(resp))}`);
  }
  const data = (await resp.json()) as SpacesListResponse;
  if (!data || typeof data !== "object" || !Array.isArray(data.spaces)) {
    throw new SpacesCliError("GET /spaces returned an unexpected body (no spaces array) — server version mismatch?");
  }
  return data;
}

/**
 * The shared write round-trip: a JSON body with the bearer + content-type
 * headers, the 5 s timeout, and the server's error text VERBATIM in the
 * thrown message (`<METHOD> <path> failed — <reason>`). `label` is the
 * `<METHOD> <path>` the operator reads back.
 */
async function spacesRequest<T>(
  target: SpacesServerTarget,
  method: "PUT" | "POST" | "PATCH" | "DELETE",
  path: string,
  body: unknown,
): Promise<T> {
  const label = `${method} ${path}`;
  let resp: Response;
  try {
    resp = await fetchNoRedirect(`${target.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...authHeaders(target.authToken) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }, { base: target.baseUrl });
  } catch (err) {
    throw new SpacesCliError(`${label} failed — ${describeSpacesTransportFailure(err)}`);
  }
  if (!resp.ok) {
    throw new SpacesCliError(`${label} failed — ${describeSpacesFailure(resp.status, await readBodyError(resp))}`);
  }
  return (await resp.json().catch(() => ({}))) as T;
}

/**
 * PUT /spaces/assign or /spaces/unassign. Returns the parsed body
 * ({ok:true} or {ok:true, idempotent:true}); throws SpacesCliError carrying
 * the SERVER's error text verbatim (the unknown-space 404, the 400
 * validation rules) so the operator reads exactly what the server rejected.
 */
export async function putSpacesMutation(
  target: SpacesServerTarget,
  verb: "assign" | "unassign",
  agent: string,
  space: string,
): Promise<{ ok: boolean; idempotent?: boolean }> {
  return spacesRequest(target, "PUT", `/spaces/${verb}`, { agent, space });
}

/** POST /spaces result. `reclaimed` (#662): what the store already held
 *  under the id — a retired id's rows, invisible until now; `note` rides
 *  along when that is non-zero. Optional: an older server sends neither. */
export interface SpaceCreateResult {
  ok: true;
  space: SpaceEntryEcho;
  reclaimed?: { memories: number; lessons: number; queued: number };
  note?: string;
}

/** POST /spaces — create (201). */
export async function postSpaceCreate(
  target: SpacesServerTarget,
  body: SpaceCreateBody,
): Promise<SpaceCreateResult> {
  return spacesRequest(target, "POST", "/spaces", body);
}

/** PATCH /spaces/<id> — edit (200). */
export async function patchSpace(
  target: SpacesServerTarget,
  id: string,
  body: SpacePatchBody,
): Promise<{ ok: true; space: SpaceEntryEcho }> {
  return spacesRequest(target, "PATCH", `/spaces/${encodeURIComponent(id)}`, body);
}

/** DELETE /spaces/<id> — the explicit memory policy; `confirmExpose` rides
 *  only when the caller passes it (this CLI never adds it on its own). */
export async function deleteSpace(
  target: SpacesServerTarget,
  id: string,
  body: { memories: "move" | "delete"; confirmExpose?: true },
): Promise<SpaceDeleteResult> {
  return spacesRequest(target, "DELETE", `/spaces/${encodeURIComponent(id)}`, body);
}

/** POST /spaces/<id>/rename — `{to}`. */
export async function renameSpace(
  target: SpacesServerTarget,
  id: string,
  to: string,
): Promise<SpaceRenameResult> {
  return spacesRequest(target, "POST", `/spaces/${encodeURIComponent(id)}/rename`, { to });
}

/** POST /spaces/<id>/archive | unarchive result (#668): the counts stay
 *  exactly as they are (nothing moves or is deleted); `members` are the
 *  agents the change moves (to the shared pool on archive, back on
 *  unarchive). `idempotent` on a no-op. `backupScope` as on delete. */
export interface SpaceArchiveResult {
  ok: true;
  id?: string;
  idempotent?: boolean;
  archived?: boolean;
  memories?: number;
  lessons?: number;
  queued?: number;
  members?: string[];
  backupPath?: string;
  backupScope?: string;
}

/** POST /spaces/<id>/archive | /unarchive — body `{}` (strict on the server). */
export async function postSpaceArchive(
  target: SpacesServerTarget,
  id: string,
  verb: "archive" | "unarchive",
): Promise<SpaceArchiveResult> {
  return spacesRequest(target, "POST", `/spaces/${encodeURIComponent(id)}/${verb}`, {});
}

// ---------------------------------------------------------------------------
// Pure formatters (tested directly; no I/O)
// ---------------------------------------------------------------------------

/** Render GET /spaces for the terminal: one block per space + the unassigned
 *  list. Pure — the exact bytes `space list` prints. */
export function formatSpacesList(body: SpacesListResponse): string {
  const parts: string[] = [];
  if (body.spaces.length === 0) {
    parts.push(
      "no spaces configured — create one with: hicortex space create <id> --name <n>",
      "(or the console's Spaces overlay); it applies live",
    );
  } else {
    // #668: archived spaces stay in the list (they exist) but are marked and
    // counted apart — an operator must see a frozen space without mistaking
    // it for a live one.
    const archived = body.spaces.filter((s) => s.archived === true).length;
    parts.push(`spaces (${body.spaces.length}${archived > 0 ? `, ${archived} archived` : ""}):`);
    for (const s of body.spaces) {
      const members = s.members.length > 0 ? s.members.join(", ") : "no members";
      // Lessons (a subset of the memories) are named when present — a delete
      // decision must see both numbers (#662).
      const lessons = (s.lessonCount ?? 0) > 0 ? ` (${s.lessonCount} lesson${s.lessonCount === 1 ? "" : "s"})` : "";
      const counts = `${s.memoryCount} memor${s.memoryCount === 1 ? "y" : "ies"}${lessons}` +
        (s.queuedCount > 0 ? `, ${s.queuedCount} queued` : "");
      const label = s.name && s.name !== s.id ? `${s.id} (${s.name})` : s.id;
      const line = `${s.members.length} member(s): ${members} · ${counts}`;
      if (s.archived === true) {
        // #668: a frozen space has no "work" — the llm posture would mislead;
        // the archive marker stands in its place.
        parts.push(`  ${label} — ARCHIVED (frozen: invisible to every agent, out of consolidation, until unarchive) — ${line}`);
      } else {
        const llm = s.llmConfigured ? "llm ready" : "llm NOT configured (work holds — never the main model)";
        parts.push(`  ${label} — ${line} · ${llm}`);
      }
      if (s.paths.length > 0) parts.push(`    paths: ${s.paths.join(", ")}`);
    }
    const cap = body.limits?.spaces.cap;
    if (cap !== undefined && cap !== null) {
      parts.push(`edition limit: ${body.limits!.spaces.used} of ${cap} spaces in use`);
    }
  }
  if (body.unassigned.length > 0) {
    parts.push(`unassigned observed agents (${body.unassigned.length}): ${body.unassigned.join(", ")}`);
  } else {
    parts.push("unassigned observed agents: none (a workspace appears here within seconds of its first prompt)");
  }
  return parts.join("\n");
}

/** `hicortex space` with no subcommand (or bad usage): the usage block
 *  listing every form. Pure — printed verbatim. */
export const SPACES_USAGE = `Usage: hicortex space <list | create | edit | rename | delete | assign | unassign | archive | unarchive | <space>>

  space list                          every configured space (members, counts) + the unassigned agents
  space create <id> --name <n>        create a space — optional: --members a,b --paths p1,p2 --privacy-line <s>
  space edit <id> [<flags>]           edit a space — any of: --name <n> --paths p1,p2 --privacy-line <s> --clear-privacy-line
  space rename <old> <new>            rename a space's id (re-stamps its memories and queue rows; a backup is taken first)
  space delete <id> --move | --delete delete a space: --move sends its memories to the shared pool (add
                                      --confirm-expose to confirm that every agent will see them), --delete removes them;
                                      a backup is taken first
  space archive <id>                  freeze a space (#668): its memories stay exactly as they are but become
                                      invisible to every agent and leave the nightly consolidation; its members
                                      move to the shared pool; nothing is deleted or moved; a backup is taken first
  space unarchive <id>                restore an archived space (#668): its memories are visible to its members
                                      again, the members move back in, consolidation resumes; a backup is taken first
  space assign <agent> <space>        add an agent to a space (writes the server's config, applies live)
  space unassign <agent> <space>      remove an agent from a space (it drops to shared-only)
  space <name>                        run INSIDE a workspace: assigns THIS workspace — its folder name,
                                      the #600 sanitized-basename agent grammar — to space <name>

Spaces are created and managed live through these commands (or the console's
Spaces overlay) — nothing needs a config.json edit or a restart. 'list',
'create', 'edit', 'rename', 'delete', 'assign', 'unassign', 'archive' and
'unarchive' are reserved words — a space named so is only addressable via
'hicortex space assign <agent> <space>'.`;

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface SpacesCliOptions {
  /** The working directory for the one-command form's agent derivation.
   *  Default process.cwd() (the test seam, mirroring buildHookRequest). */
  cwd?: string;
  /** Config override (tests). Defaults to loadConfig() (~/.hicortex/config.json). */
  config?: Record<string, unknown> | null;
}

/** `hicortex space assign <agent> <space>` — prints the outcome incl. the
 *  idempotent no-op case. Throws SpacesCliError on any failure. */
async function runAssign(target: SpacesServerTarget, agent: string, space: string): Promise<void> {
  const body = await putSpacesMutation(target, "assign", agent, space);
  process.stdout.write(
    body.idempotent
      ? `'${agent}' is already a member of '${space}' — nothing to do.\n`
      : `Assigned '${agent}' to space '${space}' — applies live (the agent sees the space from its next read).\n`,
  );
}

/** `hicortex space unassign <agent> <space>` — same shape as runAssign. */
async function runUnassign(target: SpacesServerTarget, agent: string, space: string): Promise<void> {
  const body = await putSpacesMutation(target, "unassign", agent, space);
  process.stdout.write(
    body.idempotent
      ? `'${agent}' is not a member of '${space}' — nothing to do.\n`
      : `Removed '${agent}' from space '${space}' — it sees shared-only from its next read (already-captured memories stay stamped).\n`,
  );
}

// --- flag parsing (the create / edit / delete forms) -----------------------

/** Flags that take a value. */
const VALUE_FLAGS = new Set(["--name", "--members", "--paths", "--privacy-line"]);
/** Flags that stand alone. */
const BOOL_FLAGS = new Set(["--move", "--delete", "--confirm-expose", "--clear-privacy-line"]);

export interface ParsedFlags {
  positional: string[];
  flags: Record<string, string | true>;
}

/**
 * Split argv into positionals and `--flag [value]` pairs: a known value flag
 * consumes the next argument (missing → usage error naming the flag); a
 * known boolean flag is `true`; an unknown `--flag` is a usage error naming
 * it (a typo must surface, never be silently ignored — the server's strict
 * body rule, applied before the wire). Pure.
 */
export function parseFlags(args: string[], usage: string): ParsedFlags {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (BOOL_FLAGS.has(a)) {
      flags[a] = true;
    } else if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new SpacesCliError(`flag ${a} needs a value\n\n${usage}`);
      }
      flags[a] = v;
      i++;
    } else if (a.startsWith("--")) {
      throw new SpacesCliError(`unknown flag ${a}\n\n${usage}`);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

/** A comma-separated list flag → trimmed, blanks dropped (`""` → []). */
const listFlag = (v: string | true | undefined): string[] | undefined =>
  typeof v === "string" ? v.split(",").map((s) => s.trim()).filter((s) => s.length > 0) : undefined;

const CREATE_USAGE = "Usage: hicortex space create <id> --name <n> [--members a,b] [--paths p1,p2] [--privacy-line <s>]";
const EDIT_USAGE =
  "Usage: hicortex space edit <id> [--name <n>] [--paths p1,p2] [--privacy-line <s>] [--clear-privacy-line]   (at least one flag)";
const RENAME_USAGE = "Usage: hicortex space rename <old> <new>";
const DELETE_USAGE =
  "Usage: hicortex space delete <id> --move [--confirm-expose] | --delete   (exactly one policy; --confirm-expose only with --move)";

async function runCreate(target: SpacesServerTarget, args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args, CREATE_USAGE);
  const [id] = positional;
  if (!id || positional.length !== 1) throw new SpacesCliError(CREATE_USAGE);
  if (typeof flags["--name"] !== "string") throw new SpacesCliError(`--name is required (the display name)\n\n${CREATE_USAGE}`);
  const body: SpaceCreateBody = { id, name: flags["--name"] };
  const members = listFlag(flags["--members"]);
  const paths = listFlag(flags["--paths"]);
  if (members) body.members = members;
  if (paths) body.paths = paths;
  if (typeof flags["--privacy-line"] === "string") body.privacyLine = flags["--privacy-line"];
  const r = await postSpaceCreate(target, body);
  const out =
    `Created space '${r.space.id}' (name "${r.space.name}", ${r.space.members.length} member(s)` +
    `${r.space.members.length > 0 ? `: ${r.space.members.join(", ")}` : ""}, ${r.space.paths.length} path(s)` +
    `${r.space.paths.length > 0 ? `: ${r.space.paths.join(", ")}` : ""}` +
    (r.space.privacyLine ? ", privacy line set" : "") +
    `) — applies live (the agent sees the space from its next read).` +
    // A retired id's rows were re-claimed: the server's note, verbatim.
    (r.note ? `\nNote: ${r.note}.\n` : `\n`);
  process.stdout.write(out);
}

async function runEdit(target: SpacesServerTarget, args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args, EDIT_USAGE);
  const [id] = positional;
  if (!id || positional.length !== 1) throw new SpacesCliError(EDIT_USAGE);
  const body: SpacePatchBody = {};
  if (typeof flags["--name"] === "string") body.name = flags["--name"];
  if (flags["--paths"] !== undefined) body.paths = listFlag(flags["--paths"]) ?? [];
  if (typeof flags["--privacy-line"] === "string" && flags["--clear-privacy-line"] === true) {
    throw new SpacesCliError(`--privacy-line and --clear-privacy-line are mutually exclusive\n\n${EDIT_USAGE}`);
  }
  if (typeof flags["--privacy-line"] === "string") body.privacyLine = flags["--privacy-line"];
  else if (flags["--clear-privacy-line"] === true) body.privacyLine = null;
  if (Object.keys(body).length === 0) throw new SpacesCliError(`nothing to edit — pass at least one flag\n\n${EDIT_USAGE}`);
  const r = await patchSpace(target, id, body);
  process.stdout.write(
    `Updated space '${r.space.id}' (name "${r.space.name}", ${r.space.paths.length} path(s), ` +
      `privacy line ${body.privacyLine === undefined ? "unchanged" : body.privacyLine === null ? "cleared (pool default applies)" : "set"}` +
      `) — applies live.\n`,
  );
}

/** The backup-scope disclosure line (#662): what the backup does NOT hold,
 *  verbatim from the server; nothing when an older server sends none. */
const scopeLine = (r: { backupScope?: string }): string => (r.backupScope ? `Backup scope: ${r.backupScope}\n` : "");

async function runRename(target: SpacesServerTarget, args: string[]): Promise<void> {
  const [from, to] = args;
  if (!from || !to || args.length !== 2) throw new SpacesCliError(RENAME_USAGE);
  const r = await renameSpace(target, from, to);
  process.stdout.write(
    `Renamed space '${r.from}' → '${r.to}' — re-stamped ${r.restamped.memories} memories, ${r.restamped.queued} queued — backup ${r.backupPath}\n` +
      scopeLine(r),
  );
}

async function runDelete(target: SpacesServerTarget, args: string[]): Promise<void> {
  const { positional, flags } = parseFlags(args, DELETE_USAGE);
  const [id] = positional;
  const move = flags["--move"] === true;
  const del = flags["--delete"] === true;
  const confirm = flags["--confirm-expose"] === true;
  if (!id || positional.length !== 1 || move === del || (confirm && !move)) throw new SpacesCliError(DELETE_USAGE);
  const r = await deleteSpace(target, id, confirm ? { memories: "move", confirmExpose: true } : { memories: move ? "move" : "delete" });
  if (r.moved) {
    process.stdout.write(
      `Deleted space '${r.id}' — moved ${r.moved.memories} memories (lessons: ${r.moved.lessons}), ${r.moved.queued} queued into the shared pool — backup ${r.backupPath}\n` +
        scopeLine(r),
    );
  } else if (r.deleted) {
    process.stdout.write(
      `Deleted space '${r.id}' — deleted ${r.deleted.memories} memories (lessons: ${r.deleted.lessons}), ${r.deleted.queued} queued, ${r.deleted.links} link(s) — backup ${r.backupPath}\n` +
        scopeLine(r),
    );
  } else {
    // The server's contract carries exactly one of moved/deleted; a body with
    // neither is a version mismatch — say so rather than print a blank line.
    throw new SpacesCliError(`DELETE /spaces/${id} returned neither moved nor deleted counts — server version mismatch?`);
  }
}

/** The subcommand words — reserved, never a one-command-form space name. */
const RESERVED_WORDS = new Set(["list", "assign", "unassign", "create", "edit", "rename", "delete", "archive", "unarchive"]);

const ARCHIVE_USAGE = "Usage: hicortex space archive <space>   (freeze it: its memories stay, invisible to every agent, until unarchive)";
const UNARCHIVE_USAGE = "Usage: hicortex space unarchive <space>   (restore an archived space: visible again, consolidation resumes)";

/** `hicortex space archive <id>` | `unarchive <id>` — one positional, no
 *  flags (there is nothing to configure); the server's 400/403/404 text
 *  surfaces verbatim. Prints the outcome in the other verbs' shape: what
 *  happened to the memories, which agents move, the backup path and scope. */
async function runToggleArchive(target: SpacesServerTarget, verb: "archive" | "unarchive", args: string[]): Promise<void> {
  const [id] = args;
  if (!id || args.length !== 1) throw new SpacesCliError(verb === "archive" ? ARCHIVE_USAGE : UNARCHIVE_USAGE);
  const r = await postSpaceArchive(target, id, verb);
  if (r.idempotent) {
    process.stdout.write(verb === "archive"
      ? `'${id}' is already archived — nothing to do.\n`
      : `'${id}' is not archived — nothing to do.\n`);
    return;
  }
  // A body without counts is a version mismatch — say so rather than print blanks.
  if (r.memories === undefined || r.members === undefined) {
    throw new SpacesCliError(`POST /spaces/${id}/${verb} returned no counts/members — server version mismatch?`);
  }
  const lessons = (r.lessons ?? 0) > 0 ? ` (lessons: ${r.lessons})` : "";
  const counts = `${r.memories} memor${r.memories === 1 ? "y" : "ies"}${lessons}, ${r.queued ?? 0} queued`;
  const moving = r.members.length > 0
    ? (verb === "archive"
        ? `These agents move to the shared space: ${r.members.join(", ")}.`
        : `Members back in the space: ${r.members.join(", ")}.`)
    : "It has no members.";
  const what = verb === "archive"
    ? `Archived space '${r.id ?? id}' — frozen: ${counts} stay exactly as they are and are invisible to every agent until unarchive. ${moving} Nothing is deleted or moved.`
    : `Unarchived space '${r.id ?? id}' — ${counts} are visible again to its members and consolidation resumes. ${moving}`;
  const backup = r.backupPath ? ` — backup ${r.backupPath}` : "";
  process.stdout.write(`${what}${backup}\n` + scopeLine(r));
}

/**
 * Dispatch for `hicortex space <sub>` (cli.ts's `space` case). The reserved
 * words route to their forms; ANY OTHER VALUE is a SPACE NAME — the
 * one-command form (argv[3] required: bare `space` is usage help). Throws
 * SpacesCliError on bad usage/failure; cli.ts prints .message + exits 1.
 */
export async function runSpacesCommand(args: string[], opts: SpacesCliOptions = {}): Promise<void> {
  const sub = args[0];
  if (sub === undefined || sub === "") throw new SpacesCliError(SPACES_USAGE);

  // opts.config null/undefined both mean "read the real config" — the
  // identity-cli loadConfig seam.
  const target = resolveSpacesTarget(opts.config ?? loadConfig());

  if (sub === "list") {
    const body = await getSpaces(target);
    process.stdout.write(formatSpacesList(body) + "\n");
    return;
  }
  if (sub === "assign" || sub === "unassign") {
    const agent = args[1];
    const space = args[2];
    if (!agent || !space) {
      throw new SpacesCliError(`Usage: hicortex space ${sub} <agent> <space>`);
    }
    if (sub === "assign") await runAssign(target, agent, space);
    else await runUnassign(target, agent, space);
    return;
  }
  if (sub === "create") return runCreate(target, args.slice(1));
  if (sub === "edit") return runEdit(target, args.slice(1));
  if (sub === "rename") return runRename(target, args.slice(1));
  if (sub === "delete") return runDelete(target, args.slice(1));
  if (sub === "archive" || sub === "unarchive") return runToggleArchive(target, sub, args.slice(1));

  // The ONE-COMMAND form: argv[3] is a space name, run from the workspace to
  // assign. The local agent id is the #600 sanitized basename grammar — the
  // same id the workspace's reads carry as ?agent=.
  const name = sub;
  const cwd = opts.cwd ?? process.cwd();
  const agent = workspaceAgentId(cwd);
  if (!agent) {
    throw new SpacesCliError(
      `This folder's name cannot be an agent id: '${basename(cwd)}' sanitizes to nothing ` +
        `(ids are lowercase alphanumerics with - or _ separators — the #600 workspace grammar). ` +
        `Run from the workspace folder, or assign explicitly: hicortex space assign <agent> ${name}`,
    );
  }
  const body = await putSpacesMutation(target, "assign", agent, name);
  process.stdout.write(
    body.idempotent
      ? `'${agent}' (this workspace) is already a member of '${name}' — nothing to do.\n`
      : `Assigned '${agent}' (this workspace) to space '${name}' — this workspace sees the space from its next read.\n`,
  );
}
