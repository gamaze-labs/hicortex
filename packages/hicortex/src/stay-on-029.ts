/**
 * #799 — the way back: `hicortex stay-on-029` returns an install that moved
 * to 0.30 to the newest 0.29.x.
 *
 * Setting `updateChannel` in config.json is NOT enough on its own: the key
 * is read when the installer WRITES the daemon's and the nightly's
 * ExecStart, so an install that only edits the file keeps running whatever
 * spec its units already name. The command therefore does BOTH, through the
 * installer's own functions:
 *
 *   1. sets `updateChannel` to "0.29" in config.json — the way the package
 *      writes that file (every other key preserved);
 *   2. regenerates the scheduled units: server mode the daemon and the
 *      nightly timer, client mode the capture timer — so that what runs
 *      next is `@gamaze/hicortex@0.29` (npm resolves the line to the newest
 *      0.29.x).
 *
 * ONE exported function is the way back (#799): anything that returns an
 * install to 0.29 calls `runStayOn029` — the CLI command is a thin
 * delegation (pinned by test), and a later caller can reuse the function.
 *
 * Idempotent: when the key is already set and the units already name the
 * 0.29 line, the second run changes nothing and says so. It prints what it
 * did, the exact commands that undo it, and what happens to a daemon that
 * is running at that moment (it keeps its loaded code until it restarts,
 * with the restart named). A failing step is named, exits non-zero, and
 * leaves a working spec behind (the unit files are written before they are
 * enabled).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { hicortexHome } from "./paths.js";
import {
  installConsolidationTimer,
  installClientCaptureTimer,
  installDaemon,
  loadConfigStrict,
  persistConfigUpdates,
  removeCaptureWatchdogTimer,
  resolveBinaryArgs,
  resolveConsolidationHours,
  type UnitInstallResult,
} from "./init.js";
import { isLocalServerUrl } from "./claude-desktop.js";
import { STAY_ON_029_CHANNEL } from "./stay-on-029-notice.js";

/** The npm spec the regenerated units name on an npx-thin install. */
const DESIRED_SPEC = `@gamaze/hicortex@${STAY_ON_029_CHANNEL}`;

/**
 * What the regenerated units are expected to name. An npx-thin install (the
 * common case, and the one the pin is about): the 0.29 spec. A GLOBAL-BINARY
 * install: its absolute binary path — the installer never writes a spec
 * there, and the package updates only by hand, so the pin is the config key
 * (and the command says so).
 */
function expectedUnitMarker(): string {
  const args = resolveBinaryArgs();
  return args.includes(DESIRED_SPEC) ? DESIRED_SPEC : args[0];
}

/** The unit files this platform's installer writes, per mode — the spec
 *  lives in the daemon unit and the nightly service (Linux) or the two
 *  plists (macOS). Used for the idempotence check and the post-verify. */
function unitFiles(mode: "server" | "client"): string[] {
  const os = platform();
  if (os === "darwin") {
    const plistDir = join(homedir(), "Library", "LaunchAgents");
    const nightly = join(plistDir, "com.gamaze.hicortex-nightly.plist");
    return mode === "server" ? [join(plistDir, "com.gamaze.hicortex.plist"), nightly] : [nightly];
  }
  const unitDir = join(homedir(), ".config", "systemd", "user");
  const nightly = join(unitDir, "hicortex-nightly.service");
  return mode === "server" ? [join(unitDir, "hicortex.service"), nightly] : [nightly];
}

/** True when a unit file exists and already names what the install's units
 *  are expected to run (the 0.29 spec, or a global binary's path). */
function namesDesiredSpec(path: string, marker: string): boolean {
  try {
    return readFileSync(path, "utf-8").includes(marker);
  } catch {
    return false;
  }
}

/** What restarts a running daemon on this platform (the command says it;
 *  it never restarts anything itself — that stays an operator's call). */
function daemonRestartCommand(): string {
  return platform() === "darwin"
    ? `launchctl kickstart -k gui/$(id -u)/com.gamaze.hicortex`
    : `systemctl --user restart hicortex.service`;
}

/**
 * The way back (#799): return an install to the newest 0.29.x. Returns the
 * process exit code: 0 when the install now stays on 0.29 (or already did),
 * 1 when a step failed — with the step named, and the spec files that WERE
 * written left in place.
 */
export async function runStayOn029(): Promise<number> {
  const configPath = join(hicortexHome(), "config.json");

  // 1. Read the install's configuration (a missing file seeds {} — the
  //    command may run before any init; malformed is a named failure).
  let config: Record<string, unknown>;
  try {
    config = loadConfigStrict(configPath).config;
  } catch (err) {
    console.error(`✗ Could not read the configuration: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // 2. Mode: a client install points at a REMOTE server (a local URL is a
  //    server reusing an already-running local daemon — the installer's own
  //    distinction). A client regenerates its capture timer; a server the
  //    daemon and the nightly timer.
  const serverUrl = typeof config.serverUrl === "string" ? config.serverUrl : undefined;
  const mode: "server" | "client" = serverUrl && !isLocalServerUrl(serverUrl) ? "client" : "server";

  // 3. Idempotence: the key set and every unit file already naming what
  //    this install's units run — nothing to do, and say so.
  const files = unitFiles(mode);
  const marker = expectedUnitMarker();
  if (config.updateChannel === STAY_ON_029_CHANNEL && files.every((f) => namesDesiredSpec(f, marker))) {
    console.log(`Already staying on 0.29 — the ${mode === "client" ? "capture timer" : "daemon and nightly"} already run ${marker}. Nothing to do.`);
    printUndo(configPath, config.updateChannel);
    return 0;
  }

  const previous = typeof config.updateChannel === "string" ? config.updateChannel : undefined;
  let failed = false;

  // 4. Set the channel — the way the package writes the file (strict load,
  //    every other key preserved, owner-only atomic write).
  try {
    persistConfigUpdates(configPath, { updateChannel: STAY_ON_029_CHANNEL });
    console.log(`✓ updateChannel set to "${STAY_ON_029_CHANNEL}" in ${configPath}`);
  } catch (err) {
    console.error(`✗ Could not set updateChannel: ${err instanceof Error ? err.message : String(err)}`);
    return 1; // nothing regenerated — the install keeps its current spec
  }
  // The marker is re-read AFTER the key is set: what the regeneration is
  // about to write is resolved from the config the run just pinned (the
  // pre-write value would still fall to auto-detect on a first run).
  const regenerateMarker = expectedUnitMarker();

  // 5. Regenerate the scheduled units, through the installer's own
  //    functions (the key is read at write time, so this is what makes the
  //    return real). A failed ENABLE is a named failure; the unit file was
  //    still written, so a working spec is left behind either way.
  removeCaptureWatchdogTimer();
  const results: Array<{ step: string; result: UnitInstallResult }> = [];
  if (mode === "server") {
    results.push({ step: "the daemon", result: installDaemon() });
    results.push({ step: "the nightly timer", result: installConsolidationTimer(resolveConsolidationHours("server")) });
  } else {
    results.push({ step: "the capture timer", result: installClientCaptureTimer(resolveConsolidationHours("client")) });
  }
  for (const { step, result } of results) {
    if (result.ok) {
      console.log(`✓ Regenerated ${step} → ${regenerateMarker} (${result.files.join(", ")})`);
    } else {
      failed = true;
      console.error(`✗ Regenerating ${step} did not fully install (the unit file was written): enable it manually with: ${result.manualCommand}`);
    }
  }

  // 6. Verify what is on disk actually names what this install's units run.
  for (const f of files) {
    if (!namesDesiredSpec(f, regenerateMarker)) {
      failed = true;
      console.error(`✗ ${f} does not name ${regenerateMarker} — re-run this command, or run: npx @gamaze/hicortex init`);
    }
  }

  if (!failed) {
    console.log(`\nThis install returns to the newest 0.29.x on its next scheduled run.`);
    if (mode === "server") {
      // A daemon that is RUNNING keeps its loaded code until it restarts —
      // the units changed, the process did not. The restart is named, never
      // done by this command.
      console.log(`A daemon that is running keeps its loaded code until it restarts — restart it with: ${daemonRestartCommand()}`);
    }
  }
  printUndo(configPath, previous);
  return failed ? 1 : 0;
}

/** The exact commands that return the install to its previous channel. */
function printUndo(configPath: string, previous: string | undefined): void {
  const restore =
    previous !== undefined
      ? `jq --arg c '${previous}' '.updateChannel=$c' ${configPath}`
      : `jq 'del(.updateChannel)' ${configPath}`;
  console.log(`\nTo go back to the previous channel instead:`);
  console.log(`  ${restore} > ${configPath}.new && mv ${configPath}.new ${configPath}`);
  console.log(`  npx @gamaze/hicortex init    # rewrites the daemon and nightly with that channel`);
}
