/**
 * The excluded list on the READ side (#833, PR C of #669): what answers when an
 * excluded folder's or agent's session asks for memory. Capture (PR A) stops
 * what such a session feeds in; this stops what it would get out — nothing is
 * injected and no memory endpoint returns data for it.
 *
 * Pure and Express-free (the exclusions.ts layering): the caller is read off a
 * request's query/body, judged by the ONE matcher and the ONE strict reader
 * from exclusions.ts, and the daemon's routes turn the verdict into the
 * endpoint's own empty answer. Nothing here is a second matcher.
 *
 * WHAT A REQUEST CAN CARRY. `agent` (the sanitized workspace folder name for
 * the CC, Pi and opencode clients; the profile id for Hermes) and, for the
 * clients that choose to send it, `workspace_path`. A request carrying neither
 * has nothing to judge and is open — an MCP tool call, for one, carries only
 * its explicit arguments, so the gate cannot apply to it. Folder entries match
 * only where a workspace path is carried; an `agent` alone can match agent
 * entries (and a folder entry only by the coincidence of an agent entry).
 *
 * FAIL CLOSED. A caller that carries something to judge while the list is
 * unreadable is `unreadable` (the routes answer 503: the clients are fail-soft
 * and inject nothing). An excluded caller gets an EMPTY answer in the
 * endpoint's own shape, never an error that would reveal the exclusion.
 */

import { isExcluded, type ExclusionsRead } from "./exclusions.js";

export type CallerGate = "open" | "excluded" | "unreadable";

export interface Caller {
  agent?: string;
  workspacePath?: string;
  /** #843: the original folder, when `workspacePath` is a linked git worktree's translated main-worktree path. Either is judged. */
  workspaceOrigin?: string;
}

const MAX_FIELD_CHARS = 4096;

function field(source: unknown, key: string): string | undefined {
  if (source === null || typeof source !== "object") return undefined;
  const v = (source as Record<string, unknown>)[key];
  return typeof v === "string" && v !== "" && v.length <= MAX_FIELD_CHARS ? v : undefined;
}

/** The caller a request names: `agent` and `workspace_path` from the query, else the body. */
export function callerOf(query: unknown, body?: unknown): Caller {
  const agent = field(query, "agent") ?? field(body, "agent");
  const workspacePath = field(query, "workspace_path") ?? field(body, "workspace_path");
  const workspaceOrigin = field(query, "workspace_origin") ?? field(body, "workspace_origin");
  return {
    ...(agent !== undefined ? { agent } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    ...(workspaceOrigin !== undefined ? { workspaceOrigin } : {}),
  };
}

/** The verdict for one caller against the list as read. */
export function gateCaller(read: ExclusionsRead, caller: Caller): CallerGate {
  if (caller.agent === undefined && caller.workspacePath === undefined && caller.workspaceOrigin === undefined) return "open"; // nothing to judge
  if (!read.ok) return "unreadable";
  const paths = [caller.workspacePath, caller.workspaceOrigin].filter((p): p is string => p !== undefined);
  // Excluded when the agent, the workspace path or the original folder matches (#843: either path).
  return (paths.length > 0 ? paths : [null]).some((p) => isExcluded(read.res, { workspacePath: p, sourceAgent: caller.agent ?? null }))
    ? "excluded"
    : "open";
}

/** The endpoints' empty answers — one definition each, shared by the routes and the tests. */
export const EXCLUDED_EMPTY = {
  learnings: () => ({
    lessons: [],
    index: { total: 0, lessonCount: 0, sourceCount: 0, projects: [] },
    moduleIndex: null,
  }),
  identity: (agent: string | undefined) => ({ sections: {}, updated_at: null, clients: [], agent: agent ?? null, mode: "off" }),
  results: () => ({ results: [] }),
  graph: (op: string) => (op === "hubs" ? { hubs: [] } : op === "path" ? { path: [] } : { results: [] }),
} as const;
