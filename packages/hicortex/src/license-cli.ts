/**
 * license-cli — `hicortex license …` (#688 step 4, PR N): ONE command family
 * for everything the user touches on the licence path:
 *
 *   hicortex license key <hck-…>        enter a key — probe first, the switch
 *                                        only on a verified reply that carries
 *                                        a lease
 *   hicortex license key --clear        remove the key and the license,
 *                                        keeping the distrust and revocation
 *                                        lists
 *   hicortex license accept             record that you accept the Hicortex
 *                                        License 1.0 (idempotent)
 *   hicortex license show               the current license in words:
 *                                        edition, limits, validity, key id
 *   hicortex license import <path|token>
 *                                      install a signed license offline (a
 *                                        file, an argument or a piped line),
 *                                        under the check-in's lock
 *   hicortex license check-in           ask the licensing service for a
 *                                        signed reply now
 *
 * The old `lease` command family survives as a HIDDEN alias over these same
 * runners (lease-cli.ts re-exports them): the word itself appears in no help
 * text and in no output of the family.
 *
 * The layout is the spaces-cli one: thin dispatch, the attempt/wording/exit
 * tables in the modules that own them (checkin-client.ts for the check-in and
 * the key entry, lease-store.ts for the import), one error type for expected
 * user-facing failures, and no auto-confirming, retrying or rewriting of a
 * refusal — the typed refusal always surfaces verbatim.
 *
 * Exit codes are a SCRIPT'S contract. For `check-in`, amendment 1 §4's table.
 * For `key`: 0 switched (a verified reply carrying a lease was applied); 1 no
 * request was made (the shape, client mode, the lock is held, the address,
 * the state file, the database); 2 the service answered with a verified
 * refusal (install_limit, revoked); 3 no verified reply, or a verified reply
 * that could not be stored (including the key-saved-license-not-stored arm).
 *
 * The counts the request carries are read the way `hicortex status` reads
 * its own: the database is opened only when it exists, and a database that
 * cannot be opened is NAMED (one warn) with no numbers invented.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hicortexHome } from "./paths.js";
import { loadConfig } from "./identity-cli.js";
import { resolveDbPath } from "./db.js";
import {
  checkinVersion,
  checkinExitCode,
  CheckinInternalError,
  configSpaceCount,
  configuredKeyId,
  enterLicenseKey,
  formatCheckinOutcome,
  makeCheckinTransport,
  readCheckinCounts,
  runCheckin,
  warnOnRetiredCheckinKeyValue,
  type CheckinCounts,
  type CheckinOutcome,
  type CheckinTransport,
  type LicenseKeyResult,
} from "./checkin-client.js";
import { KEY_ID_PATTERN, type SigningKey } from "./lease-format.js";
import { FREE_ROW_APPLIES, KEY_ENTRY_TRIAL_NOTE, triesAgainLine } from "./date-words.js";
import { gatherLicenseStatus, NO_KEY_LINE as READ_MODEL_NO_KEY_LINE, NO_KEY_LINE_ACTIVE } from "./license-status.js";
import {
  clearLeaseStore,
  currentLeaseStatus,
  importLeaseToken,
  leaseStorePath,
} from "./lease-store.js";
import { acquireCheckinLock, StateLockError } from "./state-lock.js";
import { persistConfigUpdates } from "./init.js";
import {
  acceptLicense,
  licenseAcceptLine,
  LICENSE_URL,
  LICENSE_REGISTER_URL,
} from "./license-acceptance.js";

/** Thrown for any expected, user-facing failure. cli.ts prints .message + exits 1. */
export class LicenseCliError extends Error {}

const USAGE = [
  "usage: hicortex license key <hck-…>        enter a license key (probe first; the switch only on a verified reply)",
  "       hicortex license key --clear         remove the key and the license, keeping the distrust and revocation lists",
  `       hicortex license accept              record that you accept the Hicortex License 1.0 (the text: the bundled`,
  `                                              LICENSE file beside the package, or ${LICENSE_URL})`,
  "       hicortex license show                the current license in words: edition, limits, validity, key id",
  "       hicortex license import <path|token> install a signed license offline (file, argument or piped line)",
  "       hicortex license check-in            ask the licensing service for a signed reply now",
].join("\n");

/** The key's own help — the sentences that stop a later change from
 *  "fixing" the probe into a free look-up, and name where offline licenses
 *  come from and what --clear really removes. */
const KEY_HELP = [
  "hicortex license key <hck-…>",
  "",
  `  ${KEY_ENTRY_TRIAL_NOTE}`,
  "  Nothing is switched before that check-in, and only a verified reply carrying a",
  "  lease switches the configuration and the stored license together. A key",
  "  of the wrong shape, a client-mode installation, a busy check-in, a",
  "  refused address or an answer that does not verify changes nothing.",
  "",
  "  Offline, air-gapped and by-hand licenses are entered with",
  "  `hicortex license import` instead, which carries the license and verifies",
  "  before writing anything.",
  "",
  "  `--clear` removes the configuration key AND the stored license, keeping",
  "  the distrust and revocation lists. Removing only the configuration row by",
  "  hand leaves the stored license in force until the license is next read —",
  "  use the command, which removes both.",
  "",
  "  Exit codes: 0 switched; 1 no request was made; 2 the service's verified",
  "  refusal; 3 no verified reply, or one that could not be stored.",
].join("\n");

/** The command's own dependency set — everything the attempt needs, so the
 *  command surface is testable against a temporary home with an injected
 *  transport (no test opens a network connection). */
export interface LicenseCheckinDeps {
  config: Record<string, unknown> | null;
  stateDir: string;
  now(): Date;
  version?: string;
  transport: CheckinTransport;
  trustedKeys?: readonly SigningKey[];
  readCounts(): Promise<CheckinCounts | null>;
  acquireLock?: (stateDir: string) => Promise<(() => void) | null>;
}

/** The key entry's dependency set: the check-in's own plus the configuration
 *  file the switch writes (the ONE configuration writer runs through it). */
export interface LicenseKeyDeps extends LicenseCheckinDeps {
  configPath: string;
}

const CLIENT_MODE_LINE =
  "This installation runs in client mode — its server holds the license key, so no check-in runs here. Nothing changed. (client_mode)";
const NO_KEY_LINE =
  "No license key is configured on this installation — there is nothing to check in. Nothing changed. (no_key)";
const BAD_SHAPE_LINE =
  'Not a license key: a key is "hck-" followed by 32 lowercase hexadecimal characters. Nothing was changed.';
const UNREACHABLE_IMPORT_HINT =
  "Offline installations enter a license with hicortex license import.";
const KEY_WITHOUT_LEASE_LINE =
  "The key was saved but the license could not be stored — run hicortex license check-in again.";
/** A switch that landed whose OUTCOME RECORD could not be written: the key
 *  IS switched — only the record failed, and the exit code says a verified
 *  reply was applied (fix round 2, finding C2: never "nothing was
 *  switched"). */
const SWITCHED_UNRECORDED_LINE =
  "The key was switched, but the outcome could not be recorded — nothing else is affected.";

/**
 * One check-in by hand. Prints nothing itself; answers the lines to print and
 * the exit code (the §4 table).
 */
export async function runLicenseCheckin(deps: LicenseCheckinDeps): Promise<{ code: number; lines: string[] }> {
  warnOnRetiredCheckinKeyValue(deps.config);
  const config = deps.config ?? {};
  if (config.mode === "client") return { code: 1, lines: [CLIENT_MODE_LINE] };
  if (configuredKeyId(config) === null) return { code: 1, lines: [NO_KEY_LINE] };
  // Fix round 1b, item 2: the limits' three-valued state, from the read
  // model (no cycle in this direction), threaded to the outcome's lines —
  // the free-row clause is spoken in the Active state only. #764: read
  // AFTER the two early returns above — the state is unused on both of
  // those paths, and neither one should pay for the gather.
  const limits = gatherLicenseStatus({ home: deps.stateDir }).enforcement.state;
  let outcome: CheckinOutcome;
  try {
    outcome = await runCheckin(deps);
  } catch (err) {
    // An internal failure the attempt could not RECORD: runCheckin rethrows
    // it wrapped with the outcome, so the exit table still applies — an
    // attempt that was SENT never exits 1 (fix round 1, finding B).
    if (err instanceof CheckinInternalError) {
      console.error(`[hicortex] license check-in failed: ${err.message}`);
      return { code: err.outcome.sent ? 3 : 1, lines: formatCheckinOutcome(err.outcome, limits) };
    }
    console.error(`[hicortex] license check-in failed: ${err instanceof Error ? err.message : String(err)}`);
    return { code: 1, lines: [] };
  }
  return { code: checkinExitCode(outcome), lines: formatCheckinOutcome(outcome, limits) };
}

/** The exit code for a key-entry result (§7 of this pull request's spec). */
function licenseKeyExitCode(result: LicenseKeyResult): number {
  switch (result.kind) {
    case "switched":
    case "switched-unrecorded": // the switch landed; only the record failed
      return 0;
    case "key-without-lease":
      return 3;
    case "no-attempt":
      return 1;
    case "asked": {
      // The check-in client's own table is right for everything an ask can
      // answer — except its 0, which for the key path means "switched", and
      // only a switch answers 0.
      const code = checkinExitCode(result.outcome);
      return code === 0 ? 3 : code;
    }
  }
}

/**
 * Enter a key — the probe-first flow (§2). The shape is refused before
 * anything else; client mode makes no request; everything else runs through
 * the check-in client's own `enterLicenseKey`, whose outcome lines are the
 * check-in's own words. Prints nothing itself.
 */
export async function runLicenseKey(deps: LicenseKeyDeps, keyId: string): Promise<{ code: number; lines: string[] }> {
  warnOnRetiredCheckinKeyValue(deps.config);
  const config = deps.config ?? {};
  if (config.mode === "client") return { code: 1, lines: [CLIENT_MODE_LINE] };
  if (!KEY_ID_PATTERN.test(keyId)) return { code: 1, lines: [BAD_SHAPE_LINE] };
  let result: LicenseKeyResult;
  try {
    result = await enterLicenseKey(deps, keyId, {
      // The ONE configuration writer — strict load, merge, owner-only atomic
      // save. It runs only on a verified reply carrying a lease, and FIRST.
      writeConfigKey: (id) => {
        persistConfigUpdates(deps.configPath, { licenseKey: id });
      },
    });
  } catch (err) {
    // The configuration write itself failed after a verified reply: nothing
    // was switched (the store write never ran) — the could-not-be-stored arm.
    // The try-again sentence is the leaf's ONE definition, composed (#764
    // round 2, part D: the words were a literal here while the command
    // composed them — a near-copy the pin could not see).
    console.error(`[hicortex] license key failed: ${err instanceof Error ? err.message : String(err)}`);
    return { code: 3, lines: [`The key could not be saved — nothing was switched. ${triesAgainLine()}`] };
  }
  if (result.kind === "key-without-lease") return { code: 3, lines: [KEY_WITHOUT_LEASE_LINE] };
  const limits = gatherLicenseStatus({ home: deps.stateDir }).enforcement.state;
  if (result.kind === "switched-unrecorded") {
    return { code: 0, lines: [...formatCheckinOutcome(result.outcome, limits), SWITCHED_UNRECORDED_LINE] };
  }
  const lines = formatCheckinOutcome(result.outcome, limits);
  if (!result.outcome.ok && result.outcome.failure === "unreachable") lines.push(UNREACHABLE_IMPORT_HINT);
  return { code: licenseKeyExitCode(result), lines };
}

/**
 * Clear the entered key — `license key --clear`: the stored license first,
 * then the configuration's key row, BOTH under the check-in's lock (fix
 * round 2: the lock must span the two writes exactly as the key switch's
 * does — released in between, a check-in could find the key still
 * configured, fetch a fresh lease, and once the row is then removed the
 * binding guard lets that lease apply: the clear undone). Keeping the
 * distrust and revocation lists. The installation reads keyless.
 */
export async function clearLicenseKey(stateDir: string, configPath: string): Promise<{ code: number; lines: string[] }> {
  let release: (() => void) | null;
  try {
    release = await acquireCheckinLock(stateDir);
  } catch (err) {
    // #822: the lock file cannot be created — no hold, so nothing is changed.
    if (!(err instanceof StateLockError)) throw err;
    return { code: 1, lines: [`Could not take the check-in lock — nothing was changed. ${err.message}`] };
  }
  if (release === null) {
    return { code: 1, lines: ["Another check-in is running — nothing was changed. Try again in a moment. (busy)"] };
  }
  try {
    // The store first (see clearLeaseStore): a failure here leaves a
    // configured key with no lease — keyless — never a license without its
    // configuration row. The row removal is the ONE configuration writer,
    // strict as always, and INSIDE the same hold.
    clearLeaseStore(stateDir);
    persistConfigUpdates(configPath, { licenseKey: null });
  } finally {
    release();
  }
  return {
    code: 0,
    lines: [
      "The license key and the license were removed — the installation reads keyless.",
      "The distrust and revocation lists were kept.",
      "The license acceptance record is not touched by this command.",
    ],
  };
}

/**
 * Read the request's counts for the command path. The database is opened only
 * when it exists (the command never CREATES one — status's own discipline for
 * a not-yet-started install); an absent database is an empty installation,
 * whose honest counts are zeroes and the config's own spaces. A database that
 * cannot be opened is named once and answered null — no request is made with
 * made-up numbers.
 */
export async function openCheckinCounts(
  config: Record<string, unknown> | null,
  dbPath: string = resolveDbPath(),
): Promise<CheckinCounts | null> {
  if (!existsSync(dbPath)) {
    return { agents: 0, spaces: configSpaceCount(config) };
  }
  try {
    const { initDb } = await import("./db.js");
    const db = initDb(dbPath);
    try {
      return readCheckinCounts(db, config);
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn(
      `[hicortex] license check-in: the database could not be read (${err instanceof Error ? err.message : String(err)}) — no counts were sent and no request was made.`,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// show — the read model, human-readable
// ---------------------------------------------------------------------------

/** Resolve the import argument: an existing file is READ (the emailed
 *  artifact saved to disk), anything else IS the token. Piped stdin is used
 *  when no argument is given. Whitespace is trimmed — a trailing newline is
 *  not a malformed token. */
function resolveTokenInput(arg: string | undefined): string {
  if (arg !== undefined && arg !== "") {
    try {
      return readFileSync(arg, "utf-8").trim();
    } catch {
      // Not a readable file → it is the token itself.
      return arg.trim();
    }
  }
  try {
    const piped = readFileSync(0, "utf-8").trim(); // fd 0 = stdin
    if (piped !== "") return piped;
  } catch {
    /* no piped input (a terminal) — fall through to the usage error */
  }
  throw new LicenseCliError(`${USAGE}\nlicense import needs a token: a file path, a token argument, or a piped line.`);
}

/** "50" / null → the human form of a limit. */
function limitText(value: number | null | undefined): string {
  if (value === null) return "unlimited";
  if (value === undefined) return "table default";
  return String(value);
}

/** One-line warn when config.licenseKey holds a value of the retired
 *  format: it fails the new id shape, so the new path treats it as absent —
 *  it gated nothing before and gates nothing now, but the operator should
 *  know to clear it. */
function warnOnRetiredKeyValue(config: Record<string, unknown>): void {
  const value = config.licenseKey;
  if (typeof value === "string" && value !== "" && !KEY_ID_PATTERN.test(value)) {
    console.warn(
      "[hicortex] config licenseKey holds a value in an unrecognized format — the license path ignores it; clear the row or enter a key to replace it.",
    );
  }
}

/** `license show` — the read model, human-readable. Never fails on a missing
 *  store (exit 0): keyless is a state, not an error. */
function runShow(): void {
  const home = hicortexHome();
  const config = loadConfig();
  warnOnRetiredKeyValue(config);
  const status = currentLeaseStatus(home);
  if (status.unbound) {
    console.log(
      `The license belongs to key ${status.keyId}; the configuration names key ${status.boundKeyId} — it does not apply. Enter the right key, or clear it with hicortex license key --clear.`,
    );
    return;
  }
  if (!status.present) {
    if (configuredKeyId(config) !== null) {
      console.log("Key entered — waiting for the first successful check-in.");
    } else {
      // Fix round 1b, item 2: the clause is ONE definition (the leaf's),
      // spoken in the ACTIVE state of the limits only — the read model's
      // three-valued answer, gathered here (no cycle: the read model does
      // not import this module).
      const block = gatherLicenseStatus({ home });
      const limits = block.enforcement.state;
      console.log(limits === "active" ? `No lease installed — ${FREE_ROW_APPLIES}.` : "No lease installed.");
      // Only where it is true: no key at all (a pending key is the branch above),
      // and not a client or hosted home (their license lives elsewhere). The
      // window line is printed only when the read model provides it — the
      // lines are matched by what they are, never by their position, and the
      // plain "No key configured" lines are not repeated.
      if (!block.client && !block.hosted) {
        console.log("Edition:   Community (no key)");
        for (const line of block.lines) {
          if (line === READ_MODEL_NO_KEY_LINE || line === NO_KEY_LINE_ACTIVE) continue;
          console.log(`           ${line}`);
        }
        console.log(`Key:       enter one with: hicortex license key <key>   (a free key: register at ${LICENSE_REGISTER_URL})`);
      }
    }
    console.log(`Store path (absent): ${leaseStorePath(home)}`);
    return;
  }
  console.log(`Edition:   ${status.claims ? status.claims.edition : "(unresolved)"}`);
  if (status.claims?.limits) {
    console.log(`Spaces:    ${limitText(status.claims.limits.spaces)}`);
  } else {
    console.log("Limits:    the edition's table defaults");
  }
  if (status.refusal !== null) {
    console.log(`Status:    does not verify (${status.refusal}${status.expired ? "; expired" : ""})`);
  } else if (status.expiresAt === null) {
    console.log("Valid:     never expires");
  } else {
    const days = status.daysRemaining === null ? "" : ` (${status.daysRemaining} day${Math.abs(status.daysRemaining) === 1 ? "" : "s"} remaining)`;
    console.log(`Valid:     until ${status.expiresAt}${days}`);
  }
  console.log(`Key id:    ${status.keyId ?? "(none)"}`);
  if (status.distrustedSkids.length > 0) {
    console.log(`Distrust:  ${status.distrustedSkids.join(", ")}`);
  }
  if (status.revokedKeys.length > 0) {
    console.log(`Revoked:   ${status.revokedKeys.join(", ")}`);
  }
  if (status.lastVerifiedAt !== null) {
    console.log(`Verified:  ${status.lastVerifiedAt}`);
  }
}

// ---------------------------------------------------------------------------
// The installer's key answer — the same flow, production-wired
// ---------------------------------------------------------------------------

/**
 * The installer's key question's action (#688 step 4, PR N): the SAME
 * probe-first flow `hicortex license key` runs, wired with the production
 * transport and the on-disk configuration. Called from init's shared install
 * steps through a dynamic import (the installer must not statically import
 * the command family — the family imports the installer's configuration
 * writer), and NEVER fails the install: the outcome rides the summary lines.
 */
export async function runInstallerKeyEntry(stateDir: string, keyId: string): Promise<{ code: number; lines: string[] }> {
  const config = loadConfig();
  return runLicenseKey(
    {
      config,
      stateDir,
      configPath: join(stateDir, "config.json"),
      now: () => new Date(),
      version: checkinVersion(),
      transport: makeCheckinTransport(),
      readCounts: () => openCheckinCounts(config),
    },
    keyId,
  );
}

// ---------------------------------------------------------------------------
// The import — under the check-in's lock, at the command seam
// ---------------------------------------------------------------------------

/** The import command's dependency set: the writer itself is synchronous and
 *  unchanged (the package's exported signatures are a contract for the
 *  issuing service, whose tests compile these sources), so the LOCK lives
 *  here — injected like every other dependency. */
export interface LicenseImportDeps {
  stateDir: string;
  configPath: string;
  now(): Date;
  trustedKeys?: readonly SigningKey[];
  /** The single-flight lock the command holds around the whole import —
   *  default the check-in's own lock. */
  acquireLock?: (stateDir: string) => Promise<(() => void) | null>;
}

/** The import command's outcome: installed (the lines to print), refused
 *  (the thrown-error message), or busy (nothing written, exit 1). */
export type LicenseImportOutcome =
  | { kind: "imported"; lines: string[] }
  | { kind: "refused"; message: string }
  | { kind: "busy" };

const IMPORT_BUSY_LINE =
  "Another check-in is running — nothing was written. Try again in a moment. (busy)";

/**
 * `hicortex license import`'s runner: takes the check-in's single-flight lock
 * AT THE COMMAND SEAM (#688 step 4, PR N, fix round 1) and holds it around
 * the whole synchronous import — everything from the writer's read of the
 * store to its last write — so no check-in can read-modify-write the lease
 * store while an import runs (the one recorded overlap of the merged
 * client). The same lock, the same wait as any attempt; not acquired in time
 * is `busy`: nothing written, exit 1, the line says another check-in is
 * running. The writer keeps its synchronous shape for its other callers.
 */
export async function runLicenseImport(deps: LicenseImportDeps, token: string): Promise<LicenseImportOutcome> {
  const acquire = deps.acquireLock ?? acquireCheckinLock;
  let release: (() => void) | null;
  try {
    release = await acquire(deps.stateDir);
  } catch (err) {
    // #822: the lock file cannot be created — no hold, nothing written. The
    // command's refusal path prints the message and exits non-zero.
    if (!(err instanceof StateLockError)) throw err;
    return { kind: "refused", message: `license import not run — could not take the check-in lock: ${err.message}` };
  }
  if (release === null) {
    return { kind: "busy" };
  }
  try {
    const result = importLeaseToken(deps.stateDir, token, {
      configPath: deps.configPath,
      trustedKeys: deps.trustedKeys,
      now: deps.now(),
    });
    if (!result.ok) {
      return {
        kind: "refused",
        message: `license import refused: ${result.refusal}${result.detail ? ` — ${result.detail}` : ""}`,
      };
    }
    const lines = [
      `Installed a license for key ${result.keyId}.`,
      `Edition:   ${result.claims.edition}`,
    ];
    if (result.claims.limits) {
      lines.push(`Spaces:    ${limitText(result.claims.limits.spaces)}`);
    }
    lines.push(result.expiresAt === null ? "Valid:     never expires" : `Valid:     until ${result.expiresAt}`);
    return { kind: "imported", lines };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// The dispatch
// ---------------------------------------------------------------------------

/** The command runner — cli.ts hands it `process.argv.slice(3)`. */
export async function runLicenseCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined) {
    console.log(USAGE);
    return 0;
  }
  if (sub === "check-in" && rest.length === 0) {
    const home = hicortexHome();
    const config = loadConfig();
    const result = await runLicenseCheckin({
      config,
      stateDir: home,
      now: () => new Date(),
      version: checkinVersion(),
      transport: makeCheckinTransport(),
      readCounts: () => openCheckinCounts(config),
    });
    for (const line of result.lines) console.log(line);
    return result.code;
  }
  if (sub === "check-in") {
    throw new LicenseCliError(`${USAGE}\nlicense check-in takes no arguments.`);
  }
  if (sub === "key") {
    if (rest.length === 1 && rest[0] === "--clear") {
      const home = hicortexHome();
      const result = await clearLicenseKey(home, join(home, "config.json"));
      for (const line of result.lines) console.log(line);
      return result.code;
    }
    if (rest.length === 1) {
      const home = hicortexHome();
      const config = loadConfig();
      const result = await runLicenseKey(
        {
          config,
          stateDir: home,
          configPath: join(home, "config.json"),
          now: () => new Date(),
          version: checkinVersion(),
          transport: makeCheckinTransport(),
          readCounts: () => openCheckinCounts(config),
        },
        rest[0],
      );
      for (const line of result.lines) console.log(line);
      return result.code;
    }
    if (rest.length === 0) {
      console.log(KEY_HELP);
      return 1;
    }
    throw new LicenseCliError(`${USAGE}\nlicense key takes one argument: the key, or --clear.`);
  }
  if (sub === "accept" && rest.length === 0) {
    const { record, wrote } = acceptLicense(hicortexHome());
    console.log(licenseAcceptLine());
    if (!wrote) console.log(`Already accepted on ${record.at} — the first date stands.`);
    return 0;
  }
  if (sub === "accept") {
    throw new LicenseCliError(`${USAGE}\nlicense accept takes no arguments.`);
  }
  if (sub === "show" && rest.length === 0) {
    runShow();
    return 0;
  }
  if (sub === "show") {
    throw new LicenseCliError(`${USAGE}\nlicense show takes no arguments.`);
  }
  if (sub === "import" && rest.length <= 1) {
    const home = hicortexHome();
    const token = resolveTokenInput(rest[0]);
    // The lock is the COMMAND's (see runLicenseImport): the writer stays
    // synchronous, and the command holds the check-in's lock around it.
    const outcome = await runLicenseImport(
      { stateDir: home, configPath: join(home, "config.json"), now: () => new Date() },
      token,
    );
    if (outcome.kind === "refused") {
      throw new LicenseCliError(outcome.message);
    }
    if (outcome.kind === "busy") {
      console.log(IMPORT_BUSY_LINE);
      return 1;
    }
    for (const line of outcome.lines) console.log(line);
    return 0;
  }
  if (sub === "import") {
    throw new LicenseCliError(`${USAGE}\nlicense import takes a token: a file path, a token argument, or a piped line.`);
  }
  throw new LicenseCliError(`${USAGE}\nunknown license subcommand "${sub}".`);
}
