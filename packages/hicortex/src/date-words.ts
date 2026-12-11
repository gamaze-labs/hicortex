/**
 * The licence lines' shared words and rendering rules — ONE definition each,
 * used by the licence read model, the doctor checks and the check-in
 * command's lines (#688 step 4, PR P fix round 1b: the dated lease line and
 * the free-row clause each lived in two spellings or lost a fact; both now
 * live HERE, so the surfaces and the command render identically by
 * construction and the tripwire holds).
 *
 * Imports nothing (so the check-in command can take it without a cycle: the
 * licence read model imports FROM the check-in client).
 */

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** B.2's long date, UTC, no locale dependency. An unparseable input is
 *  returned verbatim (the caller's string, never a fabricated date). */
export function longDate(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
}

/** "<n> day(s) left" — the near-date form of the lease line. */
export function daysText(days: number | null): string {
  const n = days ?? 0;
  return `${n} day${n === 1 ? "" : "s"} left`;
}

/**
 * The lease's own line, B.2's first row, as ONE rendering rule: a trial
 * counts its days; a dated lease with more than sixty days left names the
 * day; with sixty or fewer it counts the days; a never-ending lease says
 * so. The edition arrives already capitalized ("Business").
 */
export function leaseDaysLine(
  edition: string,
  daysRemaining: number | null,
  validUntil: string | null,
  trial = false,
): string {
  if (validUntil === null) return `${edition} — no end date`;
  if (!trial && (daysRemaining ?? 0) > 60) return `${edition} — valid until ${longDate(validUntil)}`;
  return `${edition}${trial ? " (trial)" : ""} — ${daysText(daysRemaining)}`;
}

/**
 * The free-row clause — ONE definition and ONE spelling (fix round 1b,
 * item 2: it was spelled "the free row applies" in the read model and "the
 * free defaults apply" in the two commands). Spoken in the ACTIVE state of
 * the limits ONLY — never in Off (nothing applies), never in Grace (the
 * window is still open).
 */
export const FREE_ROW_APPLIES = "the free row applies";

// ---------------------------------------------------------------------------
// The outcome sentences (B.2's table) — ONE definition each, shared by the
// licence read model (the surfaces print the sentence) and the check-in
// command (which appends the failure's class in brackets and, where it does
// today, its own try-again line). #764: these bodies lived in BOTH files,
// held equal only by a tripwire; a sentence has one definition now, HERE.
// The class lists that decide WHICH sentence applies stay with each surface
// (they differ by design — the command gives `unexpected` its own words).
// ---------------------------------------------------------------------------

/** No answer came back — the service could not be reached. */
export const SERVICE_UNREACHABLE = "The licensing service could not be reached. Nothing changed.";

/** The service answered, but it does not know this key. */
export const SERVICE_UNKNOWN_KEY = "The licensing service does not know this key. Nothing changed.";

/** The service answered with one of its own error classes. */
export const SERVICE_COULD_NOT_ANSWER = "The licensing service could not answer. Nothing changed.";

/** An answer came back and did not verify. */
export const ANSWER_UNVERIFIED = "The licensing service's answer could not be verified. Nothing changed.";

/** An internal failure AFTER the request left the machine — the one class
 *  where the wording says what the INSTALLATION did, not what the service
 *  answered (the service cannot be blamed for a check-in that never left
 *  the machine either way). The stored record's `sent` field picks between
 *  the two; a record written before that field existed carries none and is
 *  shown with this sentence. */
export const UNEXPECTED_SENT = "The check-in failed after it was sent. Nothing changed.";

/** An internal failure BEFORE any request left the machine — nothing was
 *  sent, so there is nothing to try again about. */
export const UNEXPECTED_NOT_SENT = "The installation could not start the check-in. Nothing was sent.";

/** The configured check-in address is not an https address — the command's
 *  own sentence, without its bracketed class (the refusal DOES persist: no
 *  call is made and the failure is recorded). */
export const ADDRESS_REFUSED = "The check-in address in the configuration is not an https address — only a loopback address may use http. No check-in was made.";

/** A revoked key: the license it gave is removed. */
export const REVOKED_LINE = "This key was revoked. The license it gave is removed — enter another key.";

/** The try-again sentence, ONE constant: the surfaces append it inside their
 *  sentence ("…; the installation tries again at its next check-in."), the
 *  command prints it as its own separate line, capitalized — the words are
 *  written once, here.
 *
 *  The difference is DELIBERATE (ruled, #764 round 2): the command is
 *  interactive, so the instruction belongs there; status and the console are
 *  standing displays, and a try-again clause there goes stale. As a fact,
 *  without a reason per class: the surfaces append the clause to the
 *  unreachable, the could-not-answer and the sent `unexpected` sentences;
 *  they do not append it to the not-sent `unexpected` sentence (nothing was
 *  sent, there is nothing to retry), to `unknown_key`, to the refusals or to
 *  the verified lines. The command prints the line after every failure that
 *  asked the service, and after the address refusal and a store it could not
 *  read. */
export const TRIES_AGAIN = "the installation tries again at its next check-in.";

/** The command's separate try-again line — the constant capitalized, ONE
 *  definition: the command's diagnosis lines and its key path both print it;
 *  the surfaces splice the constant inside their sentence instead. */
export function triesAgainLine(): string {
  return TRIES_AGAIN.charAt(0).toUpperCase() + TRIES_AGAIN.slice(1);
}

/** The surfaces' form of the try-again sentence: spliced in at the body's
 *  final period, so the sentence keeps ONE ending ("…Nothing changed; the
 *  installation tries again at its next check-in.") — never a period before
 *  the semicolon. The command instead prints the capitalized constant as its
 *  own line. */
export function withTriesAgain(body: string): string {
  return `${body.slice(0, -1)}; ${TRIES_AGAIN}`;
}

/**
 * The install-limit block: the head, the standing license's line ONLY when
 * one is held (the two surfaces ask different things for that — the command
 * the outcome, the read model the lease store — so the predicate stays at
 * each call site), then the tail.
 */
export function installLimitLines(standingLicense: boolean): string[] {
  const lines = [
    "This key is in use on more installations or networks than its plan allows, so no license was issued to this installation.",
  ];
  if (standingLicense) lines.push("The license already on this installation stands until it ends.");
  lines.push("Enter a key with a higher limit, or ask the key's owner.");
  return lines;
}

/**
 * "<Edition> — the free trial has ended." — the floor a trial dropped to
 * (the expired arm's line names the same floor). The edition arrives
 * already capitalized ("Registered").
 */
export function trialEndedLine(afterEdition: string): string {
  return `${afterEdition} — the free trial has ended.`;
}

/**
 * The trial's line with its drop date: the lease's own trial line, then what
 * it drops to and when — the same shape the read model prints for a
 * trial_active note and the command for the same reply. Both editions
 * arrive already capitalized ("Business", "Registered"); the date is the
 * long form, "(no end date)" when the lease carries none.
 */
export function trialDropLine(
  edition: string,
  daysRemaining: number | null,
  validUntil: string | null,
  afterEdition: string,
): string {
  const base = leaseDaysLine(edition, daysRemaining, validUntil, true);
  const date = validUntil !== null ? longDate(validUntil) : "(no end date)";
  return `${base} (drops to ${afterEdition} on ${date}).`;
}

/**
 * Where a key is entered (the command's help and the console's key form): the
 * key's first use is the check-in the entry itself makes, so a fresh free key's
 * Business trial starts there — before anything is switched. ONE definition for
 * both surfaces.
 */
export const KEY_ENTRY_TRIAL_NOTE =
  "Entering a key makes one check-in with it. That check-in is the key's first use at the licensing service — a fresh free key's trial starts there.";
