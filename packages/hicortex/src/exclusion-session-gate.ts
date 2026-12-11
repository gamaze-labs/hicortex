/**
 * The Claude Code hooks' exclusion gate (#833, PR C of #669): before a session's
 * prompt, cwd or session id is sent anywhere — and before anything is injected —
 * the hook asks whether this session's folder or agent is on the server's
 * excluded list. For an excluded session the hook sends NO request at all and
 * prints nothing: the recall text and the lessons/identity block never reach it,
 * and nothing about it reaches the server.
 *
 * The list is the server's (`GET /excluded`, the #834 fetch) matched LOCALLY with
 * the one shared matcher (exclusions.ts), and cached in the home folder so a hook
 * run (one per prompt) normally costs a file read, not a request:
 *   - a cached list younger than LIST_FRESH_MS is used as is;
 *   - otherwise the list is fetched (the hook's own short timeout); a good answer
 *     replaces the cache;
 *   - HTTP 404 = a server that predates the list → proceed (the one fail-open
 *     path, as in capture), cached briefly so it is not asked again every prompt;
 *   - any other failure → the last good list is used while it is younger than
 *     LIST_USABLE_MS (a blip must not silence recall), else the hook is SILENT
 *     for this run (fail closed: it cannot tell, so it injects and sends nothing).
 * Fail-soft like the hooks themselves: a cache that cannot be read or written is
 * simply no cache.
 */

import { workspaceCandidates } from "./workspace-root.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { exclusionMatcher, fetchExcludedList, type ExcludedList } from "./exclusions.js";

export const LIST_CACHE_FILE = "excluded-cache.json";
/** A cached answer this young is used without asking the server. */
export const LIST_FRESH_MS = 60_000;
/** On a failed fetch the last good list is still used up to this age. */
export const LIST_USABLE_MS = 10 * 60_000;

export type SessionVerdict = "proceed" | "silent";

interface CacheFile {
  fetched_at: number;
  /** The list, or null when the server answered 404 (it has none). */
  list: ExcludedList | null;
}

function readCache(home: string): CacheFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(home, LIST_CACHE_FILE), "utf-8")) as Partial<CacheFile> | null;
    if (!raw || typeof raw.fetched_at !== "number") return null;
    const list = raw.list;
    if (list === null) return { fetched_at: raw.fetched_at, list: null };
    const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
    if (list && strings(list.paths) && strings(list.agents)) return { fetched_at: raw.fetched_at, list };
    return null;
  } catch {
    return null;
  }
}

function writeCache(home: string, cache: CacheFile): void {
  try {
    mkdirSync(home, { recursive: true });
    const file = join(home, LIST_CACHE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    /* no cache is not an error */
  }
}

export interface SessionGateDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The fetch's timeout (the hooks pass their own short bound). */
  timeoutMs?: number;
  /** Called with the status when the list fetch was a refused redirect (so a hook can say why it loaded nothing). */
  onRedirect?: (status: number) => void;
}

/**
 * Is this session's injection allowed? `proceed` only when the list says the
 * session's folder and agent are NOT excluded (or the server has no list);
 * `silent` for an excluded session AND for one the hook cannot judge.
 */
export async function sessionGate(
  cfg: { serverUrl: string; authToken?: string; home: string },
  cwd: string,
  deps: SessionGateDeps = {},
): Promise<SessionVerdict> {
  const now = (deps.now ?? Date.now)();
  const cached = readCache(cfg.home);

  let list: ExcludedList | null | undefined; // undefined = cannot tell
  if (cached && now - cached.fetched_at >= 0 && now - cached.fetched_at < LIST_FRESH_MS) {
    list = cached.list;
  } else {
    const got = await fetchExcludedList(cfg.serverUrl, cfg.authToken, deps.fetchImpl ?? fetch, deps.timeoutMs ?? 1000);
    if (got.kind === "list") {
      writeCache(cfg.home, { fetched_at: now, list: got.list });
      list = got.list;
    } else if (got.kind === "unsupported") {
      writeCache(cfg.home, { fetched_at: now, list: null });
      list = null;
    } else if (got.kind === "failed" && got.redirectStatus !== undefined && deps.onRedirect) {
      deps.onRedirect(got.redirectStatus);
      list = cached && cached.list && now - cached.fetched_at >= 0 && now - cached.fetched_at < LIST_USABLE_MS ? cached.list : undefined;
    } else if (cached && cached.list && now - cached.fetched_at >= 0 && now - cached.fetched_at < LIST_USABLE_MS) {
      list = cached.list; // a blip: the last good list, while it is recent
    } else {
      list = undefined;
    }
  }

  if (list === undefined) return "silent"; // cannot tell → inject and send nothing
  if (list === null) return "proceed"; // a server without a list has nothing to exclude
  // #843: the original folder AND, for a linked worktree, its translated main-worktree
  // path are each judged; excluded when either matches.
  const matches = exclusionMatcher(list);
  const excluded = workspaceCandidates(cwd).some((path) => matches({ workspacePath: path, sourceAgent: `claude-code/${basename(path)}` }));
  return excluded ? "silent" : "proceed";
}
