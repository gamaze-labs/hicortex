/**
 * The installer's decisions as data (#670 step 2) — ONE pure module both
 * install flows share.
 *
 * The interview: a person pastes one prompt to their agent ("Install
 * Hicortex on this machine"); the agent runs `init plan`, relays the
 * questions, the person answers in the conversation, the agent writes the
 * answers to a file and runs `init apply`. For that to work the install's
 * decisions must exist as DATA — ids, options, plain-language text, which
 * answers are open or contradictory — not only as prompts inside a terminal
 * flow. So this module is the single source the three surfaces read:
 *
 *   - `init plan` renders {@link renderPlan} over read-only detection;
 *   - `init apply` runs {@link validateAnswers} before ANY write;
 *   - the terminal flow builds its numbered model menu from the SAME
 *     {@link buildModelOptions} list ({@link formatModelMenu}), so the menu
 *     and the plan cannot drift.
 *
 * Nothing here does I/O: every function is pure over the {@link InstallFacts}
 * the caller hands in (and the answers). Secrets (API keys, the auth token)
 * may pass THROUGH a resolved install, but never appear in a question, an
 * option label, a problem message or the plan.
 */

import { DEFAULT_BIND_HOST, DEFAULT_SERVER_PORT } from "./server-defaults.js";
import { KEY_ID_PATTERN } from "./lease-format.js";

/** The bind the install discloses — ONE source with the server and the CLI help. */
const BIND = `${DEFAULT_BIND_HOST}:${DEFAULT_SERVER_PORT}`;

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

/** The harnesses an install can connect, in the order they are listed and set up. */
export const HARNESS_IDS = ["claude-code", "hermes", "pi", "opencode", "openclaw"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export type InstallMode = "server" | "client";

/**
 * What connecting each harness means, in plain language. `openclaw` is the
 * odd one: init installs no OpenClaw plugin (that is `openclaw plugins
 * install`, the user's own command with its own approval) — it is listed so
 * the person can choose it knowingly and `doctor` knows to expect it.
 */
const HARNESS_INFO: Record<HarnessId, { label: string; connect: string }> = {
  "claude-code": {
    label: "Claude Code",
    connect: "MCP server entry in ~/.claude.json + SessionStart/UserPromptSubmit hooks in ~/.claude/settings.json",
  },
  hermes: {
    label: "Hermes",
    connect: "plugin copied to ~/.hermes/plugins/hicortex — activate it with `hermes memory setup`",
  },
  pi: {
    label: "Pi",
    connect: "extension copied to ~/.pi/agent/extensions/hicortex.ts",
  },
  opencode: {
    label: "opencode",
    connect: "plugin copied to ~/.config/opencode/plugins/hicortex.ts",
  },
  openclaw: {
    label: "OpenClaw",
    connect: "NOT installed by this installer — run `openclaw plugins install @gamaze/hicortex` and restart the gateway (it needs a running server)",
  },
};

/** The Claude Desktop opt-in, as the install command for the one thing init does not do itself. */
export const OPENCLAW_INSTALL_COMMAND = "openclaw plugins install @gamaze/hicortex";

// ---------------------------------------------------------------------------
// Facts — what the installer found (read-only), handed in by init.ts
// ---------------------------------------------------------------------------

/** An API key found on the machine, with where it came from. The key VALUE is carried, never rendered. */
export interface KeyCandidate {
  key: string;
  baseUrl: string;
  provider: string;
  sources: string[];
  model?: string;
}

/** The model sources detected on the machine — the input of the shared option list. */
export interface ModelDetection {
  ollamaModels: Array<{ name: string; sizeGb: number }>;
  claudeBinary: string | null;
  keyCandidates: KeyCandidate[];
}

/** A model already configured, by backend + model name — never its key. */
export interface ConfiguredModel {
  backend: string;
  model?: string;
}

export interface InstallFacts {
  os: string;
  arch: string;
  nodeVersion: string;
  hicortexHome: string;
  configExists: boolean;
  /** config.json exists but does not parse — `init apply --repair-config` is the way through. */
  configMalformed: boolean;
  localServerUrl?: string;
  memoryCount?: number;
  remoteServerUrl?: string;
  existingDb: boolean;
  dbPath?: string;
  ccMcpRegistered: boolean;
  /** Which harnesses were detected (a dir or a binary is present). Detection is a fact, not the decision. */
  harnessDetected: Record<HarnessId, boolean>;
  desktopFound: boolean;
  desktopDir?: string;
  /** The model already in config.json, or null when none is (or the config is malformed). */
  configuredModel: ConfiguredModel | null;
  model: ModelDetection;
}

// ---------------------------------------------------------------------------
// The questions
// ---------------------------------------------------------------------------

export const QUESTION_IDS = ["mode", "licenseKey", "client.serverUrl", "client.token", "model", "harnesses", "claudeDesktop"] as const;
export type QuestionId = (typeof QUESTION_IDS)[number];

export interface QuestionOption {
  id: string;
  label: string;
  detail?: string;
  detected?: boolean;
  recommended?: boolean;
}

export interface Question {
  id: QuestionId;
  question: string;
  explanation: string;
  askedWhen: string;
  /** False when the answer is optional (the model question once a model is configured). */
  required: boolean;
  options: QuestionOption[];
  default?: string;
}

/**
 * The questions that apply to this machine, in asking order, with their
 * options built from the facts. `claudeDesktop` is asked only when Claude
 * Desktop is detected; the client questions are listed always (the mode is
 * one of the questions) with their "asked when" saying they are client-only;
 * `licenseKey` sits right after the mode it depends on.
 */
export function questionsFor(facts: InstallFacts): Question[] {
  const modelConfigured = facts.configuredModel !== null;
  const reuse = facts.localServerUrl
    ? ` A Hicortex server is already running at ${facts.localServerUrl} — \`server\` reuses it (no daemon is installed); only the harnesses get connected.`
    : "";
  const remote = facts.remoteServerUrl ? ` HICORTEX_SERVER_URL points at a reachable server, ${facts.remoteServerUrl}.` : "";

  const qs: Question[] = [
    {
      id: "mode",
      question: "Set up a new Hicortex server on this machine, or join an existing one?",
      explanation:
        "The server stores the memories, distils your agents' sessions nightly and serves recall to every connected harness. " +
        "A client keeps no database: it sends its sessions to the server and reads memory from it." + reuse + remote,
      askedWhen: "always",
      required: true,
      options: [
        { id: "server", label: "New server here", detail: "Installs the background server daemon and the nightly job on this machine." },
        { id: "client", label: "Join an existing server", detail: "Needs the server's address (next question). No daemon — a capture-only nightly job is installed here." },
      ],
    },
    {
      id: "licenseKey",
      question: "Paste a Hicortex license key to enter on this installation, or skip?",
      explanation:
        "A key looks like hck- followed by 32 lowercase hexadecimal characters. Entering one makes a check-in with it at the licensing service — for a fresh free key that check-in is its first use, and the license it answers with is switched on here. " +
        "Skip (an empty answer) to stay without a key; an offline installation installs a signed license file later instead (hicortex license import).",
      askedWhen: "server mode only — a client's server holds the license key",
      required: false,
      options: [],
    },
    {
      id: "client.serverUrl",
      question: "What is the address of the existing Hicortex server?",
      explanation:
        "For example https://memory.example.com or http://192.168.1.20:8787. On the server machine, `hicortex status` shows the address.",
      askedWhen: "client mode only",
      required: true,
      options: [],
    },
    {
      id: "client.token",
      question: "The server's access token — only if the server asks for one.",
      explanation:
        "The install checks first: only when the server answers 401 does it need the token, which `hicortex status` shows on the server machine. " +
        "Put it in the answers file as `client.token` (the value) or `client.tokenFile` (a path to a file holding it), or pass " +
        "`--token-file <path>` / `--token-stdin`. Never as a command-line value.",
      askedWhen: "client mode only, and only when the server answers 401",
      required: false,
      options: [],
    },
    {
      id: "model",
      question: "Which model should the server use to distil sessions and consolidate memory?",
      explanation:
        "Nothing is chosen for you. `skip` runs the server recall-only (search, lessons and recent work; no capture) until a model is configured — " +
        "an explicit `skip` also REMOVES a configured model. Any other explicit answer replaces a configured model.",
      askedWhen: modelConfigured
        ? "not needed — a model is already configured; answer it only to change it"
        : "server mode, always (no model is configured)",
      required: !modelConfigured,
      options: modelQuestionOptions(facts.model),
    },
    {
      id: "harnesses",
      question: "Which agents should Hicortex be connected to?",
      explanation:
        "Only the listed harnesses are set up. The terminal flow's default is every detected harness plus Claude Code; " +
        "an agent-driven install must ask — at least one is required.",
      askedWhen: "always",
      required: true,
      options: HARNESS_IDS.map((id) => ({
        id,
        label: HARNESS_INFO[id].label,
        detail: HARNESS_INFO[id].connect,
        detected: facts.harnessDetected[id],
      })),
    },
  ];
  if (facts.desktopFound) {
    qs.push({
      id: "claudeDesktop",
      question: "Add the Hicortex MCP server to Claude Desktop?",
      explanation:
        "Claude Desktop's config file belongs to another app, so this is opt-in. " +
        (facts.desktopDir ? `Detected at ${facts.desktopDir}.` : ""),
      askedWhen: "only when Claude Desktop is detected",
      required: false,
      options: [
        { id: "false", label: "No (default)" },
        { id: "true", label: "Yes — add the stdio MCP entry to claude_desktop_config.json" },
      ],
      default: "false",
    });
  }
  return qs;
}

// ---------------------------------------------------------------------------
// The model option list — the terminal menu AND the plan, from one function
// ---------------------------------------------------------------------------

/** Ollama's local endpoint — what `ollama` writes as llmBaseUrl. */
export const OLLAMA_BASE_URL = "http://localhost:11434";
/** An Ollama model at or above this size is the recommended default (below it the menu says "small model"). */
export const OLLAMA_RECOMMENDED_SIZE_GB = 7;
/** The terminal menu lists at most this many Ollama models (largest first); the plan lists them all. */
export const OLLAMA_MENU_MAX = 3;

export interface ModelOption {
  /** The answers-file `choice` id: `ollama`, `claude-cli`, `openai-compatible`, `skip`, or `key-<n>` for a detected key. */
  id: string;
  kind: "ollama" | "claude-cli" | "key" | "openai-compatible" | "skip";
  /** The terminal menu's label — identical in the plan. Never carries a key. */
  label: string;
  recommended?: boolean;
  /** kind `ollama`: the model this entry names (the menu lists one entry per model). */
  ollamaModel?: string;
  /** Writes the choice's llm* keys into `config` (pure — no file). `fields` is required by kind `openai-compatible`. */
  apply(config: Record<string, unknown>, fields?: { baseUrl: string; apiKey: string; model?: string }): void;
}

/** The `fields` an `openai-compatible` answer must carry. */
export interface ManualModelFields {
  baseUrl: string;
  apiKey: string;
  model?: string;
}

function ollamaLabel(m: { name: string; sizeGb: number }, smallModel: boolean): string {
  return `Ollama ${m.name} (local${m.sizeGb ? `, ${m.sizeGb}GB` : ""}${smallModel ? ", small model" : ""}) [LOCAL]`;
}

/** One Ollama model as an option. Exported so an answer may name any DETECTED model, not only the menu's top entries. */
export function ollamaOption(m: { name: string; sizeGb: number }, opts: { smallModel?: boolean; recommended?: boolean } = {}): ModelOption {
  const name = m.name;
  return {
    id: "ollama",
    kind: "ollama",
    label: ollamaLabel(m, opts.smallModel === true),
    recommended: opts.recommended,
    ollamaModel: name,
    apply: (config) => {
      config.llmBackend = "ollama";
      config.llmBaseUrl = OLLAMA_BASE_URL;
      config.llmModel = name;
    },
  };
}

/**
 * The model options in today's terminal-menu order and wording: Ollama
 * models (largest first, up to {@link OLLAMA_MENU_MAX}), the Claude CLI,
 * the detected API keys (deduped upstream, one `key-<n>` id each), manual
 * entry, skip. The recommended flag is today's logic: a big enough Ollama
 * model, else the Claude CLI when there is no Ollama at all.
 */
export function buildModelOptions(detection: ModelDetection): ModelOption[] {
  const options: ModelOption[] = [];
  if (detection.ollamaModels.length > 0) {
    const best = detection.ollamaModels[0]; // already sorted by size desc
    const goodEnough = best.sizeGb >= OLLAMA_RECOMMENDED_SIZE_GB;
    options.push(ollamaOption(best, { smallModel: !goodEnough, recommended: goodEnough }));
    for (const m of detection.ollamaModels.slice(1, OLLAMA_MENU_MAX)) {
      options.push(ollamaOption(m));
    }
  }

  if (detection.claudeBinary) {
    const claudePath = detection.claudeBinary;
    options.push({
      id: "claude-cli",
      kind: "claude-cli",
      label: `Claude CLI — ${claudePath} (subscription, cloud)`,
      recommended: detection.ollamaModels.length === 0,
      apply: (config) => {
        config.llmBackend = "claude-cli";
      },
    });
  }

  detection.keyCandidates.forEach((candidate, i) => {
    const modelStr = candidate.model ? ` — ${candidate.model}` : "";
    options.push({
      id: `key-${i + 1}`,
      kind: "key",
      label: `${candidate.provider}${modelStr} (${candidate.sources.join(", ")})`,
      apply: (config) => {
        config.llmApiKey = candidate.key;
        config.llmBaseUrl = candidate.baseUrl;
        config.llmProvider = candidate.provider;
        if (candidate.model) config.llmModel = candidate.model;
      },
    });
  });

  options.push({
    id: "openai-compatible",
    kind: "openai-compatible",
    label: "Enter provider manually (API key required)",
    apply: (config, fields) => {
      if (!fields) throw new Error("openai-compatible needs baseUrl and apiKey");
      config.llmApiKey = fields.apiKey;
      config.llmBaseUrl = fields.baseUrl;
      if (fields.model) config.llmModel = fields.model;
    },
  });

  options.push({
    id: "skip",
    kind: "skip",
    label: "Skip — run recall-only for now (configure later with: npx @gamaze/hicortex init)",
    // Intentionally writes nothing — the server starts recall-only.
    apply: () => {},
  });

  return options;
}

/** The menu's default: the recommended option, else the first. */
export function defaultModelIndex(options: ModelOption[]): number {
  const recommendedIdx = options.findIndex((o) => o.recommended);
  return recommendedIdx >= 0 ? recommendedIdx : 0;
}

/** The terminal menu's numbered lines, built from the shared option list (the default marked). */
export function formatModelMenu(options: ModelOption[]): string[] {
  const defaultIdx = defaultModelIndex(options);
  return options.map((o, i) => `    ${i + 1}. ${o.label}${i === defaultIdx ? " (recommended)" : ""}`);
}

/** Every id an answer may name, in option order, without duplicates. */
export function modelChoiceIds(detection: ModelDetection): string[] {
  return [...new Set(buildModelOptions(detection).map((o) => o.id))];
}

/** The model question's options for the plan / the JSON: one per menu entry, in menu order (Ollama grouped under one id). */
function modelQuestionOptions(detection: ModelDetection): QuestionOption[] {
  return buildModelOptions(detection).map((o) => ({ id: o.id, label: o.label, recommended: o.recommended }));
}

// ---------------------------------------------------------------------------
// The configured model
// ---------------------------------------------------------------------------

/** The llm* keys a model answer owns — what an explicit `skip` removes. */
const MODEL_KEYS = ["llmBackend", "llmBaseUrl", "llmApiKey", "llmProvider", "llmModel"] as const;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * True when a model is already persisted and the install must not ask: a
 * named backend (llmBackend) or a flat baseUrl+apiKey pair. (The nested
 * per-tier block was removed in #231 — one model serves all phases.)
 */
export function isModelConfigured(config: Record<string, unknown>): boolean {
  return Boolean(str(config.llmBackend) || (str(config.llmApiKey) && str(config.llmBaseUrl)));
}

/** The configured model by backend + model name — the key is never part of it. Null when none. */
export function describeModel(config: Record<string, unknown>): ConfiguredModel | null {
  const backend = str(config.llmBackend);
  if (backend === "ollama" || backend === "claude-cli") return { backend, model: str(config.llmModel) };
  if (str(config.llmApiKey) && str(config.llmBaseUrl)) {
    return { backend: str(config.llmProvider) ?? "openai-compatible", model: str(config.llmModel) };
  }
  if (backend) return { backend, model: str(config.llmModel) };
  return null;
}

/** `backend/model` — how the plan and the RESULT block name a model. */
export function modelLabel(m: ConfiguredModel | null): string {
  if (!m) return "none (recall-only)";
  return m.model ? `${m.backend}/${m.model}` : m.backend;
}

// ---------------------------------------------------------------------------
// Validation — the answers against the facts, before any write
// ---------------------------------------------------------------------------

export type ModelDecision =
  /** An explicit choice — overrides whatever is configured. */
  | { kind: "apply"; option: ModelOption; fields?: ManualModelFields }
  /** No answer and a model is configured — keep it. */
  | { kind: "keep" }
  /**
   * No model after this install. `skip` is the person's explicit choice (it
   * REMOVES a configured model); the other reasons are the terminal menu's
   * no-choice exits, which write nothing.
   */
  | { kind: "skip"; reason: "skip" | "invalid" | "cancelled" | "non-interactive" };

export interface ResolvedInstall {
  mode: InstallMode;
  /** client: the server's address (trailing slashes stripped). */
  serverUrl?: string;
  /** client: the token value given in the answers file. */
  token?: string;
  /** client: a file holding the token (read by the caller — I/O). */
  tokenFile?: string;
  /** client: read the token from stdin (`--token-stdin`). */
  tokenStdin?: boolean;
  /** server: a pasted license key, entered through the key path during the
   *  install — never a failure of it (a refused key is reported, not fatal). */
  licenseKey?: string;
  model: ModelDecision;
  harnesses: HarnessId[];
  claudeDesktop: boolean;
}

export interface Problem {
  /** The question the problem belongs to — what the `OPEN:` line names. */
  id: QuestionId;
  message: string;
}

export type Validation = { ok: true; resolved: ResolvedInstall } | { ok: false; problems: Problem[] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `OPEN: <id> — <message>` — the line apply prints per problem. */
export function formatProblem(p: Problem): string {
  return `OPEN: ${p.id} — ${p.message}`;
}

/** Resolve one model answer against the detection. Pure; never carries a key into a message. */
function resolveModelAnswer(answer: unknown, detection: ModelDetection): { ok: true; decision: ModelDecision } | { ok: false; message: string } {
  const available = `the choices on this machine are: ${modelChoiceIds(detection).join(", ")}`;
  if (!isRecord(answer)) {
    return { ok: false, message: `the answer must be an object like {"choice": "skip"} — got ${JSON.stringify(answer)}. ${available}.` };
  }
  const choice = answer.choice;
  if (typeof choice !== "string" || choice === "") {
    return { ok: false, message: `no "choice" given. ${available}.` };
  }
  if (choice === "ollama") {
    const names = detection.ollamaModels.map((m) => m.name);
    if (names.length === 0) {
      return { ok: false, message: `"ollama" is not an option here — no Ollama models detected (is Ollama running on ${OLLAMA_BASE_URL}?). ${available}.` };
    }
    const model = str(answer.model);
    if (!model) {
      return { ok: false, message: `"ollama" needs "model" — one of the detected models (never picked for you): ${names.join(", ")}.` };
    }
    if (!names.includes(model)) {
      return { ok: false, message: `"ollama" model ${JSON.stringify(model)} is not among the detected models: ${names.join(", ")}.` };
    }
    const detected = detection.ollamaModels.find((m) => m.name === model) as { name: string; sizeGb: number };
    return { ok: true, decision: { kind: "apply", option: ollamaOption(detected) } };
  }
  if (choice === "skip") return { ok: true, decision: { kind: "skip", reason: "skip" } };
  if (choice === "claude-cli" && !detection.claudeBinary) {
    return { ok: false, message: `"claude-cli" is not an option here — no Claude CLI binary was found on this machine. ${available}.` };
  }
  if (choice === "openai-compatible") {
    const fields: ManualModelFields = { baseUrl: str(answer.baseUrl) ?? "", apiKey: str(answer.apiKey) ?? "", model: str(answer.model) };
    const missing = [fields.baseUrl ? null : "baseUrl", fields.apiKey ? null : "apiKey"].filter((x): x is string => x !== null);
    if (missing.length > 0) {
      return {
        ok: false,
        message: `"openai-compatible" needs ${missing.join(" and ")} in the answers file (the API key travels ONLY there — never as a command-line flag).`,
      };
    }
    const option = buildModelOptions(detection).find((o) => o.kind === "openai-compatible") as ModelOption;
    return { ok: true, decision: { kind: "apply", option, fields } };
  }
  const option = buildModelOptions(detection).find((o) => o.id === choice);
  if (!option) return { ok: false, message: `unknown choice ${JSON.stringify(choice)}. ${available}.` };
  return { ok: true, decision: { kind: "apply", option } };
}

/**
 * Validate the answers against the facts. Every problem names its question
 * id and says what is wrong; the install runs only when there are none. The
 * rules: mode must be server or client; a client needs a server URL and
 * configures no model (a model answer is contradictory); a server with no
 * model configured needs a model answer, and an explicit answer always
 * overrides a configured one; `openai-compatible` needs baseUrl + apiKey;
 * `ollama` needs one of the DETECTED models (never picked for you); unknown
 * ids are open; harnesses must name at least one known id; claudeDesktop is
 * optional and defaults to false; licenseKey is optional (an empty answer is
 * a skip), server-mode only, and a pasted value must be a well-formed key id.
 */
export function validateAnswers(answers: unknown, facts: InstallFacts): Validation {
  const problems: Problem[] = [];
  const a = isRecord(answers) ? answers : {};
  const client = isRecord(a.client) ? a.client : {};

  // --- mode
  const mode = a.mode;
  if (mode === undefined || mode === null) {
    problems.push({
      id: "mode",
      message: 'not answered — choose "server" (a new server on this machine) or "client" (join an existing server).',
    });
  } else if (mode !== "server" && mode !== "client") {
    problems.push({ id: "mode", message: `unknown mode ${JSON.stringify(mode)} — use "server" or "client".` });
  }

  // --- client.* answers belong to client mode
  if (mode === "server") {
    const clientFields: Array<[string, QuestionId]> = [
      ["serverUrl", "client.serverUrl"],
      ["token", "client.token"],
      ["tokenFile", "client.token"],
      ["tokenStdin", "client.token"],
    ];
    for (const [field, id] of clientFields) {
      if (client[field] !== undefined) {
        problems.push({
          id,
          message: `contradictory: mode is server — client.${field} applies to client mode only. Remove it, or change mode to "client".`,
        });
      }
    }
  }

  // --- client mode: the server URL and the token source
  let serverUrl: string | undefined;
  let token: string | undefined;
  let tokenFile: string | undefined;
  let tokenStdin: boolean | undefined;
  if (mode === "client") {
    const rawUrl = client.serverUrl;
    if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === "string" && rawUrl.trim() === "")) {
      problems.push({
        id: "client.serverUrl",
        message: "not answered — the existing server's address, e.g. https://memory.example.com or http://192.168.1.20:8787.",
      });
    } else if (typeof rawUrl !== "string" || !/^https?:\/\/\S+$/i.test(rawUrl.trim())) {
      problems.push({ id: "client.serverUrl", message: `${JSON.stringify(rawUrl)} is not an http(s) URL — use the full address, e.g. https://memory.example.com.` });
    } else {
      serverUrl = rawUrl.trim().replace(/\/+$/, "");
    }

    const sources = (["token", "tokenFile", "tokenStdin"] as const).filter((f) => client[f] !== undefined);
    if (sources.length > 1) {
      problems.push({
        id: "client.token",
        message: `contradictory: pass the token through ONE of client.token, client.tokenFile, --token-file or --token-stdin (got ${sources.join(" and ")}).`,
      });
    } else if (sources.length === 1) {
      if (client.token !== undefined) {
        if (typeof client.token !== "string" || client.token.trim() === "") {
          problems.push({ id: "client.token", message: "client.token must be a non-empty string (the server's auth token)." });
        } else {
          token = client.token.trim();
        }
      }
      if (client.tokenFile !== undefined) {
        if (typeof client.tokenFile !== "string" || client.tokenFile.trim() === "") {
          problems.push({ id: "client.token", message: "client.tokenFile must be a path to a file holding the server's auth token." });
        } else {
          tokenFile = client.tokenFile.trim();
        }
      }
      if (client.tokenStdin !== undefined) tokenStdin = true;
    }
  }

  // --- licenseKey (optional; a paste — server mode only, a client's server
  //     holds the key). An empty answer is a real skip; a pasted value is
  //     shape-checked here so the plan's OPEN line names it before the
  //     install runs. The key VALUE never rides a message.
  let licenseKey: string | undefined;
  if (a.licenseKey !== undefined && a.licenseKey !== null && a.licenseKey !== "") {
    if (mode === "client") {
      problems.push({
        id: "licenseKey",
        message: 'contradictory: mode is client — the server holds the license key. Remove licenseKey, or change mode to "server".',
      });
    } else if (typeof a.licenseKey !== "string" || !KEY_ID_PATTERN.test(a.licenseKey.trim())) {
      problems.push({
        id: "licenseKey",
        message: 'not a license key — a key is "hck-" followed by 32 lowercase hexadecimal characters (skip the answer to stay keyless).',
      });
    } else {
      licenseKey = a.licenseKey.trim();
    }
  }

  // --- model (a client configures none; anything else is the server's question)
  let model: ModelDecision = { kind: "keep" };
  if (mode === "client") {
    if (a.model !== undefined && !(isRecord(a.model) && Object.keys(a.model).length === 0)) {
      problems.push({
        id: "model",
        message: 'contradictory: mode is client — a client uses the server\'s model and configures none. Remove the model answer, or change mode to "server".',
      });
    }
  } else if (a.model === undefined || a.model === null) {
    if (facts.configuredModel === null) {
      problems.push({
        id: "model",
        message: `not answered and no model is configured — answer with one of the choices in the plan (key-<n> ids included), or "skip" for recall-only. The choices on this machine are: ${modelChoiceIds(facts.model).join(", ")}.`,
      });
    }
  } else {
    const r = resolveModelAnswer(a.model, facts.model);
    if (r.ok) model = r.decision;
    else problems.push({ id: "model", message: r.message });
  }

  // --- harnesses
  let harnesses: HarnessId[] = [];
  const rawHarnesses = a.harnesses;
  if (rawHarnesses === undefined || rawHarnesses === null) {
    problems.push({
      id: "harnesses",
      message: `not answered — at least one of ${HARNESS_IDS.join(", ")} (an agent-driven install must ask; the terminal flow's default is all detected + Claude Code).`,
    });
  } else if (!Array.isArray(rawHarnesses)) {
    problems.push({ id: "harnesses", message: `must be a list of ids, e.g. ["claude-code", "pi"] — got ${JSON.stringify(rawHarnesses)}.` });
  } else {
    const ids = rawHarnesses.map((h) => (typeof h === "string" ? h.trim() : String(h)));
    const unknown = ids.filter((h) => !(HARNESS_IDS as readonly string[]).includes(h));
    if (unknown.length > 0) {
      problems.push({ id: "harnesses", message: `unknown harness ${unknown.map((u) => JSON.stringify(u)).join(", ")} — the ids are ${HARNESS_IDS.join(", ")}.` });
    } else if (ids.length === 0) {
      problems.push({
        id: "harnesses",
        message: `empty — at least one of ${HARNESS_IDS.join(", ")} (an agent-driven install must ask; the terminal flow's default is all detected + Claude Code).`,
      });
    } else {
      harnesses = HARNESS_IDS.filter((id) => ids.includes(id));
    }
  }

  // --- claudeDesktop (optional, default no)
  let claudeDesktop = false;
  if (a.claudeDesktop !== undefined && a.claudeDesktop !== null) {
    if (typeof a.claudeDesktop !== "boolean") {
      problems.push({ id: "claudeDesktop", message: `must be true or false — got ${JSON.stringify(a.claudeDesktop)}.` });
    } else {
      claudeDesktop = a.claudeDesktop;
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, resolved: { mode: mode as InstallMode, serverUrl, token, tokenFile, tokenStdin, licenseKey, model, harnesses, claudeDesktop } };
}

/**
 * Write the decision's llm* keys into `config` (pure). An explicit `skip`
 * is the person deciding on recall-only: it removes a configured model. The
 * terminal menu's no-choice exits (non-interactive, invalid, cancelled) leave
 * the config alone, exactly as today.
 */
export function applyModelDecision(config: Record<string, unknown>, decision: ModelDecision): void {
  if (decision.kind === "apply") {
    decision.option.apply(config, decision.fields);
  } else if (decision.kind === "skip" && decision.reason === "skip") {
    for (const k of MODEL_KEYS) delete config[k];
  }
}

/**
 * The line(s) printed once the model decision is made — the same in the
 * terminal flow (today's wording, at today's position) and in `init apply`.
 */
export function modelOutcomeLines(decision: ModelDecision): string[] {
  switch (decision.kind) {
    case "apply":
      return [`  ✓ LLM configured: ${decision.option.label}`];
    case "keep":
      return ["  ✓ LLM config already configured"];
    case "skip":
      if (decision.reason === "non-interactive") {
        return [
          "  ⚠ Non-interactive stdin — skipping LLM selection (user-controlled by design).\n" +
            "    The server runs recall-only until you configure an LLM: re-run `hicortex init`\n" +
            "    interactively, or set llmBackend/llmBaseUrl/llmApiKey in ~/.hicortex/config.json.",
        ];
      }
      if (decision.reason === "invalid") return ["  Invalid choice — server will run recall-only until you re-run init."];
      if (decision.reason === "cancelled") return ["  Cancelled — server will run recall-only until you re-run init."];
      return [
        "  No LLM configured — server will run recall-only (search/lessons/recent work).\n" +
          "  To enable capture and consolidation later, run: npx @gamaze/hicortex init",
      ];
  }
}

// ---------------------------------------------------------------------------
// Flags — the non-secret answers, merged over the answers file
// ---------------------------------------------------------------------------

/** The non-secret flags `init apply` accepts. The API key and the token value have no flag by design. */
export interface ApplyFlags {
  mode?: InstallMode;
  server?: string;
  modelChoice?: string;
  ollamaModel?: string;
  baseUrl?: string;
  llmModel?: string;
  clients?: string;
  claudeDesktop?: boolean;
  tokenFile?: string;
  tokenStdin?: boolean;
}

/**
 * Flags override the answers file. Whole-value answers (mode, harnesses,
 * claudeDesktop) replace; the nested ones merge field by field, so
 * `--base-url` can complete a file's `openai-compatible` answer whose
 * `apiKey` only lives in the file. Pure — the merged object is what
 * {@link validateAnswers} reads.
 */
export function mergeFlagsIntoAnswers(file: unknown, flags: ApplyFlags): Record<string, unknown> {
  const base = isRecord(file) ? file : {};
  const out: Record<string, unknown> = { ...base };
  if (flags.mode !== undefined) out.mode = flags.mode;
  if (flags.clients !== undefined) out.harnesses = flags.clients.split(",").map((s) => s.trim()).filter(Boolean);
  if (flags.claudeDesktop !== undefined) out.claudeDesktop = flags.claudeDesktop;

  const clientIn = isRecord(base.client) ? base.client : {};
  const client: Record<string, unknown> = { ...clientIn };
  if (flags.server !== undefined) client.serverUrl = flags.server;
  if (flags.tokenFile !== undefined) client.tokenFile = flags.tokenFile;
  if (flags.tokenStdin) client.tokenStdin = true;
  if (Object.keys(client).length > 0) out.client = client;

  const modelIn = isRecord(base.model) ? base.model : {};
  const model: Record<string, unknown> = { ...modelIn };
  if (flags.modelChoice !== undefined) {
    model.choice = flags.modelChoice;
    // A different choice invalidates the file's model name; the matching flag (or the file's, for the same choice) fills it.
    if (flags.modelChoice === "ollama" && flags.ollamaModel === undefined && modelIn.choice !== "ollama") delete model.model;
    if (flags.modelChoice !== "ollama" && flags.llmModel === undefined && modelIn.choice !== flags.modelChoice) delete model.model;
  }
  if (flags.ollamaModel !== undefined) model.model = flags.ollamaModel;
  if (flags.llmModel !== undefined) model.model = flags.llmModel;
  if (flags.baseUrl !== undefined) model.baseUrl = flags.baseUrl;
  if (Object.keys(model).length > 0) out.model = model;
  return out;
}

/** `--clients a,b` → the canonical, ordered, deduped list — or the unknown ids named. */
export function parseHarnessList(raw: string): { ok: true; harnesses: HarnessId[] } | { ok: false; error: string } {
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((h) => !(HARNESS_IDS as readonly string[]).includes(h));
  if (unknown.length > 0) {
    return { ok: false, error: `unknown harness ${unknown.map((u) => JSON.stringify(u)).join(", ")} — the ids are ${HARNESS_IDS.join(", ")}.` };
  }
  return { ok: true, harnesses: HARNESS_IDS.filter((id) => ids.includes(id)) };
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** The answers-file schema, as the text the plan prints (one JSON-ish block). */
const ANSWERS_SCHEMA = `{
  "mode": "server",
  "licenseKey": "hck-… (optional — server mode; skip or empty to stay keyless)",
  "client": { "serverUrl": "https://memory.example.com", "token": "…" | "tokenFile": "/path/to/token-file" },
  "model": { "choice": "ollama", "model": "<one of the detected models>" }
         | { "choice": "claude-cli" }
         | { "choice": "openai-compatible", "baseUrl": "https://…/v1", "apiKey": "…", "model": "…" }
         | { "choice": "<a key-<n> id from the model question>" }
         | { "choice": "skip" },
  "harnesses": ["claude-code", "pi"],
  "claudeDesktop": false
}`;

/** The exact command the plan tells the agent to run. */
export const APPLY_COMMAND = "npx @gamaze/hicortex init apply --answers <file>";

const BANNER = "Hicortex — install plan (read-only: this command writes nothing)";

function renderQuestion(q: Question, n: number): string[] {
  const lines = [`[${n}] ${q.id} — ${q.question}`, `    Asked: ${q.askedWhen}${q.required ? "" : " (optional)"}`, `    ${q.explanation}`];
  if (q.options.length > 0) {
    lines.push("    Options:");
    for (const o of q.options) {
      const marks = [o.detected === true ? "detected" : o.detected === false ? "not detected" : "", o.recommended ? "recommended" : ""].filter(Boolean);
      lines.push(`      ${o.id} — ${o.label}${o.detail ? ` — ${o.detail}` : ""}${marks.length ? `  (${marks.join(", ")})` : ""}`);
    }
  }
  if (q.default !== undefined) lines.push(`    Default: ${q.default}`);
  return lines;
}

/**
 * The model question as the plan prints it: the ids with the menu's labels
 * in menu order (every Ollama model under `ollama`), plus what each id
 * needs in the answers file.
 */
function renderModelQuestion(q: Question, n: number): string[] {
  const lines = [`[${n}] ${q.id} — ${q.question}`, `    Asked: ${q.askedWhen}${q.required ? "" : " (optional)"}`, `    ${q.explanation}`];
  lines.push("    Options (answer with the id; \"recommended\" is the terminal menu's default):");
  let ollamaOpen = false;
  for (const o of q.options) {
    if (o.id === "ollama") {
      if (!ollamaOpen) {
        lines.push(`      ollama — local Ollama; needs "model": one of the detected models:`);
        ollamaOpen = true;
      }
      // The menu's own text, so the plan and the terminal print the same line.
      lines.push(`        ${o.label}${o.recommended ? " (recommended)" : ""}`);
      continue;
    }
    ollamaOpen = false;
    const need =
      o.id === "openai-compatible"
        ? ` — needs "baseUrl", "apiKey" (answers file ONLY) and "model" (optional)`
        : o.id === "skip"
          ? ""
          : "";
    lines.push(`      ${o.id} — ${o.label}${need}`);
  }
  return lines;
}

/** The facts as the plan prints them — nothing secret, the configured model by name. */
function renderFacts(facts: InstallFacts): string[] {
  const lines = ["Found:"];
  lines.push(`  • OS: ${facts.os} ${facts.arch}`);
  lines.push(`  • Node: ${facts.nodeVersion}`);
  const configState = !facts.configExists
    ? "no config.json yet (a fresh install)"
    : facts.configMalformed
      ? "config.json is MALFORMED — `init apply --repair-config` moves it aside and rebuilds (mints a new auth token)"
      : "config.json present";
  lines.push(`  • Hicortex home: ${facts.hicortexHome} — ${configState}`);
  if (facts.localServerUrl) {
    lines.push(`  • Running local server: ${facts.localServerUrl} (${facts.memoryCount ?? "?"} memories) — a server-mode install reuses it, no daemon installed`);
  }
  if (facts.remoteServerUrl) lines.push(`  • Remote server (HICORTEX_SERVER_URL): ${facts.remoteServerUrl} — reachable`);
  if (facts.existingDb) lines.push(`  • Existing database: ${facts.dbPath ?? "present"}`);
  lines.push(`  • Claude Code MCP already registered: ${facts.ccMcpRegistered ? "yes" : "no"}`);
  if (facts.configuredModel) lines.push(`  • Model: already configured — ${modelLabel(facts.configuredModel)} (answer the model question only to change it)`);
  else lines.push("  • Model: none configured (server mode needs the model question answered)");
  lines.push("  Harnesses on this machine:");
  for (const id of HARNESS_IDS) {
    lines.push(`  • ${id} — ${facts.harnessDetected[id] ? "detected" : "not detected"}`);
  }
  lines.push(`  • Claude Desktop — ${facts.desktopFound ? `detected at ${facts.desktopDir ?? "its config dir"}` : "not detected"}`);
  return lines;
}

function renderActions(facts: InstallFacts): string[] {
  const unitDir = facts.os === "darwin" ? "~/Library/LaunchAgents/com.gamaze.hicortex.plist" : "~/.config/systemd/user/hicortex.service";
  const timer = facts.os === "darwin" ? "~/Library/LaunchAgents/com.gamaze.hicortex-nightly.plist" : "~/.config/systemd/user/hicortex-nightly.{service,timer}";
  return [
    "What `init apply` does:",
    `  • server mode: installs the server daemon (${unitDir}) and the nightly job (${timer}), and writes ${facts.hicortexHome}/config.json: ` +
      "the auth token (generated, never overwritten), a stable agent id, the 5 default memory domains and the chosen harness list (`clients`); " +
      "plus the localhost auth-bypass marker.",
    `  • client mode: writes ${facts.hicortexHome}/config.json (mode, serverUrl, token) and the chosen \`clients\`; installs no daemon and a capture-only nightly timer (${timer}) running \`nightly --capture-only\`.`,
    "  • both: connects ONLY the harnesses you list — the harnesses question says what each one writes.",
    `  • The server listens on ${BIND} — every interface. Remote callers need the auth token; localhost bypasses it.`,
  ];
}

/**
 * The plan as plain text an agent can read and relay question by question:
 * what it found, what an install would do, the questions with their options
 * and explanations, the answers-file schema and the exact command.
 */
export function renderPlan(facts: InstallFacts): string {
  const lines: string[] = [BANNER, ""];
  lines.push(...renderFacts(facts), "");
  lines.push(...renderActions(facts), "");
  lines.push("Questions — relay them one by one; the person answers in the conversation:", "");
  const qs = questionsFor(facts);
  qs.forEach((q, i) => {
    lines.push(...(q.id === "model" ? renderModelQuestion(q, i + 1) : renderQuestion(q, i + 1)), "");
  });
  lines.push("Answers file — one JSON object with the answers you have so far:", ANSWERS_SCHEMA);
  lines.push(
    "  (server mode needs `mode`, `model` and `harnesses`; client mode needs `mode`, `client.serverUrl` and `harnesses`.",
    "   The API key and the token travel ONLY in this file — never as a command-line value.)",
    "",
    "Run:",
    `  ${APPLY_COMMAND}`,
    "  (`--answers -` reads the file from stdin. Non-secret answers may also be given as flags — --mode, --server,",
    "   --model-choice, --ollama-model, --base-url, --llm-model, --clients, --claude-desktop, --token-file, --token-stdin;",
    "   flags override the file. An open or contradictory answer stops the install BEFORE anything is written",
    "   with `OPEN: <question id> — …` and exit code 2: answer it and run apply again. Exit 1 means the install",
    "   ran and something failed — the RESULT block names it.)",
  );
  return lines.join("\n");
}

/** The plan as data (`--json`): the same facts and questions, with no key values. */
export function planData(facts: InstallFacts): Record<string, unknown> {
  const { model, ...rest } = facts;
  return {
    facts: {
      ...rest,
      model: {
        ollamaModels: model.ollamaModels,
        claudeBinary: model.claudeBinary,
        keyCandidates: model.keyCandidates.map(({ key: _key, ...candidate }) => candidate),
      },
    },
    questions: questionsFor(facts),
    answersSchema: {
      mode: ["server", "client"],
      licenseKey: "hck-… (optional — server mode only)",
      "client.serverUrl": "https://…",
      "client.token": "… | client.tokenFile: /path | --token-file <path> | --token-stdin",
      model: modelChoiceIds(model),
      harnesses: HARNESS_IDS,
      claudeDesktop: [false, true],
    },
    command: APPLY_COMMAND,
  };
}

// ---------------------------------------------------------------------------
// The RESULT block — what `init apply` reads back
// ---------------------------------------------------------------------------

/** How one harness was connected — the facts the agent relays, not the step log. */
export interface HarnessConnection {
  id: HarnessId;
  lines: string[];
}

/**
 * What an install did — assembled by init.ts's shared install steps, read
 * back by `init apply`. The auth token VALUE is deliberately not part of it
 * (it lives in config.json; the RESULT names the file) so nothing can leak
 * it into an agent's transcript, whatever renders the outcome.
 */
export interface InstallOutcome {
  mode: InstallMode;
  serverUrl: string;
  /** server mode: an existing local server was reused — no daemon installed. */
  serverReused: boolean;
  configPath: string;
  /** Where the auth token is stored (config.json) — minted or kept server-side, supplied client-side; null when this client has none. The VALUE is never part of the outcome. */
  authTokenStored: string | null;
  model: ConfiguredModel | null;
  harnesses: HarnessConnection[];
  /** Claude Desktop: what happened with the opt-in. */
  claudeDesktop: string;
  written: string[];
  failed: string[];
  /** The run stopped at an error (in `failed`) and later steps did not run. */
  aborted: boolean;
  notes: string[];
}

/** `RESULT: ok` when nothing failed, else `RESULT: incomplete`. */
export function resultStatus(outcome: InstallOutcome): "ok" | "incomplete" {
  return outcome.failed.length === 0 ? "ok" : "incomplete";
}

/** The RESULT block as plain text. */
export function renderResult(o: InstallOutcome): string {
  const lines: string[] = [`RESULT: ${resultStatus(o)}`, `Mode: ${o.mode}`];
  if (o.mode === "server") {
    lines.push(
      o.serverReused
        ? `Server: ${o.serverUrl} — existing server reused (no daemon installed); it listens on ${BIND}, every interface. Remote callers need the auth token; localhost bypasses it`
        : `Server: ${o.serverUrl} — daemon installed; listens on ${BIND} (every interface). Remote callers need the auth token; localhost bypasses it`,
    );
  } else {
    lines.push(`Server: ${o.serverUrl} (remote — this machine is a client)`);
  }
  lines.push(`Model: ${modelLabel(o.model)}`);
  lines.push(
    o.authTokenStored !== null
      ? `Auth token: stored in ${o.authTokenStored} — show with \`hicortex status\``
      : "Auth token: none — this client connects without one (the server did not ask)",
  );
  lines.push("Harnesses:");
  if (o.harnesses.length === 0) lines.push("  (none)");
  for (const h of o.harnesses) lines.push(`  ${h.id} — ${h.lines.join("; ")}`);
  lines.push(`Claude Desktop: ${o.claudeDesktop}`);
  lines.push("Written:");
  for (const p of o.written) lines.push(`  - ${p}`);
  lines.push("Failed:");
  for (const f of o.failed) lines.push(`  - ${f}`);
  if (o.failed.length === 0) lines.push("  - none");
  if (o.notes.length > 0) {
    lines.push("Notes:");
    for (const n of o.notes) lines.push(`  - ${n}`);
  }
  lines.push("Next: run hicortex doctor");
  return lines.join("\n");
}
