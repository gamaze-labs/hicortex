/**
 * exclude-cli — `hicortex exclude …` (#669): the CLI twin of the excluded-list
 * API (GET /excluded, PUT /excluded/add, PUT /excluded/remove). It talks to the
 * daemon over HTTP in BOTH modes, exactly like `hicortex space` — a client
 * install reaches its server, a server install reaches localhost — so the list
 * is always the server's one list and every client sees the same one.
 *
 *   hicortex exclude list                  the excluded folders and agents
 *   hicortex exclude add <folder>          never capture anything under <folder>
 *   hicortex exclude add --agent <id>      never capture anything from this agent
 *   hicortex exclude remove <folder>       the one-step undo (same forms)
 *   hicortex exclude remove --agent <id>
 *
 * A folder is an absolute path, `~/…` for any user's home, `*` as a whole
 * segment, or a trailing `/**` (the space path syntax); a folder always covers
 * its subfolders. A relative path is resolved against the current directory
 * FIRST, so `hicortex exclude add .` inside a project works. The server's own
 * 400/404 text is printed verbatim; nothing is retried or rewritten.
 *
 * Excluding only stops FUTURE captures. Nothing already stored is touched or
 * hidden (that is a separate, explicit action).
 */

import { resolve as resolvePath } from "node:path";
import { loadConfig } from "./identity-cli.js";
import { resolveSpacesTarget, type SpacesServerTarget } from "./spaces-cli.js";
import { fetchNoRedirect, RedirectedError } from "./request.js";

const REQUEST_TIMEOUT_MS = 5000;

/** Thrown for any expected, user-facing failure. cli.ts prints .message + exits 1. */
export class ExcludeCliError extends Error {}

export const EXCLUDE_USAGE = [
  "usage: hicortex exclude list",
  "       hicortex exclude add <folder>        never capture anything under <folder> (a relative path is resolved here)",
  "       hicortex exclude add --agent <id>    never capture anything from this agent",
  "       hicortex exclude remove <folder>     undo it",
  "       hicortex exclude remove --agent <id>",
  "A folder is absolute, ~/…, with * as a whole segment, or a trailing /**; it covers its subfolders.",
  "Excluding stops future captures only — nothing already stored is touched.",
].join("\n");

/** What `exclude add|remove <args>` asks the API for — pure, so it is testable. */
export function parseExcludeArgs(args: string[], cwd: string): { path: string } | { agent: string } {
  if (args.length === 2 && args[0] === "--agent") {
    if (!args[1].trim()) throw new ExcludeCliError(EXCLUDE_USAGE);
    return { agent: args[1] };
  }
  if (args.length === 1 && !args[0].startsWith("-") && args[0].trim()) {
    const raw = args[0];
    // Absolute, ~-prefixed and pattern forms ride as typed; a relative path is
    // anchored to the current directory here, where the cwd is known.
    const anchored = raw.startsWith("/") || raw === "~" || raw.startsWith("~/") ? raw : resolvePath(cwd, raw);
    return { path: anchored };
  }
  throw new ExcludeCliError(EXCLUDE_USAGE);
}

function failure(status: number | null, bodyError?: string): string {
  const suffix = bodyError ? `: ${bodyError}` : "";
  if (status === null) {
    return "server unreachable (connection refused or timed out) — check the config (hicortex status shows the server URL), is the daemon running?" + suffix;
  }
  if (status === 404 && !bodyError) return "HTTP 404 — /excluded not found; the server predates the excluded list";
  if (status === 401) return `HTTP 401 — unauthorized; check authToken in the config (hicortex status shows the current token)${suffix}`;
  return `server returned HTTP ${status}${suffix}`;
}

async function request<T>(target: SpacesServerTarget, method: "GET" | "PUT", path: string, body?: unknown): Promise<T> {
  const label = `${method} ${path}`;
  let resp: Response;
  try {
    resp = await fetchNoRedirect(
      `${target.baseUrl}${path}`,
      {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(target.authToken ? { Authorization: `Bearer ${target.authToken}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      { base: target.baseUrl },
    );
  } catch (err) {
    throw new ExcludeCliError(`${label} failed — ${err instanceof RedirectedError ? err.message : failure(null)}`);
  }
  if (!resp.ok) {
    let bodyError: string | undefined;
    try {
      const j = (await resp.json()) as { error?: unknown };
      bodyError = typeof j?.error === "string" ? j.error : undefined;
    } catch {
      bodyError = undefined;
    }
    throw new ExcludeCliError(`${label} failed — ${failure(resp.status, bodyError)}`);
  }
  return (await resp.json().catch(() => ({}))) as T;
}

/** The list as printed. */
export function formatExcluded(list: { paths: string[]; agents: string[]; dropped?: string[] }): string {
  if (list.paths.length === 0 && list.agents.length === 0) return "Nothing is excluded.";
  const lines: string[] = [];
  lines.push(`Excluded folders (${list.paths.length}):`);
  for (const p of list.paths) lines.push(`  ${p}`);
  lines.push(`Excluded agents (${list.agents.length}):`);
  for (const a of list.agents) lines.push(`  ${a}`);
  if (list.dropped && list.dropped.length > 0) {
    lines.push(`Entries in config.json that do not resolve and match nothing (${list.dropped.length}): ${list.dropped.join(", ")}`);
  }
  return lines.join("\n");
}

export interface ExcludeCliOptions {
  /** The config to resolve the server from; null/absent = read the real one. */
  config?: Record<string, unknown> | null;
  /** The directory a relative folder is anchored to (default: process.cwd()). */
  cwd?: string;
}

export async function runExcludeCommand(args: string[], opts: ExcludeCliOptions = {}): Promise<void> {
  const sub = args[0];
  if (sub === undefined || sub === "") throw new ExcludeCliError(EXCLUDE_USAGE);
  const target = resolveSpacesTarget(opts.config ?? loadConfig());

  if (sub === "list") {
    const list = await request<{ paths: string[]; agents: string[]; dropped?: string[] }>(target, "GET", "/excluded");
    if (!Array.isArray(list?.paths) || !Array.isArray(list?.agents)) {
      throw new ExcludeCliError("GET /excluded returned an unexpected body — server version mismatch?");
    }
    process.stdout.write(formatExcluded(list) + "\n");
    return;
  }
  if (sub === "add" || sub === "remove") {
    const entry = parseExcludeArgs(args.slice(1), opts.cwd ?? process.cwd());
    const answer = await request<{ idempotent?: boolean; path?: string; agent?: string }>(target, "PUT", `/excluded/${sub}`, entry);
    const what = "path" in entry ? `folder '${answer.path ?? entry.path}'` : `agent '${answer.agent ?? entry.agent}'`;
    if (sub === "add") {
      process.stdout.write(
        answer.idempotent
          ? `${what} is already excluded — nothing to do.\n`
          : `Excluded ${what} — nothing from it is captured from the next capture on (applies live). Already-stored memories are untouched.\n`,
      );
    } else {
      process.stdout.write(`Removed ${what} from the excluded list — it is captured again from the next capture on.\n`);
    }
    return;
  }
  throw new ExcludeCliError(EXCLUDE_USAGE);
}
