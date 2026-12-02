/**
 * Hicortex status — show current configuration and stats.
 */

import { hicortexHome } from "./paths.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { execSync } from "node:child_process";
import { resolveDbPath } from "./db.js";
import { getValidatedLicense } from "./features.js";
import { describeLastNightly } from "./state.js";
import { resolveAgentIdentity } from "./identity-store.js";
import { labelForType } from "./type-labels.js";
import { readQueueStats } from "./distill-queue.js";
import { DRAIN_QUEUE_WARN_AGE_HOURS } from "./calibration.js";
import { readCcMcpRegistration, type CcMcpRegistration } from "./cc-registration.js";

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

export async function runStatus(): Promise<void> {
  console.log("Hicortex Status");
  console.log("─".repeat(40));

  // DB
  const dbPath = resolveDbPath();
  const dbExists = existsSync(dbPath);
  console.log(`DB:           ${dbPath} ${dbExists ? "" : "(not found)"}`);

  if (dbExists) {
    try {
      const { initDb, getStats } = await import("./db.js");
      const db = initDb(dbPath);
      const stats = getStats(db, dbPath);
      const typeStr = formatTypeBreakdown(stats.by_type);
      console.log(`Memories:     ${stats.memories} (${typeStr || "none"})`);
      console.log(`Links:        ${stats.links}`);
      console.log(`DB size:      ${(stats.db_size_bytes / 1024).toFixed(1)} KB`);
      // #529: inbox visibility — depth + oldest-item age, warn above 24 h.
      for (const line of formatDistillQueueLines(readQueueStats(db))) {
        console.log(line);
      }
      // 0.21 migration detection (#425): pre-0.21 stores have inflated importance
      // scores (median ~0.80 vs the honest ~0.40). If the live median is high,
      // recommend the one-shot rescore.
      if (stats.memories > 0) {
        try {
          const live = db.prepare(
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
      db.close();
    } catch (err) {
      console.log(`DB error:     ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Config: license key + auth token
  const configPath = join(HICORTEX_HOME, "config.json");
  let licenseKey = "";
  let savedAuthToken = "";
  let isClientMode = false;
  let parsedConfig: Record<string, unknown> = {};
  try {
    parsedConfig = JSON.parse(readFileSync(configPath, "utf-8"));
    licenseKey = (parsedConfig.licenseKey as string | undefined) ?? "";
    savedAuthToken = (parsedConfig.authToken as string | undefined) ?? "";
    isClientMode = parsedConfig.mode === "client";
  } catch { /* no config */ }
  const validated = getValidatedLicense();
  if (validated?.valid && validated.tier) {
    console.log(`License:      ${validated.tier} (licensed)`);
  } else if (licenseKey) {
    console.log(`License:      key configured (not yet validated)`);
  } else {
    console.log(`License:      noncommercial (no key)`);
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

  // Distillation stats (if DB exists)
  if (dbExists) {
    const TOP_SOURCES_LIMIT = 5;
    try {
      const { initDb } = await import("./db.js");
      const db2 = initDb(dbPath);
      // Count memories by source
      const rows = db2.prepare(
        `SELECT source_agent, COUNT(*) as cnt FROM memories GROUP BY source_agent ORDER BY cnt DESC LIMIT ${TOP_SOURCES_LIMIT}`
      ).all() as Array<{ source_agent: string; cnt: number }>;
      if (rows.length > 0) {
        console.log("  Sources:");
        for (const r of rows) {
          const agent = r.source_agent || "unknown";
          console.log(`    ${agent}: ${r.cnt}`);
        }
      }
      db2.close();
    } catch (err) {
      console.log(`  Sources:    (error: ${err instanceof Error ? err.message : String(err)})`);
    }
  }
}
