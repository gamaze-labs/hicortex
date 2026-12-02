/**
 * The shared wrapper-prompt classifier (#489).
 *
 * ONE function imported by BOTH recall layers — the CC hook client
 * (recall-hook-cli.ts buildHookRequest) and the server handler
 * (recall-index.ts handleRecallIndex) — so the two can never drift on what
 * counts as harness plumbing.
 *
 * What CC delivers as user-role wrapper messages (wild-verified over 250
 * sampled session files + the latest live recall_pushes rows, #489
 * refinement): `<task-notification>`, `<agent-message>`, local-command-caveat`,
 * `<command-name>`/`<command-message>`/`<command-args>` (slash-command
 * envelope), `<local-command-stdout>`, `<system-reminder>`, and
 * `[Request interrupted…]` markers. These reach /recall-index verbatim today —
 * a meaningful share of live pushes — inflating shown_count, burning hook latency, and
 * polluting the Memory Precision denominator.
 *
 * The rule (decision 4, refinement A1 — skip ONLY pure plumbing):
 * strip every known wrapper element, then measure PAYLOAD PROSE = the text
 * left outside wrappers PLUS the bodies of `<result>` elements and
 * `<agent-message>` elements (the payload channels — a subagent hand-back is
 * real prose even though it arrives wrapped; the gold-set exception recalled
 * usefully). Pure wrapper ⟺ payload prose is shorter than
 * RECALL_MIN_PROMPT_CHARS — the SAME bar as the short-prompt gate: one
 * constant, one meaning, "enough words to recall on". `<summary>` ("Agent X
 * finished") and `<note>` are plumbing, never prose — otherwise every
 * notification would pass and the skip would never fire.
 *
 * The scan is LINEAR (#585): element envelopes are located and paired with
 * disjoint indexOf sweeps, never the bounded-lazy regexes this used before —
 * those could be made to rescan their input, with a cost that grew with it
 * instead of staying bounded. Interrupt-marker lines are checked one line at
 * a time for the same reason — nothing anchors across a line boundary — and
 * the presence gate is two indexOf sweeps. Prompts beyond
 * WRAPPER_CLASSIFY_WINDOW_CHARS are answered "not a pure wrapper" without
 * scanning at all.
 *
 * Conservative by construction:
 *   - NO wrapper marker at all → not a pure wrapper, whatever the length (a
 *     short plain prompt is the short-prompt gate's business, not this one).
 *   - A malformed or truncated wrapper does not match its strip pattern, so
 *     its text counts as payload prose → not a pure wrapper → recalls. A
 *     truncated interrupt marker (its `]` on a later line) is prose the same
 *     way.
 *   - A prompt beyond the classification window → not a pure wrapper →
 *     recalls (fail toward recall, never toward suppression).
 *   - An empty string is NOT classified here — the caller's empty check owns
 *     that case.
 */

import { RECALL_MIN_PROMPT_CHARS } from "./calibration.js";

/**
 * Opening-tag detector — the precondition: only a prompt that actually
 * CARRIES a known wrapper marker can be a pure wrapper. Bare and unclosed
 * tags both match this; the strip pass below then decides how much survives
 * as prose.
 */
const WRAPPER_MARKER =
  /<(?:task-notification|agent-message|local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder|result)\b/;

/** Interrupt-marker literal — the marker text both interrupt checks below
 *  are anchored on. */
const INTERRUPT_LITERAL = "[Request interrupted by user";

/**
 * Interrupt-marker presence — carries the same precondition weight as a
 * wrapper tag (a marker-only prompt has no tags to detect). Two disjoint
 * indexOf sweeps (#585): the literal, then the first `]` after it. The old
 * single regex could be made to rescan its input once per literal
 * occurrence; two sweeps settle it: the first `]` decides, and no literal
 * occurrence after the first can do better.
 */
function hasInterruptMarker(prompt: string): boolean {
  const at = prompt.indexOf(INTERRUPT_LITERAL);
  return at >= 0 && prompt.indexOf("]", at + INTERRUPT_LITERAL.length) >= 0;
}

/**
 * #585: prompts beyond this window are classified NOT-A-PURE-WRAPPER without
 * scanning. A harness-delivered wrapper message is a few KB at worst; this is
 * far beyond that while making the classifier's worst case a small constant
 * regardless of request size. The direction is the conservative one the
 * module already documents — an over-window prompt RECALLS; it is never
 * suppressed on account of its size.
 */
const WRAPPER_CLASSIFY_WINDOW_CHARS = 131072;

/**
 * Wrapper element specs — the #489 shapes as data, driven by the linear walk
 * below (#585). `maxBody` carries the old bounded-lazy caps over unchanged:
 * a body longer than the cap still fails to match and its text counts as
 * prose (the conservative direction), so every verdict is the old one.
 *
 * `payload` marks the two prose channels whose bodies COUNT as prose even
 * though they sit inside a wrapper: the `<result>` of a task-notification (a
 * report) and the full body of an `<agent-message>` (inter-agent prose, e.g.
 * a subagent hand-back). `<agent-message>` is listed among the strip families
 * too, on purpose: its body is harvested as payload, then the (now empty)
 * envelope strips so an empty `<agent-message></agent-message>` leaves
 * nothing behind and a lone `<result>…</result>` measures only its body.
 *
 * Order matters and mirrors the old pass order: payload bodies are harvested
 * from the ORIGINAL prompt first, then the envelopes strip in this order,
 * each pass on the output of the previous one.
 */
interface WrapperElementSpec {
  /** Tag name — matched as `<tag[^>]*>` when attrs are allowed, else literal `<tag>`. */
  tag: string;
  /** The literal closing tag. */
  close: string;
  /** Bodies longer than this fail to match and count as prose (the #489 caps). */
  maxBody: number;
  /** The opening allows attributes (`<tag[^>]*>`) rather than literal `<tag>`. */
  attrs: boolean;
  /** Body is payload prose — harvested, not only stripped as plumbing. */
  payload: boolean;
}

const WRAPPER_ELEMENTS: WrapperElementSpec[] = [
  { tag: "task-notification", close: "</task-notification>", maxBody: 50000, attrs: true, payload: false },
  { tag: "local-command-caveat", close: "</local-command-caveat>", maxBody: 10000, attrs: false, payload: false },
  { tag: "command-name", close: "</command-name>", maxBody: 1000, attrs: false, payload: false },
  { tag: "command-message", close: "</command-message>", maxBody: 5000, attrs: false, payload: false },
  { tag: "command-args", close: "</command-args>", maxBody: 10000, attrs: false, payload: false },
  { tag: "local-command-stdout", close: "</local-command-stdout>", maxBody: 100000, attrs: true, payload: false },
  { tag: "system-reminder", close: "</system-reminder>", maxBody: 10000, attrs: true, payload: false },
  { tag: "agent-message", close: "</agent-message>", maxBody: 100000, attrs: true, payload: true },
  { tag: "result", close: "</result>", maxBody: 100000, attrs: true, payload: true },
];

/**
 * Interrupt lines — whole-line plumbing (either flavor), tested PER LINE
 * (#585): the old anchored multi-line regex could be made to backtrack
 * across its whole input, and the per-line form bounds every check to one
 * line. `[^\S\n]` is exactly the old `\s` minus the newline, so line padding
 * strips identically (tabs, the CR of a CRLF line, form feeds) and nothing
 * can span a line. A marker whose `]` sits on a LATER line is malformed
 * plumbing: the old regex swept it up across lines, this one leaves it as
 * prose — the conservative direction, the same doctrine as unclosed wrapper
 * tags.
 */
const INTERRUPT_LINE = /^[^\S\n]*\[Request interrupted by user[^\]]*\][^\S\n]*$/;

/**
 * Remove every interrupt-marker line, leaving its newline separators in
 * place — the prose bar below whitespace-collapses whatever remains, so the
 * residue is verdict-neutral. One pass, O(text.length): each line is tested
 * once, and a test is bounded by its own line (a marker-leading line without
 * a `]` scans to its line end and no further).
 */
function stripInterruptLines(text: string): string {
  if (!text.includes(INTERRUPT_LITERAL)) return text; // no marker → nothing can strip
  const lines = text.split("\n");
  let stripped = false;
  for (let i = 0; i < lines.length; i++) {
    if (INTERRUPT_LINE.test(lines[i])) {
      lines[i] = "";
      stripped = true;
    }
  }
  return stripped ? lines.join("\n") : text;
}

/**
 * ONE linear left-to-right pass over `text` for one element family (#585).
 *
 * Openings and closings are each located with disjoint indexOf sweeps and
 * paired left-to-right, so the pass never rescans consumed or failed regions:
 * O(text.length) for any input. The match semantics are the old bounded-lazy
 * regex's, exactly: the FIRST closing tag after an opening wins; a body
 * beyond `maxBody`, or a missing closing tag, fails the match and leaves the
 * opening — and everything after it — as prose.
 *
 * Returns `text` with every matched element replaced by a single space (the
 * old `String.replace(re, " ")` chaining), reporting matched bodies through
 * `onBody`.
 */
function stripWrapperElement(
  text: string,
  el: WrapperElementSpec,
  onBody: ((body: string) => void) | null,
): string {
  const openToken = el.attrs ? `<${el.tag}` : `<${el.tag}>`;
  const closeToken = el.close;

  // Every closing-tag position, one disjoint sweep — the pairing cursor below
  // must never pay a per-opening rescan for them.
  const closings: number[] = [];
  for (
    let at = text.indexOf(closeToken);
    at >= 0;
    at = text.indexOf(closeToken, at + closeToken.length)
  ) {
    closings.push(at);
  }

  let out = "";
  let copied = 0; // everything before `copied` is already emitted
  let scan = 0; // opening-search cursor
  let nextClose = 0; // closings cursor — bodyStart only moves forward

  for (;;) {
    const open = text.indexOf(openToken, scan);
    if (open < 0) break;
    let bodyStart: number;
    if (el.attrs) {
      // `<tag[^>]*>`: the first `>` after the token ends the opening. If the
      // remainder holds no `>` at all, no later opening can complete either —
      // the family is done and its text stays prose.
      const attrsEnd = text.indexOf(">", open + openToken.length);
      if (attrsEnd < 0) break;
      bodyStart = attrsEnd + 1;
    } else {
      bodyStart = open + openToken.length;
    }

    while (nextClose < closings.length && closings[nextClose] < bodyStart) nextClose++;
    if (nextClose === closings.length) {
      // Nothing closes after this opening — nor can anything close after a
      // later one (bodyStart only moves forward). The remainder stays prose.
      break;
    }
    const close = closings[nextClose];
    if (close - bodyStart > el.maxBody) {
      // Beyond the cap the match fails (bounded-lazy semantics): the opening
      // and its body stay prose. Openings nested inside these attrs resolve
      // to the same attrs end and the same over-cap body — the same failure —
      // so resume after the attrs; that skip is what keeps the pass linear.
      // (A literal opening has no attrs to skip.)
      scan = el.attrs ? bodyStart - 1 : open + 1;
      continue;
    }
    if (onBody) onBody(text.slice(bodyStart, close));
    out += text.slice(copied, open) + " ";
    copied = close + closeToken.length;
    scan = copied;
  }
  return out + text.slice(copied);
}

/**
 * True when the prompt is PURE plumbing: after removing known wrapper
 * elements, the payload prose (leftover text + result/agent-message bodies)
 * is shorter than RECALL_MIN_PROMPT_CHARS. False for anything prose-bearing,
 * malformed, wrapper-free, over-window, or empty — those recall exactly as
 * today.
 */
export function isPureWrapperPrompt(prompt: string): boolean {
  if (!prompt) return false;
  // #585: the window sits in front of every scan — a real wrapper prompt is
  // never megabytes, so an over-window prompt is answered immediately with
  // the verdict that keeps recall alive.
  if (prompt.length > WRAPPER_CLASSIFY_WINDOW_CHARS) return false;
  if (!WRAPPER_MARKER.test(prompt) && !hasInterruptMarker(prompt)) return false;

  let payload = "";
  const harvest = (body: string): void => {
    payload += " " + body;
  };
  // Harvest payload-channel bodies FIRST, from the ORIGINAL prompt (agent-
  // message is never stripped first; task-notification's inner <result> later
  // disappears into its stripped envelope, and the harvest is what keeps its
  // prose counted). Only the COLLAPSED LENGTH of `payload` feeds the bar
  // below, so harvest order cannot change a verdict.
  for (const el of WRAPPER_ELEMENTS) {
    if (el.payload) stripWrapperElement(prompt, el, harvest);
  }

  // Strip the remaining wrapper envelopes + interrupt markers; what is left
  // over is outside-wrapper prose.
  let rest = prompt;
  for (const el of WRAPPER_ELEMENTS) {
    rest = stripWrapperElement(rest, el, null);
  }
  rest = stripInterruptLines(rest);
  payload += " " + rest;

  // Whitespace-collapsed length is the prose bar — indentation and newlines
  // are not words.
  const prose = payload.replace(/\s+/g, " ").trim();
  return prose.length < RECALL_MIN_PROMPT_CHARS;
}
