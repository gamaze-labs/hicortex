/**
 * Incremental, cursor-aware capture loop (#189).
 *
 * Extracted from the two near-identical loops that lived in nightly.ts (server
 * and client mode). Both now share this logic: pack each session's delta into
 * ordered segments below the server's distill cap, POST them in order with a
 * deterministic `segment_id`, and advance the per-session cursor ONLY after
 * server-confirmed success — so a multi-day session grows across nights with no
 * loss and no silent truncation.
 *
 * The POST transport is injected (`post`) so the mode-specific bits (localhost
 * vs remote URL, Authorization header, timeout) stay in nightly.ts and the
 * multi-night simulation can run as a pure unit test with no HTTP listener.
 */

import { workspaceCandidates, resolveMainWorkspace } from "./workspace-root.js";
import {
  openSync,
  writeSync,
  closeSync,
  readSync,
  readFileSync,
  unlinkSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { acquireStateLock, StateLockError } from "./state-lock.js";
import { CONFIDENTIAL_MARKER_FILENAME } from "./confidential-marker.js";
import type { ExclusionSubject } from "./exclusions.js";
import { extractConversationText } from "./distiller.js";
import type { TranscriptBatch } from "./transcript-reader.js";
import { AGENT_LIMIT_REMEDY } from "./capture-admission.js";
import type { CursorStore } from "./capture-cursors.js";
import type { RunDeadline } from "./run-deadline.js";

/**
 * Max denoised chars per segment. Kept below the server's 80K distill cap
 * (distiller.ts MAX_TRANSCRIPT_CHARS) with ~20K headroom so NO capture path can
 * hit the silent truncation. LOAD-BEARING for #189 recovery: a re-ingested
 * week-long session is re-sliced into ≤60K segments here instead of being
 * truncated at 80K server-side. (Judgment constant — tunable later.)
 */
export const SEGMENT_MAX_CHARS = 60_000;

/**
 * Minimum denoised chars for a FRESH whole session (startCursor 0) to be worth
 * capturing — mirrors the long-standing pre-#189 200-char degenerate-session
 * gate. It is applied ONLY to a whole-session capture that denoises to a single
 * sub-200 segment. A delta beyond cursor 0 is always sent, however small: a
 * session's concluding tail must never be held back, because once the session
 * stops growing its mtime never re-crosses the watermark and the tail would be
 * lost forever (#189 review, fix 5).
 */
export const MIN_SEGMENT_CHARS = 200;

/** Chars added by the "\n\n" joiner extractConversationText places between entries. */
const JOINER_CHARS = 2;

/** One packed, ready-to-POST segment of a session's delta. */
export interface Segment {
  /** Denoised text body of the POST. */
  text: string;
  /** Cursor value the segment starts at. */
  segStart: number;
  /** Cursor value the segment ends at. */
  segEnd: number;
  /**
   * Disambiguator for hard-split pieces of a single oversized entry (A2). Empty
   * for normal segments; ".p0", ".p1", … when one entry is split mid-text.
   * Keeps the server's `<sid>#<segment_id>#<i>` keys distinct so no piece's
   * memories collide on the UNIQUE index.
   */
  idSuffix: string;
  /**
   * #619: the running per-entry workspace this segment's entries ran in (the
   * packer splits at every workspace CHANGE). Null when the caller passed no
   * `entryWorkspaces` (the whole-batch fallback applies) or the group's
   * entries carried none — the POST layer resolves `seg.workspacePath ??
   * batch.workspacePath ?? null`.
   */
  workspacePath: string | null;
}

/** The wire body for POST /distill. */
export interface DistillBody {
  text: string;
  source_agent: string;
  /** Stable client UUID (config.json `agentId`). Attribution only. */
  source_agent_id?: string | null;
  /** Client-declared topic/domain of the capturing agent. Provenance only. */
  source_domain?: string | null;
  /** Machine this capture ran on (#421 machine × harness): config
   *  `machineName` ?? os.hostname(), stamped by the nightly. */
  source_machine?: string | null;
  project: string;
  session_id: string;
  segment_id: string;
  session_date: string;
  /**
   * #609: the session's workspace path (batch.workspacePath) — the directory
   * the capturing agent worked in. Always sent when known (the server cannot
   * match confidentialPaths or backfill by path without it); null/omitted
   * when the harness has no workspace (Hermes) or the reader predates #609.
   * Old servers ignore unknown body fields by construction.
   */
  workspace_path?: string | null;
  /** #843: the session's original folder when `workspace_path` is its linked worktree's translated main-worktree path. */
  workspace_origin?: string;
  /**
   * #614: the marker file's relayed CONTENT — readConfidentialMarker's walk
   * result (the trimmed first line of `.hicortex-confidential` at the
   * workspace or an ancestor). "" when the marker exists but is empty (the
   * pre-#614 shape — the server warns on it, never validates it); null when
   * no marker was found. Content = the server's confidentialMarkerKey today,
   * a space-id + key pair later (#613) — the wire field never changes shape.
   * Sent on every segment of the batch; the SERVER validates it against its
   * own key at intake (a client-side match alone is never trusted).
   */
  client_marker?: string | null;
  /**
   * LEGACY (pre-#614): the marker-walk boolean. Capture STOPPED sending it
   * in #614 — the boolean was the client-writable classification channel the
   * server-side key validation closes; a #614 server accepts-and-ignores it
   * (not even destructured, the #332 client `privacy` precedent). Kept on
   * the interface for the version-skew window exactly like `privacy` below:
   * a #609-era client's `true` against a #614 server reads standard, and a
   * #614 client against a #609-era server reads standard too — fail-closed
   * in both directions (intended; both ends must upgrade for marker-derived
   * confidentiality).
   */
  client_confidential?: boolean;
  /** 0.16.x: optional/vestigial. The distiller no longer sets it; a legacy
   *  client may. Honored if present, else the memory stores NULL. */
  privacy?: string;
}

/**
 * #614 read cap for the relayed marker content, in BYTES. A marker is ONE
 * short line (the key); anything larger is junk someone planted in the file,
 * not a marker — the walk relays at most this many bytes so a multi-KB blob
 * can never ride the capture body. (Judgment constant — a key comfortably
 * fits; matches the common single-read page intuition.)
 */
export const MARKER_READ_CAP_BYTES = 4096;

/**
 * #614 marker walk: does `.hicortex-confidential` (the constant lives in
 * confidential-marker.ts — the command writes it, this walk reads it) exist
 * at `workspacePath` or any ancestor directory up to `/`, and WHAT does it
 * carry? Returns the marker file's trimmed FIRST line — the content the
 * server validates against its `confidentialMarkerKey` (was a boolean walk
 * in #609; #614 made the marker carry a key, so the client relays content
 * and the SERVER decides). "" = a marker exists but is empty (the pre-#614
 * shape — present, never valid); null = no marker found.
 *
 * Same walk semantics as the #609 boolean: a marked parent covers child
 * workspaces, the marker rides folder renames/moves, one bounded read per
 * ancestor, FIRST hit wins, a PLAIN STRING walk with NO symlink resolution
 * (a symlinked workspace must not silently change which directory chain is
 * inspected), null/empty path → null (Hermes, unknown workspace — a signal
 * is never invented), any stat error reads as absent and the walk continues.
 * A stat-successful but UNREADABLE marker relays "" — the marker is present,
 * its content cannot be validated, so the server refuses it (fail-closed:
 * never confidential off a file we could not read).
 */
/**
 * #843: the marker over SEVERAL paths — the original folder and a linked
 * worktree's translated main-worktree path. A marker found on either chain
 * counts: the first non-empty content wins; an empty or unreadable one ("")
 * is kept only when no other path gave a usable content (fail closed: it is
 * refused server-side, never read as "no marker"); null when none exists.
 */
export function readConfidentialMarkerAcross(paths: ReadonlyArray<string | null | undefined>): string | null {
  let sawEmpty = false;
  for (const p of paths) {
    const found = readConfidentialMarker(p);
    if (found === null) continue;
    if (found !== "") return found;
    sawEmpty = true;
  }
  return sawEmpty ? "" : null;
}

/** #843: excluded when ANY of a folder's candidate paths (original, translated) matches the list. */
export function excludedAnyPath(
  isExcluded: (s: { workspacePath: string | null; sourceAgent: string }) => boolean,
  workspace: string | null | undefined,
  sourceAgent: string,
): boolean {
  const paths = workspaceCandidates(workspace);
  return (paths.length > 0 ? paths : [null]).some((workspacePath) => isExcluded({ workspacePath, sourceAgent }));
}

export function readConfidentialMarker(
  workspacePath: string | null | undefined,
): string | null {
  if (!workspacePath) return null;
  let dir = workspacePath;
  for (;;) {
    const markerPath = join(dir, CONFIDENTIAL_MARKER_FILENAME);
    try {
      if (statSync(markerPath).isFile()) {
        try {
          // Bounded read: open + readSync at the cap, never readFileSync (a
          // planted "marker" of arbitrary size must not be buffered whole).
          const fd = openSync(markerPath, "r");
          try {
            const buf = Buffer.alloc(MARKER_READ_CAP_BYTES);
            const n = readSync(fd, buf, 0, MARKER_READ_CAP_BYTES, 0);
            // First line only, trimmed: "key\n…" → "key" (CRLF folds through
            // the trim); an empty file → "".
            return buf.subarray(0, n).toString("utf-8").split("\n")[0].trim();
          } finally {
            closeSync(fd);
          }
        } catch {
          // Present but unreadable — see the doc comment: "" (refused), not
          // absent (the marker IS there; pretending otherwise would let a
          // chmod decide confidentiality).
          return "";
        }
      }
    } catch {
      /* absent — walk on */
    }
    const parent = dirname(dir);
    if (parent === dir) return null; // reached "/"
    dir = parent;
  }
}

/** Normalized POST result the caller's transport returns. */
export interface PostResult {
  status: number;
  distilled?: number;
  dropped?: string[];
  skipped?: boolean;
  error?: string;
  /**
   * Parsed `Retry-After` of a 429 response, in ms (#327). Absent when the
   * response carried no parseable header. Honored (capped) by the in-run
   * rate-limit retry; a token-budget 429 ignores it (terminal, not transient).
   */
  retryAfterMs?: number;
  /**
   * The segment's metered LLM usage from the 201 body (#287). Absent on a
   * pre-#287 daemon (or any non-201) — callers must treat absent as zero.
   */
  usage?: { prompt: number; completion: number; total: number };
  /**
   * #529: the 201 confirmed durable QUEUEING, not distillation — a queue-mode
   * server stores the segment and the nightly's drain distills it in the
   * scheduled run. Contract-wise identical to any other 201 (the cursor
   * advances); the capture loop only swaps its log line on it.
   */
  queued?: boolean;
  /**
   * #688 step 4 (PR O): the 200 refused the segment at the edition's agent
   * limit — NOT "already ingested". The cursor advances exactly as for any
   * other 200 (the ruled accepted loss); the run prints one line per agent
   * and its summary says how many were not captured. Absent on every answer
   * of an older server (and on every non-refusal), so old clients keep their
   * "already ingested" line — accepted and named in the pull request.
   */
  limit?: boolean;
}

export type PostFn = (body: DistillBody) => Promise<PostResult>;

export interface CaptureOptions {
  post: PostFn;
  /**
   * #688 step 4 (PR O): the run's agent label for the limit-refusal lines
   * (the nightly passes its capture agent). Defaults to a plain "this
   * agent" — the lines stay honest whatever the caller knows.
   */
  sourceAgentLabel?: string | null;
  cursorStore: CursorStore;
  dryRun?: boolean;
  /** Segment size cap; defaults to SEGMENT_MAX_CHARS. Lowered in tests. */
  segmentMaxChars?: number;
  /**
   * Per-client attribution UUID (config.json `agentId`). Sent on every
   * segment as `source_agent_id`. Null when the client has no `agentId`
   * (e.g. a pre-0.16.x config that has not re-run init).
   */
  sourceAgentId?: string | null;
  /**
   * Per-client declared topic/domain (config.json `sourceDomain`). Sent as
   * `source_domain` provenance. Null when undeclared.
   */
  sourceDomain?: string | null;
  /**
   * Machine stamp on every segment (#421 machine × harness): config
   * `machineName` when set, else os.hostname() — resolved by the nightly
   * caller. Null disables stamping.
   */
  sourceMachine?: string | null;
  /**
   * The run-wide pipeline deadline (#405), checked BETWEEN segment POSTs —
   * a boundary the per-session cursor discipline already guarantees is safe
   * (the cursor only advances past server-confirmed segments, so a deadline
   * stop holds every unconfirmed segment for the next run; dup-over-loss).
   * Full and consolidate-only nightlies pass it; capture-only/watchdog runs
   * keep their 30-min unit backstop instead.
   */
  deadline?: RunDeadline;
  /**
   * #669: the excluded list as a predicate. A session whose workspace (every
   * entry's, falling back to the batch's) or agent matches is NOT packed, NOT
   * denoised, NOT sent — and its cursor advances to the end of the delta (no
   * dup-over-loss here: an excluded session must never be re-read). A session
   * that moves into an excluded folder mid-way is cut per segment. Absent =
   * nothing excluded (the pre-#669 behaviour, byte for byte).
   */
  isExcluded?: (subject: ExclusionSubject) => boolean;
}

export interface CaptureResult {
  memoriesIngested: number;
  sessionsSent: number;
  hadTransientFailure: boolean;
  /** #688 step 4 (PR O): per agent, the segments refused at the agent limit
   *  this run — the accepted loss, already cursor-advanced past. */
  limitSkippedByAgent?: Record<string, number>;
  /**
   * Set when the loop stopped early on a terminal server response: "limit"
   * (token-budget 429, mcp-server.ts's `"token budget exceeded"` gate) or
   * "auth" (401); "deadline" (#405) when the run-wide pipeline deadline fired
   * between segments (transient — the watermark holds, everything unconfirmed
   * retries next run). A rate-limit 429 never sets this — it is transient
   * (#327). The caller decides watermark handling.
   */
  stopped?: "limit" | "auth" | "deadline";
  /**
   * Run-global rate-429 latch (#327 CR): true when at least one session
   * SURRENDERED to a rate-limit 429 (the transient kind — postWithRateRetry
   * exhausted its in-run retries) and the remaining sessions were skipped
   * without POSTing. Mirrors `stopped`'s role but is transient, not terminal:
   * hadTransientFailure is also set, so the watermark holds and every skipped
   * session retries next run with its cursor untouched.
   */
  rateLimited: boolean;
  /**
   * #669: how many sessions were skipped whole, and how many further
   * segments of otherwise-sent sessions, because their folder or agent is on
   * the excluded list — counts only, never a name.
   */
  excludedSessions: number;
  excludedSegments: number;
  /**
   * Sum of the successful segments' reported LLM usage (#287) — the run's
   * distill spend, for the dashboard snapshot's token totals. Zero-filled when
   * the daemon predates the usage field (an old server) or nothing distilled,
   * so callers gate on `total > 0`, not on presence.
   */
  distillUsage: { prompt: number; completion: number; total: number };
}

/**
 * Split an already-denoised string into ≤maxChars pieces (A2 hard-split).
 * Prefers paragraph, then line, then hard boundaries — mirrors the distiller's
 * own splitIntoChunks, but WITHOUT its <200-char drop (every piece must survive,
 * dup-over-loss).
 */
export function hardSplitText(text: string, maxChars = SEGMENT_MAX_CHARS): string[] {
  if (text.length <= maxChars) return [text];
  const pieces: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);
    if (splitAt < maxChars * 0.5) splitAt = remaining.lastIndexOf("\n", maxChars);
    if (splitAt < maxChars * 0.3) splitAt = maxChars;
    pieces.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining.length > 0) pieces.push(remaining);
  return pieces;
}

/**
 * Pack a session's delta entries into ordered ≤maxChars segments.
 *
 * Sizing uses per-entry denoise lengths plus the "\n\n" joiners (A8) so the
 * estimate matches what the server receives; the actual body is a re-denoise of
 * the grouped entries (extractConversationText) so cleaning/redaction stay
 * coherent. A single entry larger than maxChars is emitted as its own run of
 * hard-split pieces (A2).
 *
 * #619: with `entryWorkspaces` (CC's per-entry `cwd`, aligned with `entries`)
 * the packer ALSO breaks the group at every workspace change, and each flushed
 * segment (and each hard-split piece of an oversized entry) carries the
 * running workspace as `workspacePath`. The splits only ADD boundaries —
 * segStart/segEnd stay exact entry-cursor boundaries and the segments remain a
 * contiguous partition of the delta, so the cursor discipline is unchanged.
 * Without `entryWorkspaces` every segment gets `workspacePath: null` and the
 * caller falls back to the batch-level workspace — byte-identical to the
 * pre-#619 behavior for Hermes/Pi/OC/opencode.
 */
export function packSegments(
  entries: unknown[],
  startCursor: number,
  entryCursors: number[],
  maxChars = SEGMENT_MAX_CHARS,
  entryWorkspaces?: Array<string | null>,
): Segment[] {
  const segments: Segment[] = [];
  // Boundary cursor before entry i (startCursor for i=0, else entryCursors[i-1]).
  const boundaryBefore = (i: number) => (i === 0 ? startCursor : entryCursors[i - 1]);

  let groupStartIdx = -1;
  let groupSize = 0;
  // #619: the running workspace of the OPEN group. Starts null; a non-empty
  // per-entry value that DIFFERS flushes the open group first (the group
  // belongs to the old workspace) and then becomes the running value. null
  // entries (no cwd of their own) never split — they inherit the run.
  let groupWorkspace: string | null = null;

  const flushGroup = (endIdxExclusive: number) => {
    if (groupStartIdx < 0) return;
    const groupEntries = entries.slice(groupStartIdx, endIdxExclusive);
    segments.push({
      text: extractConversationText(groupEntries),
      segStart: boundaryBefore(groupStartIdx),
      segEnd: entryCursors[endIdxExclusive - 1],
      idSuffix: "",
      workspacePath: groupWorkspace,
    });
    groupStartIdx = -1;
    groupSize = 0;
  };

  for (let i = 0; i < entries.length; i++) {
    // #619: a mid-session workspace change is a HARD boundary — the open
    // group must not absorb entries from the new workspace (a confidential
    // workspace's entries would silently take the previous birthplace).
    if (entryWorkspaces) {
      const ws = entryWorkspaces[i];
      if (typeof ws === "string" && ws && ws !== groupWorkspace) {
        flushGroup(i);
        groupWorkspace = ws;
      }
    }

    const entryText = extractConversationText([entries[i]]);
    const entryLen = entryText.length;

    if (entryLen > maxChars) {
      // Oversized single entry — flush the pending group, then hard-split it
      // into its own segments so no piece can reach the server's 80K cap.
      // Defensive: extractTextFromContent currently caps a single message at
      // ~20K denoised chars, so this branch does not fire at the 60K default —
      // it guarantees the ≤maxChars invariant regardless of the denoiser (A2).
      flushGroup(i);
      const pieces = hardSplitText(entryText, maxChars);
      pieces.forEach((piece, p) => {
        segments.push({
          text: piece,
          segStart: boundaryBefore(i),
          segEnd: entryCursors[i],
          idSuffix: `.p${p}`,
          workspacePath: groupWorkspace,
        });
      });
      continue;
    }

    // Would adding this entry (plus its joiner) overflow the current group?
    const addition = (groupSize > 0 ? JOINER_CHARS : 0) + entryLen;
    if (groupSize > 0 && groupSize + addition > maxChars) {
      flushGroup(i);
    }
    if (groupStartIdx < 0) groupStartIdx = i;
    groupSize += addition;
  }
  flushGroup(entries.length);

  return segments;
}

// ---------------------------------------------------------------------------
// 429 taxonomy (#327) — two producers share one status code
// ---------------------------------------------------------------------------
//   - The tenant server's token-budget gate (mcp-server.ts:1205) answers
//     429 `{"error":"token budget exceeded"}` — TERMINAL for the billing
//     period; retrying cannot help, so capture stops with stopped:"limit".
//   - A rate limit (e.g. a hosted router's per-token limiter answering
//     429 `{"error":"rate limit exceeded"}` + Retry-After) is TRANSIENT —
//     the window passes in seconds/minutes. Treating it as the terminal
//     limit-stop left nightlies failing forever with the wrong diagnosis.
// The body's error string is the discriminator: only the budget gate says
// "token budget".

/** True when a 429 result is the tenant token-budget gate (terminal). */
export function isTokenBudget429(result: PostResult): boolean {
  return typeof result.error === "string" && /token budget/i.test(result.error);
}

/** In-run retries for a rate-limit 429 before giving up as transient. */
export const RATE_LIMIT_RETRIES = 3;

/**
 * Backoff schedule (ms) between rate-429 retries: 5s, 15s, 30s — short enough
 * to ride out a per-token limiter window inside one nightly, long enough to
 * let a busy shared backend drain. Overridable via
 * HICORTEX_RATE_LIMIT_BACKOFF_MS (comma-separated ms list — tests only).
 */
const RATE_LIMIT_BACKOFF_MS = [5_000, 15_000, 30_000];

/**
 * Cap on an honored Retry-After. The header is advisory and can name a window
 * far beyond one nightly (an hourly limiter saying 3600); waiting it out
 * in-run would stall the run for hours with the capture lock held. Past the
 * cap we give up as transient — the cursor holds and the next run retries.
 */
const RATE_LIMIT_RETRY_AFTER_CAP_MS = 5 * 60 * 1000;

function rateLimitBackoffSchedule(): number[] {
  const env = process.env.HICORTEX_RATE_LIMIT_BACKOFF_MS;
  if (env && env.trim()) {
    const parsed = env.split(",").map((s) => Number(s.trim()));
    if (parsed.length > 0 && parsed.every((n) => Number.isFinite(n) && n >= 0)) {
      return parsed;
    }
  }
  return RATE_LIMIT_BACKOFF_MS;
}

/**
 * POST one segment, retrying in-run while the answer is a TRANSIENT
 * (non-budget) 429. Returns the final result — a budget-429 passes through
 * untouched (the caller's terminal branch) and a rate-429 that survived every
 * retry is returned as-is for the caller's transient branch. Network errors
 * propagate to the caller's existing catch (message preserved).
 */
async function postWithRateRetry(post: PostFn, body: DistillBody): Promise<PostResult> {
  const schedule = rateLimitBackoffSchedule();
  for (let attempt = 0; ; attempt++) {
    const result = await post(body);
    if (result.status !== 429 || isTokenBudget429(result)) return result;
    if (attempt >= RATE_LIMIT_RETRIES || attempt >= schedule.length) return result;
    const waitMs =
      result.retryAfterMs != null && result.retryAfterMs > 0
        ? Math.min(result.retryAfterMs, RATE_LIMIT_RETRY_AFTER_CAP_MS)
        : schedule[attempt];
    console.log(
      `[hicortex]     Rate limited (${result.error ?? "429"}) — retrying segment in ` +
        `${Math.round(waitMs / 1000)}s (retry ${attempt + 1}/${RATE_LIMIT_RETRIES})`,
    );
    await sleep(waitMs);
  }
}

/**
 * Capture a list of session delta batches: pack, POST in order, advance
 * per-session cursors on success. Segments of one session POST in order; the
 * first hard failure stops THAT session (cursor holds at the last confirmed
 * boundary) while other sessions continue. A budget-429/401 stops the whole
 * loop; a rate-429 is retried in-run before giving up as transient — and a
 * SURRENDERED rate-429 latches the whole run: remaining sessions skip
 * without POSTing (their cursors hold; next run retries) instead of each
 * re-paying the Retry-After ladder (#327).
 */
export async function captureBatches(
  batches: TranscriptBatch[],
  opts: CaptureOptions,
): Promise<CaptureResult> {
  const { post, cursorStore, dryRun = false, segmentMaxChars = SEGMENT_MAX_CHARS, sourceAgentId, sourceDomain, sourceMachine, deadline, isExcluded } = opts;
  let memoriesIngested = 0;
  let sessionsSent = 0;
  let hadTransientFailure = false;
  let stopped: "limit" | "auth" | "deadline" | undefined;
  // Run-global rate-429 latch (#327 CR): once one session has paid the full
  // Retry-After ladder and surrendered, the limiter window is exhausted for
  // THIS run — letting each remaining session re-pay the ladder (worst case
  // ~15 min each at the 5-min cap, with the capture lock held) can stretch a
  // 20-session run to hours for zero accepted segments.
  let rateLimited = false;
  // #669: excluded sessions (skipped whole) and segments (cut from a session that
  // entered an excluded folder mid-way) — counted, never named.
  let excludedSessions = 0;
  let excludedSegments = 0;
  // #287: distill tokens reported by successful 201s only — skips (200) and
  // failures metered nothing client-side.
  const distillUsage = { prompt: 0, completion: 0, total: 0 };
  // #688 step 4 (PR O): segments refused at the agent limit this run, per
  // agent — the summary line's count, once per agent.
  const limitSkipped = new Map<string, number>();
  const warnedLimitAgents = new Set<string>();
  const agentLabel =
    typeof opts.sourceAgentLabel === "string" && opts.sourceAgentLabel !== ""
      ? opts.sourceAgentLabel
      : "this agent";

  for (const [batchIdx, batch] of batches.entries()) {
    const short = batch.sessionId.slice(0, 8);

    // #669: the excluded list, applied BEFORE anything is packed, denoised or
    // sent. The whole delta is excluded when its agent is listed, or when
    // EVERY entry's workspace (the per-entry cwd, else the batch's) matches —
    // a mixed session falls through and is cut per segment below. Excluded
    // sessions advance their cursor to the end of the delta without sending
    // anything (they must never be re-read); the log carries no name.
    if (isExcluded) {
      const agent = batch.sourceAgent ?? `claude-code/${batch.projectName}`;
      const workspaces = batch.entryWorkspaces
        ? [...new Set(batch.entryWorkspaces.map((w) => w ?? batch.workspacePath ?? null))]
        : [batch.workspacePath ?? null];
      if (workspaces.length > 0 && workspaces.every((workspacePath) => excludedAnyPath(isExcluded, workspacePath, agent))) {
        excludedSessions++;
        const end = batch.entryCursors.length > 0 ? batch.entryCursors[batch.entryCursors.length - 1] : batch.startCursor;
        if (!dryRun && end > batch.startCursor) {
          try {
            cursorStore.advance(batch.cursorKey, end, batch.generation);
          } catch (err) {
            console.error(`[hicortex] Failed to persist capture cursor for ${batch.cursorKey}: ${err instanceof Error ? err.message : String(err)} — holding watermark`);
            hadTransientFailure = true;
            break;
          }
        }
        continue;
      }
    }

    const segments = packSegments(
      batch.entries, batch.startCursor, batch.entryCursors, segmentMaxChars, batch.entryWorkspaces,
    );

    if (segments.length === 0) continue;

    // Fresh whole-session degenerate floor (fix 5): only a startCursor-0 capture
    // that collapses to a single sub-200 segment is dropped (pre-#189 behaviour
    // for degenerate sessions). Any real delta — including a small concluding
    // tail — is sent below.
    if (batch.startCursor === 0 && segments.length === 1 && segments[0].text.length < MIN_SEGMENT_CHARS) {
      if (!dryRun) console.log(`[hicortex]   Skip ${short} (${batch.projectName}): too short`);
      continue;
    }

    if (dryRun) {
      const total = segments.reduce((n, s) => n + s.text.length, 0);
      console.log(
        `[hicortex]   [dry-run] ${short} (${batch.projectName}): ${segments.length} segment(s), ${total} chars`
      );
      continue;
    }

    console.log(`[hicortex]   Capturing ${short} (${batch.projectName}, ${batch.date})`);

    // Segment ids carry the shrink generation so post-reset ids can't collide
    // with pre-reset ones on the server's content-blind dedup (fix 8). gen 0
    // has no prefix — keeps ids byte-identical to first-cut and to any already
    // stored on an older server.
    const genPrefix = batch.generation > 0 ? `g${batch.generation}.` : "";

    // #609/#614/#619: the workspace birthplace signals, resolved PER SEGMENT
    // below. The packer splits the delta at every per-entry workspace change
    // (CC writes cwd on every entry), so each segment carries the workspace
    // its OWN entries ran in — a mid-session cd must not silently re-
    // birthplace later entries under the session's first workspace (#619:
    // that mis-stamp lost confidential-workspace content its classification).
    // Batches without per-entry workspaces (Pi/OC/opencode session cwd,
    // Hermes null) pack null and fall back to `batch.workspacePath` —
    // byte-identical to the pre-#619 single-stamp behavior. null workspace
    // sends a null path and a null marker — never invented. #614: the client
    // RELAYS marker content (client_marker); it no longer asserts a
    // confidentiality boolean — validation is server-side. The walk is
    // memoized per resolved path so the same workspace across segments never
    // re-reads the filesystem (readConfidentialMarker semantics unchanged).
    const markerCache = new Map<string | null, string | null>();
    const markerFor = (ws: string | null): string | null => {
      if (!markerCache.has(ws)) markerCache.set(ws, readConfidentialMarkerAcross(workspaceCandidates(ws)));
      return markerCache.get(ws)!;
    };

    // Cursor value the last confirmed boundary reached — advanced once, at
    // session end (A4), so per-session file writes stay bounded.
    let lastConfirmedEnd = batch.startCursor;
    let sessionPosted = false;

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];

      // #405: stop BETWEEN segments — a safe boundary by construction (the
      // cursor below only advances past server-confirmed segments). The whole
      // session loop breaks on `stopped` at the bottom; unconfirmed segments
      // hold and retry next run.
      if (!dryRun && deadline?.hit("capture")) {
        console.warn(`[hicortex]     Run deadline reached — capture stops after the last confirmed segment`);
        stopped = "deadline";
        break;
      }
      // A segment advances the cursor to its segEnd only when it is the LAST
      // segment ending at that boundary. Hard-split pieces (.p0,.p1,…) of one
      // entry share the same segEnd; confirming an earlier piece must NOT move
      // the cursor past the entry while a later piece is still unsent (fix 11).
      const advancesBoundary = s === segments.length - 1 || segments[s + 1].segStart >= seg.segEnd;

      // Pure-noise slice (all entries filtered to nothing) — nothing to store
      // and the server rejects an empty body. Advance past it (content is gone
      // either way) rather than POST.
      if (seg.text.length === 0) {
        if (advancesBoundary) lastConfirmedEnd = seg.segEnd;
        continue;
      }

      // #619: this segment's own workspace — the per-entry value the packer
      // stamped, falling back to the batch-level one when the reader had no
      // per-entry cwds (the pre-#619 single-stamp shape).
      const segWorkspace = seg.workspacePath ?? batch.workspacePath ?? null;
      // #669: a segment of a session that entered an excluded folder part-way —
      // never posted, never marker-walked; the cursor passes it at a boundary.
      if (isExcluded && excludedAnyPath(isExcluded, segWorkspace, batch.sourceAgent ?? `claude-code/${batch.projectName}`)) {
        excludedSegments++;
        if (advancesBoundary) lastConfirmedEnd = seg.segEnd;
        continue;
      }
      const segWorkspaceSent = segWorkspace ? resolveMainWorkspace(segWorkspace) : segWorkspace;
      const body: DistillBody = {
        text: seg.text,
        source_agent: batch.sourceAgent ?? `claude-code/${batch.projectName}`,
        source_agent_id: sourceAgentId ?? null,
        source_domain: sourceDomain ?? null,
        source_machine: sourceMachine ?? null,
        project: batch.projectName,
        session_id: batch.sessionId,
        segment_id: `${genPrefix}${seg.segStart}-${seg.segEnd}${seg.idSuffix}`,
        session_date: batch.date,
        // #609/#614/#619: both workspace signals on every segment (see the
        // per-segment derivation above) — the path verbatim, the marker's
        // relayed CONTENT. Old servers never read unknown fields; the
        // pre-#614 client_confidential boolean is deliberately NOT sent
        // (DistillBody keeps the field documented as legacy for the skew
        // window — a #609 server reading only the boolean sees standard,
        // fail-closed, intended).
        // #843: a linked worktree's translated main-worktree path is the workspace
        // (it names the agent); the original folder rides next to it so the server's
        // rules judge either.
        workspace_path: segWorkspaceSent,
        ...(segWorkspaceSent !== segWorkspace && segWorkspace ? { workspace_origin: segWorkspace } : {}),
        client_marker: markerFor(segWorkspace),
      };

      let result: PostResult;
      try {
        result = await postWithRateRetry(post, body);
      } catch (err) {
        console.error(`[hicortex]     Capture failed: ${err instanceof Error ? err.message : String(err)} — will retry next run`);
        hadTransientFailure = true;
        break;
      }

      if (result.status === 201) {
        memoriesIngested += result.distilled ?? 0;
        sessionPosted = true;
        if (result.usage) {
          distillUsage.prompt += result.usage.prompt;
          distillUsage.completion += result.usage.completion;
          distillUsage.total += result.usage.total;
        }
        if (advancesBoundary) lastConfirmedEnd = seg.segEnd;
        // #529: a queue-mode 201 means "durably stored, distilled on the
        // server's next scheduled run" — same confirmation, different log
        // line, so a nightly log never reads "0 memories" as a failure when
        // the server simply queued the segment.
        if (result.queued) {
          console.log(`[hicortex]     Queued on server (segment ${body.segment_id}) — distilled on the next scheduled run`);
        } else {
          console.log(`[hicortex]     → ${result.distilled ?? 0} memories (segment ${body.segment_id})`);
        }
        for (const d of result.dropped ?? []) {
          // #489: the response array carries BOTH gate kinds (substance +
          // volatility) — the server's own log names the exact gate; this
          // client-side line is the same #156 trail, labeled generically.
          console.log(`[hicortex]     Distill gate: dropped "${d}"`);
        }
      } else if (result.status === 200) {
        // Already ingested (segment-exact or legacy session dedup) — treat as
        // confirmed and advance past it (only at a boundary, per fix 11).
        if (advancesBoundary) lastConfirmedEnd = seg.segEnd;
        if (result.limit) {
          // #688 step 4 (PR O): REFUSED at the agent limit — a 200 like any
          // other, so the cursor advances exactly the same (the ruled
          // accepted loss, pinned so a "fix" cannot appear silently). The
          // line prints ONCE per agent per run; the summary carries the
          // count. No retry: this is not a 429/5xx, and those branches are
          // not entered.
          limitSkipped.set(agentLabel, (limitSkipped.get(agentLabel) ?? 0) + 1);
          if (!warnedLimitAgents.has(agentLabel)) {
            warnedLimitAgents.add(agentLabel);
            console.log(`[hicortex]     Segment ${body.segment_id} NOT captured — over the agent limit for this edition (see \`hicortex status\`)`);
          }
        } else if (result.skipped) console.log(`[hicortex]     Segment ${body.segment_id} already ingested`);
      } else if (result.status === 429 && isTokenBudget429(result)) {
        console.log(`[hicortex]   Memory limit reached: ${result.error}. Stopping capture.`);
        stopped = "limit";
        break;
      } else if (result.status === 429) {
        // Rate-limit 429 that already burned its in-run retries (postWithRateRetry).
        // Transient, NOT a limit stop (#327): hold the cursor, let the next run
        // retry — a misdiagnosed "memory limit" here failed nightlies forever.
        console.error(
          `[hicortex]     Rate limited: ${result.error ?? "429"} — giving up this run, ` +
          `will retry next run (cursor held)`,
        );
        hadTransientFailure = true;
        // Latch the WHOLE run (see the declaration above): remaining sessions
        // are skipped below, cursors untouched — they retry next run instead
        // of each re-paying the full Retry-After ladder.
        rateLimited = true;
        break;
      } else if (result.status === 401) {
        console.error(`[hicortex]     Auth failed. Check authToken in ~/.hicortex/config.json`);
        stopped = "auth";
        break;
      } else {
        console.error(`[hicortex]     /distill returned ${result.status}: ${result.error ?? "unknown error"} — will retry next run`);
        hadTransientFailure = true;
        break;
      }
    }

    if (sessionPosted) sessionsSent++;

    // Advance the session cursor once, to the last confirmed boundary. Holds at
    // startCursor when nothing was confirmed (whole delta failed or noise-only).
    // A mid-session failure only breaks the segment loop above — this still
    // records the boundaries that DID confirm, and other sessions continue.
    if (lastConfirmedEnd > batch.startCursor) {
      try {
        cursorStore.advance(batch.cursorKey, lastConfirmedEnd, batch.generation);
      } catch (err) {
        // Persisting the cursor failed (disk full / perms). Surface it as a
        // transient failure so the watermark holds and we retry — never a
        // silent warn-and-continue that re-captures forever (fix 7).
        console.error(`[hicortex] Failed to persist capture cursor for ${batch.cursorKey}: ${err instanceof Error ? err.message : String(err)} — holding watermark`);
        hadTransientFailure = true;
        break;
      }
    }

    if (stopped) break;
    if (rateLimited) {
      const remaining = batches.length - batchIdx - 1;
      if (remaining > 0) {
        console.error(
          `[hicortex]   Rate limited earlier this run — skipping ${remaining} remaining ` +
          `session(s); they retry next run (cursors untouched)`,
        );
      }
      break;
    }
  }

  if (excludedSessions + excludedSegments > 0) {
    console.log(
      `[hicortex]   Excluded by the server's excluded list: ${excludedSessions} session${excludedSessions === 1 ? "" : "s"}` +
      (excludedSegments > 0 ? ` and ${excludedSegments} segment${excludedSegments === 1 ? "" : "s"}` : "") +
      ` — not read for sending, not sent`,
    );
  }

  // The run's summary line: how many segments of which agent were not
  // captured, and why — the SAME remedy sentence the tool's refusal text
  // carries (Part 2's rule).
  if (limitSkipped.size > 0) {
    for (const [agent, count] of limitSkipped) {
      console.log(
        `[hicortex]     ${count} segment${count === 1 ? "" : "s"} of ${agent} not captured — over the agent limit for this edition. ${AGENT_LIMIT_REMEDY}`
      );
    }
  }

  return {
    memoriesIngested,
    sessionsSent,
    hadTransientFailure,
    stopped,
    rateLimited,
    excludedSessions,
    excludedSegments,
    distillUsage,
    /** Per agent: segments refused at the agent limit this run (the accepted
     *  loss — the cursor advanced past them; they are never re-sent). */
    limitSkippedByAgent: Object.fromEntries(limitSkipped),
  };
}

// ---------------------------------------------------------------------------
// Single-flight guard (A5)
// ---------------------------------------------------------------------------

const LOCK_FILE = "capture.lock";

/**
 * A lock older than this is considered stale REGARDLESS of the recorded pid.
 * Guards the EPERM case: a recycled pid owned by a long-lived root/other-user
 * process would otherwise read as "alive forever" and wedge capture silently
 * (#189 review, fix 2). 24h > the longest plausible distill run (20-min POST
 * timeout × sessions).
 */
const LOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** The rate-limit retry loop's own wait (the lock's sleep moved with the
 *  lock into state-lock.ts; this one stays with its only remaining user). */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Acquire an exclusive capture lock for `stateDir`. Returns a release function,
 * or null if another LIVE, non-stale run holds it after waiting up to `waitMs`.
 *
 * Staleness = dead pid OR lockfile mtime older than LOCK_TTL_MS. A stale lock is
 * reclaimed (with a re-verify + O_EXCL re-race to narrow the TOCTOU window,
 * fix 12). `waitMs` lets the full nightly wait out a transient `--capture-only`
 * overlap instead of dropping the night's capture (fix 10); pass 0 to fail fast.
 *
 * This stops a `nightly` and a `nightly --capture-only` (an encouraged workflow)
 * from running the capture loop concurrently, which would race cursor writes and
 * emit divergent segment boundaries → real duplication.
 *
 * #688 step 4 (PR M): the implementation moved, verbatim, into state-lock.ts
 * (`acquireStateLock`) so the licence check-in shares the ONE lock discipline
 * without a second implementation — this wrapper keeps its file name and age
 * limit (the two users' locks are two FILES, so they never block each other).
 *
 * #822: a lock file that cannot be CREATED (full or read-only disk, EMFILE...)
 * is not "held by another run", but every caller's null path is the safe one
 * (skip, hold the watermark, retry next run) and none may run unlocked — so
 * the failure is reported on its own loud line naming the cause and answered
 * null. The callers' own "another run holds the lock" wording follows it;
 * the line above it is the truth.
 */
export async function acquireCaptureLock(
  stateDir: string,
  waitMs = 0,
): Promise<(() => void) | null> {
  try {
    return await acquireStateLock(stateDir, { file: LOCK_FILE, ttlMs: LOCK_TTL_MS, waitMs });
  } catch (err) {
    if (!(err instanceof StateLockError)) throw err;
    console.error(`[hicortex] capture lock unavailable — ${err.message} — NOT proceeding without the lock.`);
    return null;
  }
}
