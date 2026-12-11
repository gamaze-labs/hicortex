/**
 * #688 step 4 (PR N) — the licence ACCEPTANCE: the record, its writers, its
 * one link constant, and the detection of an installation that never accepted.
 *
 * The record is `state.json` → `licenseAccepted: { version, at }` — the check-in
 * client already READS it (the request's `license_accepted` field is the
 * literal string only for this exact shape). This module owns the writing and
 * the wording, shared by the two surfaces that produce them:
 *
 *   - `init` — the by-installing line every install prints, and the record
 *     itself only when that run created the home (re-running the installer
 *     over an existing home is the documented way to reconfigure; it must not
 *     re-date an acceptance the operator already made);
 *   - `hicortex license accept` — the same record by hand, idempotent (a
 *     second run keeps the first date).
 *
 * NOTHING here enforces anything: a non-accepting installation may do
 * everything. A client-mode installation accepts locally too — nothing is
 * sent anywhere but the check-in's field.
 *
 * WHERE THE TEXT LIVES: the package carries the licence as `LICENSE` beside
 * its own manifest (listed in `files`, byte-identical to the repository's root
 * file), so a package built from main has it. A package built before that
 * change, or a source tree without the file, does not. Both lines this module
 * builds therefore name the BUNDLED file's path FIRST when the installed
 * package has one — located the way the version is read, one level up from the
 * running code — and the repository's URL second; with no bundled file they
 * name the URL only.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadState, updateState } from "./state.js";

/**
 * The one licence-acceptance string the wire knows (the check-in request's
 * `license_accepted` literal — `buildCheckinPayload` normalizes to exactly
 * this). ONE definition: the check-in client imports it from here.
 */
export const LICENSE_ACCEPTANCE_VERSION = "Hicortex License 1.0";

/**
 * The licence's canonical public address — the website's licence page (PR R,
 * release-checklist items 1 and 2: the acceptance line must never name one
 * licence and link to another; the repository's licence file only matched
 * once the public repository carried the new text). The page must resolve on
 * release day — that check is the release's, not a test's.
 */
export const LICENSE_URL = "https://hicortex.gamaze.com/license";

/**
 * #688 step 4 (PR Q, ruling I): the website's changelog page — the address
 * the console's what-changed banner links. Defined HERE, beside the licence
 * text's own address, so the read model carries both from one place and no
 * surface ever writes either address again.
 */
export const LICENSE_WHATS_CHANGED_URL = "https://hicortex.gamaze.com/docs/changelog.html";

/**
 * The website's contact page — the address the console's plan overlay links for
 * the Enterprise plan (the site's own contact buttons point at the same page;
 * no email address is exposed). Defined HERE with the other two addresses so
 * the read model carries it from one place; the page holds no address literal.
 */
export const LICENSE_CONTACT_URL = "https://hicortex.gamaze.com/legal/contact.html";

/**
 * The website's free-key sign-up page — the address the console's plan overlay
 * links for the Registered plan. Defined here with the other addresses so the
 * read model carries it from one place; the page holds no address literal. The
 * page answers 404 until the site switches sign-up on.
 */
export const LICENSE_REGISTER_URL = "https://hicortex.gamaze.com/register";

/** The record as it is stored (and as `state.json` types it). */
export interface LicenseAcceptanceRecord {
  version: string;
  at: string;
}

/** True when a stored value IS the record (the shape the check-in sends). */
function isAcceptanceRecord(value: unknown): value is LicenseAcceptanceRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.version === LICENSE_ACCEPTANCE_VERSION && typeof v.at === "string" && !Number.isNaN(Date.parse(v.at));
}

/**
 * The bundled licence file's path — a file named `LICENSE` beside the
 * package's own manifest, the directory the version is read from — or null
 * when the installed package has none (every package built before the release
 * that bundles it). `pkgDir` is injectable so the both-cases tests can point
 * at a temporary package folder.
 */
export function bundledLicensePath(pkgDir: string = join(__dirname, "..")): string | null {
  const candidate = join(pkgDir, "LICENSE");
  try {
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** `Accepted the Hicortex License 1.0. Read it: …` — the accept command's line. */
export function licenseAcceptLine(pkgDir: string = join(__dirname, "..")): string {
  const bundled = bundledLicensePath(pkgDir);
  return bundled !== null
    ? `Accepted the ${LICENSE_ACCEPTANCE_VERSION}. Read it: ${bundled}. Online: ${LICENSE_URL}.`
    : `Accepted the ${LICENSE_ACCEPTANCE_VERSION}. Read it: ${LICENSE_URL}.`;
}

/** The pointer a re-run of the installer prints over an existing home that has
 *  not accepted — it states no acceptance, it names the two ways forward. */
export function acceptancePointerLine(): string {
  return `The ${LICENSE_ACCEPTANCE_VERSION} has not been accepted on this installation yet — run \`hicortex license accept\` (or accept in the console). To decline, run \`hicortex stay-on-029\`.`;
}

/** `By installing you accept the Hicortex License 1.0 — …` — the installer's summary line. */
export function installerAcceptanceLine(pkgDir: string = join(__dirname, "..")): string {
  const bundled = bundledLicensePath(pkgDir);
  return bundled !== null
    ? `By installing you accept the ${LICENSE_ACCEPTANCE_VERSION} — ${bundled}. Online: ${LICENSE_URL}.`
    : `By installing you accept the ${LICENSE_ACCEPTANCE_VERSION} — ${LICENSE_URL}.`;
}

/**
 * The record, when state.json carries one — the validated shape only (any
 * other stored value reads as no acceptance, exactly as the check-in's
 * normalizer treats it).
 */
export function licenseAcceptedRecord(stateDir: string): LicenseAcceptanceRecord | null {
  const stored = loadState(stateDir).licenseAccepted;
  return isAcceptanceRecord(stored) ? stored : null;
}

/**
 * Write the record through the existing state writer (read-modify-write;
 * unchanged). IDEMPOTENT: when a valid record is already there it is kept
 * byte-for-byte — a second run never re-dates a first acceptance. Returns
 * the record and whether THIS call wrote it.
 */
export function acceptLicense(stateDir: string, now: Date = new Date()): { record: LicenseAcceptanceRecord; wrote: boolean } {
  const existing = licenseAcceptedRecord(stateDir);
  if (existing !== null) return { record: existing, wrote: false };
  const record: LicenseAcceptanceRecord = { version: LICENSE_ACCEPTANCE_VERSION, at: now.toISOString() };
  updateState((state) => {
    // Re-check under the writer's own read: only a still-absent (or invalid)
    // value is replaced, so the write itself keeps the first date even under
    // a race.
    if (isAcceptanceRecord(state.licenseAccepted)) return;
    state.licenseAccepted = record;
  }, stateDir);
  return { record: licenseAcceptedRecord(stateDir) ?? record, wrote: true };
}

/**
 * "An existing installation that has not accepted" — the detection the later
 * surfaces (status, doctor, the console) will show a line for: a home with NO
 * record where the configuration, the state file or the database exists and
 * THIS process created none of them. A home this process is creating (the
 * installer's own writes) is never it, and neither is a home that already
 * accepted.
 */
export function needsLicenseAcceptance(input: {
  stateDir: string;
  /** Default `<stateDir>/config.json`. */
  configPath?: string;
  /** Default `<stateDir>/hicortex.db` (the canonical location — pass it when the install keeps its database elsewhere). */
  dbPath?: string;
  /** Which of the three files THIS process created (the installer passes what it wrote). */
  createdHere?: { config?: boolean; state?: boolean; db?: boolean };
}): boolean {
  if (licenseAcceptedRecord(input.stateDir) !== null) return false;
  const createdHere = input.createdHere ?? {};
  const preExisting = (path: string | undefined, created: boolean | undefined): boolean => {
    if (created) return false;
    if (path === undefined) return false;
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  };
  return (
    preExisting(input.configPath ?? join(input.stateDir, "config.json"), createdHere.config) ||
    preExisting(join(input.stateDir, "state.json"), createdHere.state) ||
    preExisting(input.dbPath ?? join(input.stateDir, "hicortex.db"), createdHere.db)
  );
}
