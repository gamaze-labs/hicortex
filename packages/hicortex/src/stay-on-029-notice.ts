/**
 * #799 — the pointer to the way back: ONE sentence, ONE command.
 *
 * 0.30 itself offers the way back: an install that moved to 0.30 can return
 * to the newest 0.29.x at any time. The pointer — one sentence from ONE
 * constant — shows in the four places an operator actually looks: the
 * console (a dismissable banner), `hicortex status`, `hicortex doctor` (an
 * information row), and the nightly log (one line per run). On an install
 * that already stays on 0.29, the FACT is shown instead, not the pointer.
 *
 * The sentence and the command live HERE and nowhere else — every surface
 * renders what this module returns, so the wording can never drift between
 * them.
 */

/** The one command that returns an install to the newest 0.29.x. */
export const STAY_ON_029_COMMAND = "hicortex stay-on-029";

/** The `updateChannel` value that pins an install to the 0.29 line (npm
 *  resolves it to the newest 0.29.x; `getPackageSpec` accepts it). */
export const STAY_ON_029_CHANNEL = "0.29";

/** The pointer's one sentence, everywhere (#799). */
export function stayOn029PointerSentence(): string {
  return `This install can return to the newest 0.29 release at any time — run \`${STAY_ON_029_COMMAND}\`.`;
}

/** What a surface on an install that already stays on 0.29 shows instead:
 *  the fact, not the pointer. */
export function stayOn029StayedFact(): string {
  return `This install stays on the 0.29 release line.`;
}

/**
 * True when the pointer is not to be shown: the install already stays on
 * the 0.29 line (the command ran, or the key was set by hand — either way
 * the operator has acted). Every surface consults this.
 */
export function stayOn029PointerSuppressed(
  config: Record<string, unknown> | null | undefined,
): boolean {
  return config?.updateChannel === STAY_ON_029_CHANNEL;
}
