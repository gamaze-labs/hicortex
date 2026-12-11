/**
 * The main-worktree path (#843): a session run inside a LINKED git worktree
 * (an agent-run folder created outside the project, for instance) is the same
 * agent, the same workspace and therefore the same exclusion, space and
 * confidential decision as the project it was created from. The server cannot
 * see the client's filesystem, so the translation is the CLIENT's.
 *
 * The rule collapses linked worktrees ONLY. A session in a normal checkout, or
 * in a subfolder of one, keeps exactly the id and the path it has always had:
 * agents often live as subfolders of a parent that is itself a git repository,
 * and mapping those to the repository root would merge separate (partly
 * confidential) agents and break path patterns set on a subfolder.
 *   - `git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel`
 *   - the git dir equals the common dir (a normal checkout, a submodule): the
 *     path is UNCHANGED;
 *   - they differ (a linked worktree) and the common dir is `<main>/.git`: the
 *     path is translated to the SAME relative path inside the main worktree
 *     (worktree-root prefix -> main-root prefix, the subpath kept). The
 *     translated path is not checked for existence;
 *   - a bare repository, a plain or missing folder, git missing or untrusted,
 *     a timeout, a worktree of a bare repository, a path outside its own
 *     toplevel (a symlinked spelling): UNCHANGED.
 * git older than 2.31 has no `--path-format`: the plain form is used and its
 * relative answers are resolved against the folder. git runs with an argument
 * array, no shell, a 2 s timeout, once per distinct folder per run; nothing
 * here throws.
 *
 * Every matcher takes BOTH the original folder and the translated one
 * (`workspaceCandidates`): excluded, confidential or in a space if EITHER
 * matches. The translated path is what is sent as `workspace_path` (and names
 * the agent); the original rides as `workspace_origin`.
 *
 * The Pi extension and the opencode plugin are dependency-free single files
 * and carry a byte-identical copy of the resolver between the
 * `worktree-root-resolver` markers; a test keeps the three copies equal.
 */

import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// <worktree-root-resolver>
/** One git call: the stdout, or null when git failed in any way. */
type GitRunner = (cwd: string, args: string[]) => string | null;

const GIT_TIMEOUT_MS = 2_000;

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
  } catch {
    return null; // git missing, not a repository, untrusted, timed out
  }
}

function threeLines(out: string | null): [string, string, string] | null {
  if (out === null) return null;
  const lines = out.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length !== 3 || lines.some((l) => l === "")) return null;
  return [lines[0], lines[1], lines[2]];
}

/** The same relative path inside the main worktree, or null (unchanged). */
function mainPathOf(cwd: string, run: GitRunner): string | null {
  let found = threeLines(run(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]));
  if (found === null) {
    // git older than 2.31 (no --path-format): the plain form, relative to the folder.
    const plain = threeLines(run(cwd, ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"]));
    if (plain === null) return null;
    found = [plain[0], plain[1], plain[2]];
  }
  const gitDir = resolve(cwd, found[0]);
  const common = resolve(cwd, found[1]);
  const top = resolve(cwd, found[2]);
  if (gitDir === common) return null; // a normal checkout (or a submodule): unchanged
  if (basename(common) !== ".git") return null; // no main worktree to translate into
  const rel = relative(top, cwd);
  if (rel.startsWith("..") || isAbsolute(rel)) return null; // a spelling git does not share: unchanged
  const mainRoot = dirname(common);
  return rel === "" ? mainRoot : join(mainRoot, rel);
}

/** A resolver with its own per-run cache over the given git runner. */
function createMainWorkspaceResolver(run: GitRunner = runGit): (cwd: string) => string {
  const cache = new Map<string, string>();
  return (cwd: string): string => {
    if (typeof cwd !== "string" || cwd === "" || !isAbsolute(cwd)) return typeof cwd === "string" ? cwd : "";
    const hit = cache.get(cwd);
    if (hit !== undefined) return hit;
    let main: string | null = null;
    try {
      main = mainPathOf(cwd, run);
    } catch {
      main = null;
    }
    const answer = main !== null && isAbsolute(main) ? main : cwd;
    cache.set(cwd, answer);
    return answer;
  };
}
// </worktree-root-resolver>

export { createMainWorkspaceResolver };
export type { GitRunner };

let shared = createMainWorkspaceResolver();

/** The path to send and to name the agent by: the translated main-worktree path of a linked worktree, else the folder itself. */
export function resolveMainWorkspace(cwd: string): string {
  return shared(cwd);
}

/** Every path a folder rule must be asked about: the original folder, then (for a linked worktree) its translated path. Empty input gives none. */
export function workspaceCandidates(cwd: string | null | undefined): string[] {
  if (typeof cwd !== "string" || cwd === "") return [];
  const main = shared(cwd);
  return main === cwd ? [cwd] : [cwd, main];
}

/** Forget every cached answer (a test seam; a run is one process). */
export function clearWorkspaceRootCache(): void {
  shared = createMainWorkspaceResolver();
}
