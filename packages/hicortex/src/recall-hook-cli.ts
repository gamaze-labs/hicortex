/**
 * `hicortex recall-hook` — CC-side client for pushed recall (#192).
 *
 * Installed by init under TWO Claude Code hook events (one command, the CLI
 * dispatches on the payload):
 *   - UserPromptSubmit: POST the prompt to the server's /recall-index; print
 *     the returned index block to stdout (CC injects hook stdout as context).
 *     #600: the body carries `agent` = the sanitized basename of the session
 *     cwd (the workspace folder name IS the agent name) so the server's
 *     confidential-circle gate can recognize the session.
 *   - SessionStart (startup/resume/clear/compact): POST a reset so the
 *     server's per-session shown-set matches the fresh context window.
 *
 * Fail-soft like learnings-identity: ANY failure (no config, timeout, non-2xx,
 * parse error) prints nothing and exits 0 — a broken hook must never block or
 * slow a CC session beyond the fetch timeout (1000 ms, a shipped constant).
 */

import { resolveConfig, workspaceAgentId } from "./learnings-identity.js";
import { sessionGate, type SessionGateDeps } from "./exclusion-session-gate.js";
import { isPureWrapperPrompt } from "./wrapper-prompt.js";
import { fetchNoRedirect } from "./request.js";
import { basename } from "node:path";

const FETCH_TIMEOUT_MS = 1000;

/** Read all of stdin (CC pipes the hook payload JSON). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

interface HookPayload {
  session_id?: string;
  hook_event_name?: string;
  prompt?: string;
  source?: string;
}

/**
 * Build the /recall-index request body from a CC hook payload, or null when
 * there is nothing to send (no session id, or an unhandled event). Exported
 * for tests.
 */
export function buildHookRequest(
  payload: HookPayload,
  cwd: string = process.cwd()
): Record<string, unknown> | null {
  const sessionId =
    typeof payload.session_id === "string" && payload.session_id
      ? payload.session_id
      : null;
  if (!sessionId) return null;

  if (payload.hook_event_name === "SessionStart") {
    return { session_id: sessionId, reset: true };
  }

  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  if (!prompt) return null;
  // #489: a pure plumbing payload (task-notification without a report result,
  // command envelope, caveat, stdout echo, bare system-reminder) produces NO
  // request at all — no HTTP call, so the 1000 ms hook budget is spent on
  // real prompts only. A wrapper CARRYING prose (agent-message hand-back,
  // report <result>, user text around the wrapper) recalls on the full text
  // (decision 4) — the shared classifier, same function the server
  // guards with (wrapper-prompt.ts).
  if (isPureWrapperPrompt(prompt)) return null;
  // #203 scope: derive project from the session cwd so retrieval can apply a
  // soft project-affinity boost. basename(cwd) matches capture's
  // decodeProjectDirName for non-hyphenated dirs (the common case); a hyphen
  // edge case is a pre-existing capture bug, filed separately.
  // #600: the same basename IS the agent id — sent SANITIZED so the server's
  // confidential-circle gate can recognize the session (a rostered workspace
  // reads as a member). A basename that sanitizes to null omits the field
  // entirely (non-member, fail-closed — never an id the server would 400 on).
  // The SessionStart reset above deliberately carries NO agent: a reset
  // returns no rows, so there is nothing to gate.
  const body: Record<string, unknown> = { session_id: sessionId, prompt, project: basename(cwd) };
  const agent = workspaceAgentId(cwd);
  if (agent) body.agent = agent;
  return body;
}

/**
 * POST /recall-index and answer the block to inject (null when nothing).
 * #752: exported as the hook's one request path so the redirect refusal is
 * tested against the real code (the CLI wrapper only reads stdin and prints).
 */
export async function postRecallIndex(
  cfg: NonNullable<ReturnType<typeof resolveConfig>>,
  body: ReturnType<typeof buildHookRequest>,
): Promise<string | null> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.authToken) headers["Authorization"] = `Bearer ${cfg.authToken}`;

  const resp = await fetchNoRedirect(`${cfg.serverUrl}/recall-index`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }, { base: cfg.serverUrl });
  if (!resp.ok) return null;

  const data = (await resp.json()) as { block?: string | null };
  if (typeof data.block === "string" && data.block.trim() !== "") {
    return data.block;
  }
  return null;
}

/**
 * One hook run's output: the block to print, or null (nothing to print). #833:
 * the excluded-list gate comes BEFORE any request — for an excluded session
 * (or one the hook cannot judge) neither the prompt, the cwd nor the session
 * id is sent, and nothing is printed. Both events are gated (UserPromptSubmit
 * and the SessionStart reset). Exported so the whole path is testable without
 * stdin.
 */
export async function recallHookOutput(
  cfg: NonNullable<ReturnType<typeof resolveConfig>>,
  payload: HookPayload,
  cwd: string = process.cwd(),
  deps: SessionGateDeps = {},
): Promise<string | null> {
  const body = buildHookRequest(payload, cwd);
  if (!body) return null;
  if ((await sessionGate(cfg, cwd, deps)) !== "proceed") return null;
  return postRecallIndex(cfg, body);
}

export async function runRecallHook(): Promise<void> {
  const cfg = resolveConfig();
  if (!cfg) return;

  let payload: HookPayload;
  try {
    payload = JSON.parse(await readStdin()) as HookPayload;
  } catch {
    return;
  }

  const block = await recallHookOutput(cfg, payload);
  if (block !== null) {
    process.stdout.write(block + "\n");
  }
}
