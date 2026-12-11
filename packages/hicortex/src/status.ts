/**
 * Hicortex status — show current configuration and stats.
 */

import { hicortexHome } from "./paths.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { execSync } from "node:child_process";
import { resolveDbPath } from "./db.js";
import { gatherLicenseStatus, CLIENT_LICENSE_POINTER, type LicenseBlock } from "./license-status.js";
import { readCaptureHealthWindow } from "./capture-health.js";
import { describeLastNightly } from "./state.js";
import { resolveAgentIdentity } from "./identity-store.js";
import { labelForType } from "./type-labels.js";
import { readQueueStats } from "./distill-queue.js";
import { DRAIN_QUEUE_WARN_AGE_HOURS } from "./calibration.js";
import { excludedStatusLine, readExclusionsFromFile } from "./exclusions.js";
import { readCcMcpRegistration, type CcMcpRegistration } from "./cc-registration.js";
import {
  stayOn029PointerSentence,
  stayOn029PointerSuppressed,
  stayOn029StayedFact,
} from "./stay-on-029-notice.js";

const HICORTEX_HOME = hicortexHome();
const OC_CONFIG = join(homedir(), ".openclaw", "openclaw.json");

/**
 * The value shown after "Agent name:" in `hicortex status` (#179, A3). Reports
 * EXACTLY what the CC hook resolves (shared `resolveAgentIdentity`), so the
 * operator never keys `identityAgents`/`agents/<id>/` on an id the install does
 * not actually send. Unset → the install sends no `?agent=` and shares the
 * global identity (CC default). A configured-but-unsanitizable value is called
 * out as invalid (the hook sends none) rather than silently accepted.
 */
export function statusAgentLine(config: Record<string, unknown>): string {
  const id = resolveAgentIdentity(config);
  switch (id.source) {
    case "configured":
      return id.agentId as string;
    case "invalid-config":
      return `(invalid configured value "${id.rawConfigured}" — fix config.agentName; hook sends none)`;
    default: // unset
      return "(not set — global identity)";
  }
}

/**
 * Format the memory-type breakdown for `hicortex status`. Each raw DB enum key
 * is rendered through {@link labelForType} so the printed line uses the human
 * vocabulary (Knowledge/Experience/Decisions/Learnings), not the raw enum.
 * Extracted from `runStatus` so the labeling is unit-testable without booting
 * the full status printer. Unknown keys pass through verbatim (forward-compat).
 */
export function formatTypeBreakdown(byType: Record<string, number>): string {
  return Object.entries(byType)
    .map(([k, v]) => `${labelForType(k)}=${v}`)
    .join(", ");
}

/**
 * The distill-inbox lines for `hicortex status` (#529). Pure on the
 * {@link readQueueStats} shape so the rendering (incl. the 24 h stale-item
 * warning, DRAIN_QUEUE_WARN_AGE_HOURS) is unit-testable without the full
 * status printer. An empty inbox prints nothing — depth 0 is the healthy
 * steady state, not worth a line.
 */
export function formatDistillQueueLines(stats: {
  depth: number;
  oldest_age_hours: number | null;
}): string[] {
  if (stats.depth === 0) return [];
  const age = stats.oldest_age_hours ?? 0;
  const lines = [`Distill queue: ${stats.depth} pending (oldest ${age.toFixed(1)}h)`];
  if (age >= DRAIN_QUEUE_WARN_AGE_HOURS) {
    lines.push(
      `  ⚠ Distill inbox oldest item is ${age.toFixed(1)}h old (>${DRAIN_QUEUE_WARN_AGE_HOURS}h) — ` +
        `check the drain outcome in the last nightly log`,
    );
  }
  return lines;
}

/**
 * The value shown after "CC MCP:" in `hicortex status` (#664/#670). Pure on
 * the shared reader's shape — BOTH CC files (`claude mcp add` writes
 * ~/.claude.json, which status used to ignore, so it could say "not
 * registered" right after init said "Verified: registered") — so the
 * rendering is unit-testable without the full status printer.
 */
export function statusCcMcpLine(reg: CcMcpRegistration): string {
  if (!reg.registered) return "not registered";
  return reg.url ? `registered → ${reg.url}` : `registered (in ${reg.file})`;
}

/**
 * The check-in outcome's words for `hicortex status`'s Key line — the class
 * in plain words, never the raw enum. #688 step 4 (PR P): the line is
 * "(ok | the failure's words)", so the operator reads what happened without
 * knowing the failure vocabulary.
 */
export function checkinOutcomeWords(failure: string): string {
  if (failure === "unreachable") return "the service could not be reached";
  if (failure === "unknown_key") return "the service does not know this key";
  // Fix round 1, item 7: the address refusal persists for as long as the
  // configuration stays wrong — its short words say so, never the generic
  // "could not be verified" fall-through.
  if (failure === "bad_address") return "the configured check-in address is not an https address";
  if (failure === "bad_request" || failure === "method_not_allowed" || failure === "payload_too_large"
    || failure === "rate_limited" || failure === "internal" || failure === "store_unavailable"
    || failure === "unexpected") return "the service could not answer";
  return "the answer could not be verified";
}

/** "<date and time>" — ISO in, "2026-12-03 14:22" out (the local minute is
 *  the resolution a check-in cadence deserves). */
function checkinStamp(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

/**
 * The licence block of `hicortex status` (#688 step 4, PR P) — pure on the
 * ONE read model's object, so every print shape is unit-testable without
 * the full status printer. THE THREE STATES OF THE LIMITS decide what may
 * be said: the counts line only in the Active state; the grace line rides
 * the read model's `lines`; in the Off state nothing about limits is
 * printed (no cap, no "used of", no date, and never a word that MEANS
 * "off" or "unlimited" — the facts only). The key is NEVER printed whole.
 */
export function formatLicenseStatusLines(block: LicenseBlock): string[] {
  if (block.client) {
    // The pointer is the whole licence truth on a client — one line, and
    // never a "no key" claim about the client machine.
    return [`License:      ${block.lines[0] ?? CLIENT_LICENSE_POINTER}`];
  }
  // Fix round 1, item 4: no dead fallback sentence here — the read model owns
  // the wording, and a surface whose block carries no line prints none.
  const licence = block.lines;
  if (licence.length === 0) return [];
  const lines = [`License:      ${licence[0]}`];
  for (const extra of licence.slice(1)) lines.push(`              ${extra}`);
  if (block.enforcement.state === "active" && block.limits.agents.used !== null) {
    // Agents are counted, not limited: the count has no cap. Spaces carry the cap.
    const spaces = block.limits.spaces.cap !== null
      ? `${block.limits.spaces.used} of ${block.limits.spaces.cap}`
      : `${block.limits.spaces.used}`;
    lines.push(`Agents:       ${block.limits.agents.used} (counted, not limited)   Spaces: ${spaces}`);
  }
  if (block.keyIdMasked !== null) {
    const checkin = block.checkin.lastAttemptAt === null
      ? "Last check-in: never"
      : block.checkin.lastOkAt !== null
        ? `Last check-in: ${checkinStamp(block.checkin.lastOkAt)} (ok)`
        : `Last check-in: ${checkinStamp(block.checkin.lastAttemptAt)} (${checkinOutcomeWords(block.checkin.lastError ?? "unexpected")})`;
    lines.push(`Key:          ${block.keyIdMasked}   ${checkin}`);
  }
  return lines;
}

/**
 * The capture-refusal block of `hicortex status` (#688 step 4, PR P): one
 * line per agent the intake refused in the window (the activity rows' own
 * count and first-seen date), the raw-history note once. Pure on the
 * health reader's row shape; an empty window prints nothing.
 */
export function formatCaptureLimitLines(
  rows: Array<{ agent: string; limitSkipped: number; firstLimitSkip: string | null }>,
): string[] {
  const refused = rows.filter((r) => r.limitSkipped > 0);
  if (refused.length === 0) return [];
  const lines = refused.map(
    (r) => `Capture:      agent "${r.agent}" not captured since ${r.firstLimitSkip?.slice(0, 10) ?? "?"} — over the agent limit`,
  );
  lines.push("              (raw history stays in the harness's own session store)");
  return lines;
}

/**
 * `runStatus`'s injectable seams (fix round 1, item 5) — the store opener
 * and the capture-window reader, so the "one open per run; none for the
 * licence unless the limits are Active" rule is pinned with spies. The home and
 * the database path are injectable the same way (tests point them at a
 * temporary home). Everything defaults to the real one.
 */
export interface StatusDeps {
  home?: string;
  dbPath?: string;
  initDb?: (path: string) => import("better-sqlite3").Database;
  readCaptureWindow?: typeof readCaptureHealthWindow;
}

export async function runStatus(deps: StatusDeps = {}): Promise<void> {
  console.log("Hicortex Status");
  console.log("─".repeat(40));

  // Fix round 1, item 5: ONE store handle per run — opened where the first
  // need is, kept to the end, closed once. The licence block is gathered
  // with NO database first; only when the block says the limits are ACTIVE
  // is it gathered again through this handle (for the counts), and the
  // capture window read in that state only — a limit row cannot exist while
  // the limits are not Active, so that open and that read buy nothing there.
  const dbPath = deps.dbPath ?? resolveDbPath();
  const dbExists = existsSync(dbPath);
  console.log(`DB:           ${dbPath} ${dbExists ? "" : "(not found)"}`);
  let store: import("better-sqlite3").Database | null = null;
  if (dbExists) {
    try {
      const { initDb: realInitDb, getStats } = await import("./db.js");
      const open = deps.initDb ?? realInitDb;
      store = open(dbPath);
      const stats = getStats(store, dbPath);
      const typeStr = formatTypeBreakdown(stats.by_type);
      console.log(`Memories:     ${stats.memories} (${typeStr || "none"})`);
      console.log(`Links:        ${stats.links}`);
      console.log(`DB size:      ${(stats.db_size_bytes / 1024).toFixed(1)} KB`);
      // #529: inbox visibility — depth + oldest-item age, warn above 24 h.
      for (const line of formatDistillQueueLines(readQueueStats(store))) {
        console.log(line);
      }
      // 0.21 migration detection (#425): pre-0.21 stores have inflated importance
      // scores (median ~0.80 vs the honest ~0.40). If the live median is high,
      // recommend the one-shot rescore.
      if (stats.memories > 0) {
        try {
          const live = store.prepare(
            "SELECT base_strength FROM memories WHERE base_strength IS NOT NULL AND (status IS NULL OR status NOT IN ('absorbed','superseded','retracted')) ORDER BY base_strength"
          ).all() as Array<{ base_strength: number }>;
          if (live.length >= 10) {
            const median = live[Math.floor(live.length / 2)].base_strength;
            if (median >= 0.6) {
              console.log(``);
              console.log(`⚠  Pre-0.21 importance scores detected (median ${median.toFixed(2)}).`);
              console.log(`   Run: npx @gamaze/hicortex rescore-importance --apply`);
              console.log(`   to re-score your store under the honest rubric.`);
            }
          }
        } catch { /* non-fatal */ }
      }
    } catch (err) {
      console.log(`DB error:     ${err instanceof Error ? err.message : String(err)}`);
      store?.close();
      store = null;
    }
  }

  // Config: license key + auth token
  const statusHome = deps.home ?? HICORTEX_HOME;
  const configPath = join(statusHome, "config.json");
  let savedAuthToken = "";
  let isClientMode = false;
  let parsedConfig: Record<string, unknown> = {};
  try {
    parsedConfig = JSON.parse(readFileSync(configPath, "utf-8"));
    savedAuthToken = (parsedConfig.authToken as string | undefined) ?? "";
    isClientMode = parsedConfig.mode === "client";
  } catch { /* no config */ }

  // #669: an unreadable config.json stops /distill, /ingest, capture and the
  // drain for ALL agents (the excluded list fails closed) — say so here, once.
  if (!isClientMode) {
    const excludedLine = excludedStatusLine(readExclusionsFromFile(configPath));
    if (excludedLine) console.log(excludedLine);
  }

  // The licence block (#688 step 4, PR P; fix round 1, item 5): the ONE read
  // model's object, printed. Gathered FIRST with no database at all; only
  // when the block says the limits are ACTIVE is it gathered again through
  // the run's one handle (for the counts) and the capture window read — a
  // limit row cannot exist while the limits are not Active, so neither the second
  // gather nor the window read happens there. A CLIENT home's gather returns
  // after its one configuration read — no lease, no record, no database.
  let captureLimitRows: Array<{ agent: string; limitSkipped: number; firstLimitSkip: string | null }> = [];
  let license = gatherLicenseStatus({ home: statusHome, db: () => null });
  if (!isClientMode && license.enforcement.state === "active" && store !== null) {
    license = gatherLicenseStatus({ home: statusHome, db: () => store });
    // Refused-capture rows exist only where an agent cap is in force (none is today).
    if (license.limits.agents.cap !== null) {
      try {
        captureLimitRows = (deps.readCaptureWindow ?? readCaptureHealthWindow)(store).window_rows;
      } catch { /* the refusal block is visibility, never a failure */ }
    }
  }
  for (const line of formatLicenseStatusLines(license)) console.log(line);
  for (const line of formatCaptureLimitLines(captureLimitRows)) console.log(line);
  // #799: the pointer to the way back — ONE sentence from ONE constant; the
  // fact, not the pointer, once the install stays on 0.29.
  if (stayOn029PointerSuppressed(parsedConfig)) {
    console.log(`Update:       ${stayOn029StayedFact()}`);
  } else {
    console.log(`Notice:       ${stayOn029PointerSentence()}`);
  }
  if (!isClientMode && savedAuthToken) {
    console.log(`Auth token:   ${savedAuthToken}  (clients connect with this token)`);
  } else if (!isClientMode && !savedAuthToken) {
    console.log(`Auth token:   not configured (run: npx @gamaze/hicortex init)`);
  }

  // Per-agent identity id (#179) — the id this install sends as ?agent= and the
  // key operators use for identityAgents / agents/<id>/ dirs.
  console.log(`Agent name:   ${statusAgentLine(parsedConfig)}`);

  console.log();

  // Adapters
  console.log("Adapters:");

  // OC
  let ocInstalled = false;
  try {
    const raw = readFileSync(OC_CONFIG, "utf-8");
    const config = JSON.parse(raw);
    const entries = config?.plugins?.entries ?? {};
    const installs = config?.plugins?.installs ?? {};
    ocInstalled = "hicortex" in entries || "hicortex" in installs;
  } catch { /* no OC */ }
  console.log(`  OC plugin:  ${ocInstalled ? "installed" : "not found"}`);

  // CC — through the reader init's detect() uses (both registration files)
  console.log(`  CC MCP:     ${statusCcMcpLine(readCcMcpRegistration(homedir()))}`);

  // Pi (#348): the bundled extension at ~/.pi/agent/extensions/hicortex.ts.
  // "not found" = no Pi on this machine; "not installed" = Pi present, run
  // init to place the extension.
  const piAgentDir = join(homedir(), ".pi", "agent");
  if (existsSync(piAgentDir)) {
    const piInstalled = existsSync(join(piAgentDir, "extensions", "hicortex.ts"));
    console.log(`  Pi plugin:  ${piInstalled ? "installed" : "not installed (run: npx @gamaze/hicortex init)"}`);
  } else {
    console.log("  Pi plugin:  not found");
  }

  // opencode (#347): the bundled plugin at ~/.config/opencode/plugins/hicortex.ts.
  // "not found" = no opencode on this machine; "not installed" = opencode
  // present, run init to place the plugin.
  const opencodeConfigDir = join(homedir(), ".config", "opencode");
  const opencodeDataDir = join(homedir(), ".local", "share", "opencode");
  if (existsSync(opencodeConfigDir) || existsSync(opencodeDataDir)) {
    const openCodeInstalled = existsSync(join(opencodeConfigDir, "plugins", "hicortex.ts"));
    console.log(`  opencode:   ${openCodeInstalled ? "installed" : "not installed (run: npx @gamaze/hicortex init)"}`);
  } else {
    console.log("  opencode:   not found");
  }

  console.log();

  // Server status. /health/detail carries the diagnostics (version, memories,
  // llm) — /health itself is the public minimal {status:"ok"} probe (#253).
  // localhost bypasses auth, so on-box `hicortex status` gets the fields.
  console.log("Server:");
  let serverRunning = false;
  try {
    const resp = await fetch("http://127.0.0.1:8787/health/detail", {
      signal: AbortSignal.timeout(2000),
    });
    if (resp.ok) {
      const data = await resp.json() as Record<string, unknown>;
      serverRunning = true;
      console.log(`  Status:     running (${data.llm})`);
    }
  } catch { /* not running */ }
  if (!serverRunning) console.log("  Status:     not running");

  // Daemon
  const os = platform();
  if (os === "darwin") {
    try {
      const out = execSync("launchctl list 2>/dev/null | grep hicortex", { encoding: "utf-8" });
      console.log(`  Daemon:     launchd (${out.trim() ? "loaded" : "not loaded"})`);
    } catch {
      console.log("  Daemon:     launchd (not installed)");
    }
  } else if (os === "linux") {
    try {
      const out = execSync("systemctl --user is-active hicortex.service 2>/dev/null", { encoding: "utf-8" }).trim();
      console.log(`  Daemon:     systemd (${out})`);
    } catch {
      console.log("  Daemon:     systemd (not installed)");
    }
  }

  // Last nightly run
  const lastRun = describeLastNightly();
  if (!lastRun) {
    console.log("  Last run:   never (run: hicortex nightly)");
  } else if (lastRun.invalid) {
    console.log(`  Last run:   ${lastRun.timestamp} (invalid timestamp)`);
  } else {
    console.log(`  Last run:   ${lastRun.timestamp} (${lastRun.ageStr})`);
    if (lastRun.stale) {
      console.log(`  ⚠ Nightly pipeline hasn't run in ${lastRun.ageHours}h. Check: hicortex nightly --dry-run`);
    }
  }

  // Distillation stats — through the run's ONE handle (fix round 1, item 5:
  // this used to open the store a second time).
  if (store !== null) {
    const TOP_SOURCES_LIMIT = 5;
    try {
      // Count memories by source
      const rows = store.prepare(
        `SELECT source_agent, COUNT(*) as cnt FROM memories GROUP BY source_agent ORDER BY cnt DESC LIMIT ${TOP_SOURCES_LIMIT}`
      ).all() as Array<{ source_agent: string; cnt: number }>;
      if (rows.length > 0) {
        console.log("  Sources:");
        for (const r of rows) {
          const agent = r.source_agent || "unknown";
          console.log(`    ${agent}: ${r.cnt}`);
        }
      }
    } catch (err) {
      console.log(`  Sources:    (error: ${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // One handle, closed once, at the end of the run.
  store?.close();
}
