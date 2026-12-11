/**
 * Hicortex init — detect existing setup and configure for CC.
 *
 * Detection:
 *   1. Local HC server running (localhost:8787)
 *   2. Remote HC server (HICORTEX_SERVER_URL — any reachable host:port)
 *   3. OC plugin installed (~/.openclaw/openclaw.json)
 *   4. CC MCP already registered (~/.claude/settings.json)
 *   5. Hermes present (~/.hermes) / Pi present (~/.pi/agent) /
 *      opencode present (~/.config/opencode or ~/.local/share/opencode) /
 *      Claude Desktop present (macOS ~/Library/Application Support/Claude,
 *      Windows %APPDATA%\Claude)
 *   6. Existing DB (~/.hicortex/ or ~/.openclaw/data/)
 *
 * Actions:
 *   - Install persistent daemon (launchd/systemd)
 *   - Register MCP server in CC settings
 *   - Install CC SessionStart hook for query-time lessons
 *   - Offer the Claude Desktop stdio MCP entry (opt-in, #381)
 *   - Strip old static CLAUDE.md learnings block if present
 *   - Remove legacy pre-0.10 CC commands (/learn, /hicortex-activate) if present
 *
 * Two flows, ONE set of install steps (#670): the terminal flow (runInit —
 * detect, report, ask, install) and the interview flow (`init plan` /
 * `init apply` — an agent relays the questions, the person answers in the
 * conversation). Both end in executeInstall(); the decisions live as data in
 * install-questions.ts, so the flows cannot drift.
 */

import { hicortexHome } from "./paths.js";
import { fetchNoRedirect } from "./request.js";
import { writeLocalhostBypassMarker } from "./localhost-bypass.js";
// A separate import line on purpose: the localhost-bypass unit test pins the
// line above as the marker-wiring guard.
import { localhostBypassMarkerPath } from "./localhost-bypass.js";
import { sendLifecycleEvent } from "./telemetry.js";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync, symlinkSync, rmSync, renameSync, readlinkSync, chownSync, unlinkSync } from "node:fs";
import { join, dirname, basename, isAbsolute, resolve } from "node:path";
import { homedir, platform, arch } from "node:os";
import { execSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { ask, answerText, NO_ANSWER } from "./ask.js";
import { readCcMcpRegistration } from "./cc-registration.js";
import { removeLessonsBlock } from "./claude-md.js";
import {
  desktopConfigDir,
  resolveDesktopNpxPath,
  buildDesktopServerEntry,
  isLocalServerUrl,
  writeDesktopServerConfig,
  type DesktopServerEntry,
} from "./claude-desktop.js";
import { parseHours, readNonNegativeConfig } from "./config-read.js";
import { DEFAULT_FIRST_RUN_LOOKBACK_DAYS } from "./calibration.js";
import { resolveNightlyTimeBudgetMinutes } from "./run-deadline.js";
import { sanitizeAgentId } from "./identity-store.js";
import { DEFAULT_BIND_HOST, DEFAULT_SERVER_PORT } from "./server-defaults.js";
import { acceptLicense, acceptancePointerLine, installerAcceptanceLine, licenseAcceptedRecord } from "./license-acceptance.js";
import { ensureHomeCreatedRecord, installationExists } from "./home-record.js";
import {
  HARNESS_IDS,
  OPENCLAW_INSTALL_COMMAND,
  applyModelDecision,
  buildModelOptions,
  defaultModelIndex,
  describeModel,
  formatModelMenu,
  formatProblem,
  isModelConfigured,
  mergeFlagsIntoAnswers,
  modelOutcomeLines,
  parseHarnessList,
  planData,
  renderPlan,
  renderResult,
  resultStatus,
  validateAnswers,
  type ApplyFlags,
  type ConfiguredModel,
  type HarnessConnection,
  type HarnessId,
  type InstallFacts,
  type InstallOutcome,
  type ModelDecision,
  type ModelDetection,
  type Problem,
  type ResolvedInstall,
} from "./install-questions.js";
import type { DomainDef } from "./types.js";

const HICORTEX_HOME = hicortexHome();

/** This package's version, for the install lifecycle ping (0.15.2). */
function pkgVersion(): string {
  try {
    return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")).version as string;
  } catch {
    return "0.0.0";
  }
}

/** Read the just-written config so the install ping honours an opt-out. */
function readHomeConfig(home: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(home, "config.json"), "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
const CC_SETTINGS = join(homedir(), ".claude", "settings.json");
const CC_COMMANDS_DIR = join(homedir(), ".claude", "commands");
const OC_CONFIG = join(homedir(), ".openclaw", "openclaw.json");
const HERMES_HOME = process.env.HERMES_HOME || join(homedir(), ".hermes");
/** Pi's agent dir — its presence means Pi is installed and will load extensions. */
const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
/** opencode's config/data dirs — either present means opencode is installed. */
const OPENCODE_CONFIG_DIR = join(homedir(), ".config", "opencode");
const OPENCODE_DATA_DIR = join(homedir(), ".local", "share", "opencode");

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

interface DetectionResult {
  localServer: boolean;
  localServerUrl?: string;
  remoteServer: boolean;
  remoteServerUrl?: string;
  ocPlugin: boolean;
  ccMcpRegistered: boolean;
  /** Claude Code is installed (~/.claude dir or a `claude` binary). */
  ccFound: boolean;
  hermesFound: boolean;
  piFound: boolean;
  opencodeFound: boolean;
  desktopFound: boolean;
  desktopDir?: string;
  /** OpenClaw is installed (~/.openclaw/openclaw.json exists) — a plan fact (#670); init installs no OC plugin itself. */
  ocFound: boolean;
  existingDb: boolean;
  dbPath?: string;
  memoryCount?: number;
}

async function detect(): Promise<DetectionResult> {
  const result: DetectionResult = {
    localServer: false,
    remoteServer: false,
    ocPlugin: false,
    ccMcpRegistered: false,
    ccFound: false,
    hermesFound: false,
    piFound: false,
    opencodeFound: false,
    desktopFound: false,
    ocFound: false,
    existingDb: false,
  };

  // Check local server. /health/detail carries the diagnostics (memories,
  // version, llm) — /health itself is the public minimal {status:"ok"} probe
  // (#253). localhost bypasses auth, so co-located detect gets the fields.
  try {
    const resp = await fetch(`http://127.0.0.1:${DEFAULT_SERVER_PORT}/health/detail`, {
      signal: AbortSignal.timeout(2000),
    });
    if (resp.ok) {
      result.localServer = true;
      result.localServerUrl = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
      const data = await resp.json() as { memories?: number };
      result.memoryCount = data.memories;
    }
  } catch { /* not running */ }

  // Check remote server (env var). detect() runs BEFORE any config/token
  // exists, so this MUST use the PUBLIC /health probe (liveness only) —
  // /health/detail sits behind the auth middleware and would 401 on any
  // authed remote server, making a healthy remote look "unreachable" and
  // silently mis-routing the install branch (#253 CR fix). The memory count
  // is not available on the public probe; the local-server path above still
  // gets it via localhost-bypassed /health/detail.
  const remoteUrl = process.env.HICORTEX_SERVER_URL;
  if (remoteUrl && !result.localServer) {
    try {
      const resp = await fetch(`${remoteUrl}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (resp.ok) {
        result.remoteServer = true;
        result.remoteServerUrl = remoteUrl;
      }
    } catch { /* not reachable */ }
  }

  // Check Hermes
  result.hermesFound = existsSync(HERMES_HOME);

  // Check Pi (~/.pi/agent — the dir Pi loads extensions from)
  result.piFound = existsSync(PI_AGENT_DIR);

  // Check opencode (~/.config/opencode or ~/.local/share/opencode — its
  // global plugins dir / session store; it auto-loads ~/.config/opencode/plugins/)
  result.opencodeFound = existsSync(OPENCODE_CONFIG_DIR) || existsSync(OPENCODE_DATA_DIR);

  // Check Claude Desktop (#381 — macOS ~/Library/Application Support/Claude,
  // Windows %APPDATA%\Claude; Linux has no Desktop build → null → skip
  // silently). Detection is the DIRECTORY: the config file may not exist
  // yet, and creating it fresh is exactly what the Desktop setup step does.
  const desktopDir = desktopConfigDir();
  if (desktopDir && existsSync(desktopDir)) {
    result.desktopFound = true;
    result.desktopDir = desktopDir;
  }

  // Check OC plugin
  try {
    const raw = readFileSync(OC_CONFIG, "utf-8");
    const config = JSON.parse(raw);
    const entries = config?.plugins?.entries ?? {};
    const installs = config?.plugins?.installs ?? {};
    result.ocPlugin = "hicortex" in entries || "hicortex" in installs || "hicortex-memory" in entries;
  } catch { /* no OC config */ }
  result.ocFound = existsSync(OC_CONFIG);

  // Check CC MCP registration — both CC files (claude mcp add writes
  // ~/.claude.json, not settings.json) through the reader `status` shares.
  result.ccMcpRegistered = readCcMcpRegistration(homedir()).registered;

  // Claude Code installed? The installer writes its config either way (the
  // MCP entry + hooks) so everything is ready when it arrives — the Actions
  // summary discloses that when it is not here (#664/#670). Same binary
  // lookup the model menu uses; imported lazily like persistLlmConfig does.
  const { findClaudeBinary } = await import("./llm.js");
  result.ccFound = existsSync(join(homedir(), ".claude")) || findClaudeBinary() !== null;

  // Check existing DB
  const canonicalDb = join(HICORTEX_HOME, "hicortex.db");
  const legacyDb = join(homedir(), ".openclaw", "data", "hicortex.db");
  if (existsSync(canonicalDb)) {
    result.existingDb = true;
    result.dbPath = canonicalDb;
  } else if (existsSync(legacyDb)) {
    result.existingDb = true;
    result.dbPath = legacyDb;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** What `claude mcp list` said about the hicortex entry once init wrote it. "unverifiable" = no claude CLI to ask. */
export type CcMcpVerification = "connected" | "registered" | "missing" | "unverifiable";

/** What the Claude Code MCP registration did — for the RESULT block (#670); null when nothing was written. */
export interface CcMcpRegistration {
  via: "claude-cli" | "direct";
  /** The file CC reads the entry from (~/.claude.json — written by the claude CLI, or by init's fallback). */
  file: string;
  /** The outcome of the post-write verification — what the RESULT block relays, never the intent. */
  verified: CcMcpVerification;
}

/**
 * The RESULT block's Claude Code line for the MCP entry: what was written AND
 * whether `claude mcp list` confirmed it. The step log says this while the
 * install runs; the RESULT block is what an agent relays, so it must carry
 * the same truth — a registration that was written but not confirmed must
 * not read as "registered". Pure.
 */
export function ccMcpResultLine(reg: CcMcpRegistration): string {
  const how = reg.via === "claude-cli" ? "via claude mcp add" : `directly to ${reg.file}`;
  switch (reg.verified) {
    case "connected":
      return "MCP registered — confirmed by claude mcp list (connected)";
    case "registered":
      return "MCP registered — claude mcp list shows it; restart Claude Code to connect";
    case "missing":
      return `MCP written ${how} but NOT confirmed by claude mcp list — run it; if hicortex is absent, re-run init apply`;
    case "unverifiable":
      return `MCP written ${how}; could not verify (claude CLI not found) — run claude mcp list after installing Claude Code`;
  }
}

function registerCcMcp(serverUrl: string): CcMcpRegistration | null {
  const claudeJsonPath = join(homedir(), ".claude.json");
  let via: CcMcpRegistration["via"] = "claude-cli";
  try {
    // Remove existing entry first (idempotent — ignore if not found)
    try { execSync("claude mcp remove hicortex 2>/dev/null", { encoding: "utf-8", stdio: "pipe" }); } catch { /* not found */ }
    // Use claude CLI to register — it knows the correct config format and location
    execSync(
      `claude mcp add hicortex --transport sse ${serverUrl}/sse`,
      { encoding: "utf-8", stdio: "pipe" }
    );
    console.log(`  ✓ Registered MCP server via claude CLI`);
  } catch (err) {
    via = "direct";
    // Fallback: write directly to ~/.claude.json (where CC reads MCP servers)
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`  ⚠ claude CLI registration failed (${msg}), writing ~/.claude.json directly`);

    let config: Record<string, unknown> = {};
    if (existsSync(claudeJsonPath)) {
      try {
        config = JSON.parse(readFileSync(claudeJsonPath, "utf-8"));
      } catch {
        console.log(`  ⚠ ${claudeJsonPath} exists but is not valid JSON — skipping MCP registration. Fix the file, then re-run init or run: claude mcp add hicortex --transport sse ${serverUrl}/sse`);
        return null;
      }
    }

    if (!config.mcpServers) config.mcpServers = {};
    (config.mcpServers as Record<string, unknown>).hicortex = {
      type: "sse",
      url: `${serverUrl}/sse`,
    };

    writeFileSync(claudeJsonPath, JSON.stringify(config, null, 2));
    console.log(`  ✓ Registered MCP server in ${claudeJsonPath}`);
  }

  // Add MCP tool permissions to settings.json so users don't get prompted
  allowHicortexTools();

  // Post-install verification (finding #5): a registration that wrote files
  // but didn't actually take can still look "done". Best-effort confirm and,
  // either way, tell the user exactly how to check — and hand the outcome to
  // the RESULT block, which must not claim more than this saw.
  return { via, file: claudeJsonPath, verified: verifyCcMcp() };
}

/**
 * Classify `claude mcp list` output for the hicortex entry. Pure (testable):
 *   - "missing"    — hicortex not listed → registration didn't take
 *   - "connected"  — listed AND reachable (✓/✔/Connected shown)
 *   - "registered" — listed but connection not confirmed (server down / not restarted)
 */
export function parseMcpListStatus(mcpListOutput: string): "connected" | "registered" | "missing" {
  // `claude mcp list` prints one line per server: "hicortex: <url> (SSE) - <status>".
  // Anchor on the "hicortex:" line prefix (not a bare word match) so a
  // differently-named MCP like "hicortex-foo" can't be mistaken for our entry,
  // and read status from THAT line only.
  const line = mcpListOutput.split(/\r?\n/).find((l) => /^\s*hicortex:/.test(l));
  if (!line) return "missing";
  return /(✓|✔|connected)/i.test(line) ? "connected" : "registered";
}

/**
 * Best-effort post-install check that the hicortex MCP is actually registered
 * (and, when reachable, connected). NEVER fails init — if the claude CLI is
 * absent (e.g. registration went via the ~/.claude.json fallback), we can't
 * query it, so we just tell the user how to confirm. Returns what it saw so
 * the RESULT block reports the outcome, not the intent. Closes the "looks
 * configured but isn't, with no verification" gap.
 */
function verifyCcMcp(): CcMcpVerification {
  let out: string;
  try {
    out = execSync("claude mcp list", { encoding: "utf-8", stdio: "pipe" });
  } catch {
    console.log("  ℹ After restarting Claude Code, confirm with `claude mcp list` (hicortex should show ✓ Connected).");
    return "unverifiable";
  }
  const status = parseMcpListStatus(out);
  switch (status) {
    case "connected":
      console.log("  ✓ Verified: hicortex MCP registered and connected");
      break;
    case "registered":
      console.log("  ✓ Verified: hicortex MCP registered — restart Claude Code, then `claude mcp list` should show it Connected");
      break;
    case "missing":
      console.log("  ⚠ Could NOT confirm the hicortex MCP registration — run `claude mcp list`; if it's absent, re-run init.");
      break;
  }
  return status;
}

/** What the CC tool-permission step did: `wrote` is true only when the rule was added (a re-init finds it present). */
interface CcPermsResult {
  file: string | null;
  wrote: boolean;
  skipped?: string;
}

function allowHicortexTools(): CcPermsResult {
  // Only EDIT an existing CC settings file — never invent one. On a host with
  // no CC client (a server, or a Hermes-only box) ~/.claude/settings.json is
  // absent; creating a stub there is wrong, and the earlier mkdir+write was the
  // ENOENT throw on a host with no CC client. Without this entry CC just PROMPTS before
  // tool use instead of auto-allowing — the MCP still works either way.
  if (!existsSync(CC_SETTINGS)) {
    console.log(
      `  ℹ ${CC_SETTINGS} not found — skipping CC tool permissions (no CC client here; ` +
      `the MCP works, CC will ask before tool use).`
    );
    return { file: null, wrote: false, skipped: `${CC_SETTINGS} not found (no CC client here)` };
  }
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(readFileSync(CC_SETTINGS, "utf-8"));
  } catch {
    console.log(`  ⚠ ${CC_SETTINGS} exists but is not valid JSON — skipping tool permissions. Fix the file, then re-run init or add "mcp__hicortex__*" to permissions.allow manually.`);
    return { file: null, wrote: false, skipped: `${CC_SETTINGS} is not valid JSON` };
  }

  if (!settings.permissions) settings.permissions = {};
  const perms = settings.permissions as Record<string, unknown>;
  if (!perms.allow) perms.allow = [];
  const allow = perms.allow as string[];

  const rule = "mcp__hicortex__*";
  if (!allow.includes(rule)) {
    allow.push(rule);
    writeFileSync(CC_SETTINGS, JSON.stringify(settings, null, 2));
    console.log(`  ✓ Added Hicortex tool permissions to ${CC_SETTINGS}`);
    return { file: CC_SETTINGS, wrote: true };
  }
  return { file: CC_SETTINGS, wrote: false };
}

function cleanupLegacyCcCommands(): void {
  // Pre-0.10 installs wrote two CC slash commands that are now RETIRED:
  //   - /learn            : manual immediate ingest. Capture has been automatic
  //                         (nightly-from-logs) since 0.9; hicortex_ingest
  //                         remains for *explicitly requested* learnings, but
  //                         no longer warrants a slash command.
  //   - /hicortex-activate : registered a commercial license key. licenseKey
  //                         gates nothing now (the per-install auth TOKEN is
  //                         the credential, auto-generated at init), so the
  //                         command is dead.
  // Remove stale copies so upgraders don't keep dead commands. Idempotent —
  // a best-effort cleanup of our own files; never throws.
  for (const name of ["learn.md", "hicortex-activate.md"]) {
    const p = join(CC_COMMANDS_DIR, name);
    if (!existsSync(p)) continue;
    // Ownership guard: only remove a file we actually wrote. `learn.md` is a
    // generic command name a user may own independently — deleting by filename
    // alone would silently destroy their file. The retired writer always
    // embedded "hicortex" (the ingest tool + prose); mirror the same marker the
    // old installer used before overwriting. Skip + warn on anything else.
    try {
      if (!readFileSync(p, "utf-8").toLowerCase().includes("hicortex")) {
        console.log(`  ⚠ Skipping ${name} in ${CC_COMMANDS_DIR} — not a Hicortex file, left untouched`);
        continue;
      }
    } catch {
      // Unreadable — do not delete blind; leave it and move on.
      continue;
    }
    try {
      rmSync(p);
      console.log(`  ✓ Removed legacy command ${name} from ${CC_COMMANDS_DIR} (retired pre-0.10)`);
    } catch (err) {
      // ENOENT = already gone (fine, idempotent). Anything else (EACCES, EBUSY)
      // is worth a line so a stuck stale file is diagnosable — but never fatal
      // to init (best-effort cleanup of our own file).
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        console.log(`  ⚠ Could not remove legacy command ${name}: ${(err as Error | undefined)?.message ?? err}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pi setup
// ---------------------------------------------------------------------------

/**
 * What one harness setup step did — for the RESULT block (#670): the files
 * it wrote, and a plain sentence saying how the harness is connected (or why
 * nothing was written). Every setup* returns one; the terminal flow prints
 * its own lines and ignores it.
 */
interface HarnessStep {
  written: string[];
  note: string;
}

/**
 * Install the bundled Pi extension (#348): one dependency-free .ts file Pi
 * loads from ~/.pi/agent/extensions/. Deliberately NO config write — the
 * extension self-resolves the server from ~/.hicortex/config.json (the file
 * init has already written by this point), so there is nothing to keep in
 * sync and no secret to route elsewhere. Overwrites on re-init so upgrades
 * land; skips gracefully when the bundled source is absent (e.g. a dev
 * checkout without the packaged copy).
 */
function setupPi(): HarnessStep {
  const extensionSource = join(__dirname, "..", "pi-extension", "hicortex", "index.ts");

  if (!existsSync(extensionSource)) {
    console.log("  ⚠ Pi extension not found in package — skipping Pi setup");
    return { written: [], note: "extension NOT written — this package ships no Pi extension (a dev checkout without the bundled copy)" };
  }

  const extensionsDir = join(PI_AGENT_DIR, "extensions");
  mkdirSync(extensionsDir, { recursive: true });
  const target = join(extensionsDir, "hicortex.ts");
  copyFileSync(extensionSource, target);
  console.log(`  ✓ Copied Pi extension to ${target}`);

  console.log("  → Restart Pi sessions to load the extension (recall, identity, lessons, 9 tools)");
  return { written: [target], note: `extension copied to ${target} — restart Pi sessions to load it` };
}

// ---------------------------------------------------------------------------
// opencode setup
// ---------------------------------------------------------------------------

/**
 * First dotted integer in a version string ("2.4.1" → 2, "opencode 1.18.20"
 * → 1); null when nothing parseable is found. Exported for tests.
 */
export function parseOpencodeVersion(out: string): number | null {
  const m = out.match(/(\d+)\.\d+/);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Best-effort `opencode --version`, parsed to a major, or null when the
 * binary is absent, times out, or prints something unparseable. Exported
 * for tests (#646 AC9).
 */
export function opencodeMajorVersion(): number | null {
  try {
    const out = execSync("opencode --version", {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseOpencodeVersion(String(out).trim());
  } catch {
    return null;
  }
}

/**
 * Install the bundled opencode plugin (#347): one dependency-free .ts file
 * opencode auto-loads from ~/.config/opencode/plugins/. Deliberately NO
 * write into opencode's own configuration — the plugin self-resolves the
 * server from ~/.hicortex/config.json (the file init has already written by
 * this point), so there is nothing to keep in sync and no secret to route
 * elsewhere. Overwrites on re-init so upgrades land; skips gracefully when
 * the bundled source is absent (e.g. a dev checkout without the packaged
 * copy). The plugins directory may hold third-party files — the copy only
 * ever touches our own hicortex.ts name.
 *
 * #646: the bundled file speaks the opencode 2.x plugin API, which does not
 * load on opencode 1.x. A detected 1.x binary therefore SKIPS the copy (an
 * inert file would silently replace a working 1.x plugin) and prints the
 * pin guidance instead; absent binary / 2.x / unparseable → copy as before.
 */
export function setupOpencode(): HarnessStep {
  const pluginSource = join(__dirname, "..", "opencode-plugin", "hicortex", "index.ts");

  if (!existsSync(pluginSource)) {
    console.log("  ⚠ opencode plugin not found in package — skipping opencode setup");
    return { written: [], note: "plugin NOT written — this package ships no opencode plugin (a dev checkout without the bundled copy)" };
  }

  const major = opencodeMajorVersion();
  if (major === 1) {
    console.log("  ⚠ opencode 1.x detected — skipping the opencode plugin copy (the bundled plugin needs opencode 2.x)");
    console.log("    Your existing 1.x plugin (if installed) keeps working. To move to opencode 2.x memory:");
    console.log("      • upgrade opencode to 2.x, then re-run `npx @gamaze/hicortex init`; or");
    console.log("      • stay on 1.x with @gamaze/hicortex ≤ 0.28.x (the last version bundling the 1.x plugin).");
    return { written: [], note: "plugin NOT written — opencode 1.x detected; the bundled plugin needs opencode 2.x (stay on ≤0.28.x for 1.x)" };
  }

  const pluginsDir = join(OPENCODE_CONFIG_DIR, "plugins");
  mkdirSync(pluginsDir, { recursive: true });
  const target = join(pluginsDir, "hicortex.ts");
  copyFileSync(pluginSource, target);
  console.log(`  ✓ Copied opencode plugin to ${target}`);

  console.log("  → Restart opencode sessions to load the plugin (recall, identity, lessons, 9 tools)");
  return { written: [target], note: `plugin copied to ${target} — restart opencode sessions to load it` };
}

// ---------------------------------------------------------------------------
// Claude Desktop setup
// ---------------------------------------------------------------------------

/**
 * The terminal flow's Claude Desktop question (#381): the same non-interactive
 * guard as the model menu (a piped "y" would still be read as consent, and an
 * opt-in choice must never be auto-applied from what a script fed stdin),
 * then the prompt. Resolves with the answer; the write is
 * {@link writeClaudeDesktopEntry}, which the shared install step runs for both
 * flows (here with the terminal's answer, in `init apply` with the answers
 * file's).
 */
async function setupClaudeDesktop(serverUrl: string, authToken: string): Promise<boolean> {
  const dir = desktopConfigDir();
  if (!dir || !existsSync(dir)) return false; // no Claude Desktop on this machine

  // Same non-interactive guard as promptModelDecision: a piped "y" would
  // still be read as consent — an opt-in choice is never auto-applied.
  if (!process.stdin.isTTY) {
    console.log(
      "  ⚠ Non-interactive stdin — Claude Desktop setup skipped; re-run `hicortex init` interactively to add it."
    );
    return false;
  }

  // No answer (Ctrl-D at the prompt) reads as the default, no.
  const answer = answerText(await ask("Add the Hicortex MCP server to Claude Desktop? [y/N] ")).toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    console.log("  → Claude Desktop left unchanged");
    return false;
  }
  return true;
}

/**
 * Add the Hicortex stdio MCP entry to Claude Desktop's
 * claude_desktop_config.json (#381) — Desktop's only stdio MCP route, and a
 * file owned by ANOTHER app, which is why this step is OPT-IN (default No).
 * The write itself is merge-safe + atomic + backed up (see
 * claude-desktop.ts); a malformed existing config is refused UNTOUCHED with
 * the hand-fix snippet printed. The entry is the `hicortex mcp` bridge with
 * an ABSOLUTE npx path (GUI apps don't inherit the shell PATH — a bare
 * "npx" is the #1 Desktop failure mode); remote targets carry the server
 * URL + token in env, loopback needs none (the bridge autostarts the daemon
 * and loopback bypasses auth). Never throws — every failure path is a
 * printed warning and init continues. No-ops when Desktop is not installed.
 */
function writeClaudeDesktopEntry(serverUrl: string, authToken: string): HarnessStep {
  const dir = desktopConfigDir();
  const notDetected: HarnessStep = { written: [], note: "not detected on this machine — nothing written" };
  if (!dir || !existsSync(dir)) return notDetected;

  const configPath = join(dir, "claude_desktop_config.json");

  // Absolute npx, rejecting npm's ephemeral /_npx/ cache (#176). Null → we
  // cannot write a WORKING entry, so we print it and write nothing.
  const npxPath = resolveDesktopNpxPath();
  if (!npxPath) {
    console.log("  ⚠ Could not locate a durable npx on this machine — nothing written.");
    printDesktopManualEntry(configPath, "<path-to-npx>", serverUrl, authToken);
    return { written: [], note: "NOT written — no durable npx found on this machine; the entry to add by hand was printed" };
  }

  // Remote targets carry the connection in env; loopback needs none.
  const env: Record<string, string> | undefined = isLocalServerUrl(serverUrl)
    ? undefined
    : { HICORTEX_SERVER_URL: serverUrl, ...(authToken ? { HICORTEX_AUTH_TOKEN: authToken } : {}) };

  // getPackageSpec() reads the config.json this run has already written (or
  // an earlier run's), so the Desktop entry honours updateChannel exactly
  // like the daemon/timer ExecStart does.
  const entry = buildDesktopServerEntry(npxPath, getPackageSpec(), env);
  const result = writeDesktopServerConfig(configPath, entry);
  if (result.status === "written") {
    console.log(`  ✓ Added the Hicortex MCP server to Claude Desktop (${configPath})`);
    if (result.backupPath) {
      console.log(`    Backup of the previous config: ${result.backupPath}`);
    }
    console.log("  → Fully quit and restart Claude Desktop to load it (Cmd+Q on macOS).");
    return { written: [configPath], note: `MCP entry added to ${configPath} — fully quit and restart Claude Desktop to load it` };
  }
  if (result.status === "refused") {
    console.log(`  ✗ ${result.reason}`);
    printDesktopManualEntry(configPath, npxPath, serverUrl, authToken);
    return { written: [], note: `NOT written — the existing ${configPath} was refused untouched (${result.reason}); the entry to add by hand was printed` };
  }
  console.log(`  ⚠ Claude Desktop config write failed: ${result.reason} — nothing was changed.`);
  return { written: [], note: `NOT written — the config write failed (${result.reason}); nothing was changed` };
}

/**
 * The hand-fix snippet for the two paths where init writes nothing (no
 * durable npx found / existing config refused): the ready-to-paste entry and
 * the file it goes in, so the user can finish by hand in one paste.
 */
function printDesktopManualEntry(
  configPath: string,
  command: string,
  serverUrl: string,
  authToken: string,
): void {
  const env: Record<string, string> | undefined = isLocalServerUrl(serverUrl)
    ? undefined
    : { HICORTEX_SERVER_URL: serverUrl, ...(authToken ? { HICORTEX_AUTH_TOKEN: authToken } : {}) };
  const entry: DesktopServerEntry = buildDesktopServerEntry(command, getPackageSpec(), env);
  console.log(`    Add it by hand in ${configPath}, under "mcpServers":`);
  console.log(`    "hicortex": ${JSON.stringify(entry)}`);
}

// ---------------------------------------------------------------------------
// Hermes setup
// ---------------------------------------------------------------------------


/**
 * The client config's serverUrl BEFORE this run re-points it — the value init
 * last wrote into the Hermes plugin's config (so the plugin step can tell an
 * init-owned URL from a user-set one). Exported for tests.
 */
export function readPreviousServerUrl(configPath: string): string | undefined {
  try {
    const { config: prev } = loadConfigStrict(configPath);
    if (typeof prev.serverUrl === "string" && prev.serverUrl) return prev.serverUrl;
  } catch { /* no prior config, or unreadable — nothing init-owned to carry */ }
  return undefined;
}

export function setupHermes(
  serverUrl: string,
  authToken: string,
  previousServerUrl?: string,
  opts: { revealToken?: boolean } = {},
): HarnessStep {
  const pluginSource = join(__dirname, "..", "hermes-plugin", "hicortex");

  if (!existsSync(pluginSource)) {
    console.log("  ⚠ Hermes plugin not found in package — skipping Hermes setup");
    return { written: [], note: "plugin NOT written — this package ships no Hermes plugin (a dev checkout without the bundled copy)" };
  }

  const pluginsDir = join(HERMES_HOME, "plugins", "hicortex");
  mkdirSync(pluginsDir, { recursive: true });
  const written: string[] = [];

  // If the plugin was installed via `hermes plugins install` (a git checkout
  // that actually contains the plugin — .git alone could be an empty/partial
  // dir), do NOT copy over it — that would mix a managed checkout with
  // copied files and break its own update path. The config below is still
  // written: Hermes' own `memory setup` writes config.json into that tree
  // too, so the file is expected there regardless of install path.
  const isGitInstall = existsSync(join(pluginsDir, ".git")) && existsSync(join(pluginsDir, "plugin.yaml"));
  if (isGitInstall) {
    console.log("  ✓ Hermes plugin already installed (git checkout) — leaving its files, updating config only");
  } else {
    const pluginFiles = readdirSync(pluginSource);
    for (const f of pluginFiles) {
      // NEVER copy a bundled config.json over the user's: a stray one in a
      // developer tree ships via prepack, and clobbering here would defeat
      // the merge logic below (it runs AFTER this loop).
      if (f === "config.json") continue;
      const src = join(pluginSource, f);
      if (statSync(src).isFile()) {
        const dest = join(pluginsDir, f);
        copyFileSync(src, dest);
        written.push(dest);
      }
    }
    console.log(`  ✓ Copied Hermes plugin to ${pluginsDir}`);
  }

  // Plugin config.json: MERGE, never blindly clobber. The URL is overwritten
  // when it is INIT-OWNED — unset, a local default (either host spelling:
  // init has written both `localhost` and `127.0.0.1` variants historically),
  // or exactly what init last wrote (previousServerUrl — the client config's
  // serverUrl BEFORE this run re-pointed it). A value the USER set by hand to
  // something else is preserved WITH A LOUD DIVERGENCE WARNING — silently
  // keeping a stale endpoint on a re-point is the failure this guards
  // (CR: re-point must reach the plugin like it reaches CC's MCP entry).
  // The auth token is a SECRET and is deliberately NOT written here —
  // `hermes memory setup` routes it to $HERMES_HOME/.env, and localhost
  // bypasses auth entirely.
  const stripTrailingSlash = (v: string): string => v.replace(/\/+$/, "");
  const localDefaults = [`http://localhost:${DEFAULT_SERVER_PORT}`, `http://127.0.0.1:${DEFAULT_SERVER_PORT}`];
  // Normalize before comparing (trailing-slash variants of the same URL must
  // not read as user-set — the client flow strips, the env-var flow does not).
  const normalizedPrevious = previousServerUrl ? stripTrailingSlash(previousServerUrl) : undefined;
  const isInitOwnedUrl = (v: unknown): boolean => {
    if (typeof v !== "string" || v === "") return true;
    const nv = stripTrailingSlash(v);
    return localDefaults.includes(nv) || nv === normalizedPrevious;
  };

  // NOTE (#688 step 4, PR M): this is the HERMES plugin's own config file —
  // deliberately NOT routed through init's owner-only config writer (it is
  // another app's file and holds no secrets by design), so it keeps a
  // distinct variable name and the package's own config.json write primitive
  // stays the only `configPath` writer in this module.
  const pluginConfigPath = join(pluginsDir, "config.json");
  let config: Record<string, unknown> = {};
  if (existsSync(pluginConfigPath)) {
    try {
      config = loadConfigStrict(pluginConfigPath).config;
    } catch {
      // Corrupt/unreadable plugin config: REPLACE (this file holds no secrets
      // by design — only URL/knobs; reset to defaults) — loudly, never
      // silently, never fatally. (The underlying error's copy speaks of
      // ~/.hicortex config semantics that do not apply to this file, so it
      // is deliberately not echoed.)
      console.log("  ⚠ Plugin config.json unreadable — replacing it (URL re-prefilled; optional knobs reset to defaults; no secrets live in this file)");
      config = {};
    }
  }
  const normalizedServerUrl = stripTrailingSlash(serverUrl);
  let keptExistingUrl = false;
  if (isInitOwnedUrl(config.hicortex_url)) {
    config.hicortex_url = normalizedServerUrl;
  } else if (stripTrailingSlash(config.hicortex_url as string) !== normalizedServerUrl) {
    keptExistingUrl = true;
    console.log(`  ℹ Kept existing plugin URL ${config.hicortex_url} (differs from this install's ${normalizedServerUrl})`);
    console.log("    Edit ~/.hermes/plugins/hicortex/config.json if that is not what you want.");
  }
  try {
    writeFileSync(pluginConfigPath, JSON.stringify(config, null, 2));
    written.push(pluginConfigPath);
    console.log(keptExistingUrl ? `  ℹ Plugin config stays on ${config.hicortex_url}` : `  ✓ Plugin config → ${config.hicortex_url}`);
  } catch (e) {
    console.log(`  ⚠ Could not write plugin config (${e instanceof Error ? e.message : e}) — Hermes setup skipped config pre-fill`);
  }

  // For profile-based setups, symlink the shared plugin into each profile's
  // plugin dir (non-destructive). Discovery scans $HERMES_HOME/plugins/, so
  // this is belt-and-suspenders for profile-scoped installs.
  const profilesDir = join(HERMES_HOME, "profiles");
  if (existsSync(profilesDir)) {
    let profiles: string[] = [];
    try {
      profiles = readdirSync(profilesDir).filter((d: string) => {
        try { return statSync(join(profilesDir, d)).isDirectory() && !d.startsWith("_") && !d.startsWith("."); } catch { return false; }
      });
    } catch { /* no profiles dir readable */ }

    for (const profile of profiles) {
      const profPluginsDir = join(profilesDir, profile, "plugins");
      const symlinkPath = join(profPluginsDir, "hicortex");
      mkdirSync(profPluginsDir, { recursive: true });
      try { rmSync(symlinkPath, { recursive: true, force: true }); } catch { /* not present */ }
      try {
        symlinkSync(pluginsDir, symlinkPath);
        written.push(symlinkPath);
      } catch (e) {
        console.log(`  ⚠ Symlink failed for ${profile} (${e instanceof Error ? e.message : e}) — copy manually if needed`);
      }
    }
  }

  // Activation is left to Hermes' own tooling. We NEVER edit config.yaml —
  // Hermes' `memory setup` discovers this plugin automatically and writes the
  // config with its own YAML-aware writer (routing the token to .env).
  // The token is PRINTED here for the remote case (the user's own terminal —
  // same visibility as `hicortex status`); Hermes has no non-interactive
  // setup path, so one paste is the floor. A token handed to init via
  // --token-file/--token-stdin is NOT echoed (revealToken: false, #670): the
  // user already has it, and an agent's transcript must not. When a user-set
  // URL was KEPT, the token hint names that server's token requirement
  // instead (this install's token belongs to a different server).
  console.log("  → Activate with:  hermes memory setup hicortex");
  if (existsSync(profilesDir)) {
    console.log("    Run once per profile if you use Hermes profiles.");
  }
  if (keptExistingUrl) {
    console.log("    The kept URL's server needs ITS token — run `hicortex status` on that machine if you don't have it.");
  } else if (authToken) {
    if (opts.revealToken === false) {
      console.log("    When prompted for the token, paste the token you gave init (--token-file / --token-stdin).");
    } else {
      console.log(`    When prompted for the token, paste:  ${authToken}`);
    }
    console.log("    (stored by Hermes in $HERMES_HOME/.env — never in the plugin's config.json)");
  } else {
    console.log("    Local server: leave the token blank — localhost bypasses auth.");
  }
  console.log("    Installed Hermes AFTER Hicortex? Re-running `npx @gamaze/hicortex init` redoes this step.");
  return {
    written,
    note: `plugin at ${pluginsDir} (config → ${config.hicortex_url as string}); activate with \`hermes memory setup\` (select 'hicortex'), then restart the gateway(s)`,
  };
}

/**
 * Parse a KEY=VALUE env file (e.g. ~/.hermes/.env or ~/.claude/settings.json env block).
 * Handles: comments (#), quoted values, empty lines.
 * Exported for testability.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!key) continue;
    let value = line.slice(eqIdx + 1).trim();
    // Strip matching surrounding quotes (single or double)
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * Read LLM config from OC's openclaw.json + auth-profiles.json.
 */
function readOcLlmConfig(): { apiKey: string; baseUrl: string; provider: string; model?: string } | null {
  try {
    // Read primary model from openclaw.json
    const ocRaw = readFileSync(OC_CONFIG, "utf-8");
    const oc = JSON.parse(ocRaw);
    const primary = oc?.agents?.defaults?.model?.primary;
    if (!primary || typeof primary !== "string") return null;

    const [providerHint, ...rest] = primary.includes("/") ? primary.split("/") : primary.split(":");
    const model = rest.join("/") || undefined;

    // Read base URL from providers config
    const baseUrl = oc?.models?.providers?.[providerHint]?.baseUrl;

    // Read API key from auth-profiles
    const { readdirSync } = require("node:fs") as typeof import("node:fs");
    const agentsDir = join(homedir(), ".openclaw", "agents");
    let apiKey: string | undefined;
    try {
      for (const agentId of readdirSync(agentsDir)) {
        try {
          const authPath = join(agentsDir, agentId, "agent", "auth-profiles.json");
          const auth = JSON.parse(readFileSync(authPath, "utf-8"));
          for (const [profileId, profile] of Object.entries(auth?.profiles ?? {})) {
            const p = profile as Record<string, unknown>;
            if (p?.provider === providerHint || profileId.startsWith(`${providerHint}:`)) {
              if (p?.key) { apiKey = p.key as string; break; }
            }
          }
          if (apiKey) break;
        } catch { /* skip */ }
      }
    } catch { /* no agents dir */ }

    if (!apiKey || !baseUrl) return null;

    return { apiKey, baseUrl, provider: providerHint, model };
  } catch {
    return null;
  }
}

/** Detected API key candidate: value + source labels (for dedup). */
interface ApiKeyCandidate {
  key: string;
  baseUrl: string;
  provider: string;
  sources: string[];
  /** Optional model name parsed from the source. */
  model?: string;
}

/** Merge candidates by (key, provider) — concatenate source labels. */
function mergeByKey(candidates: ApiKeyCandidate[]): ApiKeyCandidate[] {
  const seen = new Map<string, ApiKeyCandidate>();
  for (const c of candidates) {
    const dedupeKey = `${c.provider}::${c.key}`;
    const existing = seen.get(dedupeKey);
    if (existing) {
      for (const s of c.sources) {
        if (!existing.sources.includes(s)) existing.sources.push(s);
      }
    } else {
      seen.set(dedupeKey, { ...c, sources: [...c.sources] });
    }
  }
  return [...seen.values()];
}

/**
 * True when an LLM is already persisted and `init` must NOT re-run provider
 * selection: a named backend (llmBackend) or a flat baseUrl+apiKey pair.
 * (The nested `models` per-tier block was removed in #231 — one model serves
 * all phases, configured via the flat `llm*` keys only.) The rule itself
 * lives in install-questions.ts so the interview flow applies the same one.
 */
export function isLlmConfigured(config: Record<string, unknown>): boolean {
  return isModelConfigured(config);
}

/**
 * Detect the model sources on this machine — the I/O half of the model
 * question (#670): Ollama's model list, the Claude CLI binary, and every API
 * key the other harnesses already hold (env vars, Hermes' .env, Claude Code's
 * settings env block, OpenClaw's auth profiles). Detection only — a key is
 * never applied, never printed; `buildModelOptions` turns this into the
 * option list both flows share.
 */
function detectModelCandidates(): ModelDetection {
  const { findClaudeBinary } = require("./llm.js") as typeof import("./llm.js");

  const keyCandidates: ApiKeyCandidate[] = [];

  // Helper: note a detected key from a given source
  function noteKey(
    key: string | undefined,
    provider: string,
    baseUrl: string,
    sourceLabel: string,
    model?: string
  ): void {
    if (!key) return;
    keyCandidates.push({ key, provider, baseUrl, sources: [sourceLabel], model });
  }

  // Process env vars (detection only — not silent defaults)
  const envProviders: Array<{
    envKey: string; provider: string; baseUrlEnv?: string; defaultBaseUrl: string
  }> = [
    { envKey: "ANTHROPIC_API_KEY", provider: "anthropic", baseUrlEnv: "ANTHROPIC_BASE_URL", defaultBaseUrl: "https://api.anthropic.com" },
    { envKey: "OPENAI_API_KEY",    provider: "openai",    baseUrlEnv: "OPENAI_BASE_URL",    defaultBaseUrl: "https://api.openai.com" },
    { envKey: "GOOGLE_API_KEY",    provider: "google",    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  ];
  for (const ep of envProviders) {
    const val = process.env[ep.envKey];
    if (val) {
      const baseUrl = (ep.baseUrlEnv ? process.env[ep.baseUrlEnv] : undefined) ?? ep.defaultBaseUrl;
      noteKey(val, ep.provider, baseUrl, "from environment, cloud");
    }
  }

  // Hermes .env file (read-only parsing, no editing)
  try {
    const hermesEnvPath = join(HERMES_HOME, ".env");
    const hermesEnvContent = readFileSync(hermesEnvPath, "utf-8");
    const hermesEnv = parseEnvFile(hermesEnvContent);
    const openaiBase = hermesEnv["OPENAI_BASE_URL"];
    for (const ep of envProviders) {
      const val = hermesEnv[ep.envKey];
      if (val) {
        const baseUrl = (ep.baseUrlEnv && hermesEnv[ep.baseUrlEnv])
          ? hermesEnv[ep.baseUrlEnv]
          : (openaiBase && ep.provider === "openai" ? openaiBase : ep.defaultBaseUrl);
        noteKey(val, ep.provider, baseUrl, "detected in Hermes .env, cloud");
      }
    }
  } catch { /* no Hermes .env or unreadable — skip */ }

  // Claude Code settings.json env block (read-only parsing)
  try {
    const ccSettings = JSON.parse(readFileSync(CC_SETTINGS, "utf-8"));
    const ccEnv = ccSettings?.env ?? {};
    for (const ep of envProviders) {
      const val = ccEnv[ep.envKey];
      if (typeof val === "string" && val) {
        const baseUrl = (ep.baseUrlEnv && typeof ccEnv[ep.baseUrlEnv] === "string")
          ? ccEnv[ep.baseUrlEnv]
          : ep.defaultBaseUrl;
        noteKey(val, ep.provider, baseUrl, "detected in Claude Code settings, cloud");
      }
    }
  } catch { /* no CC settings or unreadable — skip */ }

  // OpenClaw auth-profiles (existing helper)
  const ocLlm = readOcLlmConfig();
  if (ocLlm) {
    noteKey(ocLlm.apiKey, ocLlm.provider, ocLlm.baseUrl, "detected in OpenClaw config, cloud", ocLlm.model);
  }

  return {
    ollamaModels: detectOllamaModels(),
    claudeBinary: findClaudeBinary(),
    keyCandidates: mergeByKey(keyCandidates),
  };
}

/**
 * The terminal flow's model question (#670): the numbered menu, built from
 * the SAME option list `init plan` renders, and the choice. Returns the
 * decision — the caller hands it to executeInstall, which writes it and
 * prints the outcome (so the terminal prints what it always printed, where it
 * always printed it). The non-interactive guard is here: a piped/scripted
 * init must never auto-apply a model.
 */
async function promptModelDecision(): Promise<ModelDecision> {
  const { config } = loadConfigStrict(join(HICORTEX_HOME, "config.json"));

  // Don't overwrite if LLM config already persisted (incl. a nested-only config).
  if (isLlmConfigured(config)) {
    return { kind: "keep" };
  }

  const options = buildModelOptions(detectModelCandidates());

  // Non-interactive stdin (piped/scripted init): a piped answer is still read
  // as an answer, and a model choice must never be auto-applied from what a
  // script fed stdin. LLM choice is user-controlled by design: skip instead.
  // (End of input itself is NO_ANSWER, not "" — see ask.ts.)
  if (!process.stdin.isTTY) {
    return { kind: "skip", reason: "non-interactive" };
  }

  const defaultIdx = defaultModelIndex(options);

  console.log("\n  LLM for nightly distillation and consolidation:\n");
  if (options.length === 2) {
    // Only "manual" and "skip" — nothing detected
    console.log("  No LLM detected automatically on this machine.");
  }
  for (const line of formatModelMenu(options)) console.log(line);

  const choice = await ask(`\n  Choice [${defaultIdx + 1}]: `);
  // No answer (stdin closed — Ctrl-D at the prompt) must NOT select the
  // default: a model choice is never auto-applied, so it takes the
  // invalid-choice path below.
  const selectedIdx = choice === NO_ANSWER ? NaN : choice.trim() ? parseInt(choice.trim(), 10) - 1 : defaultIdx;

  if (isNaN(selectedIdx) || selectedIdx < 0 || selectedIdx >= options.length) {
    return { kind: "skip", reason: "invalid" };
  }

  const selected = options[selectedIdx];
  if (selected.kind === "skip") {
    // The person chose recall-only — an explicit skip (it removes a configured model).
    return { kind: "skip", reason: "skip" };
  }
  if (selected.kind === "openai-compatible") {
    console.log("\n  Providers: Anthropic, OpenAI, Google, OpenRouter, or any OpenAI-compatible endpoint");
    // No answer (stdin closed) is "" here — the existing cancel/missing paths.
    const baseUrl = answerText(await ask("  Provider base URL: "));
    if (!baseUrl) {
      return { kind: "skip", reason: "cancelled" };
    }
    const apiKey = answerText(await ask("  API key: "));
    if (!apiKey) {
      return { kind: "skip", reason: "cancelled" };
    }
    const model = answerText(await ask("  Model name (optional): "));
    return { kind: "apply", option: selected, fields: { baseUrl, apiKey, model: model || undefined } };
  }
  return { kind: "apply", option: selected };
}

/**
 * The terminal flow's license-key question (#688 step 4, PR N) — the plan's
 * own question, asked after the mode it depends on (the terminal flow is
 * server mode; a client's server holds the key). OPTIONAL with no default:
 * Enter or end-of-input skips it. Non-interactive stdin never sees it — a
 * piped answer must not become a key, the same discipline the model question
 * has. The answer is NOT validated here: the entry flow refuses a bad shape
 * itself and the install completes either way.
 */
async function promptLicenseKey(): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined;
  const answer = await ask("\n  Paste a Hicortex license key (optional — Enter to skip): ");
  if (answer === NO_ANSWER) return undefined;
  const key = answer.trim();
  return key === "" ? undefined : key;
}

/**
 * Detect or ask for LLM config and persist to ~/.hicortex/config.json.
 * The daemon can't inherit shell env vars, so we persist here.
 * LLM choice is always user-controlled: candidates are detected and presented
 * as a numbered list; the user picks one. Nothing is auto-applied.
 * If the user cancels, the server runs recall-only (no LLM).
 *
 * The interactive model phase as one call (kept exported for the writer-chain
 * tests): strict load → ask → apply → print. runInit itself splits these so
 * the apply and the outcome line ride inside executeInstall, shared with
 * `init apply` (#670).
 */
export async function persistLlmConfig(configPath: string = join(HICORTEX_HOME, "config.json")): Promise<void> {
  // Strict load: a malformed existing config throws here — NEVER wiped to a
  // stub (the 0.16.x BLOCKER). ENOENT seeds {} (fresh install).
  const { config } = loadConfigStrict(configPath);
  if (isLlmConfigured(config)) {
    console.log(`  ✓ LLM config already configured`);
    return;
  }
  const decision = await promptModelDecision();
  applyModelDecisionToConfig(configPath, decision);
  for (const line of modelOutcomeLines(decision)) console.log(line);
}

/**
 * Write a model decision into config.json through the strict loader (a
 * malformed existing config throws — the 0.16.x BLOCKER contract) and print
 * the outcome line. The ONE write site for the model keys: both flows'
 * decisions land here, so they write the same keys in the same shape.
 */
function applyModelDecisionToConfig(configPath: string, decision: ModelDecision): void {
  // Only an explicit choice or an explicit skip touches the file; "keep" and
  // the terminal menu's no-choice exits leave it alone (no write at all).
  if (decision.kind === "keep" || (decision.kind === "skip" && decision.reason !== "skip")) return;
  const { config } = loadConfigStrict(configPath);
  applyModelDecision(config, decision);
  saveConfig(configPath, config);
}

function detectOllamaModels(): Array<{ name: string; sizeGb: number }> {
  try {
    const resp = execSync("curl -s --max-time 2 http://localhost:11434/api/tags", {
      encoding: "utf-8",
      timeout: 3000,
    });
    const data = JSON.parse(resp);
    const models = (data.models ?? [])
      .filter((m: any) => !m.name.includes("embed")) // skip embedding models
      .map((m: any) => ({
        name: m.name as string,
        sizeGb: Math.round((m.size ?? 0) / 1e9 * 10) / 10,
      }))
      .sort((a: any, b: any) => b.sizeGb - a.sizeGb); // largest first
    return models;
  } catch {
    return [];
  }
}

function saveConfig(configPath: string, config: Record<string, unknown>): void {
  mkdirSync(HICORTEX_HOME, { recursive: true });
  writeConfigJsonPrivate(configPath, JSON.stringify(config, null, 2));
}

/**
 * Write the package's own config.json OWNER-ONLY and ATOMICALLY (#688 step 4,
 * PR M; rebuilt in fix round 1, finding D): a fresh temporary file — mode
 * 0600 (or a STRICTER mode the target already had; owner-only is the floor,
 * never looser) with a name unique to the write — renamed over the REAL
 * target. The file holds the installation's auth token and its licence key,
 * so the new content must never exist inside a wider-mode file, not even for
 * the instant between two calls (the in-place-write-then-chmod this replaced
 * left that window open), and a crash must never leave a half-written file.
 * The rename replaces the inode, which is also what tightens a loosened
 * file: the old, wider inode simply stops being the configuration.
 *
 * A config.json kept as a SYMBOLIC LINK stays a link (fix round 1, addendum
 * D1 — a dot-files repository must not silently lose it): the real path is
 * resolved first and the temporary file lands beside the REAL target, so a
 * link is written THROUGH, atomically, at what it points to. A dangling link
 * gets its target created; a path that cannot be resolved at all fails
 * loudly and writes nothing. (The lease store's writer deliberately keeps
 * the OPPOSITE rule — a link planted at lease.json is replaced, never
 * written through — because that file is the service's own store, not a
 * hand-managed one.) This is the ONE write primitive for the configuration
 * file — every writer in this module routes through it (a source-scan test
 * pins that), which closes the permissions asymmetry the lease store's
 * import path used to record. Exported for testability (the repo's pattern).
 */
export function writeConfigJsonPrivate(configPath: string, json: string): void {
  const realPath = resolveConfigTarget(configPath);
  mkdirSync(dirname(realPath), { recursive: true });
  // What the file had: a mode stricter than owner-only is KEPT; owner and
  // group are restored best effort (a refusal is ignored — the process may
  // not be permitted).
  let mode = 0o600;
  let owner: { uid: number; gid: number } | null = null;
  try {
    const existing = statSync(realPath);
    const existingMode = existing.mode & 0o777;
    if ((existingMode & 0o177) === 0 && (existingMode & 0o600) !== 0o600) mode = existingMode;
    owner = { uid: existing.uid, gid: existing.gid };
  } catch {
    /* absent — a fresh owner-only file */
  }
  const tmp = join(dirname(realPath), `.${basename(realPath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, json, { mode });
    renameSync(tmp, realPath);
    if (owner !== null) {
      try {
        chownSync(realPath, owner.uid, owner.gid);
      } catch {
        /* best effort — not permitted is not fatal */
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw err;
  }
}

/** The REAL target of a configuration path: symbolic links are resolved
 *  (a link stays a link — the write lands on what it points to), a path
 *  that is not a link is itself, and a chain that cannot be resolved fails
 *  loudly with nothing written. */
function resolveConfigTarget(configPath: string): string {
  let current = configPath;
  for (let hops = 0; hops < 10; hops++) {
    let link: string;
    try {
      link = readlinkSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Not a link (EINVAL) — this IS the real path. Nothing here yet
      // (ENOENT) — a plain future file (or the dangling end of a link).
      if (code === "EINVAL" || code === "ENOENT") return current;
      throw new Error(
        `the configuration path ${configPath} cannot be resolved (${err instanceof Error ? err.message : String(err)}) — nothing was written`,
      );
    }
    current = isAbsolute(link) ? link : resolve(dirname(current), link);
  }
  throw new Error(
    `the configuration path ${configPath} resolves through too many symbolic links — nothing was written`,
  );
}

/**
 * Strict config loader — the SINGLE source of truth for "read config.json or
 * fail loudly". Every config writer in init (persistLlmConfig, persistAuthToken,
 * ensureAndPersistAgentId, scaffoldDefaultDomains) loads through this, and the
 * runtime readers (nightly, server boot) route through it too (catching the
 * throw to fail-soft with a visible WARN).
 *
 * The 0.16.x BLOCKER this closes: the bare `try { JSON.parse(readFileSync) }
 * catch { /* new file *\/ }` pattern, on a config.json that EXISTS but won't
 * parse (a hand-edit syntax slip, truncation, corruption), silently seeded `{}`
 * and the writer then OVERWROTE the file — `persistAuthToken` minted a fresh
 * token (fleet-wide 401), `scaffoldDefaultDomains` re-seeded the generic
 * vocabulary over the existing list, etc. `authToken` / `licenseKey` /
 * `llmApiKey` / `domains` / `identityClients` (was
 * `contextClients`) all gone.
 * The early-return guards (existing-key checks) did NOT save them: those only
 * fire on a VALID parse that reads the key, not on a corrupted file.
 *
 * Contract:
 *   - ENOENT (genuinely no file) → `{ config: {}, hadFile: false }` (a new
 *     install; the caller decides whether to persist).
 *   - Any OTHER read failure on an existing file (EACCES, etc.) → THROW.
 *   - A parse failure (bad JSON) on an existing file → THROW.
 *   - A non-object JSON value (null / array / true / 5 / "x") → THROW. Such a
 *     value is not a valid config and must not be silently replaced with {}.
 *
 * Refusing is the right DEFAULT, but it dead-ends the operator: `init` is
 * exactly what you would run to repair a broken install, and it now won't run.
 * `init --repair-config` is the explicit escape hatch — see
 * quarantineMalformedConfig below. Never quarantine implicitly: that path mints
 * a fresh authToken (fleet-wide 401), so it must be a deliberate choice.
 *
 * Exported so nightly.ts / mcp-server.ts readers can route through it.
 */
export function loadConfigStrict(configPath: string): { config: Record<string, unknown>; hadFile: boolean } {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (e) {
    // Only a genuinely-absent file (ENOENT) may safely seed {}.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: {}, hadFile: false };
    }
    // EACCES / EIO / … — the file is there but unreadable. Do not swallow.
    throw new Error(
      `Refusing to read ${configPath}: the file exists but is not readable ` +
      `(fix the permissions and re-run). Cause: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(
      `Refusing to write ${configPath}: the file exists but could not be parsed ` +
      `(swallowing this would overwrite it with a stub and lose authToken / licenseKey / ` +
      `domains). Fix the JSON and re-run, or run \`hicortex init --repair-config\` to move ` +
      `the broken file aside and rebuild. ` +
      `Cause: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  // Non-object JSON (null / array / boolean / number / string) is not a valid
  // config object and must never be silently replaced with {}.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const kind = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed;
    throw new Error(
      `Refusing to write ${configPath}: the file parses to ${kind}, not a JSON object ` +
      `(swallowing this would overwrite it with a stub). Fix the JSON and re-run, or run ` +
      `\`hicortex init --repair-config\` to move the broken file aside and rebuild.`
    );
  }

  return { config: parsed as Record<string, unknown>, hadFile: true };
}

/**
 * Apply a sparse set of config updates atomically-ish (strict load → merge →
 * save): the HTTP-side sibling of persistLlmConfig (which drives the
 * interactive init flow). `null` values DELETE the key — the console's
 * "clear field" semantic. Values are assumed VALIDATED by the caller (the
 * /dashboard/model PUT validates its allowlisted subset BEFORE calling); this
 * function only owns load-strictly + merge + save, so a malformed existing
 * config throws here and the file is left UNTOUCHED (the 0.16.x contract —
 * see loadConfigStrict). Returns the freshly persisted config so the caller
 * can answer with the post-write truth (re-read, not echo).
 *
 * Exported for dashboard.ts's PUT handler + tests.
 */
export function persistConfigUpdates(
  configPath: string,
  updates: Record<string, unknown>,
): Record<string, unknown> {
  const { config } = loadConfigStrict(configPath);
  for (const [k, v] of Object.entries(updates)) {
    if (v === null) delete config[k];
    else config[k] = v;
  }
  saveConfig(configPath, config);
  return config;
}

/**
 * `init --repair-config` escape hatch: move a malformed config.json aside so
 * init can rebuild, instead of dead-ending on loadConfigStrict's throw.
 *
 * Why this exists: refusing to overwrite a corrupt config is right (it closed
 * the 0.16.x wipe BLOCKER), but it leaves the operator stuck — `init` is the
 * natural repair action and it now refuses to run. Deleting the file by hand
 * works but silently loses `licenseKey` / `authToken` / `llmApiKey`.
 *
 * Why it is OPT-IN and never automatic: rebuilding mints a fresh `authToken`,
 * which 401s every thin client on the fleet until they are re-pointed. That is
 * a deliberate operator decision, not a fallback.
 *
 * Behaviour:
 *   - Config absent or valid → no-op (`{ quarantined: false }`).
 *   - Malformed → rename to `config.json.corrupt-<ISO>` (colons stripped for
 *     Windows), and report the TOP-LEVEL KEY NAMES recovered from the raw text
 *     so the operator knows what to restore.
 *
 * SECURITY: key NAMES only, never values. `authToken`, `licenseKey`, and
 * `llmApiKey` are secrets — printing them would leak into terminal scrollback,
 * CI logs, and screen shares. The operator reads the values out of the backup
 * file themselves.
 *
 * Exported for testability.
 */
export function quarantineMalformedConfig(
  configPath: string
): { quarantined: false } | { quarantined: true; backupPath: string; keys: string[] } {
  try {
    loadConfigStrict(configPath);
    return { quarantined: false }; // absent (ENOENT) or valid — nothing to do.
  } catch { /* malformed — fall through and quarantine */ }

  // Best-effort key-name recovery from the RAW text. The file does not parse,
  // so this is a regex over top-level-looking `"key":` occurrences — advisory
  // only (it may over- or under-report on deeply nested or truncated files).
  let keys: string[] = [];
  try {
    const raw = readFileSync(configPath, "utf-8");
    keys = [...new Set([...raw.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"\s*:/g)].map((m) => m[1]))];
  } catch { /* unreadable — report no keys rather than fail the repair */ }

  const backupPath = `${configPath}.corrupt-${new Date().toISOString().replace(/:/g, "-")}`;
  renameSync(configPath, backupPath);

  console.log(`  ⚠ ${configPath} was malformed — moved to ${backupPath}`);
  console.log(`    init will rebuild a fresh config. NOTHING was deleted.`);
  if (keys.length > 0) {
    console.log(`    Keys found in the old file: ${keys.join(", ")}`);
  }
  console.log(`    ACTION REQUIRED: copy any of licenseKey / llmApiKey /`);
  console.log(`    domains back from the backup by hand.`);
  console.log(`    A NEW authToken will be generated — every thin client pointing at this`);
  console.log(`    server must be updated, or their recall will 401 (silently, fail-soft).`);

  return { quarantined: true, backupPath, keys };
}

/**
 * Generate a random auth token in the format hctx-<32 hex chars>.
 * Exported for testability.
 */
export function generateAuthToken(): string {
  return `hctx-${randomBytes(16).toString("hex")}`;
}

/**
 * Ensure a server-mode auth token exists in config.json.
 * Generates and saves one if absent. Never overwrites an existing token.
 * Returns the token (existing or newly generated).
 * Exported for testability.
 */
export function persistAuthToken(configPath: string): { token: string; generated: boolean } {
  // Strict load: a malformed existing config throws here — NEVER mint a fresh
  // token over a wiped stub (the 0.16.x BLOCKER: this writer was the worst — a
  // fleet-wide 401 on a hand-edit slip). ENOENT seeds {} (fresh install).
  const { config } = loadConfigStrict(configPath);

  if (config.authToken && typeof config.authToken === "string") {
    return { token: config.authToken, generated: false };
  }

  const token = generateAuthToken();
  config.authToken = token;
  mkdirSync(HICORTEX_HOME, { recursive: true });
  writeConfigJsonPrivate(configPath, JSON.stringify(config, null, 2));
  return { token, generated: true };
}

/**
 * Ensure a stable per-install `agentId` UUID is set on a config object.
 *
 * The id is the client's attribution identity (stored on each captured
 * memory as `source_agent_id`) — it survives agent/machine renames, unlike
 * the readable `source_agent` name. Generated once, never rotated (idempotent:
 * an existing valid `agentId` is always kept). Pure: mutates `config` in place
 * and does NO file IO — BOTH server and client init call this on their
 * in-memory config object before saving (the server path loads/saves
 * config.json around it; the client builds in-memory and saves once).
 * Exported for testability.
 */
export function ensureAgentId(config: Record<string, unknown>): { agentId: string; generated: boolean } {
  if (typeof config.agentId === "string" && config.agentId) {
    return { agentId: config.agentId, generated: false };
  }
  const agentId = randomUUID();
  config.agentId = agentId;
  return { agentId, generated: true };
}

/**
 * Load → ensure → persist wrapper for the `agentId` provenance field. This is
 * the runtime activation path: `ensureAgentId` was historically called ONLY
 * inside `init`, so pre-0.16.2 installs that already ran init never get an
 * `agentId` written → nightly + server boot capture sent `source_agent_id:
 * null` forever (the feature was inert for the entire existing fleet). Both
 * nightly and server boot call THIS on startup so the field self-heals on the
 * first run after upgrade — one read, one conditional write, idempotent.
 *
 * Built on the pure `ensureAgentId` (which init's client path and the unit
 * test still call directly); this wrapper adds the disk IO.
 *
 * Hardening (0.16.x CR BLOCKER): the naive "try { read } catch { seed {} }"
 * + unconditional save WIPES config.json when the file exists but is
 * unparseable (a hand-edit syntax slip) — the catch swallows the parse error,
 * {} is seeded, and the save overwrites the file with just {"agentId": ...},
 * destroying authToken / licenseKey / domains, then
 * cascades into scaffoldDefaultDomains re-seeding the generic vocabulary.
 * This wrapper refuses that path:
 *   - ENOENT (file genuinely absent) → seed {} is correct (new install).
 *   - Any OTHER read/parse failure on a file that EXISTS (corruption,
 *     truncation, bad JSON) → THROW. Swallowing would overwrite the file; the
 *     operator must fix the JSON instead of silently losing it.
 * Save happens ONLY when a new id was generated AND the file already existed
 * — a missing config.json means init was never run (a separate problem), so we
 * do not create a stub file just to hold an agentId. The returned id is still
 * usable in-memory for the run either way.
 *
 * Exported for use by init's server path, nightly.ts, and mcp-server.ts boot.
 */
export function ensureAndPersistAgentId(configPath: string): { agentId: string; generated: boolean } {
  // One source of truth: loadConfigStrict throws on a malformed existing file
  // (never wipe) and returns hadFile=false on ENOENT (do not create a stub).
  const { config, hadFile } = loadConfigStrict(configPath);

  const result = ensureAgentId(config);
  if (result.generated && hadFile) {
    saveConfig(configPath, config);
  }
  return result;
}

/**
 * Decide the per-agent identity id to persist at init (#179; CC default = global,
 * #179 decision). `agentName` is an explicit opt-in only — there is
 * NO hostname default, so an install with no `--agent-name` sends no `?agent=`
 * and shares the global identity (one user = one identity across machines).
 *
 * Empty string == unset everywhere: `--agent-name ""` (or whitespace-only) is
 * the explicit way to opt BACK OUT — it CLEARS any existing `agentName` key and
 * returns to global, rather than erroring as an invalid id.
 *  - explicit `--agent-name <non-empty>` → the sanitized flag (error if it
 *    sanitizes to null, so a bad flag is loud rather than silently ignored);
 *  - explicit `--agent-name ""` / whitespace-only → `clear` (remove the key);
 *  - no flag but an existing non-empty `agentName` → keep it untouched
 *    (non-clobber like persistAuthToken / scaffoldDefaultDomains);
 *  - no flag, no (non-empty) existing value → do not write (global by default).
 * Pure + exported for testability; never touches disk.
 */
export function decideAgentName(
  existing: unknown,
  flag: string | undefined,
): { write: boolean; value: string | null; clear?: boolean; error?: string } {
  if (flag !== undefined) {
    // Explicit empty / whitespace-only value → clear back to global (unset).
    if (flag.trim() === "") return { write: false, value: null, clear: true };
    const s = sanitizeAgentId(flag);
    if (s === null) {
      return {
        write: false,
        value: null,
        error: `Invalid --agent-name '${flag}'. Must contain letters or digits and sanitize to ^[a-z0-9][a-z0-9_-]*$ (max 64 chars). Pass --agent-name "" to clear it (global identity).`,
      };
    }
    return { write: true, value: s };
  }
  if (typeof existing === "string" && existing.trim().length > 0) return { write: false, value: existing };
  return { write: false, value: null };
}

/** Read config.json, set agentName, write it back. Used by the server path.
 *  Routes through loadConfigStrict — a malformed existing config throws rather
 *  than being wiped to a `{agentName: …}` stub (0.16.x BLOCKER; same pattern as
 *  the other four writers). Exported for wipe-protection coverage. */
export function writeAgentNameConfig(configPath: string, value: string): void {
  const { config } = loadConfigStrict(configPath);
  config.agentName = value;
  mkdirSync(HICORTEX_HOME, { recursive: true });
  writeConfigJsonPrivate(configPath, JSON.stringify(config, null, 2));
}

/** Read config.json, delete any `agentName` key, write it back (server path).
 *  Routes through loadConfigStrict — a malformed existing config throws (never
 *  silently no-op). ENOENT is still a silent no-op (hadFile=false → empty
 *  config has no `agentName` key → return without writing). */
function clearAgentNameConfig(configPath: string): void {
  const { config } = loadConfigStrict(configPath);
  if (!("agentName" in config)) return;
  delete config.agentName;
  mkdirSync(HICORTEX_HOME, { recursive: true });
  writeConfigJsonPrivate(configPath, JSON.stringify(config, null, 2));
}

/**
 * Client-init config write: strict-load → apply the client overrides → save.
 * This is the testable seam for the client path's config build (the rest of
 * runClientInit is interactive / mutates ~/.claude / installs the daemon, so it
 * is not unit-testable; this helper is).
 *
 * Strict load closes the 0.16.x BLOCKER for the client path: the old bare
 * `try { parse } catch { warn }` seeded `{}` on a malformed existing config,
 * then proceeded to set mode/serverUrl/authToken/agentId and `saveConfig` —
 * OVERWRITING the file and losing the client's existing `authToken` (→ 401 on
 * the next /search) and `licenseKey`, the same class as the server-side wipe.
 * Now a malformed existing config THROWS (the user is interactive at `init`;
 * they can fix the JSON and re-run, same as the server path). ENOENT → `{}`
 * → a genuinely new client config is built fresh and saved.
 *
 * `agentNameDecision` is resolved by the caller via decideAgentName (which owns
 * the process.exit on an invalid --agent-name flag). A no-flag run passes a
 * {write:false} decision → this helper does not touch `agentName`, preserving
 * whatever the loaded config already carries. Exported for wipe-protection
 * coverage.
 */
export function writeClientConfig(
  configPath: string,
  overrides: { serverUrl: string; authToken?: string; clients?: string[] },
  agentNameDecision?: { write: boolean; value: string | null; clear?: boolean },
): { config: Record<string, unknown> } {
  const { config } = loadConfigStrict(configPath);

  config.mode = "client";
  config.serverUrl = overrides.serverUrl;
  if (overrides.authToken) config.authToken = overrides.authToken;
  // The harnesses this install connected (#664 item 6 / #670): what `doctor`
  // later checks "connected" against. Always the full chosen set — a re-run
  // with a narrower list narrows it, so the file never claims more than is true.
  if (overrides.clients) config.clients = overrides.clients;

  if (agentNameDecision) {
    if (agentNameDecision.clear) {
      delete config.agentName;
    } else if (agentNameDecision.write && agentNameDecision.value) {
      config.agentName = agentNameDecision.value;
    }
    // write:false (no --agent-name flag) → leave the existing agentName as-is.
  }

  // Stable per-install agent id (attribution). Generated once, kept across
  // re-runs (never rotated). An existing id from a prior init is preserved.
  ensureAgentId(config);

  saveConfig(configPath, config);
  return { config };
}

/**
 * Record the harnesses this install connected (`clients` in config.json,
 * server mode — the client path sets it inside writeClientConfig). The list
 * is what `doctor` checks "connected" against, so it is always REPLACED with
 * the set this run set up: a re-run with a narrower list must not leave the
 * file claiming a harness that was skipped. Routes through loadConfigStrict
 * (a malformed existing config throws — never wiped). Prints nothing: the
 * terminal flow's output is unchanged (#670).
 */
export function persistClients(configPath: string, clients: string[]): void {
  const { config } = loadConfigStrict(configPath);
  config.clients = [...clients];
  saveConfig(configPath, config);
}

/**
 * Generic default memory domains scaffolded by server-mode init (issue #150).
 * Deliberately broad, high-level spheres — an editable STARTING POINT, not a
 * taxonomy. Users narrow or replace them to match how THEY think (life areas
 * or project/topic areas both work). There is NO fallback category: a no-fit
 * memory is handled automatically by the weak-primary floor + decay lifecycle
 * (see nofit.ts) — never by a catch-all domain.
 */
export const GENERIC_DEFAULT_DOMAINS: DomainDef[] = [
  { name: "Work", description: "Your job and professional life — employer, clients, workstreams" },
  { name: "Personal", description: "Private life — home, hobbies, everyday matters" },
  { name: "People", description: "Relationships — family, friends, social life, network" },
  { name: "Health", description: "Fitness, wellbeing, medical" },
  { name: "Finance", description: "Money — budgeting, spending, investing" },
];

/**
 * Scaffold the generic default `domains` list into config.json (server mode).
 *
 * Non-clobber (same philosophy as persistAuthToken): only writes when the
 * config has NO `domains` key at all. An existing key — even an empty array —
 * is user-owned and is never touched. Upgrading installs that re-run init get
 * the scaffold too (they have no `domains` key yet); installs that never
 * re-run init keep the legacy project-grouping behaviour.
 *
 * Prints its own hint lines (tested); returns whether it wrote the scaffold.
 * Exported for testability.
 */
export function scaffoldDefaultDomains(configPath: string): { scaffolded: boolean } {
  // Strict load: a malformed existing config throws here — NEVER re-seed the
  // generic defaults over the existing vocabulary (the 0.16.x BLOCKER). ENOENT
  // seeds {} (fresh install → scaffold is the point).
  const { config } = loadConfigStrict(configPath);

  if ("domains" in config) {
    console.log("  ✓ Memory domains already configured — leaving your list as-is");
    return { scaffolded: false };
  }

  config.domains = GENERIC_DEFAULT_DOMAINS;
  mkdirSync(dirname(configPath), { recursive: true });
  writeConfigJsonPrivate(configPath, JSON.stringify(config, null, 2));

  const names = GENERIC_DEFAULT_DOMAINS.map((d) => d.name).join(", ");
  console.log(`  ✓ Memory domains scaffolded in ${configPath}`);
  console.log(`    Defaults: ${names}. Edit the \`domains\` list to match how YOU think —`);
  console.log(`    they can be life areas OR project/topic areas (see domains.example.json in the package).`);
  return { scaffolded: true };
}

/**
 * Determine the npm package specifier used in the generated daemon/timer
 * ExecStart (for npx-thin installs — global-binary installs use the absolute
 * binary path and never call this). Tag-based so restarts pick up new versions.
 *
 * Priority:
 *   1. `updateChannel` config key (e.g. "rc") → `@gamaze/hicortex@<channel>`.
 *      Lets an install pin a release channel — the internal fleet sets "rc" so
 *      its npx-thin hosts track the rc dist-tag through a pre-promotion soak
 *      (otherwise the auto-detect below pins @next, which lags rc).
 *   2. Auto-detect: bare `@gamaze/hicortex` if the running version matches the
 *      npm `latest` tag, else `@gamaze/hicortex@next` (legacy pre-0.10 cron
 *      installs follow @next).
 *
 * Exported + `configDir`-parametrised so the channel override is unit-testable.
 */
export function getPackageSpec(configDir: string = HICORTEX_HOME): string {
  try {
    const { config } = loadConfigStrict(join(configDir, "config.json"));
    const ch = config.updateChannel;
    if (typeof ch === "string") {
      const trimmed = ch.trim();
      // A dist-tag (rc/next/latest) or an exact version — alphanumerics, dot,
      // dash, underscore only. Reject anything else: a newline would break the
      // systemd `ExecStart=` one-liner and `<`/`&` would break the launchd plist
      // XML the timer writes. Fall through to auto-detect + warn.
      if (/^[\w.\-]+$/.test(trimmed)) return `@gamaze/hicortex@${trimmed}`;
      console.warn(
        `[hicortex] config "updateChannel" = ${JSON.stringify(ch)} is not a valid dist-tag/version ` +
        `(use e.g. "rc", "next", or "0.17.1") — ignored.`
      );
    }
  } catch { /* no config yet, or malformed — fall through to auto-detect */ }
  try {
    const currentVersion = JSON.parse(
      readFileSync(join(__dirname, "..", "package.json"), "utf-8")
    ).version;
    const latestVersion = execSync("npm view @gamaze/hicortex version 2>/dev/null", {
      encoding: "utf-8",
      timeout: 5000,
    }).trim();
    if (currentVersion !== latestVersion) {
      return "@gamaze/hicortex@next";
    }
  } catch { /* can't check — default to bare */ }
  return "@gamaze/hicortex";
}

/**
 * Say where the server listens (#664): every interface, by default — the help
 * text used to claim 127.0.0.1. Not an exposure (remote callers need the
 * token; localhost bypasses it), but the operator is told once, right after
 * the server is in place. `indent` matches the surrounding output block.
 */
function printBindDisclosure(indent: string): void {
  console.log(
    `${indent}→ The server listens on ${DEFAULT_BIND_HOST}:${DEFAULT_SERVER_PORT} (every interface). ` +
      `Remote access requires the auth token; localhost bypasses it.`,
  );
}

/**
 * Outcome of installing one supervisor unit (the daemon, the nightly timer).
 * A failure carries `manualCommand` — what runs the unit's job by hand — so
 * the final summary can name the fix. The installer prints the specific error
 * when it happens; this carries the FACT to the summary and the exit code
 * (#664/#670: a failed install used to end in `✓ setup complete`, exit 0).
 * `files` are the unit files written (they are written even when the enable
 * fails — a PATH fix + reload recovers without re-init), for the RESULT block.
 */
/** One supervisor-install outcome — exported for `stay-on-029` (#799), which
 *  regenerates the daemon's spec through this installer's own functions. */
export type UnitInstallResult = { ok: true; files: string[] } | { ok: false; manualCommand: string; files: string[] };

/** Install (or reinstall) the daemon's supervisor unit — exported for
 *  `stay-on-029` (#799): returning to the 0.29 line must regenerate the
 *  daemon's ExecStart, and this is the one writer. */
export function installDaemon(): UnitInstallResult {
  const os = platform();
  const binaryArgs = resolveBinaryArgs();
  // #276: verify the supervisor can actually run (node resolvable on the
  // generated PATH) before writing the plist/unit — turns a silent DOA into a
  // loud install-time warning.
  verifySupervisorRuntime(binaryArgs);
  // The by-hand fallback: what the unsupported-platform branch has always
  // told the user to run, and now also the fix for a failed supervisor install.
  const manualCommand = [...binaryArgs, "server"].join(" ");

  if (os !== "darwin" && os !== "linux") {
    console.log(`  ⚠ Unsupported platform: ${os}. Start the server manually: ${manualCommand}`);
    return { ok: false, manualCommand, files: [] };
  }
  return os === "darwin" ? installLaunchd(binaryArgs) : installSystemd(binaryArgs);
}

function findNpxPath(): string {
  try {
    return execSync("which npx", { encoding: "utf-8" }).trim();
  } catch {
    return "/usr/local/bin/npx";
  }
}

/**
 * True if a resolved binary path lives in npm's ephemeral npx cache
 * (`~/.npm/_npx/<hash>/node_modules/.bin/…`). When `hicortex init` is itself
 * run via `npx -y @gamaze/hicortex init`, npx prepends that cache dir to PATH,
 * so `which hicortex` resolves there. npm garbage-collects `_npx`, so any
 * SessionStart hook or nightly timer wired to such a path breaks silently
 * later — the "looks configured but isn't" trap (#176). Never persist it.
 */
export function isEphemeralNpxPath(binPath: string): boolean {
  return binPath.includes("/_npx/");
}

/**
 * Resolve the absolute path of the hicortex binary.
 * For global npm installs (e.g. /usr/bin/hicortex) this is the binary itself.
 * For dev/npx installs, falls back to `npx <packageSpec> <command>` form.
 * Returns an array: [binaryPath] for global, or [npxPath, "-y", packageSpec] for npx.
 *
 * A `which hicortex` hit inside the npx cache (#176) is REJECTED — it is
 * ephemeral, so we emit the durable `npx -y <spec>` form instead. This is the
 * standard client path (`npx … init`), where the fix matters most.
 */
/** The args the supervisor units run (`[binary]` or `[npx, -y, spec]`) —
 *  exported for `stay-on-029` (#799), whose verification must expect what
 *  the installer would actually write (a global-binary install's units name
 *  the binary, not a package spec). */
export function resolveBinaryArgs(): string[] {
  try {
    const bin = execSync("which hicortex", { encoding: "utf-8" }).trim();
    if (bin && !isEphemeralNpxPath(bin)) return [bin];
  } catch { /* not in PATH as a global binary */ }
  const npxPath = findNpxPath();
  const packageSpec = getPackageSpec();
  return [npxPath, "-y", packageSpec];
}

/**
 * Build the PATH the launchd/systemd supervisors receive (#276). Order:
 *   1. the binary's own dir — so a SIBLING node wins for nvm/volta/npm-global
 *      installs (the version the global was installed under);
 *   2. the dir of the node the supervisor should run under — resolved via
 *      `which node` (the symlink path, stable across upgrades); see
 *      resolveNodeDir(). This is the generic rescue: for bun/pnpm/yarn globals
 *      the bin dir has NO node sibling, and on Apple Silicon node lives in
 *      /opt/homebrew/bin. Baking the resolved node dir in fixes every package
 *      manager without enumerating them;
 *   3. the standard locations — including /opt/homebrew/bin (Apple Silicon
 *      homebrew) as a belt-and-suspenders fallback for the no-sibling case.
 * Deduped (preserving first-seen order); empties dropped.
 */
export function buildSupervisorPath(binaryArgs: string[]): string {
  const binDir = dirname(binaryArgs[0]);
  const nodeDir = resolveNodeDir();
  return [binDir, nodeDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    .filter((d, i, a) => d && a.indexOf(d) === i)
    .join(":");
}

/**
 * Resolve the dir of the node the supervisor should use (#276). Prefers
 * `which node` — the SYMLINK path, stable across version upgrades (homebrew
 * rotates the Cellar target but keeps /opt/homebrew/bin/node) — over
 * process.execPath, which on macOS is the resolved realpath (the versioned
 * Cellar dir, e.g. /opt/homebrew/Cellar/node/X.Y.Z/bin) and STALES on a
 * `brew upgrade node`, re-introducing the silent-death the fix targets. Falls
 * back to process.execPath's dir only if `which node` is unavailable.
 */
function resolveNodeDir(): string {
  try {
    const which = execSync("which node", { encoding: "utf-8", stdio: ["pipe", "pipe", "ignore"] }).trim();
    if (which) return dirname(which);
  } catch { /* node not on PATH — fall through to execPath */ }
  return dirname(process.execPath);
}

/** Dedup flag so the supervisor-runtime warning prints once per `init` run. */
let supervisorRuntimeWarned = false;

/**
 * Install-time smoke test (#276): spawn the resolved binary with the SAME PATH
 * the supervisor will use and confirm it can run (`--version`). Turns the
 * silent-dead-on-arrival case (node unresolvable under launchd's empty PATH →
 * the agent dies at the `#!/usr/bin/env node` shebang with exit 127, capture
 * stops silently, no signal in `status` because the shell PATH masks it) into a
 * LOUD install-time warning. Does NOT block install — the plist/unit is still
 * written so a PATH fix + reload recovers it without re-init.
 */
function verifySupervisorRuntime(binaryArgs: string[]): void {
  if (supervisorRuntimeWarned) return;
  const supervisorEnv = { ...process.env, PATH: buildSupervisorPath(binaryArgs) };
  try {
    execSync([...binaryArgs, "--version"].join(" "), { stdio: "pipe", env: supervisorEnv });
  } catch {
    supervisorRuntimeWarned = true;
    console.error(
      "  ⚠ WARNING: the scheduled daemon/nightly could not run with the generated PATH — " +
      "`node` was not found, so the supervisor will fail silently at runtime (capture stops). " +
      "Reinstall via `npm install -g @gamaze/hicortex` (recommended) or ensure node is at a " +
      "standard location, then re-run `npx @gamaze/hicortex init`.",
    );
  }
}

/** What installing one CC hook did (#670): wrote it, found it already there, or skipped (malformed settings). */
export type HookInstallStatus = "installed" | "already" | "skipped";
export interface HookInstall {
  event: string;
  subcommand: string;
  status: HookInstallStatus;
}

/**
 * Install (or verify) the CC SessionStart hook that runs the canonical command
 * `hicortex learnings-identity` (aliased as the legacy `lessons-context`,
 * #264). The hook fetches the identity layer + lessons from the configured
 * server at session start and injects them as a Markdown block — replacing the
 * old static CLAUDE.md block.
 *
 * Idempotent: skips if a SessionStart hook containing EITHER `learnings-identity`
 * OR the legacy `lessons-context` already exists (so re-init never duplicates,
 * whether the existing hook was written by a pre- or post-#264 install). It does
 * NOT rewrite an existing legacy `lessons-context` hook — the alias keeps old
 * installs working as-is.
 *
 * Uses JSON.parse/JSON.stringify to safely merge into ~/.claude/settings.json.
 *
 * @param settingsPath Override for the settings.json path (used in tests; defaults to CC_SETTINGS).
 */
export function installSessionStartHook(settingsPath?: string): HookInstall {
  return installCcHook("SessionStart", "learnings-identity", 10, settingsPath, ["lessons-context"]);
}

/**
 * Install (or verify) the #192 pushed-recall hooks: `hicortex recall-hook`
 * under UserPromptSubmit (per-prompt recall index) AND under SessionStart
 * (per-session dedup reset — the CLI dispatches on the payload's
 * hook_event_name, so one command serves both events).
 */
export function installRecallHooks(settingsPath?: string): HookInstall[] {
  return [
    installCcHook("UserPromptSubmit", "recall-hook", 3, settingsPath),
    installCcHook("SessionStart", "recall-hook", 3, settingsPath),
  ];
}

/**
 * Shared CC-hook installer: add `hicortex <subcommand>` under the given hook
 * event in ~/.claude/settings.json. Idempotent per (event, subcommand): skips
 * if any existing entry for that event already runs the subcommand — or, when
 * `aliases` is passed, ANY of the alias names. The alias match is what lets a
 * post-#264 install recognize a pre-#264 `lessons-context` hook as "already
 * installed" without rewriting it (the legacy name keeps working via
 * resolveCommandAlias). `timeout` is CC's hook-process kill timeout in SECONDS
 * (the network timeout inside the command is separate and shorter).
 */
function installCcHook(
  eventName: string,
  subcommand: string,
  timeout: number,
  settingsPath?: string,
  aliases: string[] = [],
): HookInstall {
  const targetPath = settingsPath ?? CC_SETTINGS;
  const binaryArgs = resolveBinaryArgs();
  // e.g. "/path/to/hicortex learnings-identity" or "npx -y @gamaze/hicortex recall-hook"
  const command = [...binaryArgs, subcommand].join(" ");

  let settings: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    try {
      settings = JSON.parse(readFileSync(targetPath, "utf-8"));
    } catch {
      // File exists but is malformed — do NOT overwrite (would destroy the user's entire CC config).
      console.log(`  ⚠ ${targetPath} exists but is not valid JSON — skipping ${eventName} hook.`);
      console.log(`    Fix the file, then re-run init, or add the hook manually:`);
      console.log(`    command: "${command}"`);
      return { event: eventName, subcommand, status: "skipped" };
    }
  }

  // Ensure hooks object and the event array exist
  if (!settings.hooks || typeof settings.hooks !== "object") {
    settings.hooks = {};
  }
  const hooks = settings.hooks as Record<string, unknown>;
  if (!Array.isArray(hooks[eventName])) {
    hooks[eventName] = [];
  }
  const entries = hooks[eventName] as Array<unknown>;

  // Idempotent: skip if any existing entry's command runs this subcommand OR
  // one of its aliases (e.g. a pre-#264 `lessons-context` hook when installing
  // the canonical `learnings-identity`). Word-boundary guard so "recall-hook"
  // never matches a hypothetical "recall-hook-foo" command, and so the
  // `learnings-identity`/`lessons-context` pair are distinct (no prefix clash).
  const names = [subcommand, ...aliases];
  const subcommandRe = new RegExp(`(^|\\s)(?:${names.map(escapeRegex).join("|")})(\\s|$)`);
  const alreadyInstalled = entries.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const e = entry as Record<string, unknown>;
    // CC hook format: { hooks: [{ type: "command", command: "..." }] }
    if (Array.isArray(e.hooks)) {
      return e.hooks.some((h: unknown) => {
        if (typeof h !== "object" || h === null) return false;
        const hook = h as Record<string, unknown>;
        return typeof hook.command === "string" && subcommandRe.test(hook.command);
      });
    }
    return false;
  });

  if (alreadyInstalled) {
    console.log(`  ✓ ${eventName} hook (${subcommand}) already installed`);
    return { event: eventName, subcommand, status: "already" };
  }

  entries.push({
    hooks: [{ type: "command", command, timeout }],
  });

  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, JSON.stringify(settings, null, 2));
  console.log(`  ✓ Installed ${eventName} hook: ${command}`);
  return { event: eventName, subcommand, status: "installed" };
}

/**
 * Escape a literal string for safe embedding in a RegExp (alias names like
 * `lessons-context` happen to be regex-safe, but escape anyway so the
 * idempotency check can never break if a future alias contains a metachar).
 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function installLaunchd(binaryArgs: string[]): UnitInstallResult {
  const plistDir = join(homedir(), "Library", "LaunchAgents");
  const plistPath = join(plistDir, "com.gamaze.hicortex.plist");
  const logPath = join(HICORTEX_HOME, "server.log");
  const errLogPath = join(HICORTEX_HOME, "server-err.log");

  // Build ProgramArguments as individual <string> elements.
  const programArgs = [...binaryArgs, "server"]
    .map((a) => `    <string>${a}</string>`)
    .join("\n");

  // PATH must start with the binary's own directory so the sibling node
  // binary (correct version for nvm installs) is found first.
  // launchd has no PATH by default; without this, node itself won't be found.
  const supervisorPath = buildSupervisorPath(binaryArgs);

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.gamaze.hicortex</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${errLogPath}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${supervisorPath}</string>
  </dict>
</dict>
</plist>`;

  mkdirSync(plistDir, { recursive: true });
  mkdirSync(HICORTEX_HOME, { recursive: true });
  writeFileSync(plistPath, plist);

  try {
    // Unload first if already loaded (idempotent)
    try { execSync(`launchctl unload ${plistPath} 2>/dev/null`); } catch { /* not loaded */ }
    execSync(`launchctl load ${plistPath}`);
    console.log(`  ✓ Installed launchd daemon: ${plistPath}`);
    return { ok: true, files: [plistPath] };
  } catch (err) {
    console.error(`  ✗ Failed to load launchd plist: ${err}`);
    return { ok: false, manualCommand: [...binaryArgs, "server"].join(" "), files: [plistPath] };
  }
}

function installSystemd(binaryArgs: string[]): UnitInstallResult {
  const unitDir = join(homedir(), ".config", "systemd", "user");
  const servicePath = join(unitDir, "hicortex.service");

  const execStart = [...binaryArgs, "server"].join(" ");
  // PATH must start with the binary's own directory (see installLaunchd for rationale).
  const supervisorPath = buildSupervisorPath(binaryArgs);

  const service = `[Unit]
Description=Hicortex MCP server — long-term memory for AI agents

[Service]
Type=simple
ExecStart=${execStart}
Restart=on-failure
RestartSec=10
StandardOutput=journal
StandardError=journal
Environment=PATH=${supervisorPath}

[Install]
WantedBy=default.target
`;

  mkdirSync(unitDir, { recursive: true });
  writeFileSync(servicePath, service);

  try {
    execSync("systemctl --user daemon-reload");
    execSync("systemctl --user enable --now hicortex.service");
    console.log(`  ✓ Installed systemd service: ${servicePath}`);
    return { ok: true, files: [servicePath] };
  } catch (err) {
    console.error(`  ✗ Failed to enable systemd service: ${err}`);
    return { ok: false, manualCommand: [...binaryArgs, "server"].join(" "), files: [servicePath] };
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Run `init` — the terminal flow. Resolves with the process exit code (0 =
 * ok) rather than calling process.exit(): cli.ts sets `process.exitCode`, so
 * stdout — a pipe when an agent runs the CLI — is flushed before the process
 * goes (#664/#670).
 *
 * The flow is detect → report → actions → Continue? → the interactive
 * answers (the model menu, the Claude Desktop question) → executeInstall —
 * the SAME install steps `init apply` runs (#670). The printed lines are
 * today's; what changed is where the decisions come from.
 */
export async function runInit(
  options: {
    serverUrl?: string;
    agentName?: string;
    repairConfig?: boolean;
    /** Client mode: read the server's auth token from this file (#664/#670). */
    tokenFile?: string;
    /** Client mode: read the server's auth token from all of stdin (#664/#670). */
    tokenStdin?: boolean;
    /**
     * Only these harnesses are set up (#664 item 6): a comma list of
     * claude-code, hermes, pi, opencode, openclaw — Claude Code included only
     * when listed. Unset = today's default (every detected harness + Claude
     * Code). Validated here, before anything runs: a bad id is a usage error.
     */
    clients?: string;
  } = {}
): Promise<number> {
  // #688 step 4 (PR N; the definition is addendum 5's, ruling M): read
  // before anything below can create anything — the records' condition is
  // "this run created the installation", and the repair path's marker write
  // creates files. The test is the three installation FILES, not the
  // directory: an installation made into a directory that exists but is
  // empty — a mounted volume — is still created by the run that fills it,
  // and a home with a malformed configuration being repaired existed.
  const homeExistedAtStart = installationExists(HICORTEX_HOME);
  // --repair-config: quarantine a malformed config.json BEFORE any writer runs,
  // so the strict loaders see ENOENT and rebuild instead of throwing. Must come
  // first — every writer downstream loads through loadConfigStrict.
  if (options.repairConfig) {
    quarantineMalformedConfig(join(HICORTEX_HOME, "config.json"));
    // CR warning 2 (#271): repair-config is a plausible post-upgrade recovery
    // action, so it MUST (re)write the localhost-bypass marker itself — defensive
    // against a future early-return in this block. The full-init path writes it
    // again inside executeInstall (idempotent: same content, returns false the
    // second time). Never written in hosted mode (the boot assertion refuses
    // to start with the marker present).
    writeLocalhostBypassMarker(HICORTEX_HOME);
  }

  // The token flags are client-mode inputs: a local server mints its own
  // token, so without --server they are a mistake — say so before any write.
  if ((options.tokenFile !== undefined || options.tokenStdin) && !options.serverUrl) {
    console.error("[hicortex] init: --token-file / --token-stdin go with --server <url> (client mode).");
    return 1;
  }

  // --clients: resolve the harness set up front so a typo is loud and the
  // report below can describe what WILL be set up.
  let chosen: HarnessId[] | undefined;
  if (options.clients !== undefined) {
    const parsed = parseHarnessList(options.clients);
    if (!parsed.ok) {
      console.error(`[hicortex] init: ${parsed.error}`);
      return 1;
    }
    if (parsed.harnesses.length === 0) {
      console.error(`[hicortex] init: --clients needs at least one harness — the ids are ${HARNESS_IDS.join(", ")}.`);
      return 1;
    }
    chosen = parsed.harnesses;
  }

  if (options.serverUrl) {
    const supplied = await resolveClientToken(options);
    if ("error" in supplied) {
      console.error(`  ✗ ${supplied.error}`);
      return 1;
    }
    return runClientInit(options.serverUrl, options.agentName, supplied.token, chosen, supplied.token !== undefined);
  }

  console.log("Hicortex — Setup for Claude Code\n");

  // Phase 1: Detect
  console.log("Detecting existing setup...\n");
  const d = await detect();

  // Phase 2: Report
  console.log("Found:");
  if (d.localServer) console.log(`  • Local server running at ${d.localServerUrl} (${d.memoryCount ?? "?"} memories)`);
  if (d.remoteServer) console.log(`  • Remote server at ${d.remoteServerUrl} (${d.memoryCount ?? "?"} memories)`);
  if (d.ocPlugin) console.log("  • OpenClaw plugin installed");
  if (d.hermesFound) console.log(`  • Hermes found at ${HERMES_HOME}`);
  if (d.piFound) console.log(`  • Pi found at ${PI_AGENT_DIR}`);
  if (d.opencodeFound) console.log(`  • opencode found at ${OPENCODE_CONFIG_DIR}`);
  if (d.desktopFound) console.log(`  • Claude Desktop found at ${d.desktopDir}`);
  if (d.ccMcpRegistered) console.log("  • CC MCP already registered");
  if (d.existingDb) console.log(`  • Database at ${d.dbPath}`);
  if (!d.localServer && !d.remoteServer && !d.ocPlugin && !d.existingDb) {
    console.log("  • Fresh install (no existing Hicortex found)");
  }
  console.log();

  // Determine server URL
  let serverUrl: string;

  if (d.localServer) {
    serverUrl = d.localServerUrl!;
    console.log(`Using existing local server at ${serverUrl}`);
    printBindDisclosure("");
  } else if (d.remoteServer) {
    serverUrl = d.remoteServerUrl!;
    console.log(`Using remote server at ${serverUrl}`);
  } else {
    serverUrl = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
    console.log("No running server found. Will install a local daemon.");
  }
  console.log();

  // The harness set: today's default is every detected harness + Claude
  // Code; --clients narrows it to the listed ones (#664 item 6).
  const harnesses = chosen ?? defaultHarnesses(harnessDetected(d));
  const cc = harnesses.includes("claude-code");

  // Phase 2.5: Actions summary (today's lines, in today's order, for the
  // default set — derived from the chosen harnesses so --clients is truthful)
  const actions: string[] = [];
  if (!d.localServer && !d.remoteServer) actions.push("Install Hicortex server daemon");
  if (cc && !d.ccMcpRegistered) actions.push("Register MCP server in CC settings");
  if (harnesses.includes("hermes")) actions.push("Install Hermes plugin + configure");
  if (harnesses.includes("pi")) actions.push("Install Pi extension");
  if (harnesses.includes("opencode")) actions.push("Install opencode plugin");
  if (cc) actions.push("Install SessionStart hook (query-time lessons)");

  if (actions.length === 0 && chosen === undefined) {
    console.log("Everything is already configured. Nothing to do.");
    return 0;
  }

  console.log("Actions:");
  actions.forEach((a) => console.log(`  - ${a}`));
  console.log();

  // Claude Code is not installed, yet its config (the ~/.claude.json MCP
  // entry, the ~/.claude/settings.json hooks) is written anyway so everything
  // is ready when it is — disclosed here (#664/#670: a Hermes-only visitor
  // used to get Claude Code files without being told). Only when Claude Code
  // is in fact being set up; the choice is `--clients` or the interview flow.
  if (!d.ccFound && cc) {
    console.log(
      "  ℹ Claude Code is not installed on this machine. Its config (~/.claude.json, ~/.claude/settings.json)",
    );
    console.log("    will be written anyway so the MCP server and hooks are ready when it is installed.");
    console.log("    To choose which harnesses to connect: `hicortex init plan`, then `hicortex init apply`.");
    console.log();
  }

  // No answer — stdin closed before anyone answered, the normal condition in
  // an agent tool shell — is CANCEL, never consent; so is an explicit `n`. An
  // explicit empty line is a real answer (accept the default) and proceeds.
  // Both cancel paths exit 1: nothing was installed, and the exit code says so.
  const answer = await ask("Continue? [Y/n] ");
  if (answer === NO_ANSWER || answer.toLowerCase() === "n") {
    console.log("Cancelled — nothing was installed.");
    if (answer === NO_ANSWER) {
      console.log("  (stdin ended before an answer — run init in a terminal to confirm interactively)");
    }
    return 1;
  }

  console.log();

  // Phase 3: Execute. The model question is the terminal's own (the numbered
  // menu), asked exactly where it always was; the decision then rides into
  // the shared install steps, which write it and print the outcome. The key
  // question rides beside it (the plan's own order: right after the mode).
  // Claude Desktop is asked inside the steps, after the batch actions —
  // today's position — through the callback.
  const model = await promptModelDecision();
  const licenseKey = await promptLicenseKey();
  const outcome = await executeInstall(
    { mode: "server", serverUrl, licenseKey, model, harnesses, claudeDesktop: false },
    installFacts(d),
    {
      revealToken: true,
      agentName: options.agentName,
      askClaudeDesktop: (url, token) => setupClaudeDesktop(url, token),
      homeExistedAtStart,
    },
  );
  // An aborted run printed its error and stopped (an invalid --agent-name):
  // exit 1 with nothing after it, as before.
  if (outcome.aborted) return 1;

  for (const note of outcome.notes) console.log(note);
  console.log("Next steps:");
  // Counter-based so the list stays contiguous (1,2,3,4) whether or not Hermes
  // was set up — a conditional middle step used to leave a "1, 3, 4" gap.
  let step = 1;
  if (cc) {
    console.log(`  ${step++}. Restart Claude Code to pick up the new MCP server and SessionStart hook`);
  }
  if (harnesses.includes("hermes")) {
    console.log(`  ${step++}. Activate the Hermes plugin: run \`hermes memory setup\`, select 'hicortex', then restart the gateway(s)`);
  }
  console.log(`  ${step++}. Ask your agent: 'What Hicortex tools do you have?'`);
  console.log(`  ${step++}. Check server: curl ${serverUrl}/health`);
  return outcome.failed.length > 0 ? 1 : 0;
}

/**
 * Today's default harness set: every detected harness + Claude Code. OpenClaw
 * is never in it — init installs nothing for OpenClaw (the plugin is
 * `openclaw plugins install`), so by default nothing is claimed for it.
 */
export function defaultHarnesses(detected: Record<HarnessId, boolean>): HarnessId[] {
  return HARNESS_IDS.filter((id) => id === "claude-code" || (id !== "openclaw" && detected[id]));
}

/** Which harnesses detect() found, by harness id. */
function harnessDetected(d: DetectionResult): Record<HarnessId, boolean> {
  return {
    "claude-code": d.ccFound,
    hermes: d.hermesFound,
    pi: d.piFound,
    opencode: d.opencodeFound,
    openclaw: d.ocFound,
  };
}

/**
 * The facts executeInstall needs, straight from a detection — no model
 * detection (the install does not ask the model question; it applies a
 * decision already made). `null` = the client flow, which never runs detect()
 * (nothing is detected, nothing is installed locally). The interview flow
 * builds richer facts through collectFacts.
 */
function installFacts(d: DetectionResult | null): InstallFacts {
  return {
    os: platform(),
    arch: arch(),
    nodeVersion: process.version,
    hicortexHome: HICORTEX_HOME,
    configExists: existsSync(join(HICORTEX_HOME, "config.json")),
    configMalformed: false,
    localServerUrl: d?.localServerUrl,
    memoryCount: d?.memoryCount,
    remoteServerUrl: d?.remoteServerUrl,
    existingDb: d?.existingDb ?? false,
    dbPath: d?.dbPath,
    ccMcpRegistered: d?.ccMcpRegistered ?? false,
    harnessDetected: d ? harnessDetected(d) : { "claude-code": false, hermes: false, pi: false, opencode: false, openclaw: false },
    desktopFound: d?.desktopFound ?? false,
    desktopDir: d?.desktopDir,
    configuredModel: null,
    model: { ollamaModels: [], claudeBinary: null, keyCandidates: [] },
  };
}

/**
 * The facts the interview flow reads: detection + the model sources + the
 * configured model (by name). Read-only throughout — `init plan` is built on
 * this and must write nothing. A malformed config.json is a FACT here (the
 * plan says so and names --repair-config), not a throw.
 */
async function collectFacts(d: DetectionResult): Promise<InstallFacts> {
  const facts = installFacts(d);
  facts.model = detectModelCandidates();
  try {
    const { config } = loadConfigStrict(join(HICORTEX_HOME, "config.json"));
    facts.configuredModel = describeModel(config);
  } catch {
    facts.configMalformed = true;
  }
  return facts;
}

/**
 * The installer's read-only facts, for a command that is NOT an install:
 * `hicortex doctor` reads them so it and the installer agree on what
 * "detected" means (the same detect(), the same harness-detection rules).
 * Writes nothing — see collectFacts.
 */
export async function collectInstallFacts(): Promise<InstallFacts> {
  return collectFacts(await detect());
}

/** The telemetry disclosure at install time (informed consent) — identical in both flows. */
function printTelemetryDisclosure(): void {
  // Opt-out telemetry is only acceptable if the user is TOLD about it.
  console.log("Anonymous usage telemetry (aggregate counts only, no content) is on by default —");
  console.log("see exactly what is sent with `hicortex telemetry`; to opt out, add");
  console.log('"telemetry": false to ~/.hicortex/config.json or set HICORTEX_TELEMETRY=off.\n');
}

/** The #436 lookback note, told once at install — today's wording per mode. */
function historyImportNote(mode: "server" | "client"): string {
  const where = mode === "client" ? "sessions on this machine by default" : "sessions by default";
  return (
    `History import: the first nightly captures the last ${DEFAULT_FIRST_RUN_LOOKBACK_DAYS} days of your agents' ${where} — ` +
    "run `hicortex nightly --recapture-window <days>` once to import more."
  );
}

interface ExecuteOptions {
  /**
   * Terminal flow: print the auth token VALUE (the user's own terminal) and
   * offer it in the Hermes hint. `init apply`: never — an agent's transcript
   * is captured into memory nightly, so the token is named, not shown.
   */
  revealToken: boolean;
  /** The token came from --token-file / --token-stdin: the user already holds it, so even the terminal does not echo it. */
  tokenFromFile?: boolean;
  /** `--agent-name` (both flows). */
  agentName?: string;
  /**
   * Terminal flow: ask Claude Desktop here, after the batch actions (today's
   * position) and hand the answer to the shared step. Omitted → the resolved
   * `claudeDesktop` answer decides.
   */
  askClaudeDesktop?: (serverUrl: string, authToken: string) => Promise<boolean>;
  /**
   * #688 step 4 (addendum 5): whether an installation already existed when
   * the COMMAND started (`installationExists` — the three files, not the
   * directory). Both terminal flows capture it before anything can write or
   * quarantine; omitted → the steps measure at their own start (the client
   * flow, which writes nothing first).
   */
  homeExistedAtStart?: boolean;
}

/**
 * THE install steps, run by both flows (#670): everything that writes, in
 * today's order, printing today's lines. The terminal flow (runInit) calls
 * it with the answers its prompts produced and `revealToken: true`; `init
 * apply` calls it with the validated answers file and `revealToken: false`.
 * Because there is one function, the two installs cannot drift: the same
 * config writers, the same supervisor units, the same harness steps, gated
 * by the same chosen-harness set.
 *
 * Returns what happened — files written, failures, how each harness was
 * connected — for the summary (terminal: today's lines; apply: the RESULT
 * block). The auth token value is NOT part of the outcome by design.
 */
async function executeInstall(resolved: ResolvedInstall, facts: InstallFacts, opts: ExecuteOptions): Promise<InstallOutcome> {
  const configPath = join(HICORTEX_HOME, "config.json");
  const written: string[] = [];
  const failed: string[] = [];
  const connections: HarnessConnection[] = [];
  const notes: string[] = [];
  // #688 step 4 (PR N): the licence acceptance's one condition — THIS run
  // created the installation (addendum 5's definition: none of the three
  // files existed when the command started). Re-running the installer over
  // an existing home (the documented way to reconfigure) prints the
  // by-installing line and writes no record; a fresh home gets the record
  // as part of being installed. (opts.homeExistedAtStart is the terminal
  // flow's own answer, captured before its --repair-config path can
  // quarantine anything.)
  const createdHome = opts.homeExistedAtStart !== undefined ? !opts.homeExistedAtStart : !installationExists(HICORTEX_HOME);
  // #688 step 4 (PR T, fix round 1 addendum 4): the creation record is the
  // FIRST write an install makes to a home it created — ahead of the
  // configuration, ahead of the daemon. THE ORDER INVARIANT: whenever a
  // configuration file appears in a home, its creation record is already
  // there — on the release that brings the limits, the daemon's boot lays
  // the transition record before the database is opened, and a NEW home must
  // not be read as "an installation that existed before" (a configuration
  // file, no creation record) in the window between the two writes. (If a
  // later step of the install fails, the record stays and the next run over
  // that home completes it — the home was still created by the installer.)
  // A write that cannot land is a NOTE, not a failure: the installation
  // itself is complete.
  if (createdHome) {
    const created = ensureHomeCreatedRecord(HICORTEX_HOME, new Date(), pkgVersion());
    if (!created.wrote) {
      notes.push("The home's creation record could not be written — this install counts as pre-existing at the release that brings the limits.");
    }
  }
  const chosen = new Set(resolved.harnesses);
  const cc = chosen.has("claude-code");
  const note = (id: HarnessId, lines: string[]): void => {
    connections.push({ id, lines });
  };

  // The outcome so far — what the early-exit paths (an invalid --agent-name)
  // hand back: everything before them ran and is reported; nothing after.
  const soFar = (extra: Partial<InstallOutcome>): InstallOutcome => ({
    mode: resolved.mode,
    serverUrl: resolved.serverUrl ?? `http://127.0.0.1:${DEFAULT_SERVER_PORT}`,
    serverReused: false,
    configPath,
    authTokenStored: null,
    model: null,
    harnesses: connections.sort(byHarnessOrder),
    claudeDesktop: "not reached",
    written: dedupe(written),
    failed,
    aborted: false,
    notes,
    ...extra,
  });

  // --agent-name is not a question; both flows apply it the same way. An
  // invalid name stops the run: the error is printed and the exit code is 1.
  const applyAgentName = (): boolean => {
    if (opts.agentName === undefined) return true;
    const decision = decideAgentName(undefined, opts.agentName);
    if (decision.error) {
      console.error(`  ✗ ${decision.error}`);
      failed.push(decision.error);
      return false;
    }
    if (decision.clear) {
      clearAgentNameConfig(configPath);
      written.push(configPath);
      console.log("  ✓ Agent name cleared — global identity");
    } else if (decision.write && decision.value) {
      writeAgentNameConfig(configPath, decision.value);
      written.push(configPath);
      console.log(`  ✓ Agent name set to '${decision.value}'`);
    }
    return true;
  };

  /** Claude Code's own steps, split as today: the MCP entry + permissions + legacy cleanup run before the other harnesses, the hooks after. */
  const ccLines: string[] = [];
  /** Server flow: the local server needs no credentials from a co-located client — the plain `claude mcp add` registration. */
  const registerCcLocal = (serverUrl: string): void => {
    const registration = registerCcMcp(serverUrl);
    if (registration) {
      written.push(registration.file);
      // What `claude mcp list` saw, not what init intended — the agent relays this.
      ccLines.push(ccMcpResultLine(registration));
    } else {
      ccLines.push("MCP NOT registered — ~/.claude.json is not valid JSON (fix it and re-run)");
    }
  };
  /** Client flow: with a token the entry carries the bearer header (written directly); without one, the plain registration. */
  const registerCcRemote = (serverUrl: string, authToken: string): void => {
    if (!authToken) {
      registerCcLocal(serverUrl);
      return;
    }
    // Write directly with auth header
    const claudeJsonPath = join(homedir(), ".claude.json");
    let claudeConfig: Record<string, unknown> = {};
    let claudeJsonOk = true;
    if (existsSync(claudeJsonPath)) {
      try {
        claudeConfig = JSON.parse(readFileSync(claudeJsonPath, "utf-8"));
      } catch {
        console.log(`  ⚠ ${claudeJsonPath} exists but is not valid JSON — skipping MCP registration. Fix the file, then re-run init or run: claude mcp add hicortex --transport sse ${serverUrl}/sse`);
        claudeJsonOk = false;
      }
    }
    if (claudeJsonOk) {
      if (!claudeConfig.mcpServers) claudeConfig.mcpServers = {};
      (claudeConfig.mcpServers as Record<string, unknown>).hicortex = {
        type: "sse",
        url: `${serverUrl}/sse`,
        headers: { "Authorization": `Bearer ${authToken}` },
      };
      writeFileSync(claudeJsonPath, JSON.stringify(claudeConfig, null, 2));
      console.log(`  ✓ Registered MCP server with auth`);
      written.push(claudeJsonPath);
      ccLines.push(`MCP entry with the auth header written to ${claudeJsonPath}`);
    } else {
      ccLines.push("MCP NOT registered — ~/.claude.json is not valid JSON (fix it and re-run)");
    }
  };
  const ccPermsAndCleanup = (): void => {
    const perms = allowHicortexTools();
    if (perms.wrote && perms.file) written.push(perms.file);
    ccLines.push(perms.skipped ? `tool permissions skipped — ${perms.skipped}` : perms.wrote ? `tool permissions added to ${perms.file}` : `tool permissions already present in ${perms.file}`);
    // Remove legacy pre-0.10 CC commands (/learn, /hicortex-activate) if present
    cleanupLegacyCcCommands();
  };
  const ccHooks = (): void => {
    // Install CC SessionStart hook for query-time lesson injection (#264) and
    // the #192 per-prompt pushed-recall hooks.
    const hooks = [installSessionStartHook(), ...installRecallHooks()];
    if (hooks.some((h) => h.status === "installed")) written.push(CC_SETTINGS);
    ccLines.push(`hooks in ${CC_SETTINGS}: ${hooks.map((h) => `${h.event} ${h.subcommand} (${h.status})`).join(", ")}`);
    // Strip the old static lessons block from CLAUDE.md (0.9.0 migration).
    // Lessons are now delivered via the SessionStart hook instead.
    const claudeMdPath = join(homedir(), ".claude", "CLAUDE.md");
    if (removeLessonsBlock(claudeMdPath)) {
      console.log(`  ✓ Removed old static lessons block from ${claudeMdPath} — lessons now injected at session start`);
    }
  };

  /**
   * The detected-harness setups in today's order. A harness the person chose
   * but that was not detected is still set up — their decision. `headers`:
   * the client flow prints a "X detected — installing..." line before each
   * (today's output); the server flow never did.
   */
  const otherHarnesses = (detected: Record<HarnessId, boolean>, serverUrl: string, authToken: string, hermesPreviousUrl: string | undefined, headers: boolean): void => {
    if (chosen.has("hermes")) {
      // localhost bypass makes the token optional for co-located installs;
      // pass it for remote setups so setupHermes can include it in its instructions.
      const isLocal = serverUrl.includes("127.0.0.1") || serverUrl.includes("localhost");
      if (headers) console.log(detected.hermes ? "\nHermes detected — installing plugin..." : "\nHermes — installing plugin...");
      const step = setupHermes(serverUrl, isLocal ? "" : authToken, hermesPreviousUrl, { revealToken: opts.revealToken && !opts.tokenFromFile });
      written.push(...step.written);
      note("hermes", [step.note]);
    }
    if (chosen.has("pi")) {
      if (headers) console.log(detected.pi ? "\nPi detected — installing extension..." : "\nPi — installing extension...");
      const step = setupPi();
      written.push(...step.written);
      note("pi", [step.note]);
    }
    if (chosen.has("opencode")) {
      if (headers) console.log(detected.opencode ? "\nopencode detected — installing plugin..." : "\nopencode — installing plugin...");
      const step = setupOpencode();
      written.push(...step.written);
      note("opencode", [step.note]);
    }
    if (chosen.has("openclaw")) {
      // init installs no OpenClaw plugin — that is openclaw's own command (an
      // external action with its own approval). Recorded as chosen so `doctor`
      // expects it; said plainly so nobody believes it was done.
      console.log(`  ℹ openclaw — nothing to install here; run \`${OPENCLAW_INSTALL_COMMAND}\` and restart the gateway (it needs a running server).`);
      note("openclaw", [`not installed by init — run \`${OPENCLAW_INSTALL_COMMAND}\`, then \`openclaw gateway restart\` (the plugin needs a running server)`]);
    }
  };

  // The Claude Desktop opt-in: the terminal asks here (after the batch
  // actions — today's position); apply uses the answers file.
  let claudeDesktopNote = "not requested";
  const claudeDesktopStep = async (serverUrl: string, authToken: string): Promise<void> => {
    const wanted = opts.askClaudeDesktop ? await opts.askClaudeDesktop(serverUrl, authToken) : resolved.claudeDesktop;
    if (!wanted) return;
    const step = writeClaudeDesktopEntry(serverUrl, authToken);
    written.push(...step.written);
    claudeDesktopNote = step.note;
  };

  if (resolved.mode === "server") {
    const serverUrl = resolved.serverUrl ?? `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;

    // Persist LLM config for the daemon: the decision (the menu's, or the
    // answers file's) written through the one model write site.
    applyModelDecisionToConfig(configPath, resolved.model);
    for (const line of modelOutcomeLines(resolved.model)) console.log(line);
    if (resolved.model.kind === "apply" || (resolved.model.kind === "skip" && resolved.model.reason === "skip")) written.push(configPath);

    // Generate and persist auth token (upgrade-safe: never overwrites existing token).
    const { token: authToken, generated: tokenGenerated } = persistAuthToken(configPath);
    if (tokenGenerated) {
      written.push(configPath);
      if (opts.revealToken) {
        console.log(`\n  Auth token for clients: ${authToken}`);
        console.log(`  (stored in ~/.hicortex/config.json — also shown by \`hicortex status\`)\n`);
      } else {
        console.log(`  ✓ Auth token generated — stored in ${configPath} (shown by \`hicortex status\`)`);
      }
    } else {
      console.log(`  ✓ Auth token already configured`);
    }

    // Stable per-install agent id (attribution on captured memories; survives
    // renames). Generated once, never rotated — same non-clobber philosophy as
    // the auth token. Goes through ensureAndPersistAgentId (hardened wrapper:
    // throws on a malformed existing config instead of swallowing + wiping, and
    // saves ONLY when a new id was generated). persistAuthToken above already
    // ensured config.json exists by this point. The client path shares the SAME
    // loadConfigStrict discipline via writeClientConfig — it throws on a malformed
    // existing config too (ENOENT builds a fresh client config), so no path in
    // init silently wipes config.json anymore.
    const agentIdResult = ensureAndPersistAgentId(configPath);
    if (agentIdResult.generated) {
      written.push(configPath);
      console.log(`  ✓ Agent id: ${agentIdResult.agentId}`);
    }

    // Scaffold the generic default memory domains (server mode only — domains
    // live in the server's config; a client's memories are classified by the
    // server). Non-clobber: an existing `domains` key is never touched.
    // Classification activates automatically once an LLM is configured; until
    // then domains sit inert (strict-skip path).
    if (scaffoldDefaultDomains(configPath).scaffolded) written.push(configPath);

    // Write the localhost auth-bypass marker (#110 §2, #271 — Phase 0B). The
    // bypass is marker-gated from 0.18: self-hosted init writes the marker so
    // existing installs keep the bypass after upgrade + re-init; a hosted tenant
    // dir is fail-closed by default. Idempotent (overwrites an existing marker,
    // refreshing the note). Never written in hosted mode (the boot assertion
    // would refuse to start with the marker present).
    const markerCreated = writeLocalhostBypassMarker(HICORTEX_HOME);
    if (markerCreated) {
      written.push(localhostBypassMarkerPath(HICORTEX_HOME));
      console.log("  ✓ Localhost auth-bypass marker written");
    }

    // Per-agent identity id (#179): server mode writes it ONLY when the operator
    // passes --agent-name. Without the flag no agentName is written and the
    // co-located CC shares the global identity (global by default). Explicit flag
    // overwrites on re-init; `--agent-name ""` clears it back to global.
    if (!applyAgentName()) return soFar({ aborted: true, authTokenStored: configPath });

    // The harnesses this install connects — what `doctor` later checks.
    persistClients(configPath, resolved.harnesses);
    written.push(configPath);

    // Install the scheduling timer: the CONSOLIDATION timer (full nightly — its
    // capture phase IS the capture mechanism; #596 retired the separate capture
    // watchdog as obsolete since the distill queue #529). A leftover watchdog
    // unit from a 0.17–0.26 install is removed so re-init never resurrects it;
    // customize the consolidation slots via consolidationHours in config.json.
    removeCaptureWatchdogTimer();
    const timer = installConsolidationTimer(resolveConsolidationHours("server"));
    written.push(...timer.files);
    if (!timer.ok) {
      failed.push(`the nightly timer did not install — enable it manually with: ${timer.manualCommand}`);
    }

    // Install daemon if needed (a detected running local server — or a
    // reachable HICORTEX_SERVER_URL — is reused, as it always was).
    if (!facts.localServerUrl && !facts.remoteServerUrl) {
      const daemon = installDaemon();
      written.push(...daemon.files);
      if (!daemon.ok) {
        failed.push(`the server daemon did not install — start it manually with: ${daemon.manualCommand}`);
      }
      printBindDisclosure("  ");
      // Give daemon a moment to start
      console.log("  ⏳ Waiting for server to start...");
      await new Promise((r) => setTimeout(r, 5000));

      // Verify
      try {
        const resp = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(3000) });
        if (resp.ok) {
          console.log("  ✓ Server is running");
        } else {
          console.log("  ⚠ Server started but health check returned non-200. Check logs at ~/.hicortex/server.log");
        }
      } catch {
        console.log("  ⚠ Server may still be starting. Check: curl http://127.0.0.1:8787/health");
      }
    }

    // Register MCP + tool permissions + legacy cleanup (Claude Code, when chosen)
    if (cc) {
      if (!facts.ccMcpRegistered) registerCcLocal(serverUrl);
      else ccLines.push(`MCP already registered`);
      ccPermsAndCleanup();
    }

    // Setup the other chosen harnesses, in today's order.
    otherHarnesses(facts.harnessDetected, serverUrl, authToken, undefined, false);

    // Offer the Claude Desktop MCP entry (opt-in — Desktop's config file
    // belongs to another app, so it gets its own prompt after the batch
    // actions above). No-ops when Desktop is not installed.
    await claudeDesktopStep(serverUrl, authToken);

    if (cc) ccHooks();
    if (cc) note("claude-code", ccLines);
  } else {
    // ---- Client mode: no local DB, no LLM, no daemon — capture timer. ----
    const serverUrl = resolved.serverUrl!;
    const authToken = resolved.token ?? "";
    const detected: Record<HarnessId, boolean> = {
      "claude-code": cc,
      hermes: existsSync(HERMES_HOME),
      pi: existsSync(PI_AGENT_DIR),
      opencode: existsSync(OPENCODE_CONFIG_DIR) || existsSync(OPENCODE_DATA_DIR),
      openclaw: existsSync(OC_CONFIG),
    };

    // Save client config.
    mkdirSync(HICORTEX_HOME, { recursive: true });

    // Per-agent identity id (#179): explicit opt-in only, resolved via
    // decideAgentName. A no-flag run yields a {write:false} decision →
    // writeClientConfig leaves any existing agentName untouched (preserving
    // what the loaded config carries). The client flow's own lines: "cleared",
    // or "sanitized to" — the server flow's "set to" was never printed here.
    const nameDecision = decideAgentName(undefined, opts.agentName);
    if (nameDecision.error) {
      console.error(`  ✗ ${nameDecision.error}`);
      failed.push(nameDecision.error);
      return soFar({ aborted: true });
    }
    if (nameDecision.clear) {
      console.log("  ✓ Agent name cleared — global identity");
    } else if (nameDecision.write && nameDecision.value && opts.agentName && nameDecision.value !== opts.agentName) {
      console.log(`  ℹ Agent name sanitized to '${nameDecision.value}'`);
    }

    // writeClientConfig: strict-load → apply overrides → save. Throws on a
    // malformed existing config (0.16.x BLOCKER — never wipe the client's
    // authToken/licenseKey). ENOENT → fresh client config.
    // The PRE-overwrite serverUrl is captured first: it is what init last
    // wrote into the Hermes plugin's config, so the plugin step can tell an
    // init-owned URL (update it — re-point must reach Hermes like it reaches
    // CC's MCP entry) from a user-set one (keep + warn).
    const previousServerUrl = readPreviousServerUrl(configPath);
    const { config } = writeClientConfig(configPath, { serverUrl, authToken, clients: resolved.harnesses }, nameDecision);
    written.push(configPath);

    console.log(`  ✓ Client config saved to ${configPath}`);
    if (typeof config.agentName === "string") {
      console.log(`  ✓ Agent name: ${config.agentName}`);
    }

    // Register CC MCP pointing to remote server (Claude Code, when chosen)
    if (cc) {
      registerCcRemote(serverUrl, authToken);
      ccPermsAndCleanup();
    }

    // CC hooks + the static CLAUDE.md cleanup (Claude Code, when chosen)
    if (cc) ccHooks();

    // Scheduling — the client's CAPTURE timer (#714): the same `hicortex-nightly`
    // unit names as the server's consolidation timer, running
    // `nightly --capture-only` (a client has no local DB to consolidate, but its
    // sessions still have to be read and shipped — before #714 a client
    // captured only when someone ran the nightly by hand). Slots:
    // `consolidationHours` → legacy `nightlyHour` → the client default [8, 20].
    // The RETIRED capture watchdog (#596 — obsolete since the distill queue
    // #529) is still removed so a 0.17–0.26 leftover never comes back; re-init
    // overwrites a hand-made `hicortex-nightly` unit with the standard one (the
    // server's existing re-init contract, now the client's too). A platform
    // with no supported scheduler never fails the install — the installer
    // prints the by-hand command instead (clientCaptureTimerFailure).
    removeCaptureWatchdogTimer();
    const timer = installClientCaptureTimer(resolveConsolidationHours("client"));
    written.push(...timer.files);
    const timerFailure = clientCaptureTimerFailure(timer);
    if (timerFailure) failed.push(timerFailure);

    // The other chosen harnesses. A token that came from --token-file /
    // --token-stdin was kept off the screen on purpose — the hint names the
    // source instead of echoing it (#670); the interactive prompt's token is
    // still printed for the one paste Hermes requires.
    otherHarnesses(detected, serverUrl, authToken, previousServerUrl, true);

    // Claude Desktop (opt-in; no-ops when Desktop is not installed). The
    // client config was written above, so the entry's package spec already
    // honours updateChannel.
    await claudeDesktopStep(serverUrl, authToken);

    if (cc) note("claude-code", ccLines);
  }

  // #688 step 4 (PR N) — the licence acceptance and the installer's key
  // answer, in the shared tail so both flows get them identically. The
  // by-installing line rides the notes (the terminal flow prints them, `init
  // apply` renders them in the RESULT block); the record is written ONLY when
  // this run created the home. The key answer runs the same probe-first flow
  // the command runs — through a dynamic import, because the command family
  // imports this module's configuration writer — and NEVER fails the install:
  // a refused or failed key is one more line in the summary.
  // The by-installing line is the acceptance of a NEW installation only: it
  // is printed under exactly the condition that records the acceptance (this
  // run created the home). A re-run over an existing home records nothing and
  // claims no acceptance: when it has not accepted, it prints the pointer to
  // `hicortex license accept` / the console / `hicortex stay-on-029`.
  if (createdHome) {
    notes.push(installerAcceptanceLine());
    acceptLicense(HICORTEX_HOME, new Date());
  } else if (licenseAcceptedRecord(HICORTEX_HOME) === null) {
    notes.push(acceptancePointerLine());
  }
  if (resolved.mode === "server" && resolved.licenseKey !== undefined) {
    try {
      const { runInstallerKeyEntry } = await import("./license-cli.js");
      const entry = await runInstallerKeyEntry(HICORTEX_HOME, resolved.licenseKey);
      for (const line of entry.lines) notes.push(`License key: ${line}`);
    } catch (err) {
      notes.push(`License key: the entry could not run (${err instanceof Error ? err.message : String(err)}) — the installation completed; run hicortex license key <key> again.`);
    }
  }

  // The summary + the install ping are the same in both flows. #714: a client
  // whose capture timer failed to enable gets the same INCOMPLETE summary
  // (and exit 1) as a server whose nightly timer did — a client with no
  // schedule silently stops capturing.
  const authTokenStored = resolved.mode === "server" || resolved.token ? configPath : null;
  if (failed.length > 0) {
    console.log(`\n✗ Hicortex ${resolved.mode === "client" ? "client " : ""}setup INCOMPLETE:`);
    for (const failure of failed) console.log(`  - ${failure}`);
    console.log();
  } else if (resolved.mode === "server") {
    console.log("\n✓ Hicortex setup complete!\n");
  } else {
    console.log("\n✓ Hicortex client setup complete!\n");
  }
  printTelemetryDisclosure();
  // Install ping (0.15.2) — sent AFTER the disclosure above, opt-out aware, so
  // the install → first-nightly → retained funnel is measurable. Never blocks:
  // failures are swallowed inside sendLifecycleEvent.
  await sendLifecycleEvent("install", HICORTEX_HOME, readHomeConfig(HICORTEX_HOME), pkgVersion());
  // #436: the first-run lookback cap is invisible until it bites — tell the
  // long-history user where the rest went and how to get it, once, at install.
  notes.push(historyImportNote(resolved.mode));

  // What the config says NOW — the model as written (never as intended).
  let model: ConfiguredModel | null = null;
  try {
    model = describeModel(loadConfigStrict(configPath).config);
  } catch { /* a malformed config would have thrown earlier in a writer */ }

  return soFar({
    serverReused: resolved.mode === "server" && !!(facts.localServerUrl || facts.remoteServerUrl),
    authTokenStored,
    model,
    claudeDesktop: claudeDesktopNote,
  });
}

function byHarnessOrder(a: HarnessConnection, b: HarnessConnection): number {
  return HARNESS_IDS.indexOf(a.id) - HARNESS_IDS.indexOf(b.id);
}

/** First-seen order, no duplicates — config.json is written by several steps. */
function dedupe(paths: string[]): string[] {
  return paths.filter((p, i) => paths.indexOf(p) === i);
}

// ---------------------------------------------------------------------------
// The interview flow: `init plan` / `init apply` (#670)
// ---------------------------------------------------------------------------

/**
 * `init plan` — read-only. Renders the facts and the questions an agent
 * relays to the person. Writes nothing: not a file, not the Hicortex home,
 * not a call to a supervisor. Exit 0 even when the config is malformed (that
 * is a fact the plan reports).
 */
export async function runPlan(opts: { json?: boolean } = {}): Promise<number> {
  const facts = await collectFacts(await detect());
  console.log(opts.json ? JSON.stringify(planData(facts), null, 2) : renderPlan(facts));
  return 0;
}

export interface ApplyOptions {
  /** `--answers <file>`: a JSON path, or `-` for stdin. */
  answers?: string;
  json?: boolean;
  /** The non-secret flags, already parsed by cli.ts. They override the file. */
  flags: ApplyFlags;
  agentName?: string;
  repairConfig?: boolean;
}

/** The answers file (or stdin), parsed. A file that cannot be read or parsed is an answers problem: the OPEN contract, exit 2. */
async function readAnswers(spec: string | undefined): Promise<{ ok: true; answers: unknown } | { ok: false; message: string }> {
  if (spec === undefined) return { ok: true, answers: undefined };
  let raw: string;
  try {
    if (spec === "-") {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      raw = Buffer.concat(chunks).toString("utf-8");
    } else {
      raw = readFileSync(spec, "utf-8");
    }
  } catch (err) {
    return { ok: false, message: `the answers file ${spec} could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (raw.trim() === "") return { ok: true, answers: undefined };
  try {
    return { ok: true, answers: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, message: `the answers file ${spec} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * `--json`: stdout carries exactly ONE JSON document for the agent to parse.
 * The install steps print their progress lines through console.log as they
 * run — for the duration of `fn` those go to stderr (a human still sees
 * them; the parse never meets them). The JSON itself is written through
 * process.stdout.write, so this never touches it. Shared with `doctor --json`.
 */
export async function withLogOnStderr<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = (...args: unknown[]) => console.error(...args);
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

/** One JSON document on stdout — independent of console.log (see withLogOnStderr). */
export function writeJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

/** The client token from the resolved answers: the value, the file, or stdin. One source — validation saw to that. */
async function resolveApplyToken(resolved: ResolvedInstall): Promise<{ token?: string } | { error: string }> {
  if (resolved.token !== undefined) return { token: resolved.token };
  // The path arrived through client.tokenFile in the merged answers — which
  // the --token-file flag feeds too, so the message names both spellings.
  if (resolved.tokenFile !== undefined) return readTokenFile(resolved.tokenFile, "--token-file / client.tokenFile");
  if (resolved.tokenStdin) return readTokenStdin();
  return {};
}

const RERUN_PLAN_HINT =
  "Run `npx @gamaze/hicortex init plan` to see the questions and their options, answer the open ones, then run `init apply` again.";

/**
 * `init apply` — the interview flow's install. The answers come from the
 * file and/or the non-secret flags; secrets only from the file (--token-file
 * / --token-stdin for the client token). Validation runs before ANY write:
 * an open or contradictory answer prints one `OPEN:` line per problem and
 * exits 2 with nothing written. A complete set runs the SAME executeInstall
 * the terminal flow runs, then prints a RESULT block the agent reads back.
 * Exit 0 = installed; 1 = the install ran and something failed (or a usage
 * error such as an invalid --agent-name); 2 = answers invalid.
 */
export async function runApply(options: ApplyOptions): Promise<number> {
  // #688 step 4 (addendum 5): captured at COMMAND START, before the repair
  // path below can quarantine a malformed configuration — a repaired home
  // is an existing home, and the records must not see the quarantine's
  // aftermath as a home that never was.
  const homeExistedAtStart = installationExists(HICORTEX_HOME);
  // 1. The answers: the file (or stdin), then the flags over it.
  const file = await readAnswers(options.answers);
  const printProblems = (problems: Problem[]): void => {
    if (options.json) {
      writeJson({ problems });
      return;
    }
    for (const p of problems) console.log(formatProblem(p));
    console.log(RERUN_PLAN_HINT);
  };
  if (!file.ok) {
    printProblems([{ id: "mode", message: `${file.message} — no answers could be loaded.` }]);
    return 2;
  }
  const answers = mergeFlagsIntoAnswers(file.answers, options.flags);

  // 2. --agent-name is a flag, not a question: a bad one is the usage error
  //    the terminal flow makes it, refused before any write.
  if (options.agentName !== undefined) {
    const decision = decideAgentName(undefined, options.agentName);
    if (decision.error) {
      console.error(`  ✗ ${decision.error}`);
      return 1;
    }
  }

  // 3. The facts, then validation. Nothing below runs while a question is open.
  const facts = await collectFacts(await detect());
  const validation = validateAnswers(answers, facts);
  if (!validation.ok) {
    printProblems(validation.problems);
    return 2;
  }
  const resolved = validation.resolved;
  // Server mode: the harnesses are pointed at the server the detection found
  // — a running local server or a reachable HICORTEX_SERVER_URL — exactly as
  // the terminal flow resolves it; only with neither is a daemon installed.
  if (resolved.mode === "server") {
    resolved.serverUrl = facts.localServerUrl ?? facts.remoteServerUrl ?? `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
  }

  // 4. Install — the shared steps, then the readback. In --json mode the
  //    steps' progress lines go to stderr so stdout is one JSON document.
  const install = async (): Promise<number> => {
    // --repair-config is an explicit write, so it comes after the answers
    // proved complete: a refused run leaves even a malformed config untouched.
    if (options.repairConfig) quarantineMalformedConfig(join(HICORTEX_HOME, "config.json"));

    // Client mode: the server's reachability and its token are answers too
    // (the token question is asked only when the server says 401). Nobody can
    // be prompted here — an answer that only the server can elicit comes back
    // as OPEN, and the agent goes back to the person.
    const printOutcome = (outcome: InstallOutcome): void => {
      // The JSON form leads with the derived status (`ok` | `incomplete`) so an
      // agent reads one field; the text form is the RESULT block.
      if (options.json) writeJson({ result: resultStatus(outcome), ...outcome });
      else console.log(renderResult(outcome));
    };
    if (resolved.mode === "client") {
      const supplied = await resolveApplyToken(resolved);
      if ("error" in supplied) {
        printProblems([{ id: "client.token", message: supplied.error }]);
        return 2;
      }
      const auth = await resolveClientAuth(resolved.serverUrl as string, supplied.token, false);
      if (!auth.ok) {
        if (auth.reason === "unreachable") {
          printOutcome({
            mode: "client",
            serverUrl: resolved.serverUrl as string,
            serverReused: false,
            configPath: join(HICORTEX_HOME, "config.json"),
            authTokenStored: null,
            model: null,
            harnesses: [],
            claudeDesktop: "not reached",
            written: [],
            failed: [`the server at ${resolved.serverUrl} cannot be reached — nothing was installed; is Hicortex running there?`],
            aborted: true,
            notes: [],
          });
          return 1;
        }
        printProblems([
          {
            id: "client.token",
            message:
              auth.reason === "token-rejected"
                ? "the server rejected the token — it is shown by `hicortex status` on the server machine."
                : "the server requires an auth token — find it with `hicortex status` on the server machine, then add `client.token` (or `client.tokenFile`, or pass --token-file / --token-stdin).",
          },
        ]);
        return 2;
      }
      resolved.token = auth.authToken;
    }

    const outcome = await executeInstall(resolved, facts, { revealToken: false, agentName: options.agentName, homeExistedAtStart });
    printOutcome(outcome);
    return outcome.failed.length > 0 ? 1 : 0;
  };
  return options.json ? withLogOnStderr(install) : install();
}

// ---------------------------------------------------------------------------
// Client Mode Init
// ---------------------------------------------------------------------------

/** Where the client token comes from, for the messages — the value itself is never in one. */
const TOKEN_HELP = "the server's auth token (shown by `hicortex status` on the server box)";

/** The token from a file, trimmed. `source` names the flag/field the path came through (--token-file, client.tokenFile). */
function readTokenFile(path: string, source: string): { token?: string } | { error: string } {
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch (err) {
    return { error: `Cannot read the token file ${path}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const token = content.trim();
  return token ? { token } : { error: `${source} ${path} is empty — it must hold ${TOKEN_HELP}.` };
}

/** The token from all of stdin, trimmed. */
async function readTokenStdin(): Promise<{ token?: string } | { error: string }> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const token = Buffer.concat(chunks).toString("utf-8").trim();
  return token ? { token } : { error: `--token-stdin read no token — pass ${TOKEN_HELP} on stdin.` };
}

/**
 * The client-mode token from the flags (#664/#670): `--token-file <path>` or
 * `--token-stdin` (all of stdin, trimmed) — never a value on the command
 * line, which cli.ts refuses. Resolves `{}` when neither flag was given (the
 * caller probes + asks — `token` is ABSENT, not "", so an empty string can
 * never stand in for a supplied token), or `{ error }` with the reason when
 * the flags are unusable. The token value is never part of an error message.
 */
async function resolveClientToken(options: { tokenFile?: string; tokenStdin?: boolean }): Promise<{ token?: string } | { error: string }> {
  if (options.tokenFile !== undefined && options.tokenStdin) {
    return { error: "Pass the token with either --token-file or --token-stdin, not both." };
  }
  if (options.tokenFile !== undefined) return readTokenFile(options.tokenFile, "--token-file");
  if (options.tokenStdin) return readTokenStdin();
  return {};
}

/** POST /ingest with the bearer: 401 → rejected (printed); anything else → verified. */
async function verifyClientToken(serverUrl: string, authToken: string): Promise<boolean> {
  // #752: the bearer rides the header and the probe body — a redirect is refused.
  const verify = await fetchNoRedirect(`${serverUrl}/ingest`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${authToken}`,
    },
    body: JSON.stringify({ content: "" }),
    signal: AbortSignal.timeout(5000),
  }, { base: serverUrl });
  if (verify.status === 401) {
    console.error("  ✗ Auth token rejected by server.");
    return false;
  }
  console.log("  ✓ Auth token verified");
  return true;
}

/** Why a client install could not get past the server: the lines are printed as they happen; this is the fact for the caller. */
type ClientAuthResult = { ok: true; authToken: string } | { ok: false; reason: "unreachable" | "token-required" | "token-rejected" };

/**
 * The client install's server step, shared by both flows (#670): is the
 * server reachable, and does it want a token? A `suppliedToken` (from
 * --token-file / --token-stdin / the answers file) skips the probe and the
 * prompt and goes straight to the verify fetch; undefined → the probe, and
 * the token is asked for ONLY when the server answers 401. `prompt` is the
 * terminal flow's; `init apply` passes false — nobody can answer a prompt
 * there, so a token the server demands comes back as `token-required` and
 * the caller turns it into an OPEN line for the agent to take to the person.
 */
async function resolveClientAuth(serverUrl: string, suppliedToken: string | undefined, prompt: boolean): Promise<ClientAuthResult> {
  // Step 1: Verify server is reachable
  console.log(`Checking server at ${serverUrl}...`);
  try {
    const resp = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const info = await resp.json() as Record<string, unknown>;
    console.log(`  ✓ Server: v${info.version}, ${info.memories} memories, LLM: ${info.llm}`);
  } catch (err) {
    console.error(`  ✗ Cannot reach server at ${serverUrl}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    console.error(`\n  Make sure the Hicortex server is running and accessible.`);
    return { ok: false, reason: "unreachable" };
  }

  // Step 2: Auth. The server's token is shown by `hicortex status` on the
  // server box, or readable from ~/.hicortex/config.json on that machine.
  let authToken = "";

  if (suppliedToken !== undefined) {
    authToken = suppliedToken;
    if (!(await verifyClientToken(serverUrl, authToken))) return { ok: false, reason: "token-rejected" };
  } else {
    try {
      // #752: a redirect is refused (the token check's probe post).
      const probe = await fetchNoRedirect(`${serverUrl}/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "" }),
        signal: AbortSignal.timeout(5000),
      }, { base: serverUrl });
      if (probe.status === 401) {
        // Server requires a token — ask the user where to get it
        console.log("\n  Server requires an auth token.");
        console.log("  Find it on the server: run `hicortex status`, or read ~/.hicortex/config.json");
        if (!prompt) return { ok: false, reason: "token-required" };
        // No answer (stdin closed) is "" — the missing-token path right below.
        authToken = answerText(await ask("  Enter token: "));
        if (!authToken) {
          console.error("  ✗ Auth token required but not provided.");
          return { ok: false, reason: "token-required" };
        }
        if (!(await verifyClientToken(serverUrl, authToken))) return { ok: false, reason: "token-rejected" };
      } else {
        console.log("  ✓ Server connected (no auth required from localhost)");
      }
    } catch {
      // Probe failed but health passed — continue without token
    }
  }

  return { ok: true, authToken };
}

/**
 * Run the client-mode install (the terminal flow's `init --server <url>`).
 * Resolves with the process exit code like runInit. The server + token step
 * is shared (resolveClientAuth, asking when the server says 401); the
 * install itself is executeInstall with the chosen harnesses — the same
 * steps `init apply` runs in client mode.
 */
async function runClientInit(serverUrl: string, agentName: string | undefined, suppliedToken: string | undefined, chosen: HarnessId[] | undefined, tokenFromFile: boolean): Promise<number> {
  console.log("Hicortex — Client Mode Setup\n");
  serverUrl = serverUrl.replace(/\/+$/, "");

  const auth = await resolveClientAuth(serverUrl, suppliedToken, true);
  if (!auth.ok) return 1;
  const authToken = auth.authToken;

  // Client mode needs no LLM — capture is denoise-only; the server distills.

  // The harness set: today's default (Claude Code + every detected harness),
  // or --clients. The client flow never runs detect() — the dirs say what is
  // installed — so the default is read straight off them.
  const harnesses = chosen ?? defaultHarnesses({
    "claude-code": true,
    hermes: existsSync(HERMES_HOME),
    pi: existsSync(PI_AGENT_DIR),
    opencode: existsSync(OPENCODE_CONFIG_DIR) || existsSync(OPENCODE_DATA_DIR),
    openclaw: existsSync(OC_CONFIG),
  });
  const hermes = harnesses.includes("hermes");

  const outcome = await executeInstall(
    { mode: "client", serverUrl, token: authToken, model: { kind: "keep" }, harnesses, claudeDesktop: false },
    installFacts(null),
    {
      revealToken: true,
      tokenFromFile,
      agentName,
      askClaudeDesktop: (url, token) => setupClaudeDesktop(url, token),
    },
  );
  // An aborted run printed its error and stopped (an invalid --agent-name):
  // exit 1 with nothing after it, as before.
  if (outcome.aborted) return 1;

  for (const note of outcome.notes) console.log(note);
  console.log("How it works:");
  console.log("  • MCP tools (search, identity, ingest) talk to the remote server");
  console.log("  • A scheduled capture-only nightly denoises this machine's transcripts and POSTs them to the server for distillation");
  console.log("  • Lessons fetched live at each CC session start (SessionStart hook)");
  console.log("  • No local database — all memories stored on the server");
  if (hermes) {
    console.log("  • Hermes plugin installed — run `hermes memory setup` (select 'hicortex') + restart gateway(s) to activate");
  }
  console.log(`\nServer: ${serverUrl}`);
  console.log("Restart your agents to activate.");
  return outcome.failed.length > 0 ? 1 : 0;
}

/**
 * Scheduling: ONE scheduled unit per machine — `hicortex-nightly`. On the
 * machine that owns the database it is the CONSOLIDATION timer: full
 * `nightly` (capture + distill + score + reflect + link), fixed slots
 * (default [10, 22]). On a CLIENT (#714) it is the CAPTURE timer: the same
 * unit names running `nightly --capture-only` (default [8, 20]) — a client
 * has no local DB to consolidate, but its sessions still have to be read and
 * shipped, and nothing else on a client machine does it (the watchdog is
 * retired, so before #714 a client captured only when someone ran
 * `hicortex nightly` by hand).
 *
 * The CAPTURE WATCHDOG (`hicortex-capture`, 0.17 #239 — a short-interval
 * timer firing `nightly --capture-only --watchdog`) is RETIRED (#596): since
 * the distill queue (#529) distillation runs on the server's scheduled drains
 * regardless of when captures arrive, the watchdog only shortened
 * inbox-arrival latency, which nothing consumes. init no longer generates or
 * enables `hicortex-capture` units and instead REMOVES a leftover pair from a
 * 0.17–0.26 install (so an old install is cleaned by its next init, and a
 * re-init can never resurrect the unit). The retired name is never reused.
 * The watchdog's latent self-seed failure (a unit replaced mid-boot keeps a
 * stale OnBootSec anchor and never elapses again) dies with it — if a timer
 * of this shape is ever rebuilt for a real need, anchor it with OnActiveSec,
 * not OnBootSec.
 *
 * Customize: `consolidationHours` (the scheduled slots, both roles) in
 * config.json. Re-init rewrites the timer to the resolved standard (the
 * pre-0.17 "never overwrite" contract is intentionally relaxed so the fleet
 * adopts the standard). The legacy single `nightlyHour` is honoured as a
 * one-slot fallback only when `consolidationHours` is absent (preserves "one
 * daily job at H").
 */
const DEFAULT_CONSOLIDATION_HOURS = [10, 22];
/**
 * #714 — a client's capture-only slots. Two hours AHEAD of the server's
 * default drains ([10, 22], each with up to an hour of jitter): a client's
 * capture is only useful once the server's next drain picks it up, so
 * capturing two hours early means the day's sessions are distilled the same
 * evening instead of waiting for the next morning. A user who moves the
 * server's `consolidationHours` moves every client's slots too (same key).
 */
const DEFAULT_CLIENT_CAPTURE_HOURS = [8, 20];

/**
 * #256 — timer jitter default (seconds). Applied to newly-generated timers so a
 * fleet of installs on the same default schedule doesn't all hit the LLM
 * backend at the same minute (thundering-herd avoidance). systemd emits this as
 * `RandomizedDelaySec`; launchd has no native equivalent so the launchd path
 * bakes a per-install randomized `Minute` offset into each
 * `StartCalendarInterval` dict (generated once at init, stable across reboots).
 *
 * 3600s = 1h spread on a 2-slot/day consolidation cadence = up to ±30 min around
 * each slot — enough to flatten the peak without stretching into the next slot
 * window. Tunable via `timerJitterSeconds` (0 disables). NOTE: only affects
 * NEWLY generated timers; re-init rewrites the unit files (the 0.17 migration
 * decision), so an explicit re-init is how an existing install adopts jitter.
 */
const DEFAULT_TIMER_JITTER_SEC = 3600;

/**
 * Resolve the timer-jitter spread (seconds) from config. 0 = disabled. Uses
 * readNonNegativeConfig (0 is a valid "off", like memorySoftCap's eviction
 * opt-out).
 */
export function resolveTimerJitterSeconds(configDir = HICORTEX_HOME): number {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf-8"));
  } catch { /* no config yet — use the default */ }
  // Floor to an integer for a clean contract (systemd accepts fractional
  // seconds, but a whole-second value is unambiguous across systemd + launchd).
  return Math.floor(readNonNegativeConfig(config, "timerJitterSeconds", DEFAULT_TIMER_JITTER_SEC));
}

/**
 * #256 — per-install randomized Minute offset for the launchd consolidation
 * plist. launchd has no native `RandomizedDelaySec`; the idiomatic equivalent
 * is a per-job `Minute` shift baked into each `StartCalendarInterval` dict.
 * The value is generated ONCE at init time so the plist is stable across
 * reboots (no flapping), and the SAME offset applies to every slot so the
 * relative spacing between slots is preserved.
 *
 * `jitterSec` < 60 → 0 (cannot span a minute). Inject `rand` for deterministic
 * tests; defaults to Math.random (init-time generation, not the hot path).
 */
export function randomMinuteOffset(jitterSec: number, rand: () => number = Math.random): number {
  if (!Number.isFinite(jitterSec) || jitterSec < 60) return 0;
  const max = Math.min(59, Math.floor(jitterSec / 60));
  if (max <= 0) return 0;
  return Math.floor(rand() * (max + 1));
}

/**
 * Resolve the scheduled nightly's hours for this machine's role: the
 * consolidation slots on a server (default [10, 22]) / the capture-only slots
 * on a client (default [8, 20], #714).
 *
 * Priority: `consolidationHours` array → legacy `nightlyHour` (single int, only
 * when the array key is absent → one slot at H, preserving the pre-0.17 "one
 * daily job" intent) → role default.
 */
export function resolveConsolidationHours(mode: "server" | "client", configDir = HICORTEX_HOME): number[] {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf-8"));
  } catch { /* no config yet — use the standard default */ }

  const arr = parseHours(config, "consolidationHours");
  if (arr) return arr;

  const legacy = readLegacyNightlyHour(config);
  if (legacy !== null) return [legacy];

  return mode === "server" ? DEFAULT_CONSOLIDATION_HOURS : DEFAULT_CLIENT_CAPTURE_HOURS;
}

/** Read the legacy `nightlyHour` (single int 0–23) if validly set, else null. */
function readLegacyNightlyHour(config: Record<string, unknown>): number | null {
  const h = config.nightlyHour;
  if (typeof h === "number" && Number.isInteger(h) && h >= 0 && h <= 23) return h;
  return null;
}

/**
 * Legacy single-hour resolver (pre-0.17). Kept for backward compat + the
 * existing tests; new scheduling goes through `resolveConsolidationHours`.
 */
export function resolveNightlyHour(mode: "server" | "client", configDir = HICORTEX_HOME): number {
  try {
    const config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf-8"));
    const legacy = readLegacyNightlyHour(config);
    if (legacy !== null) return legacy;
  } catch { /* no config yet — use the default */ }
  return mode === "server" ? 3 : 2;
}

interface ScheduleUnitOpts {
  /** systemd unit base, e.g. "hicortex-nightly" → .service/.timer. */
  unitBase: string;
  /** launchd Label, e.g. "com.gamaze.hicortex-nightly". */
  plistLabel: string;
  serviceDesc: string;
  timerDesc: string;
  /** Args after the binary: ["nightly"], ["nightly","--capture-only"], etc. */
  nightlyArgs: string[];
  /**
   * Fixed calendar hours (OnCalendar / StartCalendarInterval array) — used for
   * the consolidation timer, today's only generated unit. Exactly one of
   * `hours` / `intervalSec` is set.
   */
  hours?: number[];
  /**
   * Poll interval in seconds (OnUnitActiveSec / StartInterval). No current
   * caller: the capture watchdog that used it is retired (#596) — the interval
   * path is kept because `formatSystemdTimerBody`'s interval form is exported
   * and tested (and would be the shape of any future poll timer, which must
   * anchor with OnActiveSec — see the scheduling doc). Exactly one of
   * `hours` / `intervalSec` is set.
   */
  intervalSec?: number;
  /**
   * Runaway BACKSTOP in minutes (systemd `TimeoutStartSec`). NOT an operating
   * limit — set well above the longest legitimate run so it only kills a true
   * hang. The budget cap governs throughput; this only catches a stuck process.
   * Linux only (launchd has no native run-time cap on a oneshot).
   */
  timeoutMin?: number;
  /**
   * #256 — timer jitter spread in seconds. systemd: emitted as
   * `RandomizedDelaySec=<jitterSec>` (one line, applies to all OnCalendar /
   * OnUnitActiveSec entries). launchd: a per-install randomized `Minute` offset
   * baked into each `StartCalendarInterval` dict (interval plists keep
   * their StartInterval untouched — no clean jitter knob, and interval timers
   * don't thundering-herd the way fixed-slot timers do). 0 = disabled. Defaults
   * to `resolveTimerJitterSeconds(HICORTEX_HOME)` when omitted.
   */
  jitterSec?: number;
}

/**
 * One `OnCalendar=*-*-* HH:00:00` line per hour, newline-joined — systemd fires
 * a timer at EACH OnCalendar entry (multi-slot in a single timer). Hours are
 * sorted so the generated file is stable/diffable. Exported for testing.
 */
export function formatOnCalendarLines(hours: number[]): string {
  return [...hours]
    .sort((a, b) => a - b)
    .map((h) => `OnCalendar=*-*-* ${String(h).padStart(2, "0")}:00:00`)
    .join("\n");
}

/**
 * The launchd `StartCalendarInterval` ARRAY body — one `<dict>` per hour.
 * launchd fires the job at each dict; a single dict is the 1-slot special case
 * but the array form is uniform across 1..N. Exported for testing.
 *
 * `minuteOffset` (#256): a per-install randomized Minute applied uniformly to
 * every slot (0 = no offset = pre-#256 behaviour). See `randomMinuteOffset`.
 */
export function formatLaunchdIntervals(hours: number[], minuteOffset = 0): string {
  const minute = Math.max(0, Math.min(59, Math.floor(minuteOffset)));
  return [...hours]
    .sort((a, b) => a - b)
    .map(
      (h) => `    <dict>
      <key>Hour</key>
      <integer>${h}</integer>
      <key>Minute</key>
      <integer>${minute}</integer>
    </dict>`,
    )
    .join("\n");
}

/**
 * The systemd `[Timer]` body (everything between `[Timer]` and the next stanza).
 * Exported for testing the #256 jitter line. `isInterval` selects the interval
 * poll form (OnBootSec + OnUnitActiveSec — no current caller since the capture
 * watchdog retired, #596); otherwise one `OnCalendar` line per hour. When
 * `jitterSec > 0` a single `RandomizedDelaySec=<n>` is appended — it applies to
 * every OnCalendar entry AND to OnUnitActiveSec (systemd semantics).
 */
export function formatSystemdTimerBody(
  isInterval: boolean,
  intervalSec: number,
  hours: number[],
  jitterSec: number,
): string {
  const base = isInterval
    ? `OnBootSec=2min\nOnUnitActiveSec=${Math.round(intervalSec / 60)}min`
    : formatOnCalendarLines(hours);
  const jitter = jitterSec > 0 ? `\nRandomizedDelaySec=${jitterSec}` : "";
  return base + jitter;
}

/**
 * Write + enable one schedule unit (timer + service on Linux, plist on macOS),
 * multi-slot. Used by the consolidation installer (the only generated unit
 * since the capture watchdog retired, #596). Always rewrites both files (the
 * 0.17 migration decision: re-init brings an install up to the resolved
 * standard; customization is via config keys, not hand-edited unit files).
 * Logs the resolved slots. A failed enable is reported (UnitInstallResult),
 * not swallowed — the caller decides the exit code.
 */
function writeScheduleUnit(opts: ScheduleUnitOpts): UnitInstallResult {
  const binaryArgs = resolveBinaryArgs();
  // #276: verify the scheduled nightly/capture can run before writing its unit.
  verifySupervisorRuntime(binaryArgs);
  const os = platform();
  // PATH the supervisor receives — includes the dir of the node running init
  // (process.execPath) so bun/pnpm/yarn globals resolve node under launchd (#276).
  const supervisorPath = buildSupervisorPath(binaryArgs);
  // One canonical nightly log path across platforms — status output, docs,
  // and support instructions all reference this single location.
  const logPath = join(HICORTEX_HOME, "nightly.log");
  const isInterval = typeof opts.intervalSec === "number";
  if (!isInterval && (!opts.hours || opts.hours.length === 0)) {
    throw new Error("writeScheduleUnit: provide either hours or intervalSec");
  }
  // Human-readable schedule label for the log line.
  const slotLabel = isInterval
    ? `every ${Math.round((opts.intervalSec as number) / 60)} min`
    : [...(opts.hours as number[])].sort((a, b) => a - b).map((h) => `${String(h).padStart(2, "0")}:00`).join(", ");

  if (os === "darwin") {
    const plistDir = join(homedir(), "Library", "LaunchAgents");
    const plistPath = join(plistDir, `${opts.plistLabel}.plist`);

    const programArgs = [...binaryArgs, ...opts.nightlyArgs]
      .map((a) => `    <string>${a}</string>`)
      .join("\n");
    // Schedule block: StartInterval (seconds) for an interval poll (no current
    // caller — the capture watchdog that used it is retired, #596), or
    // StartCalendarInterval as an ARRAY of dicts (one per hour) for slots.
    // RunAtLoad ONLY on the interval plist — so a Mac that reboots gets a first
    // tick on load (~parity with systemd's OnBootSec=2min), not one interval
    // later; a cooldown gate would make a load-time fire a cheap no-op.
    //
    // #256 — jitter: launchd has no native RandomizedDelaySec, so the slot
    // plist bakes a per-install randomized Minute offset into every dict
    // (generated here, stable across reboots). The interval plist keeps its
    // StartInterval untouched — interval timers drift naturally and don't
    // share the fixed-slot thundering-herd risk.
    const jitterSec = opts.jitterSec ?? resolveTimerJitterSeconds();
    const minuteOffset = !isInterval ? randomMinuteOffset(jitterSec) : 0;
    const scheduleBlock = isInterval
      ? `  <key>StartInterval</key>\n  <integer>${opts.intervalSec}</integer>\n  <key>RunAtLoad</key>\n  <true/>`
      : `  <key>StartCalendarInterval</key>\n  <array>\n${formatLaunchdIntervals(opts.hours as number[], minuteOffset)}\n  </array>`;

    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${opts.plistLabel}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
${scheduleBlock}
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${supervisorPath}</string>
  </dict>
</dict>
</plist>`;

    mkdirSync(plistDir, { recursive: true });
    writeFileSync(plistPath, plist);
    try {
      try { execSync(`launchctl unload ${plistPath} 2>/dev/null`, { stdio: "pipe" }); } catch { /* not loaded */ }
      execSync(`launchctl load ${plistPath}`, { stdio: "pipe" });
      console.log(`  ✓ Installed ${opts.timerDesc} (${slotLabel})`);
      return { ok: true, files: [plistPath] };
    } catch {
      const manualCommand = `launchctl load ${plistPath}`;
      console.log(`  ⚠ Could not load plist. Load manually: ${manualCommand}`);
      return { ok: false, manualCommand, files: [plistPath] };
    }
  } else if (os === "linux") {
    const configDir = join(homedir(), ".config", "systemd", "user");
    const servicePath = join(configDir, `${opts.unitBase}.service`);
    const timerPath = join(configDir, `${opts.unitBase}.timer`);

    const execStart = [...binaryArgs, ...opts.nightlyArgs].join(" ");
    // File logging, not journal: oneshot runs on machines with a volatile
    // journal (e.g. Raspberry Pi defaults) otherwise fail without a trace.
    // Same log path as the macOS plist. append: needs systemd ≥ 240 (2018).
    const service = `[Unit]
Description=${opts.serviceDesc}

[Service]
Type=oneshot
ExecStart=${execStart}
${opts.timeoutMin ? `TimeoutStartSec=${opts.timeoutMin}min\n` : ""}StandardOutput=append:${logPath}
StandardError=append:${logPath}
Environment=PATH=${supervisorPath}
Environment=HOME=${homedir()}
WorkingDirectory=${homedir()}`;

    // Timer body: OnUnitActiveSec (interval poll) or one OnCalendar line
    // per hour (multi-slot). systemd ORs multiple OnCalendar entries.
    // #256 — a single RandomizedDelaySec=<jitterSec> applies to all entries.
    const jitterSec = opts.jitterSec ?? resolveTimerJitterSeconds();
    const timerBody = formatSystemdTimerBody(
      isInterval,
      (opts.intervalSec as number) ?? 0,
      (opts.hours as number[]) ?? [],
      jitterSec,
    );
    const timer = `[Unit]
Description=${opts.timerDesc}

[Timer]
${timerBody}
Persistent=true

[Install]
WantedBy=timers.target`;

    mkdirSync(configDir, { recursive: true });
    // Always rewrite both .service and .timer (0.17 migration: re-init adopts
    // the resolved standard schedule; the config keys are the tuning surface).
    writeFileSync(servicePath, service);
    writeFileSync(timerPath, timer);
    try {
      execSync("systemctl --user daemon-reload", { stdio: "pipe" });
      execSync(`systemctl --user enable --now ${opts.unitBase}.timer`, { stdio: "pipe" });
      console.log(`  ✓ Installed ${opts.unitBase}.timer (${slotLabel})`);
      return { ok: true, files: [servicePath, timerPath] };
    } catch {
      const manualCommand = `systemctl --user enable --now ${opts.unitBase}.timer`;
      console.log(`  ⚠ Could not enable ${opts.unitBase}.timer. Enable manually: ${manualCommand}`);
      return { ok: false, manualCommand, files: [servicePath, timerPath] };
    }
  }
  // Neither systemd nor launchd: nothing was written. Say so, with the command
  // to schedule by hand — silent before #670, which read as "installed".
  const manualCommand = [...binaryArgs, ...opts.nightlyArgs].join(" ");
  console.log(`  ⚠ Unsupported platform: ${os}. Schedule the nightly manually: ${manualCommand}`);
  return { ok: false, manualCommand, files: [] };
}

/**
 * Remove the CAPTURE WATCHDOG timer (retired, #596 — obsolete since the
 * distill queue #529: distillation runs on the server's scheduled drains, so
 * shortening capture-arrival latency served nothing; see the scheduling doc
 * above, incl. the OnActiveSec note if a timer of this shape is ever rebuilt).
 * Stops + deletes a `hicortex-capture` timer/service pair (or the macOS plist)
 * left by a 0.17–0.26 install, so an old install is cleaned by its next init
 * and a re-init can never resurrect the unit. Fail-soft: nothing installed →
 * silent no-op. Exported for the #596 retirement tests.
 */
export function removeCaptureWatchdogTimer(): void {
  const os = platform();
  if (os === "darwin") {
    const plistPath = join(homedir(), "Library", "LaunchAgents", "com.gamaze.hicortex-capture.plist");
    if (existsSync(plistPath)) {
      try { execSync(`launchctl unload ${plistPath} 2>/dev/null`, { stdio: "pipe" }); } catch { /* not loaded */ }
      try {
        rmSync(plistPath);
        console.log("  ✓ Removed retired capture watchdog timer (#596)");
      } catch { /* leave it */ }
    }
  } else if (os === "linux") {
    // Stop before delete — a live timer keeps firing against a half-removed
    // unit. Unconditional + swallowed: a fresh install has nothing to disable.
    try { execSync("systemctl --user disable --now hicortex-capture.timer 2>/dev/null", { stdio: "pipe" }); } catch { /* not installed */ }
    const unitDir = join(homedir(), ".config", "systemd", "user");
    let removed = false;
    for (const name of ["hicortex-capture.timer", "hicortex-capture.service"]) {
      const p = join(unitDir, name);
      if (existsSync(p)) {
        try { rmSync(p); removed = true; } catch { /* leave it */ }
      }
    }
    if (removed) {
      try { execSync("systemctl --user daemon-reload 2>/dev/null", { stdio: "pipe" }); } catch { /* fine */ }
      console.log("  ✓ Removed retired capture watchdog timer (#596)");
    }
  }
}

/**
 * Install the CONSOLIDATION timer (full `nightly`). Reuses the existing
 * `hicortex-nightly` unit name (repurposed from the pre-0.17 single full-nightly).
 * Returns the unit's install outcome so the caller can fail the run (#664/#670).
 */
export function installConsolidationTimer(hours: number[]): UnitInstallResult {
  // #405: DERIVED from the run deadline — nightlyTimeBudgetMinutes + 60 min
  // slack. The old fixed 360 was prose-coupled to the old call budget (raise
  // together!); now the unit backstop tracks the deadline it is backing.
  // Backstop only (NOT an operating limit) — the slack absorbs backup +
  // telemetry + a slow shutdown after the deadline stops the stages.
  const timeoutMin = resolveNightlyTimeBudgetMinutes(readInstallConfig()) + 60;
  const result = writeScheduleUnit({
    unitBase: "hicortex-nightly",
    plistLabel: "com.gamaze.hicortex-nightly",
    serviceDesc: "Hicortex Nightly (capture + consolidate)",
    timerDesc: "Hicortex Consolidation Timer",
    nightlyArgs: ["nightly"],
    hours,
    // nightlyTimeBudgetMinutes (default 240) + 60 min slack — see above.
    timeoutMin,
  });
  // #405 shadow detection: a systemd drop-in can override the derived
  // TimeoutStartSec silently (a stale pre-#405 drop-in pinning a shorter
  // timeout would hard-kill legitimate deadline-bounded runs). Detect and
  // warn — removal is a deploy-time ops step, not an init action.
  warnSystemdDropInShadow("hicortex-nightly", timeoutMin);
  return result;
}

/** Read the install-time config (~/.hicortex/config.json), null-tolerant. */
function readInstallConfig(): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(HICORTEX_HOME, "config.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Warn when `~/.config/systemd/user/<unit>.service.d/*.conf` drop-ins exist —
 * they can shadow the generated TimeoutStartSec (and anything else the unit
 * sets). Linux only; the macOS launchd path has no drop-in mechanism.
 */
function warnSystemdDropInShadow(unitBase: string, derivedTimeoutMin: number): void {
  if (platform() !== "linux") return;
  const dropInDir = join(homedir(), ".config", "systemd", "user", `${unitBase}.service.d`);
  let entries: string[] = [];
  try {
    entries = readdirSync(dropInDir).filter((f) => f.endsWith(".conf"));
  } catch {
    return; // no drop-in dir — the common case
  }
  if (entries.length === 0) return;
  console.warn(
    `[hicortex] systemd drop-ins present for ${unitBase}.service (${entries.join(", ")}) — ` +
      `they can SHADOW the generated unit settings (TimeoutStartSec is now derived: ` +
      `${derivedTimeoutMin}min = nightlyTimeBudgetMinutes + 60 slack). ` +
      `Remove stale drop-ins so the derived values take effect.`,
  );
}

/**
 * Install the CLIENT capture timer (#714): the same `hicortex-nightly` unit
 * names as the server's consolidation timer (systemd service + timer on
 * Linux, the plist on macOS), running `nightly --capture-only` — a client has
 * no local DB to consolidate, but its sessions must still be read and shipped
 * to the server's /distill. Same writer (`writeScheduleUnit`), same
 * overwrite-on-re-init contract, same jitter, `Persistent=true`. The
 * watchdog's old `hicortex-capture` name stays retired — never reuse it
 * (every init removes it).
 */
export function installClientCaptureTimer(hours: number[]): UnitInstallResult {
  return writeScheduleUnit({
    unitBase: "hicortex-nightly",
    plistLabel: "com.gamaze.hicortex-nightly",
    serviceDesc: "Hicortex Nightly Capture (client — denoise + POST /distill)",
    timerDesc: "Hicortex Capture Timer (client)",
    nightlyArgs: ["nightly", "--capture-only"],
    hours,
    // Backstop only, NOT an operating limit — capture is no-LLM and bounded.
    // The retired capture watchdog used this same 30-min value for the same
    // work; the nightlyTimeBudgetMinutes derivation governs the consolidation
    // unit, which a client never runs.
    timeoutMin: 30,
  });
}

/**
 * The client capture-timer outcome as an install-failure line (null = no
 * failure). A failed enable on Linux/macOS fails the run exactly like the
 * server's timer; a platform with NO supported scheduler never does —
 * writeScheduleUnit already printed its one line saying capture is not
 * scheduled there and how to run `nightly --capture-only` by hand (#714).
 */
export function clientCaptureTimerFailure(result: UnitInstallResult): string | null {
  const os = platform();
  if (os !== "linux" && os !== "darwin") return null;
  return result.ok ? null : `the capture timer did not install — enable it manually with: ${result.manualCommand}`;
}
