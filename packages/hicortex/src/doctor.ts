/**
 * hicortex doctor — prove the install WORKS, not merely that it is configured.
 *
 * #670: `status` prints a configured label ("running (ollama/qwen)") without
 * ever calling the model, so an agent (or a person) can only read back what
 * the config claims. Doctor makes the checks that matter, and the exit code
 * tells the truth:
 *
 *   0  HEALTHY   every required check ok, no warning
 *   1  BROKEN    a required check failed — the server unreachable, no model
 *                configured or the model not answering (server mode), the
 *                nightly timer not enabled and active (server and client
 *                mode — a client's timer is capture-only, same unit names),
 *                the store unreadable, a harness chosen at install not
 *                connected
 *   2  DEGRADED  nothing required broken, at least one warning — e.g. a
 *                machine whose scheduler could not be consulted
 *
 * The checks: 1. server reachable · 2. the model answers ONE small real call ·
 * 3. capture scheduled (enabled AND active, not merely a unit file) · 4. the
 * store readable · 5. which harnesses are connected and how.
 *
 * Doctor never repairs, never changes config, never restarts anything. (Like
 * `status`, opening the store applies pending migrations.) The output names
 * the exact command that fixes each failure it finds, and never carries the
 * auth token or an API key.
 *
 * Structure: {@link collectChecks} is pure over injected {@link DoctorDeps}
 * (the server fetch, the model probe, the supervisor query, the platform, the
 * home dirs), so every state below is testable without a daemon, a model or a
 * real `systemctl --user`; {@link runDoctor} wires the real ones.
 */

import { existsSync, readFileSync } from "node:fs";
import { execSync as nodeExecSync } from "node:child_process";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { hicortexHome } from "./paths.js";
import { initDb, getStats } from "./db.js";
import { readQueueStats } from "./distill-queue.js";
import { readCcMcpRegistration } from "./cc-registration.js";
import { desktopConfigDir } from "./claude-desktop.js";
import { isHicortexRecallHook, isHicortexSessionStartHook } from "./uninstall.js";
import { statusAgentLine } from "./status.js";
import { collectInstallFacts, defaultHarnesses, withLogOnStderr, writeJson } from "./init.js";
import { LOOPBACK_SERVER_URL } from "./server-defaults.js";
import { findClaudeBinary, LlmClient, resolveSavedLlmConfig, type LlmConfig } from "./llm.js";
import { HARNESS_IDS, OPENCLAW_INSTALL_COMMAND, describeModel, modelLabel, type HarnessId } from "./install-questions.js";

// ---------------------------------------------------------------------------
// The checks, as data
// ---------------------------------------------------------------------------

export type CheckStatus = "ok" | "fail" | "warn" | "skip";
export type ExitCode = 0 | 1 | 2;
export type Mode = "server" | "client";

export interface Check {
  id: string;
  /** ok · fail (required, exit 1) · warn (exit 2) · skip (informational). */
  status: CheckStatus;
  label: string;
  detail: string;
  /** A `fail` that breaks the install. Warnings are never required. */
  required: boolean;
  /** The command or action that fixes a fail/warn. Absent on ok/skip. */
  fix?: string;
}

export interface DoctorDeps {
  platform: NodeJS.Platform;
  /** os.homedir() — where the harnesses' files live. */
  home: string;
  /** hicortexHome() — config.json and the store. */
  hicortexHome: string;
  /** The CLI's environment (HICORTEX_SERVER_URL, HERMES_HOME, HICORTEX_DB_PATH, APPDATA). */
  env: Record<string, string | undefined>;
  /** What the installer's detection found — the same facts, so doctor and init agree on "detected". */
  detected: Record<HarnessId, boolean>;
  fetch: typeof fetch;
  /** The model probe: ONE minimal real generation (runDoctor wires LlmClient.probe). */
  probe: (config: LlmConfig, timeoutMs: number) => Promise<boolean>;
  /** Runs a supervisor query and returns its stdout; throws on a non-zero exit (execSync with stdio pipe). */
  execSync: (command: string) => string;
  /** claude-cli's binary lookup — injectable exactly as in resolveSavedLlmConfig. */
  findClaudeBinary: () => string | null;
}

const RERUN_INIT = "re-run init: npx @gamaze/hicortex init";
const NOT_CHOSEN = "detected, not connected (not chosen at install — re-run init to add it)";

const ok = (id: string, detail: string, label = id): Check => ({ id, status: "ok", label, detail, required: false });
const skip = (id: string, detail: string, label = id): Check => ({ id, status: "skip", label, detail, required: false });
const warn = (id: string, detail: string, fix: string, label = id): Check => ({ id, status: "warn", label, detail, required: false, fix });
const fail = (id: string, detail: string, fix: string, label = id): Check => ({ id, status: "fail", label, detail, required: true, fix });

/** 0 healthy · 1 a required check failed · 2 a warning and nothing required broken. */
export function verdict(checks: Check[]): ExitCode {
  if (checks.some((c) => c.status === "fail" && c.required)) return 1;
  if (checks.some((c) => c.status === "warn")) return 2;
  return 0;
}

export function verdictLabel(code: ExitCode): "HEALTHY" | "DEGRADED" | "BROKEN" {
  return code === 0 ? "HEALTHY" : code === 2 ? "DEGRADED" : "BROKEN";
}

const MARK: Record<CheckStatus, string> = { ok: "✓", fail: "✗", warn: "⚠", skip: "·" };

/** The rows — one per check, the mark and label columns aligned, each fail/warn followed by its fix. */
export function renderChecks(checks: Check[]): string {
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`  ${MARK[c.status]} ${c.label.padEnd(22)} ${c.detail}`);
    if (c.fix && (c.status === "fail" || c.status === "warn")) lines.push(`      fix: ${c.fix}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The context — config, mode, which server
// ---------------------------------------------------------------------------

export interface DoctorContext {
  config: Record<string, unknown>;
  mode: Mode;
  /** The server doctor probes (trailing slashes stripped); empty when a client config has none. */
  serverUrl: string;
  configPath: string;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

const stripSlashes = (url: string): string => url.replace(/\/+$/, "");

/**
 * What the checks run against. The server URL: `config.serverUrl`, then
 * `HICORTEX_SERVER_URL`, then — server mode only — the loopback default
 * (the server binds every interface; the same machine reaches it on
 * 127.0.0.1). A client without a serverUrl is a broken config: the context
 * still resolves (with an empty URL) so the server check can say so.
 */
export function readContext(deps: DoctorDeps): { ok: true; ctx: DoctorContext } | { ok: false; error: string } {
  const configPath = join(deps.hicortexHome, "config.json");
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const mode: Mode = config.mode === "client" ? "client" : "server";
  const configured = str(config.serverUrl);
  const fromEnv = str(deps.env.HICORTEX_SERVER_URL);
  const serverUrl = (configured ?? fromEnv ?? (mode === "server" ? LOOPBACK_SERVER_URL : "")) as string;
  return { ok: true, ctx: { config, mode, serverUrl: stripSlashes(serverUrl), configPath } };
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** The server: `/health/detail` (auth-gated off-localhost — a client sends its token), 2 s. */
async function serverCheck(deps: DoctorDeps, ctx: DoctorContext): Promise<Check> {
  if (!ctx.serverUrl) {
    return fail("server", "client config has no serverUrl", "re-run init with the server's address: npx @gamaze/hicortex init --server <url>");
  }
  const url = ctx.serverUrl;
  const token = ctx.mode === "client" ? str(ctx.config.authToken) : undefined;
  try {
    const resp = await deps.fetch(`${url}/health/detail`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(2000),
    });
    if (resp.ok) {
      const data = (await resp.json()) as { llm?: unknown };
      const llm = typeof data.llm === "string" ? data.llm : "";
      return ok("server", `${url} — running${llm ? ` (${llm})` : ""}`);
    }
    if (resp.status === 401) {
      return fail(
        "server",
        `${url} answered HTTP 401 — the server wants a token${token ? ", and the one this client has was not accepted" : ", and this client has none"}`,
        "the server's token is shown by `hicortex status` on the server machine; re-run init with --token-file <path>",
      );
    }
    return fail("server", `${url} answered HTTP ${resp.status}`, "check the server's output on the server machine, then re-run: npx @gamaze/hicortex doctor");
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return fail(
      "server",
      `${url} unreachable (${why})`,
      ctx.mode === "server"
        ? "start it: npx @gamaze/hicortex server — or re-run init to install the daemon: npx @gamaze/hicortex init"
        : `is Hicortex running at ${url}? On the server machine: npx @gamaze/hicortex server`,
    );
  }
}

function modelFix(backend: string, cfg: LlmConfig): string {
  const rerun = `or re-run init to choose another model: npx @gamaze/hicortex init`;
  if (backend === "ollama") return `is Ollama running, the model pulled? Check: ollama list — ${rerun}`;
  if (backend === "claude-cli") return `run the CLI once by hand to see whether it is signed in: claude -p "OK" — ${rerun}`;
  return `check the endpoint (${cfg.baseUrl}) and the API key by hand — ${rerun}`;
}

/**
 * The model: server mode probes ONE minimal real generation through the
 * same config the daemon resolves (LlmClient.probe — no retry ladder, never
 * the circuit breaker). A client configures no model; the server's does the work.
 */
async function modelCheck(deps: DoctorDeps, ctx: DoctorContext): Promise<Check> {
  if (ctx.mode === "client") return skip("model", `client mode — the model lives on the server (${ctx.serverUrl})`);
  const described = describeModel(ctx.config);
  if (!described) {
    return fail("model", "none configured — capture and consolidation are off (the server runs recall-only)", `re-run init to choose a model: npx @gamaze/hicortex init`);
  }
  const label = modelLabel(described);
  const resolved = resolveSavedLlmConfig(ctx.config, deps.findClaudeBinary);
  if (resolved.reason === "claude_binary_missing") {
    return fail("model", `${label} is configured but the claude binary was not found`, "install the Claude CLI, or re-run init to choose another model: npx @gamaze/hicortex init");
  }
  if (!resolved.config) return fail("model", `${label} is configured but no usable model config could be resolved`, RERUN_INIT);
  const budget = resolved.config.probeTimeoutMs ?? 60_000;
  const started = Date.now();
  const answering = await deps.probe(resolved.config, budget);
  const ms = Date.now() - started;
  if (answering) return ok("model", `answering — ${label} (${ms} ms)`);
  return fail("model", `configured (${label}) but not answering`, modelFix(described.backend, resolved.config));
}

interface SupervisorQuery {
  ok: boolean;
  /** stdout on success; the output the supervisor gave before failing (else its stderr). */
  out: string;
  /** The supervisor could not be consulted at all (not installed, no user manager/bus). */
  unavailable: boolean;
}

/**
 * One supervisor query. Non-zero = the answer is "no" and the output says
 * what ("disabled", "inactive", "not-found"); ENOENT or a failed bus is the
 * supervisor being unavailable, which is a different thing from "not enabled".
 */
function querySupervisor(deps: DoctorDeps, command: string): SupervisorQuery {
  try {
    return { ok: true, out: deps.execSync(command).trim(), unavailable: false };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { status?: number | null; stdout?: string; stderr?: string };
    const stderr = String(err.stderr ?? "");
    const unavailable = err.code === "ENOENT" || err.status === null || err.status === undefined || /connect to bus|No medium found|not booted/i.test(stderr);
    const out = String(err.stdout ?? "").trim() || stderr.trim();
    return { ok: false, out, unavailable };
  }
}

/** Scheduled means ENABLED and ACTIVE; a unit file alone proves neither. When the supervisor cannot be consulted, the file is all there is. */
function scheduleFileFallback(path: string, supervisor: string, confirmCommand: string): Check {
  return existsSync(path)
    ? warn("nightly", `unit file present (${path}) but ${supervisor} is unavailable — could not confirm it is enabled and active`, `confirm by hand: ${confirmCommand}`)
    : fail("nightly", `no nightly schedule found (${path} absent) and ${supervisor} is unavailable`, RERUN_INIT);
}

/**
 * The schedule check — SAME check for both roles (#714): a client's
 * capture-only timer uses the same `hicortex-nightly` unit names the server's
 * consolidation timer does, so "enabled and active" means the same thing
 * everywhere. Only the wording differs: on a client the job captures ("capture
 * scheduled"), on a server it runs the full nightly.
 */
function nightlyCheck(deps: DoctorDeps, ctx: DoctorContext): Check {
  const client = ctx.mode === "client";
  const scheduledLead = client ? "capture scheduled" : "scheduled";
  const kind = client ? "capture" : "nightly";
  if (deps.platform === "linux") {
    const unit = "hicortex-nightly.timer";
    const enabled = querySupervisor(deps, `systemctl --user is-enabled ${unit}`);
    const active = querySupervisor(deps, `systemctl --user is-active ${unit}`);
    if (enabled.unavailable || active.unavailable) {
      return scheduleFileFallback(join(deps.home, ".config", "systemd", "user", unit), "systemctl", `systemctl --user status ${unit}`);
    }
    if (!enabled.ok) {
      return enabled.out === "not-found"
        ? fail("nightly", `not scheduled — no ${unit} is installed (systemctl --user is-enabled says "not-found")`, RERUN_INIT)
        : fail("nightly", `not scheduled — systemctl --user is-enabled ${unit} says "${enabled.out || "not enabled"}"`, `systemctl --user enable --now ${unit}`);
    }
    if (!active.ok) {
      return fail("nightly", `enabled but not active — systemctl --user is-active ${unit} says "${active.out || "inactive"}"`, `systemctl --user enable --now ${unit}`);
    }
    return ok("nightly", `${scheduledLead} — systemd user timer ${unit} is enabled and active`);
  }
  if (deps.platform === "darwin") {
    // The label install writes (the timers' shared plistLabel) — not a guess.
    const label = "com.gamaze.hicortex-nightly";
    const plist = join(deps.home, "Library", "LaunchAgents", `${label}.plist`);
    const listed = querySupervisor(deps, `launchctl list ${label}`);
    if (listed.unavailable) return scheduleFileFallback(plist, "launchctl", `launchctl list ${label}`);
    if (!listed.ok) {
      return existsSync(plist)
        ? fail("nightly", `not loaded — launchctl list ${label} says "${listed.out}"`, `launchctl load ${plist}`)
        : fail("nightly", `not scheduled — no ${label} plist is installed`, RERUN_INIT);
    }
    return ok("nightly", `${scheduledLead} — launchd job ${label} is loaded`);
  }
  return warn("nightly", `no scheduler on ${deps.platform} — init installs no ${kind} timer here`, `schedule it by hand: npx @gamaze/hicortex nightly${client ? " --capture-only" : ""}`);
}

function storeCheck(deps: DoctorDeps, ctx: DoctorContext): Check {
  if (ctx.mode === "client") return skip("store", "client mode — the store lives on the server");
  // NOT resolveDbPath(): it migrates a legacy store and creates the home —
  // doctor repairs nothing. The path the server uses, without the side effects.
  const dbPath = str(deps.env.HICORTEX_DB_PATH) ?? join(deps.hicortexHome, "hicortex.db");
  if (!existsSync(dbPath)) return fail("store", `${dbPath} — not found`, "the server creates it on first start: npx @gamaze/hicortex server");
  let db: ReturnType<typeof initDb> | undefined;
  try {
    db = initDb(dbPath);
    const stats = getStats(db, dbPath);
    const queue = readQueueStats(db);
    return ok("store", `${dbPath} — ${stats.memories} memories, ${stats.links} links${queue.depth > 0 ? `, ${queue.depth} queued for distillation` : ""}`);
  } catch (e) {
    return fail("store", `${dbPath} — ${e instanceof Error ? e.message : String(e)}`, "re-run `hicortex status` for the same error; a damaged store is restored from a `hicortex backup` artifact");
  } finally {
    db?.close();
  }
}

// ---------------------------------------------------------------------------
// Harnesses — which are connected and how
// ---------------------------------------------------------------------------

interface HarnessStatus {
  connected: boolean;
  detail: string;
  fix?: string;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return undefined;
  }
}

/** The three hooks init installs, checked through uninstall's own matchers so "installed" means the same thing both ways. */
function claudeCodeHooksStatus(settingsPath: string): HarnessStatus {
  const hooks = (readJson(settingsPath) as { hooks?: Record<string, unknown> } | undefined)?.hooks;
  const commands = (event: string): string[] => {
    const entries = hooks?.[event];
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry) => {
      const inner = (entry as { hooks?: unknown } | null)?.hooks;
      return Array.isArray(inner)
        ? inner.map((h) => (h as { command?: unknown } | null)?.command).filter((c): c is string => typeof c === "string")
        : [];
    });
  };
  const expected: Array<[string, boolean]> = [
    ["SessionStart learnings-identity", commands("SessionStart").some(isHicortexSessionStartHook)],
    ["UserPromptSubmit recall-hook", commands("UserPromptSubmit").some(isHicortexRecallHook)],
    ["SessionStart recall-hook", commands("SessionStart").some(isHicortexRecallHook)],
  ];
  const missing = expected.filter(([, present]) => !present).map(([name]) => name);
  const present = expected.filter(([, found]) => found).map(([name]) => name);
  if (missing.length === 0) return { connected: true, detail: `hooks in ${settingsPath}: ${present.join(", ")}` };
  return {
    connected: false,
    detail: `hooks missing in ${settingsPath}: ${missing.join(", ")}${present.length ? ` (present: ${present.join(", ")})` : ""}`,
    fix: "re-run init — it (re)installs them: npx @gamaze/hicortex init",
  };
}

function claudeCodeStatus(home: string): { mcp: HarnessStatus; hooks: HarnessStatus } {
  const registration = readCcMcpRegistration(home);
  const [claudeJson, settings] = [join(home, ".claude.json"), join(home, ".claude", "settings.json")];
  const mcp: HarnessStatus = registration.registered
    ? { connected: true, detail: registration.url ? `MCP registered → ${registration.url} (${registration.file})` : `MCP registered (${registration.file})` }
    : { connected: false, detail: `MCP not registered — no hicortex entry in ${claudeJson} or ${settings}`, fix: RERUN_INIT };
  return { mcp, hooks: claudeCodeHooksStatus(settings) };
}

function hermesStatus(deps: DoctorDeps): HarnessStatus {
  const pluginsDir = join(str(deps.env.HERMES_HOME) ?? join(deps.home, ".hermes"), "plugins", "hicortex");
  if (!existsSync(join(pluginsDir, "plugin.yaml"))) return { connected: false, detail: `plugin not found at ${pluginsDir}`, fix: RERUN_INIT };
  const url = (readJson(join(pluginsDir, "config.json")) as { hicortex_url?: unknown } | undefined)?.hicortex_url;
  if (typeof url !== "string" || url === "") {
    return { connected: false, detail: `plugin present at ${pluginsDir} but its config.json has no hicortex_url`, fix: "re-run init — it re-fills the plugin config: npx @gamaze/hicortex init" };
  }
  return { connected: true, detail: `plugin installed — ${pluginsDir}, config → ${url}` };
}

function fileStatus(kind: string, path: string): HarnessStatus {
  return existsSync(path)
    ? { connected: true, detail: `${kind} installed — ${path}` }
    : { connected: false, detail: `${kind} not found at ${path}`, fix: RERUN_INIT };
}

function openclawStatus(home: string): HarnessStatus {
  // init never installs it — `openclaw plugins install` is the user's own command.
  const configPath = join(home, ".openclaw", "openclaw.json");
  const plugins = (readJson(configPath) as { plugins?: { entries?: Record<string, unknown>; installs?: Record<string, unknown> } } | undefined)?.plugins;
  const entries = plugins?.entries ?? {};
  const installs = plugins?.installs ?? {};
  const present = "hicortex" in entries || "hicortex" in installs || "hicortex-memory" in entries;
  return present
    ? { connected: true, detail: `plugin installed — ${configPath} lists hicortex` }
    : { connected: false, detail: "not installed by this installer (init installs nothing for OpenClaw)", fix: `${OPENCLAW_INSTALL_COMMAND}, then: openclaw gateway restart` };
}

/** Informational: Desktop's config belongs to another app, and the entry is opt-in. Null = nothing to say. */
function claudeDesktopStatus(deps: DoctorDeps): HarnessStatus | null {
  const dir = desktopConfigDir(deps.platform, deps.env, deps.home);
  if (!dir) return null;
  const configPath = join(dir, "claude_desktop_config.json");
  const servers = (readJson(configPath) as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers;
  if (servers && typeof servers === "object" && "hicortex" in servers) return { connected: true, detail: `MCP entry present in ${configPath}` };
  if (existsSync(dir)) return { connected: false, detail: "detected, no MCP entry (opt in: the claudeDesktop answer to init apply, or init --claude-desktop)" };
  return null;
}

/**
 * The chosen set is `clients` in config.json — what the install set up. An
 * older install has no such key and got today's implicit set: Claude Code plus
 * every detected harness (defaultHarnesses, the installer's own rule).
 */
function chosenHarnesses(config: Record<string, unknown>, detected: Record<HarnessId, boolean>): HarnessId[] {
  const raw = config.clients;
  return Array.isArray(raw) ? HARNESS_IDS.filter((id) => raw.includes(id)) : defaultHarnesses(detected);
}

function harnessChecks(deps: DoctorDeps, ctx: DoctorContext): Check[] {
  const chosen = chosenHarnesses(ctx.config, deps.detected);
  const isChosen = (id: HarnessId): boolean => chosen.includes(id);
  const checks: Check[] = [];
  let anyConnected = false;
  let anyChosenMissing = false;

  // Claude Code: two rows (the MCP entry from both files; the hooks), required together.
  const cc = claudeCodeStatus(deps.home);
  const ccChosen = isChosen("claude-code");
  if (cc.mcp.connected) anyConnected = true;
  if (cc.mcp.connected) checks.push(ok("claude-code", cc.mcp.detail));
  else if (ccChosen) {
    checks.push(fail("claude-code", cc.mcp.detail, cc.mcp.fix ?? RERUN_INIT));
    anyChosenMissing = true;
  } else if (deps.detected["claude-code"]) checks.push(skip("claude-code", NOT_CHOSEN));
  if (cc.hooks.connected) anyConnected = true;
  if (cc.mcp.connected || ccChosen) {
    if (cc.hooks.connected) checks.push(ok("claude-code-hooks", cc.hooks.detail, "claude-code hooks"));
    else if (ccChosen) {
      checks.push(fail("claude-code-hooks", cc.hooks.detail, cc.hooks.fix ?? RERUN_INIT, "claude-code hooks"));
      anyChosenMissing = true;
    } else checks.push(skip("claude-code-hooks", "hooks not installed (not chosen at install)", "claude-code hooks"));
  }

  const others: Array<[HarnessId, HarnessStatus]> = [
    ["hermes", hermesStatus(deps)],
    ["pi", fileStatus("extension", join(deps.home, ".pi", "agent", "extensions", "hicortex.ts"))],
    ["opencode", fileStatus("plugin", join(deps.home, ".config", "opencode", "plugins", "hicortex.ts"))],
    ["openclaw", openclawStatus(deps.home)],
  ];
  for (const [id, s] of others) {
    if (s.connected) {
      anyConnected = true;
      checks.push(ok(id, s.detail));
    } else if (isChosen(id)) {
      anyChosenMissing = true;
      checks.push(fail(id, s.detail, s.fix ?? RERUN_INIT));
    } else if (deps.detected[id]) checks.push(skip(id, NOT_CHOSEN));
  }

  const desktop = claudeDesktopStatus(deps);
  if (desktop) checks.push(skip("claude-desktop", desktop.detail));

  if (!anyConnected && !anyChosenMissing) {
    checks.push(warn("harnesses", "no harness is connected — nothing sends sessions to memory or reads it back", "re-run init and connect at least one: npx @gamaze/hicortex init"));
  }
  return checks;
}

// ---------------------------------------------------------------------------
// collectChecks / runDoctor
// ---------------------------------------------------------------------------

/** Every check, in print order. Pure over `deps` — nothing here reaches the machine the deps do not name. */
export async function collectChecks(deps: DoctorDeps): Promise<Check[]> {
  const read = readContext(deps);
  const configPath = join(deps.hicortexHome, "config.json");
  if (!read.ok) {
    return [fail("config", `${configPath} — unreadable (${read.error})`, "re-run init: npx @gamaze/hicortex init (a malformed file: init apply --repair-config)")];
  }
  const { ctx } = read;
  return [
    ok("config", configPath),
    await serverCheck(deps, ctx),
    await modelCheck(deps, ctx),
    nightlyCheck(deps, ctx),
    storeCheck(deps, ctx),
    ok("agent-id", statusAgentLine(ctx.config), "agent id"),
    ...harnessChecks(deps, ctx),
  ];
}

export interface DoctorOptions {
  /** `--json`: one JSON document on stdout; whatever the deps log goes to stderr. */
  json?: boolean;
}

/** The real deps: the installer's detection, the real fetch, LlmClient.probe, the real supervisor. */
export async function doctorDeps(): Promise<DoctorDeps> {
  const facts = await collectInstallFacts();
  return {
    platform: platform(),
    home: homedir(),
    hicortexHome: hicortexHome(),
    env: process.env,
    detected: facts.harnessDetected,
    fetch: (input, init) => fetch(input, init),
    probe: (config, timeoutMs) => new LlmClient(config).probe(timeoutMs),
    execSync: (command) => nodeExecSync(command, { encoding: "utf-8", stdio: "pipe" }),
    findClaudeBinary,
  };
}

/** `hicortex doctor` — resolves with the exit code; cli.ts sets process.exitCode so piped stdout flushes. */
export async function runDoctor(opts: DoctorOptions = {}): Promise<ExitCode> {
  const deps = await doctorDeps();
  const collect = async (): Promise<{ checks: Check[]; code: ExitCode; mode: Mode; serverUrl: string }> => {
    const checks = await collectChecks(deps);
    const read = readContext(deps);
    return { checks, code: verdict(checks), mode: read.ok ? read.ctx.mode : "server", serverUrl: read.ok ? read.ctx.serverUrl : "" };
  };
  if (opts.json) {
    return withLogOnStderr(async () => {
      const r = await collect();
      writeJson({ result: verdictLabel(r.code), exitCode: r.code, mode: r.mode, serverUrl: r.serverUrl, checks: r.checks });
      return r.code;
    });
  }
  const r = await collect();
  console.log("Hicortex Doctor");
  console.log("─".repeat(40));
  console.log(`  mode:       ${r.mode}${r.serverUrl ? ` → ${r.serverUrl}` : ""}`);
  console.log(renderChecks(r.checks));
  console.log();
  console.log(`result: ${verdictLabel(r.code)}`);
  if (r.code === 1) console.log("  ✗ Something is broken — fix it above, then re-run: npx @gamaze/hicortex doctor");
  else if (r.code === 2) console.log("  ⚠ Degraded — see the warnings above");
  return r.code;
}
