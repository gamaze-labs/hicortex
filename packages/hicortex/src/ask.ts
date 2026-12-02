/**
 * The installer's interactive prompt (init + uninstall).
 *
 * Resolves from the readline `question` callback with the trimmed answer — or,
 * when the interface closes before any answer arrived, with {@link NO_ANSWER}.
 * End of input is the NORMAL condition when an agent runs the CLI (stdin is a
 * closed pipe): on Node 22 the question callback never fires there, so a
 * promise settled only by it left `init` printing `Continue? [Y/n]` and
 * exiting 0 with nothing installed (#664/#670). A symbol rather than "",
 * because an explicit empty line IS an answer (accept the default) and must
 * stay distinguishable from "nobody answered" — an unanswered confirm is
 * never consent.
 */

import { createInterface } from "node:readline";

export const NO_ANSWER: unique symbol = Symbol("hicortex:no-answer");
export type AskResult = string | typeof NO_ANSWER;

/** The answer's text, "" when none arrived — for prompts whose "" path already means cancel/missing. */
export function answerText(answer: AskResult): string {
  return answer === NO_ANSWER ? "" : answer;
}

export function ask(question: string): Promise<AskResult> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<AskResult>((resolve) => {
    rl.question(question, (answer) => {
      // Settle BEFORE close(): readline emits `close` synchronously inside
      // close(), and the handler below would otherwise win the race with
      // NO_ANSWER — misreading a real answer as end of input.
      resolve(answer.trim());
      rl.close();
    });
    // Resolve explicitly on close; a promise settles once, so a real answer
    // (which closes the interface itself) always wins.
    rl.on("close", () => resolve(NO_ANSWER));
  });
}
