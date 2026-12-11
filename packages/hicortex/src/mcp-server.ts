/**
 * Hicortex MCP HTTP/SSE Server.
 *
 * Persistent HTTP server that exposes Hicortex tools via MCP protocol.
 * Shared across all CC sessions (and future Codex/Gemini adapters).
 * One process, one DB connection, one embedder — no per-session overhead.
 *
 * Endpoints:
 *   GET  /health     — health check
 *   GET  /sse        — SSE stream for MCP clients
 *   POST /messages   — message endpoint for MCP clients
 */

import express from "express";
import { join as pathJoin } from "node:path";
import { mkdirSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";
import type Database from "better-sqlite3";

import { initDb, getStats, resolveDbPath } from "./db.js";
import { resolveExplicitLlmConfig, applyTierTuningOverlay, LlmClient, findClaudeBinary, claudeCliConfig, type LlmConfig } from "./llm.js";
import { initFeatures } from "./features.js";
import { warnIgnoredConfigKeys, readStrictBoolean, readUnitIntervalConfig, readNonNegativeConfig } from "./config-read.js";
import { warnLegacyProjectGroupingMode } from "./domain-classify.js";
import { localhostBypassEnabled, writeLocalhostBypassMarker } from "./localhost-bypass.js";
import { createWriteGuard } from "./request-origin.js";
import { createDistillHandler } from "./distill-handler.js";
import { createDaemonHomeIo, decideDaemonHome, migrateDaemonHome, checkFilesBesideDatabase, daemonHomeReportLines, resolveDaemonHomeRoots } from "./daemon-home.js";
import { checkHostedBoot, shouldEmitBypassWarning } from "./hosted-boot.js";
import { initTokenBudget } from "./token-budget.js";
import { hicortexHome } from "./paths.js";
import { DEFAULT_BIND_HOST, DEFAULT_SERVER_PORT } from "./server-defaults.js";
import { loadState, migrateLegacyState } from "./state.js";
import { embed, warmEmbedder } from "./embedder.js";
import * as storage from "./storage.js";
import { getNeighbors, shortestPath, detectHubs, exportGraph, EXPORT_DEFAULT_LIMIT } from "./graph.js";
import { createAuthMiddleware, vizHandler, vizVendorHandler, dashboardHandler, createFrameGuard } from "./viz.js";
import {
  dashboardDataHandler,
  dashboardFieldHandler,
  dashboardEventsHandler,
  dashboardModelGetHandler,
  dashboardModelPutHandler,
  dashboardCapturePausePutHandler,
  dashboardQualityContestedHandler,
  dashboardQualityVerdictPutHandler,
  accountHandler,
  accountTokenHandler,
  licenseAcceptHandler,
  licenseKeyEntryHandler,
  licenseKeyClearHandler,
} from "./dashboard.js";
import {
  handleIdentityGet,
  handleIdentityPut,
  handleIdentityModePut,
  serveIdentityBody,
  resolveIdentityClientsConfig,
  resolveIdentityAgentsConfig,
  migrateIdentityDir,
  type AgentMode,
  normalizeAgentId,
} from "./identity-store.js";
import * as retrieval from "./retrieval.js";
import * as CALIBRATION from "./calibration.js";
import { SessionRecallRegistry } from "./recall-registry.js";
import { isReservedSectionName, MEMORY_SECTION_NAME, resolveMcpInstructions } from "./memory-instructions.js";
import { handleRecallIndex, handleMemoryGet, formatMemoryGetText, createRecallRetrieveFn, passesRelevanceGate, type RecallIndexOptions } from "./recall-index.js";
import { labelForType, normalizeMemoryType, ACCEPTED_MEMORY_TYPES } from "./type-labels.js";
import { publicHealthResponse, detailedHealthResponse, logAndSendInternalError } from "./health.js";
import { injectSeedLesson } from "./seed-lesson.js";
import { handleExcludedAdd, handleExcludedGet, handleExcludedRemove, handleExcludedWriteRefusal, readExclusionsFromFile, isExcluded, type ExclusionsRead } from "./exclusions.js";
import { callerOf, gateCaller, EXCLUDED_EMPTY, type CallerGate } from "./exclusion-gate.js";
import { buildIdentityToolResult } from "./learnings-identity.js";
import { readQueueStats } from "./distill-queue.js";
import {
  checkExplicitMarkTarget,
  applyExplicitMark,
  type ExplicitMarkInput,
} from "./reconsolidation.js";
import {
  recordRecallPush,
  recordRecallFetch,
  createStandingContextBasis,
} from "./recall-precision.js";
import { canonicalizeProject, parseProjectAliases } from "./project-canonicalize.js";
import {
  resolveConfidentialAgents,
  resolveConfidentialPaths,
  resolveConfidentialMarkerKey,
  deriveIntakeSpace,
  buildConfidentialLlm,
  buildSpaceLlms,
  carrySpaceLlmClients,
  warnIfCircleUnconfigured,
  spaceHoldWarnings,
  confidentialMarkerKeyNote,
  type ConfidentialPathPattern,
} from "./classification.js";
import { ensureAndPersistAgentId, loadConfigStrict, persistConfigUpdates } from "./init.js";
import { handleMarkerKeyGet, handleMarkerKeyPut } from "./marker-key-api.js";
import {
  handleSpacesGet,
  handleSpacesAssign,
  handleSpacesUnassign,
  resolveSpacesLimit,
  planSpaceCreate,
  planSpacePatch,
  planSpaceDelete,
  planSpaceRename,
  planSpaceArchive,
  planSpaceUnarchive,
  spaceRemovalPatch,
  spaceRenamePatch,
  spaceArchivePatch,
  spaceUnarchivePatch,
  hasSpaceEntry,
  type SpacesPlan,
  type SpaceArchivePlan,
  type SpaceEntryEcho,
  type SpaceStoredCounts,
} from "./spaces-api.js";
import { resolveEditionLimits } from "./editions.js";
// #688 step 2: the ONE lease read model — the verified-claims input the
// resolver call sites below consume (null while keyless; never throws).
import { currentLeaseClaims } from "./lease-store.js";
// #688 step 4 (PR M): the daily licence check-in — armed after listen, below,
// and cleared in the shutdown handler. Nothing it does enforces anything.
import {
  checkinVersion,
  defaultCheckinDelay,
  makeCheckinTransport,
  readCheckinCounts,
  runCheckin,
  scheduleCheckins,
  readCheckinConfig,
  type CheckinTimerHandle,
} from "./checkin-client.js";
import { ensureEnforcementRecord, enforcementOn } from "./enforcement.js";
import { resolveCaptureAdmission, agentLimitRefusalText } from "./capture-admission.js";
import { spacesLimitProjection } from "./spaces-api.js";
import { gatherLicenseStatus, licenseLimitsState } from "./license-status.js";
import {
  countSpaceRows,
  restampSpace,
  unrestampSpace,
  deleteSpaceRows,
  spaceRowCounts,
  type SpaceRowCounts,
  type SpaceRestampResult,
  type SpaceDeleteCounts,
} from "./spaces-store.js";
import {
  createBackup,
  pruneBackupArtifacts,
  DEFAULT_BACKUP_RETENTION,
  type CreateBackupOptions,
  type CreateBackupResult,
} from "./backup.js";
import { listObservedAgents, recordCaptureSighting, captureSightingId, activeAgentIds } from "./observed-agents.js";
import { resolveSpaces, knownSpaceIds, spacesForMember, isVisiblePrivacy, hiddenMemoryRefusal, unknownStoredSpaceIds, archivedSpaceIds, archivedSpaceRefusal, activeSpaces, isArchivedSpace, type SpaceDef } from "./spaces.js";
import type { MemorySearchResult } from "./types.js";

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

let db: Database.Database | null = null;
let llm: LlmClient | null = null;
// llmConfig is module-level so the /distill handler can read numCtx without
// re-resolving on every request. null when no LLM is configured.
let llmConfig: LlmConfig | null = null;
// #332: the CONFIDENTIAL model client (llmConfidential* config /
// HICORTEX_LLM_CONFIDENTIAL_* env). null when unconfigured — confidential
// work then refuses/holds, never falls back to the main client. Built at the
// same funnel as the main client (boot), with the same tuning overlay.
let confidentialLlm: LlmClient | null = null;
let confidentialLlmConfig: LlmConfig | null = null;
// #642: the per-space LLM clients/configs — buildSpaceLlms at the spaces boot
// seam below, one entry per configured space EXCEPT 'confidential' (its client
// keeps the dedicated fields above: explicit spaces.<id>.llm* wins, else the
// llmConfidential* endpoint is INHERITED as the same client object). A null or
// absent entry = the space has NO model: the SYNC /distill path refuses such a
// delivery (503 hold — see the /distill handler) and the nightly drain holds
// its queued items; never the main model.
let spaceClients: Map<string, LlmClient | null> = new Map();
let spaceConfigs: Map<string, LlmConfig | null> = new Map();

// One-time-per-process deprecation warning for the `?privacy=` query param.
// Old clients/plugins still send it; we accept it (backward compat) but warn
// ONCE so an operator relying on client-side privacy filtering discovers from
// the logs that it is a no-op: the param is IGNORED — classification and
// visibility are server-derived (#332/#642: spaces are configured server-side
// from agent rosters and path patterns, never requested by clients).
let privacyDeprecationWarned = false;
function warnDeprecatedPrivacyParamIfPresent(query: Record<string, unknown>, route: string): void {
  if (privacyDeprecationWarned) return;
  if (query.privacy === undefined || query.privacy === null || query.privacy === "") return;
  privacyDeprecationWarned = true;
  console.warn(
    `[hicortex] client sent ?privacy= on /${route}, which is ignored since 0.16.2 — ` +
    `classification/visibility is server-derived, never client-requested (#332/#642). ` +
    `(This warning fires once per process.)`
  );
}
let stateDir = "";
// Resolved identityClients list (spec §2) — the harness names allowed to inject
// the standing identity layer. Echoed by GET /identity so each hook self-gates.
// (#264: was contextClients; the legacy key is still read with a one-time
// deprecation warning via resolveIdentityClientsConfig.)
let identityClients: string[] = ["cc"];
// Resolved identityAgents map (0.13) — agent id → mode (override/global/off).
// Read once at boot (like identityClients); the drop-in-a-dir presence path is
// per-request, so only explicit config entries need a daemon restart to apply.
let identityAgents: Record<string, AgentMode> = {};
// Pushed-recall dedup registry (#192) + options; configured at boot.
let recallRegistry = new SessionRecallRegistry();
// #566: the cross-project recall fence bar — the ONE config-resolved recall
// knob (deliberate #408 exception on the firstRunLookbackDays precedent).
// Resolved once at boot below; consumed by the two search sites directly and
// threaded into recallIndexOptions for /recall-index.
let recallCrossProjectBar = CALIBRATION.CROSS_PROJECT_MIN_SIMILARITY;
let recallIndexOptions: RecallIndexOptions = {};
// #567: the project-identity alias map (config `projectAliases`, folded at
// read — never scaffolded by init). Resolved once at boot; every
// project-string entry point below folds through it (canonProject) so the
// same project never lands as two labels regardless of which client sent it.
let projectAliases: Readonly<Record<string, string>> | null = null;
// Product-owned memory instructions (#192): on unless config says false.
let memoryInstructionsEnabled = true;
// #332: the confidential-circle roster (config `confidentialAgents`),
// resolved once at boot like identityAgents (restart to apply). Empty = no
// circle: every delivery stamps standard, nothing is ever omitted from read
// paths — the zero-change default.
let confidentialRoster: string[] = [];
// #609: the workspace-path patterns (config `confidentialPaths`), resolved at
// the same boot seam as the roster (restart to apply). Empty = the path
// birthplace signal never fires; the matcher itself lives in classification.ts.
let confidentialPathPatterns: ConfidentialPathPattern[] = [];
// #614: the marker key (config `confidentialMarkerKey` / env
// HICORTEX_CONFIDENTIAL_MARKER_KEY), resolved at the same boot seam. Null =
// client workspace markers are INERT (ignored with a boot note when the
// circle is otherwise active) — the attack surface ships disabled by
// default. The compare itself lives in classification.ts (timing-safe).
let confidentialMarkerKey: string | null = null;
// #642: the resolved spaces (the `spaces` config map + the legacy-materialized
// confidential space — see spaces.ts), resolved at boot at the SAME
// confidential seam and RE-RESOLVED IN PLACE by every admin write route
// (#662: assign/unassign + create/edit/delete/rename — no restart; only a
// hand edit of config.json still needs one). Empty = zero-space install:
// intake stamping, read gates, and prompts stay byte-identical to the #332
// release (AC-1). deriveIntakeSpace consumes the ordered list; knownSpaceIds
// feeds the write boundary's known set.
let resolvedSpaces: SpaceDef[] = [];
let spaceById: Map<string, SpaceDef> = new Map();

/**
 * #567: fold ONE project string through the boot-resolved alias map — the
 * shared normalization for every project-string entry point in this file
 * (MCP tools + REST routes). Absent/blank/non-string → undefined (no filter
 * / SQL NULL via the callers' `?? null` paths — a whitespace label is junk);
 * otherwise trim + lowercase + one explicit alias hop. insertMemory/
 * updateMemory themselves stay dumb (no fold inside storage.ts) — this is
 * the ONE place labels canonicalize, so every comparison downstream (recall
 * affinity, lesson selection, the dedup project rail) sees the same value.
 */
const canonProject = (v: unknown): string | undefined =>
  canonicalizeProject(typeof v === "string" ? v : null, projectAliases) ?? undefined;

/**
 * #642 AC-5 (was #332's requestSeesConfidential boolean): resolve ONE
 * request's visible SPACE SET from its `agent` param against the
 * boot-resolved spaces — the ids of every space whose members list contains
 * the sanitized agent. Absent/blank/unknown agent → EMPTY set (fail-closed:
 * shared-only — no space's rows, exactly the old non-member boolean). The
 * wire NEVER carries a space list — only `?agent=` / body `agent`; membership
 * is server-configured, so client-declared visibility is a closed channel
 * (#614's law). On a legacy confidential-only install the materialized
 * confidential space makes this agree with the old boolean EXACTLY (member ⇔
 * rostered). The `agent` self-asserts identity, exactly like the
 * client-pushed project field — same trust level, documented in the spec
 * (per-agent tokens are the known future fix). Shared by every agent-facing
 * read route below.
 *
 * #642 AC-11 — first-prompt discovery used to ride this seam: every gated
 * read upserted the sanitized agent id into the observed-agents store.
 * #785 (the owner's ruling) removed that: only folders that actually
 * CAPTURE count as agents, so a read records nothing — the seam resolves
 * membership from the SAME sanitized id (spacesForMember re-sanitizes it —
 * an idempotent no-op on an already-sanitized value) and touches no store.
 */
const requesterVisibleSpaces = (rawAgent: unknown): Set<string> =>
  spacesForMember(normalizeAgentId(rawAgent), resolvedSpaces);

/**
 * #668 — the daemon's live ARCHIVED set, derived from the same module list on
 * every call (so an admin archive/unarchive flips the write guards on the
 * NEXT request, like the read gate). The ONE input every per-memory write
 * guard below consults through archivedSpaceRefusal: REST /update /enrich
 * /delete, the MCP hicortex_update / hicortex_delete tools, and the two
 * /ingest explicit-mark sites (via checkExplicitMarkTarget). Empty on an
 * install with no archived space — every guard refuses nothing.
 */
const archivedSpacesNow = (): ReadonlySet<string> => archivedSpaceIds(resolvedSpaces);

// Cache detectChunkSize results keyed by "<provider>/<model>@<baseUrl>" so we
// probe each endpoint once per server boot rather than once per /distill request.
const chunkSizeCache = new Map<string, number>();

// #337: /distill readiness-probe outcomes, keyed like chunkSizeCache. The
// daemon probes the GENERATION path (one 1-token completion) before
// distilling — liveness-style endpoint checks cannot catch the incident
// signature (a wedged gateway that keeps answering /v1/models while every
// completion hangs). Outcomes are cached for llmProbeTtlMs (default 5 min),
// so a healthy capture cadence pays at most one probe per window and a DEAD
// endpoint turns into fast cached 503s instead of every request paying the
// probe timeout. Module-scoped like chunkSizeCache (state spans requests).
const distillProbeCache = new Map<string, { ok: boolean; at: number }>();

/**
 * Resolve the /distill probe gate (#337): true when the endpoint recently
 * proved it can GENERATE (cached outcome inside its TTL, or a fresh probe),
 * false when the probe failed — the caller answers 503 so the capture client
 * holds its cursor and retries next run (nothing lost, dup-over-loss).
 * Structural `llm` parameter (anything with probe()) so wiring tests drive
 * the real cache + TTL discipline with a counting stub.
 */
export async function resolveDistillProbeGate(
  llm: { probe(timeoutMs?: number): Promise<boolean> },
  llmConfig: { provider: string; model: string; baseUrl: string; probeTtlMs?: number },
): Promise<boolean> {
  const key = `${llmConfig.provider}/${llmConfig.model}@${llmConfig.baseUrl}`;
  const ttlMs = llmConfig.probeTtlMs ?? 300_000;
  const cached = distillProbeCache.get(key);
  if (cached && Date.now() - cached.at < ttlMs) return cached.ok;
  const ok = await llm.probe();
  distillProbeCache.set(key, { ok, at: Date.now() });
  return ok;
}

let VERSION = "0.3.x";
try {
  const pkg = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "package.json"), "utf-8"));
  VERSION = pkg.version;
} catch { /* fallback */ }

// ---------------------------------------------------------------------------
// MCP Server setup
// ---------------------------------------------------------------------------

/**
 * Build the McpServer with all Hicortex tools, one per /sse connection.
 * Exported for tests (protocol-level initialize-result checks, #383).
 */
// ---------------------------------------------------------------------------
// #688 step 4 (PR O) — the intake seam's limit line, once per agent per
// process (a refused agent can send hundreds of segments in one night; the
// first line says it, the activity rows hold the count).
// ---------------------------------------------------------------------------

const warnedLimitAgents = new Set<string>();

function warnLimitSkippedAgent(agent: unknown): void {
  const id = typeof agent === "string" && agent !== "" ? agent : "unknown";
  if (warnedLimitAgents.has(id)) return;
  warnedLimitAgents.add(id);
  console.warn(`[hicortex] event=limit_skipped agent=${id}`);
}

export function createMcpServer(): McpServer {
  // #383: the initialize-result instructions are the only product-owned
  // guidance passive MCP clients (e.g. Claude Desktop — no hooks, no injected
  // sections) ever see: the MCP-native SessionStart. Same off-switch as the
  // identity `memory` section (config `memoryInstructions: false`); the
  // module var is read at call time, so per-connection construction
  // preserves the boot-time gate.
  const server = new McpServer(
    { name: "hicortex", version: VERSION },
    { instructions: resolveMcpInstructions(memoryInstructionsEnabled) },
  );

  // -- hicortex_search --
  server.tool(
    "hicortex_search",
    "Search shared long-term memory (all agents, all sessions). CALL THIS BEFORE assuming, guessing, or asking the user about anything that may have come up before: prior decisions, preferences, project facts, people, hardware, past incidents. If you are about to write 'I don't have information about…', search first.",
    {
      query: z.string().describe("Search query text"),
      limit: z.coerce.number().optional().describe("Max results (default: the server default)"),
      project: z.string().optional().describe("Filter by project name"),
    },
    async ({ query, limit, project }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        // #567: fold the project scope ONCE so retrieve, the fence scope, and
        // the gate below all see the same canonical value.
        const canon = canonProject(project);
        const results = await retrieval.retrieve(db, embed, query, { limit, project: canon });
        // #566: gate with the same composed search gate as REST /search —
        // this site had NO gate at all before (a scope-blind asymmetry).
        // Same-project and no-project results are unchanged (the helper is
        // identity for them absent a minSimilarity); cross-project rows below
        // the fence bar drop only when a project scope is present.
        const gated = applySearchRelevanceGate(results, { project: canon, crossProjectMinSimilarity: recallCrossProjectBar });
        return { content: [{ type: "text" as const, text: formatResults(gated) }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Search failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_get --
  server.tool(
    "hicortex_get",
    "Fetch ONE memory's full content by id — use this to lazy-load entries from the '## Memory recall (auto)' index or from search results whose snippet was not enough. Fetching a memory marks it as used (strengthens it), so fetch entries that could change your action — not every shown one. When the memory shapes your answer, cite it to the user (id + date + origin agent) — mark a fetched memory `FETCHED` and a one-line entry cited unread `SNIPPET`; don't pass SNIPPET off as established.",
    {
      id: z.string().describe("Memory id (as shown in recall index/search results)"),
    },
    async ({ id }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      // Delegates to formatMemoryGetText → handleMemoryGet, so the citation
      // (incl. the #204 FETCHED marker) is built in ONE place shared with the
      // REST GET /memory path. CC reaches Hicortex through THIS MCP tool;
      // before #207's fix it got a marker-less citation built inline here.
      // #476: the fetch recorder forwards through the same funnel — exactly
      // one precision event per fetch, whichever path served it.
      try {
        const r = formatMemoryGetText(db, { id }, { recordFetch: recordRecallFetch });
        return { content: [{ type: "text" as const, text: r.text }], isError: r.status !== 200 };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Get failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_recent --
  server.tool(
    "hicortex_recent",
    "Get recent memories, optionally filtered by project. CALL THIS AT THE START of substantive work on a project to catch up on its latest state — cheaper than asking the user what happened.",
    {
      project: z.string().optional().describe("Filter by project name"),
      limit: z.coerce.number().optional().describe("Max results (default: the server default)"),
    },
    async ({ project, limit }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        // #567: fold the filter so a raw client label matches the canonical corpus.
        const results = retrieval.searchRecent(db, { project: canonProject(project), limit });
        return { content: [{ type: "text" as const, text: formatResults(results) }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Recent recall failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_ingest --
  server.tool(
    "hicortex_ingest",
    "Store a new memory in long-term storage. Use for Knowledge, Decisions, or Learnings. Capture is automatic (nightly) — use this ONLY for explicitly requested learnings, never routine content.",
    {
      content: z.string().describe("Memory content to store"),
      project: z.string().optional().describe("Project this memory belongs to"),
      memory_type: z.enum(["knowledge", "experience", "decisions", "learnings", "fact", "episode", "decision", "lesson"]).optional().describe("Type of memory (default: Experience). Accepted: Knowledge/Experience/Decisions/Learnings (legacy raw enum also accepted, normalized to the canonical term)."),
      corrects: z.string().optional().describe("ID (8-char prefix or full UUID) of an existing memory this one CORRECTS — records a corrected_by link and retracts the old memory (deterministic, no LLM). Mutually exclusive with supersedes."),
      supersedes: z.string().optional().describe("ID (8-char prefix or full UUID) of an existing memory this one SUPERSEDES — records a superseded_by link and marks the old memory superseded (deterministic, no LLM). Mutually exclusive with corrects."),
      agent: z.string().optional().describe("Attribute this write to an agent id: judged like any delivery, and the sighting is recorded when the write is admitted (the agent then counts as active). Omit for an unattributed manual write."),
    },
    async ({ content, project, memory_type, corrects, supersedes, agent }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        // #688 step 4 (PR O, fix round 1): the optional agent argument, in
        // the CAPTURE order — resolve the id, judge, and record the sighting
        // only when the write is admitted (a sighting recorded first would
        // put the agent into the active set and admit it at a full cap: the
        // argument would be a way around the limit). WITHOUT an agent, the
        // call is what this tool always was — a manual write that records no
        // sighting and takes no agent slot: admitted below the cap, refused
        // at it (the manual-write rule), and the refusal records nothing. A
        // call with exactly the old arguments produces exactly the old result
        // while the limits are not in force (the transition window, a client
        // or hosted home).
        let attributedAgent: string | null = null;
        if (typeof agent === "string" && agent !== "") {
          attributedAgent = captureSightingId(null, agent);
        }
        const toolAdmission = resolveCaptureAdmission({
          db: db!,
          agentId: attributedAgent,
          manual: attributedAgent === null,
          readConfig: () => readConfigFile(stateDir),
        });
        if (toolAdmission.skip) {
          return {
            content: [{
              type: "text" as const,
              text: `Not stored: ${agentLimitRefusalText(toolAdmission)}`,
            }],
            isError: true,
          };
        }
        // Admitted and attributed: the sighting lands NOW (the agent counts
        // as active, its window refreshed) — never on a refusal.
        if (attributedAgent !== null) {
          recordCaptureSighting(db, null, agent);
        }
        // #384 explicit mark — validated BEFORE storing (an unknown/ambiguous
        // target fails the whole call; nothing is written).
        if (corrects !== undefined && supersedes !== undefined) {
          return { content: [{ type: "text" as const, text: "Provide at most one of 'corrects' or 'supersedes'" }], isError: true };
        }
        const rawMark = corrects !== undefined ? corrects : supersedes;
        let explicitMark: ExplicitMarkInput | undefined;
        if (rawMark !== undefined) {
          explicitMark = { kind: corrects !== undefined ? "corrects" : "supersedes", target: rawMark };
          // #671: a mark is a write on the TARGET — the tool carries no
          // identity, so the visible set is shared-only and a target the
          // caller may not see answers the EXACT unknown-target text.
          const check = checkExplicitMarkTarget(db, explicitMark, archivedSpacesNow(), requesterVisibleSpaces(undefined));
          if (!check.ok) {
            return { content: [{ type: "text" as const, text: `Ingest failed: ${check.error}` }], isError: true };
          }
        }
        const embedding = await embed(content);
        const id = storage.insertMemory(db, content, embedding, {
          sourceAgent: "claude-code/manual",
          // #567: store canonical (fold + alias hop at the entry point).
          project: canonProject(project),
          // Normalize legacy raw enum to the canonical term the DB stores.
          memoryType: memory_type ? normalizeMemoryType(memory_type) : "experience",
          // #332: the MCP ingest path derives the stamp from its fixed
          // source_agent like every write path (a roster entry
          // "claude-code/manual" — or its bare "manual" — would stamp
          // confidential; mechanical rule, no special case). #642: the same
          // derivation now runs over the resolved spaces — value-identical on
          // zero-space installs, space-aware when configured.
          privacy: deriveIntakeSpace("claude-code/manual", resolvedSpaces),
        });
        if (explicitMark) applyExplicitMark(db, id, explicitMark, archivedSpacesNow(), requesterVisibleSpaces(undefined));
        return { content: [{ type: "text" as const, text: `Memory stored (id: ${id.slice(0, 8)})${explicitMark ? ` — marked as ${explicitMark.kind === "corrects" ? "correcting" : "superseding"} ${explicitMark.target}` : ""}` }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Ingest failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_update --
  server.tool(
    "hicortex_update",
    "Update an existing memory. Use after searching to fix incorrect information. If content changes, the embedding is re-computed.",
    {
      id: z.string().describe("Memory ID (from search results, first 8 chars or full UUID)"),
      content: z.string().optional().describe("New content text"),
      project: z.string().optional().describe("New project name"),
      memory_type: z.enum(["knowledge", "experience", "decisions", "learnings", "fact", "episode", "decision", "lesson"]).optional().describe("New memory type. Accepted: Knowledge/Experience/Decisions/Learnings (legacy raw enum also accepted, normalized to the canonical term)."),
    },
    async ({ id, content, project, memory_type }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        // Resolve short ID prefix to full ID
        const fullId = resolveMemoryId(db, id);
        if (!fullId) return { content: [{ type: "text" as const, text: `Memory not found: ${id}` }], isError: true };

        // #671: a memory the caller may not see IS a memory that does not
        // exist — the space check rides the same seam the read tools use
        // (MCP calls carry no identity, so the visible set is shared-only,
        // the #642 AC-6 rule) and answers the EXACT not-found text above,
        // BEFORE the absorbed/archived refusals: no id prefix, no space
        // name, no 409 distinguishes a hidden row from a missing one. The
        // one helper (hiddenMemoryRefusal) owns the contract — the sentence
        // is the caller's own unknown-id text, never composed here.
        const target = storage.getMemory(db, fullId);
        const hidden = hiddenMemoryRefusal(target?.privacy ?? "standard", requesterVisibleSpaces(undefined), `Memory not found: ${id}`);
        if (hidden) {
          return { content: [{ type: "text" as const, text: hidden }], isError: true };
        }

        // #384: absorbed memories are invisible evidence — an update would
        // re-embed and resurrect them. Refuse; roll back the rewrite first.
        if (target?.status === "absorbed") {
          return { content: [{ type: "text" as const, text: `Memory ${fullId.slice(0, 8)} is absorbed (folded into a corrected memory) — roll back the absorbing rewrite first (hicortex history --rollback)` }], isError: true };
        }

        // #668: a row in an ARCHIVED space is frozen — refuse BEFORE any write
        // and BEFORE the `Changed: "<content>"` echo below (the refusal text
        // names the space, never the row's content).
        const archivedReason = archivedSpaceRefusal(target?.privacy, archivedSpacesNow());
        if (archivedReason) {
          return { content: [{ type: "text" as const, text: `Memory ${fullId.slice(0, 8)}: ${archivedReason}` }], isError: true };
        }

        const fields: Record<string, unknown> = {};
        if (content !== undefined) fields.content = content;
        // #567: fold — a blank-after-fold label becomes SQL NULL (a
        // whitespace label is junk), never a stored variant.
        if (project !== undefined) fields.project = canonicalizeProject(project, projectAliases);
        // Normalize legacy raw enum to canonical human terms before DB write.
        if (memory_type !== undefined) fields.memory_type = normalizeMemoryType(memory_type);

        if (Object.keys(fields).length === 0) {
          return { content: [{ type: "text" as const, text: "No fields to update" }], isError: true };
        }

        const before = storage.getMemory(db, fullId);
        storage.updateMemory(db, fullId, fields);

        // Re-embed if content changed
        if (content !== undefined) {
          const embedding = await embed(content);
          db.prepare("DELETE FROM memory_vectors WHERE id = ?").run(fullId);
          db.prepare("INSERT INTO memory_vectors (id, embedding) VALUES (?, ?)").run(
            fullId,
            Buffer.from(embedding.buffer)
          );
        }

        const changed = Object.keys(fields).map(k => `${k}: "${String(before?.[k as keyof typeof before] ?? "").slice(0, 80)}" → "${String(fields[k]).slice(0, 80)}"`).join(", ");
        return { content: [{ type: "text" as const, text: `Memory updated (id: ${fullId.slice(0, 8)}). Changed: ${changed}` }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Update failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_delete --
  server.tool(
    "hicortex_delete",
    "Permanently delete a memory and its links. Use when a memory is incorrect and should be removed entirely.",
    {
      id: z.string().describe("Memory ID (from search results, first 8 chars or full UUID)"),
    },
    async ({ id }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        const fullId = resolveMemoryId(db, id);
        if (!fullId) return { content: [{ type: "text" as const, text: `Memory not found: ${id}` }], isError: true };

        // #671: the not-found contract of hicortex_update — MCP calls carry
        // no identity, so anything outside the shared pool is a missing row,
        // answered before the archived refusal below. The tool also never
        // echoes the deleted content: the id and a confirmation only.
        const memory = storage.getMemory(db, fullId);
        const hidden = hiddenMemoryRefusal(memory?.privacy ?? "standard", requesterVisibleSpaces(undefined), `Memory not found: ${id}`);
        if (hidden) {
          return { content: [{ type: "text" as const, text: hidden }], isError: true };
        }

        // #668: a row in an ARCHIVED space is frozen — refuse BEFORE the
        // delete (the refusal names the space, never the row's content).
        const archivedReason = archivedSpaceRefusal(memory?.privacy, archivedSpacesNow());
        if (archivedReason) {
          return { content: [{ type: "text" as const, text: `Memory ${fullId.slice(0, 8)}: ${archivedReason}` }], isError: true };
        }
        storage.deleteMemory(db, fullId);
        return { content: [{ type: "text" as const, text: `Memory deleted (id: ${fullId.slice(0, 8)})` }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Delete failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_learnings (canonical) + hicortex_lessons (alias) --
  const learningsHandler = async ({ days, project }: { days?: number; project?: string }) => {
    if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
    try {
      // #567: fold the filter — lessons come back canonical, the query must ask canonically.
      const lessons = storage.getLessons(db, days ?? 7, canonProject(project));
      if (lessons.length === 0) {
        return { content: [{ type: "text" as const, text: "No Learnings found for the specified period." }] };
      }
      const text = lessons.map((l) => `- ${l.content.slice(0, 500)}`).join("\n");
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Learnings fetch failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  };
  const learningsSchema = {
    days: z.coerce.number().optional().describe("Look back N days (default 7)"),
    project: z.string().optional().describe("Filter by project name"),
  };
  server.tool(
    "hicortex_learnings",
    "Get actionable Learnings — auto-generated insights about mistakes to avoid. CALL THIS before retrying an approach that failed before, or when picking up work where past problems may have been recorded.",
    learningsSchema,
    learningsHandler
  );
  server.tool(
    "hicortex_lessons",
    "Get actionable Learnings from past sessions — call it before retrying an approach that failed before. (Alias for hicortex_learnings.)",
    learningsSchema,
    learningsHandler
  );

  // -- hicortex_identity --
  // Standing identity layer on-demand (the same data GET /identity returns and
  // the SessionStart hook injects). Lets an agent re-read its identity after
  // context compaction, or look up one named section, mid-session. Renders the
  // same `### <Title>` section markdown the hook injects (shared pipeline in
  // learnings-identity.ts → buildIdentityToolResult) so the agent sees one
  // consistent shape. The handler is a thin wrapper over that pure function;
  // tests exercise it directly (no MCP SDK plumbing re-implemented).
  server.tool(
    "hicortex_identity",
    "Fetch your standing identity — the hand-edited 'who you are + how you work' layer (personality, rules, preferences). Returns all sections or a specific one. Use this to re-read your identity after context compaction or to look up a specific rule. On multi-agent installs, pass `agent` to fetch a specific agent's scoped identity; omit for the global identity.",
    {
      name: z.string().optional().describe("Fetch a specific identity section by name (e.g. 'rules'). Omit for all sections."),
      agent: z.string().optional().describe("Fetch a specific agent's identity scope (for per-agent installs). Omit for global."),
    },
    async ({ name, agent }: { name?: string; agent?: string }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      try {
        const identityDir = pathJoin(stateDir, "identity");
        // Single pipeline shared with REST /identity + the SessionStart hook
        // (#264 CRITICAL + WARNING-1 + WARNING-2). The pure function owns
        // handleIdentityGet → serveIdentityBody → renderIdentityBlock.
        const result = buildIdentityToolResult(identityDir, identityClients, identityAgents, {
          name,
          agent,
          memoryInstructionsEnabled,
        });
        return { content: [{ type: "text" as const, text: result.text }], isError: result.isError };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Identity fetch failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  // -- hicortex_index --
  server.tool(
    "hicortex_index",
    "Get the knowledge domain index — shows what topics and projects are stored in memory, grouped by domain. Call before a broad search to see which knowledge domains exist, or when unsure what the memory covers.",
    {},
    async () => {
      const state = loadState(stateDir);
      const moduleIndex = state.moduleIndex;
      if (moduleIndex && moduleIndex.domains.length > 0) {
        const text = moduleIndex.domains.map((d) => {
          const head = `**${d.name}** (${d.memoryCount} memories, ${d.lessonCount} Learnings)`;
          // Content-based domains carry a description and no projects; legacy
          // project-grouping domains carry a project list + keywords.
          if (d.description && d.projects.length === 0) {
            return `${head}\n  ${d.description}`;
          }
          return head +
            (d.projects.length > 0 ? `\n  Projects: ${d.projects.join(", ")}` : "") +
            (d.keywords.length > 0 ? `\n  Keywords: ${d.keywords.join(", ")}` : "");
        }).join("\n\n");
        return { content: [{ type: "text" as const, text }] };
      }
      // Fallback: flat project counts
      if (!db) return { content: [{ type: "text" as const, text: "No index available" }] };
      const rows = db.prepare(
        "SELECT project, COUNT(*) as cnt FROM memories WHERE project IS NOT NULL GROUP BY project ORDER BY cnt DESC LIMIT 20"
      ).all() as Array<{ project: string; cnt: number }>;
      const text = rows.length > 0
        ? rows.map((r) => `${r.project}: ${r.cnt} memories`).join("\n")
        : "No memories yet.";
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // -- hicortex_graph --
  server.tool(
    "hicortex_graph",
    "Query the memory knowledge graph — find connected memories, hub nodes, or paths between memories. Use it to explore memories connected to one you just fetched, or to find hub memories in a domain.",
    {
      operation: z.enum(["neighbors", "hubs", "path"]).describe("Graph operation to perform"),
      id: z.string().optional().describe("Memory ID (required for neighbors and path operations)"),
      target_id: z.string().optional().describe("Target memory ID (required for path operation)"),
      limit: z.coerce.number().optional().describe("Max results (default 10)"),
      domain: z.string().optional().describe("Filter hubs by domain"),
      relationship: z.string().optional().describe("Filter neighbors by relationship type (e.g., extends, relates_to; legacy data may also have CONTRADICTS, SUPERSEDES, updates)"),
    },
    async ({ operation, id, target_id, limit: resultLimit, domain: filterDomain, relationship: filterRelationship }) => {
      if (!db) return { content: [{ type: "text" as const, text: "Hicortex not initialized" }], isError: true };
      // #332: MCP tools carry NO requester identity, so they are non-members
      // by construction — confidential rows (incl. hub/neighbor content) are
      // hard-omitted, and a confidential center/endpoint id reads as not
      // found. Accepted in the spec: circle agents read through their
      // plugin's agent-threaded REST calls, not through MCP tools.
      // #642 AC-6: shared-ONLY, generalized — a row of ANY space (confidential
      // included) and any unknown space id reads as not found here; the
      // graph ops below run opts-less (the shared-only default).
      const idVisible = (fullId: string): boolean => {
        const row = db!.prepare("SELECT privacy FROM memories WHERE id = ?").get(fullId) as { privacy: string | null } | undefined;
        return (row?.privacy ?? "standard") === "standard";
      };
      try {
        if (operation === "neighbors") {
          if (!id) return { content: [{ type: "text" as const, text: "id is required for neighbors operation" }], isError: true };
          const resolvedId = resolveMemoryId(db, id);
          if (!resolvedId || !idVisible(resolvedId)) return { content: [{ type: "text" as const, text: `Memory not found: ${id}` }], isError: true };
          const neighbors = getNeighbors(db, resolvedId, resultLimit ?? 10, filterRelationship);
          if (neighbors.length === 0) return { content: [{ type: "text" as const, text: "No connected memories found." }] };
          const text = neighbors.map((n) =>
            `[${n.direction}] ${n.relationship} (${n.strength.toFixed(2)})\n  ${n.id.slice(0, 8)} | ${n.project ?? "global"} | ${n.content}`
          ).join("\n\n");
          return { content: [{ type: "text" as const, text }] };
        }

        if (operation === "hubs") {
          let hubs = detectHubs(db);
          if (filterDomain) {
            hubs = hubs.filter((h) => h.domain === filterDomain || h.project === filterDomain);
          }
          if (hubs.length === 0) return { content: [{ type: "text" as const, text: "No hub memories found." }] };
          const text = hubs.slice(0, resultLimit ?? 10).map((h) =>
            `**${h.id.slice(0, 8)}** (${h.linkCount} links) | ${h.domain ?? h.project ?? "global"}\n  ${h.content}`
          ).join("\n\n");
          return { content: [{ type: "text" as const, text }] };
        }

        if (operation === "path") {
          if (!id || !target_id) return { content: [{ type: "text" as const, text: "id and target_id are required for path operation" }], isError: true };
          const fromId = resolveMemoryId(db, id);
          const toId = resolveMemoryId(db, target_id);
          if (!fromId || !toId || !idVisible(fromId) || !idVisible(toId)) return { content: [{ type: "text" as const, text: "One or both memory IDs not found" }], isError: true };
          const path = shortestPath(db, fromId, toId);
          if (!path) return { content: [{ type: "text" as const, text: "No path found between these memories." }] };
          const text = path.map((nodeId, i) => {
            const mem = storage.getMemory(db!, nodeId);
            return `${i + 1}. ${nodeId.slice(0, 8)} | ${mem?.project ?? "?"} | ${mem?.content.slice(0, 150) ?? "?"}`;
          }).join("\n");
          return { content: [{ type: "text" as const, text: `Path (${path.length} hops):\n${text}` }] };
        }

        return { content: [{ type: "text" as const, text: `Unknown operation: ${operation}` }], isError: true };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Graph query failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  return server;
}

// ---------------------------------------------------------------------------
// HTTP server with SSE transport
// ---------------------------------------------------------------------------

/**
 * Env override for the body limit (#328 item 2b — hosted tenant-immutable
 * pin, same ENV-WINS pattern as HICORTEX_TOKEN_CAP in token-budget.ts). The
 * hosted tenant's /data is tenant-writable, so a `distillBodyLimitMb` in the
 * tenant's own config.json could raise the limit the provider intended; an
 * env baked into the container (`-e`, provisioner-written .env) cannot be
 * mutated by the tenant process. Self-hosted installs may also use it as an
 * operator knob — precedence below puts it above config in every mode.
 */
const DISTILL_BODY_LIMIT_MB_ENV = "HICORTEX_DISTILL_BODY_LIMIT_MB";

/**
 * Resolve the request body-size limit in MB (#7, #328 item 2b). Pure —
 * exported for tests. Precedence: HICORTEX_DISTILL_BODY_LIMIT_MB env >
 * explicit config value > hosted-mode default (5) > self-hosted default (25,
 * the historical fixed value → no regression). A finite positive value wins
 * at each step; invalid/absent falls through.
 */
export function resolveBodyLimitMb(configVal: unknown, hostedMode: boolean): number {
  const envCap = Number(process.env[DISTILL_BODY_LIMIT_MB_ENV]);
  if (Number.isFinite(envCap) && envCap > 0) return envCap;
  const cfg = Number(configVal);
  if (Number.isFinite(cfg) && cfg > 0) return cfg;
  return hostedMode ? 5 : 25;
}

/**
 * Resolve the OPTIONAL /search relevance floor (`minSimilarity` query param,
 * #409 console polish). Pure — exported for tests. Absent/blank/invalid →
 * undefined = NO gate (byte-identical to every pre-existing caller: agents,
 * plugins, MCP tools never send the param). A finite number in [0, 1] → that
 * floor, clamped into range so a hostile `?minSimilarity=42` cannot widen or
 * invert the gate. Applied AFTER retrieve() with the exported recall gate
 * (passesRelevanceGate: FTS/`both` hits pass regardless — a token match is
 * real evidence; vector-only hits must clear the floor) — the same post-hoc
 * shape /recall-index uses, so the two recall surfaces gate identically.
 */
export function resolveSearchSimilarityFloor(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v)) return undefined;
  return Math.min(1, Math.max(0, v));
}

/**
 * The ONE composed search gate shared by REST /search and the MCP
 * `hicortex_search` tool (#566). Pure — exported for tests (the
 * resolveSearchSimilarityFloor precedent).
 *
 *   - `minSimilarity` (the #409 optional query floor): applied post-hoc with
 *     the exported recall gate — FTS/`both` hits pass regardless, vector-only
 *     hits must clear the floor.
 *   - `project` + `crossProjectMinSimilarity` (the #566 fence): when a
 *     NON-EMPTY project scope is present and the bar is > 0, cross-project
 *     candidates must clear the raised bar on a measured cosine. An
 *     empty-string project is NO scope (REST /search normalizes "" away with
 *     its truthiness check; the MCP tool's zod schema lets "" through — the
 *     normalization lives here so both surfaces agree). A bar of 0 = fence
 *     off → never scopes → identity. Whether the bar is ARMED (strictly
 *     above the RECALL floor — the documented OFF threshold, on every
 *     surface) is decided INSIDE the gate — one decision site, not
 *     duplicated here.
 *
 * Identity when there is nothing to gate (`minSimilarity` undefined AND no
 * scope) — the pre-#566 no-param / no-project contracts are untouched,
 * including previously-ungated same-project rows (graph-only hits survive).
 */
export function applySearchRelevanceGate(
  results: MemorySearchResult[],
  opts: { minSimilarity?: number; project?: string; crossProjectMinSimilarity?: number },
): MemorySearchResult[] {
  const scope =
    typeof opts.project === "string" &&
    opts.project !== "" &&
    typeof opts.crossProjectMinSimilarity === "number" &&
    opts.crossProjectMinSimilarity > 0
      ? { project: opts.project, crossProjectMinSimilarity: opts.crossProjectMinSimilarity }
      : undefined;
  if (opts.minSimilarity === undefined && scope === undefined) return results;
  return results.filter((r) => passesRelevanceGate(r, opts.minSimilarity, scope));
}

/**
 * Express error middleware (#7): translate express.json's default HTML 413
 * (entity.too.large) into a consistent JSON response. Catches body-parser
 * errors only — which express.json emits BEFORE any route runs — so by
 * registration order (this sits ahead of the routes) it never intercepts an
 * error thrown inside a route handler; those reach Express's default handler.
 * The `status === 413 || type === "entity.too.large"` check is defense-in-depth
 * on top of that ordering. Exported so tests exercise the real handler.
 */
export function makeBodyLimitErrorHandler(limitMb: number): express.ErrorRequestHandler {
  return (err, _req, res, next) => {
    const status = (err as { status?: number }).status;
    const type = (err as { type?: string }).type;
    if (status === 413 || type === "entity.too.large") {
      res.status(413).json({ error: "request body too large", limit_mb: limitMb });
      return;
    }
    next(err);
  };
}

/**
 * #328 item 4 (package-server half, CR-corrected ORDERING): a Content-Length
 * pre-check that MUST be registered BEFORE express.json. Registered after the
 * parser (the first #328 pass had it inside createAuthMiddleware, which sits
 * after the parser) it is inert as a bounding measure — body-parser buffers
 * the body up to its own limit BEFORE auth runs and refuses oversize itself,
 * so the check only ever saw bodies the parser had already accepted and
 * buffered. Registered FIRST it refuses a DECLARED-oversize body before a
 * single byte is read and before any route/auth work, on every path. The
 * twin check inside createAuthMiddleware (viz.ts) is kept as a belt — but the
 * GATE here is the one that actually bounds pre-auth buffering.
 *
 * RESIDUAL RISK (deliberate, documented): chunked transfer-encoding sends no
 * Content-Length, so this gate cannot see it — those requests still buffer up
 * to the parser limit inside express.json (bounded per request, no
 * concurrency cap here). Full pre-auth bounding lives in the hosted router's
 * webhook path; the tenant data plane trusts its bearer
 * (self-hosted threat model) or sits behind the provider's edge (hosted).
 */
export function makeContentLengthGate(limitBytes: number): express.RequestHandler {
  return (req, res, next) => {
    const declared = req.headers["content-length"];
    const declaredNum = typeof declared === "string" ? Number(declared) : NaN;
    if (Number.isFinite(declaredNum) && declaredNum > limitBytes) {
      res.status(413).json({ error: "request body too large" });
      return;
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// #662 — the Spaces admin write routes: create, edit, delete, rename-id
// ---------------------------------------------------------------------------

/**
 * The I/O seams the #662 write routes run through. The daemon passes its
 * real implementations (fresh config read, persistConfigUpdates, createBackup,
 * the module-var live re-resolve); tests import the SAME factory and inject
 * at the same points — so what the tests exercise is exactly what production
 * mounts, never a mirror that can drift.
 */
export interface SpacesAdminRouteDeps {
  /** HICORTEX_HOME — config.json lives here; the destructive verbs write
   *  their backups under <stateDir>/backups. */
  stateDir: string;
  /** The live DB handle (null before boot → the routes answer 503). */
  db: () => Database.Database | null;
  /** A FRESH config read per request — every plan sees the file as it is
   *  now, never a boot snapshot (the assign/unassign precedent). */
  readConfig: () => Record<string, unknown> | null;
  /** persistConfigUpdates: replaces ONLY the `spaces` key, returns the
   *  merged config. THROWS on a malformed/unwritable file — the caller's
   *  policy (see each route's failure branch). */
  persist: (patch: { spaces: Record<string, unknown> }) => Record<string, unknown>;
  /** The edition limit source (resolveSpacesLimit by default — the one
   *  seam the licensing release will fill). */
  limits?: (used: number) => { used: number; cap: number | null };
  /**
   * The destructive verbs' backup (createBackup by default). A parameter so
   * the failure branch is testable without breaking a disk — the real route
   * and the test share the same shape.
   */
  backup?: (opts: CreateBackupOptions) => Promise<CreateBackupResult>;
  /** Private dir for the backup's transient DB snapshot (tests — vitest runs
   *  files in parallel; a shared-tmpdir snapshot reads as a sibling's leak).
   *  Default: the OS tmpdir. */
  snapshotDir?: string;
  /**
   * LIVE apply: the daemon computes the whole next state first
   * (computeSpacesLiveState — re-resolve, rebuild the per-space LLM maps,
   * carry surviving spaces' client objects) and THEN reassigns all four
   * module vars, so a throw never leaves the spaces ahead of the clients.
   * Runs AFTER a successful persist, so the read gate, the intake stamp and
   * the sync /distill routing flip on the next request.
   */
  applyLive: (merged: Record<string, unknown>) => void;
}

/**
 * The space verbs' backup family (#662, extended by #668):
 * `pre-space-<verb>-<iso>.tar.gz` under <stateDir>/backups — ONE prefix for
 * delete, rename, archive and unarchive so all prune against the same
 * `backupRetention` count, independently of the nightly `hicortex-*.tar.gz`
 * artifacts and the pre-dedup `.db` snapshots.
 */
const SPACE_OPS_BACKUP_PATTERN = /^pre-space-(delete|rename|archive|unarchive)-.*\.tar\.gz$/;

/**
 * What the destructive space verbs' backup does NOT hold — disclosed on every
 * 200 (#662 review): createBackup packages the DB, the identity tree and the
 * state files and EXCLUDES config.json by design (secrets). So a restore
 * gives back the memories, never the space's settings; on delete, `removed`
 * is the entry's non-secret shape — the thing that re-creates it by hand.
 */
const SPACE_OPS_BACKUP_SCOPE_BASE =
  "The backup holds the memories, the identity tree and the state files — not the space's settings " +
  "(members, paths, name, privacy line, per-space model), which live in config.json and are excluded by design.";
const SPACE_OPS_BACKUP_SCOPE_DELETE =
  SPACE_OPS_BACKUP_SCOPE_BASE + " `removed` in this response is the entry's non-secret shape — it is what re-creates the entry by hand after a restore.";
/**
 * #668: an archive/unarchive removes nothing, so the backup is a pre-change
 * snapshot only — the settings are not at risk (they stay in config.json,
 * flag and all), which the note says so nobody "restores" over a working one.
 */
const SPACE_OPS_BACKUP_SCOPE_ARCHIVE =
  SPACE_OPS_BACKUP_SCOPE_BASE + " An archive removes nothing — the space's entry (with its archived flag) stays in config.json, so the backup is a pre-change snapshot only.";

/** Take a pre-<verb> backup of the live DB + identity tree + state into
 *  <stateDir>/backups, then prune that family to `backupRetention` (read
 *  from the FRESH config like takePreDedupBackup). Returns the artifact
 *  path; THROWS on failure (the caller answers 500 with nothing else done). */
async function takeSpaceOpsBackup(
  deps: SpacesAdminRouteDeps,
  verb: "delete" | "rename" | "archive" | "unarchive",
  handle: Database.Database,
  fresh: Record<string, unknown> | null,
): Promise<string> {
  const backupDir = pathJoin(deps.stateDir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const outFile = pathJoin(backupDir, `pre-space-${verb}-${iso}.tar.gz`);
  const result = await (deps.backup ?? createBackup)({
    db: handle,
    home: deps.stateDir,
    outFile,
    snapshotDir: deps.snapshotDir,
  });
  const retention = readNonNegativeConfig(fresh ?? {}, "backupRetention", DEFAULT_BACKUP_RETENTION);
  pruneBackupArtifacts(backupDir, retention, SPACE_OPS_BACKUP_PATTERN);
  return result.path ?? outFile;
}

/** The request body's error text when it is not the JSON object the route
 *  expects — or when express.json already refused it (its own 400 precedes). */
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A trimmed string field of a JSON body, or undefined — the id the create/
 *  rename adapters count the store under BEFORE the planner validates the
 *  body (a missing/blank/wrong-typed field counts zeros; the planner's own
 *  400 then answers first). */
function trimmedBodyField(body: unknown, field: string): string | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const v = (body as Record<string, unknown>)[field];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** The complete live state one admin write produces — all four module vars
 *  or none (see computeSpacesLiveState). */
export interface SpacesLiveState {
  spaces: SpaceDef[];
  byId: Map<string, SpaceDef>;
  clients: Map<string, LlmClient | null>;
  configs: Map<string, LlmConfig | null>;
}

/**
 * Phase 1 of the live apply — compute EVERYTHING first; the caller assigns
 * the four module vars only after this returns (phase 2). A throw in here
 * can then never leave resolvedSpaces/spaceById ahead of spaceClients/
 * spaceConfigs behind a "keeps running with the previous spaces" message:
 * either the whole state is produced or nothing is touched. Pure — object
 * construction only, no I/O. `inherited` is the daemon's confidential pair
 * (omitted → buildSpaceLlms resolves the endpoint itself).
 */
export function computeSpacesLiveState(
  merged: Record<string, unknown>,
  prevClients: ReadonlyMap<string, LlmClient | null>,
  prevConfigs: ReadonlyMap<string, LlmConfig | null>,
  inherited?: { llm: LlmClient; config: LlmConfig } | null,
): SpacesLiveState {
  const reResolved = resolveSpaces(merged);
  const rebuilt = buildSpaceLlms(merged, reResolved.spaces, inherited);
  const bundle = carrySpaceLlmClients(prevClients, prevConfigs, rebuilt);
  return { spaces: reResolved.spaces, byId: reResolved.byId, clients: bundle.clients, configs: bundle.configs };
}

/**
 * #669: the excluded-list routes' handlers behind their two seams (a fresh
 * config read, the persisting write) — exported so the daemon mounts the SAME
 * code a test mounts (the createSpacesAdminRoutes precedent: no mirrored
 * glue). Reads are per request and writes persist ONLY the `excluded` key, so
 * a change is in force on the very next /distill, /ingest or client fetch — no
 * live re-resolve step exists to fail. Entry values never reach the log (a
 * client's folder name is the very thing being kept private).
 */
export function createExcludedRoutes(deps: {
  /** The list as readers get it (the three-state read: empty / list / unreadable). */
  readExclusions: () => ExclusionsRead;
  /** The fresh config for the writers' planners (null = no file). */
  readConfig: () => Record<string, unknown> | null;
  persist: (patch: Record<string, unknown>) => Record<string, unknown>;
}): { get: express.RequestHandler; add: express.RequestHandler; remove: express.RequestHandler } {
  const write = (verb: "add" | "remove"): express.RequestHandler => (req, res) => {
    try {
      // The writers read the list the way the readers do: an unreadable config
      // is a 503 and a malformed `excluded` a 409 — nothing written, never a
      // generic 500 from a failed persist.
      const state = deps.readExclusions();
      if (!state.ok) {
        const r = state.reason === "unreadable_config" ? handleExcludedGet(state) : handleExcludedWriteRefusal();
        res.status(r.status).json(r.body);
        return;
      }
      const fresh = deps.readConfig() ?? {};
      const r = verb === "add" ? handleExcludedAdd(req.body ?? null, fresh) : handleExcludedRemove(req.body ?? null, fresh);
      if (r.patch) {
        deps.persist(r.patch);
        console.log(`[hicortex] excluded: ${verb} — applied live (persisted to config.json)`);
      }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, `excluded/${verb}`, err);
    }
  };
  return {
    get: (_req, res) => {
      try {
        const r = handleExcludedGet(deps.readExclusions());
        res.status(r.status).json(r.body);
      } catch (err) {
        logAndSendInternalError(res, "excluded", err);
      }
    },
    add: write("add"),
    remove: write("remove"),
  };
}

/**
 * Build the #662 write handlers. Validation + response shaping live in the
 * pure planners (spaces-api.ts); everything here is the ordered I/O around
 * them: fresh read → plan → persist ONLY the `spaces` key → live apply → one
 * log line. A persist failure answers 500 NAMING the cause and states that
 * nothing was applied live — the daemon keeps running on the previous
 * spaces (the config file is the operator's to fix; never a silent "ok").
 * Bearer-only by the auth middleware the daemon mounts ahead of these.
 */
export function createSpacesAdminRoutes(deps: SpacesAdminRouteDeps): {
  create: express.RequestHandler;
  patch: express.RequestHandler;
  remove: express.RequestHandler;
  rename: express.RequestHandler;
  /** #668: POST /spaces/:id/archive */
  archive: express.RequestHandler;
  /** #668: POST /spaces/:id/unarchive */
  unarchive: express.RequestHandler;
} {
  /**
   * Live-apply a config that IS already on disk. The two outcomes are kept
   * apart on purpose (honest failure beats a merged "could not write"): a
   * persist that throws means nothing changed; an applyLive that throws
   * after a successful persist means the file is ahead of the running
   * server, which must be said out loud — the operator restarts to apply.
   * Returns false when the named 500 went out (the caller skips its log).
   */
  const applyLive = (res: express.Response, merged: Record<string, unknown>, what: string): boolean => {
    try {
      deps.applyLive(merged);
    } catch (err) {
      console.error(`[hicortex] spaces: ${what} — persisted, but the live re-resolve failed: ${errText(err)}`);
      res.status(500).json({
        error:
          `${what}: the change was written to config.json but could NOT be applied live — ` +
          `the server keeps running with the previous spaces until it restarts. Cause: ${errText(err)}`,
      });
      return false;
    }
    return true;
  };

  /** Persist + live-apply a successful plan and answer it (create / edit —
   *  nothing precedes the persist, so a throw here means nothing changed). */
  const commit = (res: express.Response, plan: SpacesPlan, what: string): boolean => {
    let merged: Record<string, unknown>;
    try {
      merged = deps.persist(plan.patch!);
    } catch (err) {
      console.error(`[hicortex] spaces: ${what} — config write failed: ${errText(err)}`);
      res.status(500).json({
        error:
          `${what}: the change could not be written to config.json and was NOT applied live — ` +
          `the server keeps running with the previous spaces. Cause: ${errText(err)}`,
      });
      return false;
    }
    if (!applyLive(res, merged, what)) return false;
    res.status(plan.status).json(plan.body);
    return true;
  };

  const create: express.RequestHandler = (req, res) => {
    const handle = deps.db();
    if (!handle) { res.status(503).json({ error: "Server not initialized" }); return; }
    try {
      const fresh = deps.readConfig();
      // #668: the edition count is the ACTIVE spaces — an archived space does
      // not count against the cap ("archived means not in use"), so a create
      // is allowed while archived slots sit idle.
      const used = activeSpaces(resolveSpaces(fresh).spaces).length;
      // What the store already holds under the candidate id — a retired id's
      // rows are re-claimed by the create and REPORTED, never absorbed
      // silently (a malformed/blank id counts zeros; the planner's 400 then
      // answers first).
      const stored = countSpaceRows(handle, trimmedBodyField(req.body, "id") ?? "");
      const plan = planSpaceCreate(req.body ?? null, fresh, (deps.limits ?? resolveSpacesLimit)(used), stored);
      if (plan.status !== 201 || !plan.patch) {
        res.status(plan.status).json(plan.body);
        return;
      }
      const space = plan.body.space as SpaceEntryEcho;
      const reclaimed = plan.body.reclaimed as SpaceStoredCounts;
      if (!commit(res, plan, `create '${space.id}'`)) return;
      const reclaims = reclaimed.memories + reclaimed.queued > 0;
      console.log(
        `[hicortex] spaces: created '${space.id}' (name "${space.name}", ${space.members.length} member(s), ` +
          `${space.paths.length} path(s))` +
          (reclaims
            ? ` — RE-CLAIMS ${reclaimed.memories} stored memories (${reclaimed.lessons} lessons) and ${reclaimed.queued} queued segments ` +
              `that were invisible; visible to its members from now on`
            : "") +
          ` — applied live (persisted to config.json)`
      );
    } catch (err) {
      logAndSendInternalError(res, "spaces/create", err);
    }
  };

  const patch: express.RequestHandler = (req, res) => {
    if (!deps.db()) { res.status(503).json({ error: "Server not initialized" }); return; }
    try {
      const id = String(req.params.id ?? "");
      const fresh = deps.readConfig();
      const plan = planSpacePatch(req.body ?? null, id, fresh);
      if (plan.status !== 200 || !plan.patch) {
        res.status(plan.status).json(plan.body);
        return;
      }
      const space = plan.body.space as SpaceEntryEcho;
      if (!commit(res, plan, `edit '${space.id}'`)) return;
      console.log(
        `[hicortex] spaces: edited '${space.id}' (${(plan.changed ?? []).join(", ")}) — applied live (persisted to config.json)`
      );
    } catch (err) {
      logAndSendInternalError(res, "spaces/patch", err);
    }
  };

  /**
   * DELETE /spaces/:id — ONE unit of work, ordered so a failure at any step
   * leaves the space entry present and the response says exactly what
   * happened: (1) backup FIRST — nothing else is attempted if it fails;
   * (2) the memory policy in ONE transaction (move = two single-column
   * re-stamps; delete = every row + its sidecars) — a throw rolls back and
   * the entry stays; (3) ONLY THEN the config entry — after the DB commit,
   * a failure here answers the "retry the delete" text with the backup path;
   * (4) live apply; (5) the 200 with the counts, the backup path and the
   * entry's non-secret echo.
   */
  const remove: express.RequestHandler = async (req, res) => {
    const handle = deps.db();
    if (!handle) { res.status(503).json({ error: "Server not initialized" }); return; }
    const id = String(req.params.id ?? "");
    try {
      const fresh = deps.readConfig();
      const plan = planSpaceDelete(req.body ?? null, id, fresh, countSpaceRows(handle, id), {
        legacyKeysActive:
          resolveConfidentialAgents(fresh).roster.length > 0 ||
          resolveConfidentialPaths(fresh).patterns.length > 0,
        markerKeyActive: resolveConfidentialMarkerKey(fresh) !== null,
      });
      if (plan.status !== 200 || !plan.patch || !plan.memories || !plan.removed) {
        res.status(plan.status).json(plan.body);
        return;
      }
      const memories = plan.memories;
      const past = memories === "move" ? "moved" : "deleted";

      let backupPath: string;
      try {
        backupPath = await takeSpaceOpsBackup(deps, "delete", handle, fresh);
      } catch (err) {
        console.error(`[hicortex] spaces: delete '${id}' — backup failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `Delete space '${id}': the pre-delete backup failed — nothing was changed (the space, its memories ` +
            `and its config entry are untouched). Cause: ${errText(err)}`,
        });
        return;
      }

      let executed: { moved?: SpaceRowCounts; deleted?: SpaceDeleteCounts };
      try {
        if (memories === "move") {
          // The move's response carries the counts only — the moved row ids
          // stay server-side (they are the rename undo's input, not wire data).
          const { memoryIds: _m, queueIds: _q, ...moved } = restampSpace(handle, id, "standard");
          executed = { moved };
        } else {
          executed = { deleted: deleteSpaceRows(handle, id) };
        }
      } catch (err) {
        console.error(`[hicortex] spaces: delete '${id}' — DB step failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `Delete space '${id}': the memories could not be ${past} — the transaction rolled back, nothing changed ` +
            `and the space still exists. Cause: ${errText(err)}`,
          backupPath,
        });
        return;
      }

      // 3. THEN the config entry — derived from a FRESH read, never from the
      //    plan's: the backup + DB step above take time, and persisting the
      //    plan's (older) map would silently overwrite any admin write that
      //    landed in that window (persistConfigUpdates replaces the whole
      //    `spaces` key). A concurrent delete that already removed the entry
      //    makes this call idempotent — nothing written, live state applied.
      //    A NULL read is neither: the file is unparseable/unreadable right
      //    now, its state is unknown — nothing persisted, the running server
      //    left exactly as it was, and the 500 says so (treating null as
      //    "entry gone" would applyLive({}) and drop the daemon to zero
      //    spaces while config.json still holds them).
      const latest = deps.readConfig();
      if (latest === null) {
        const counts = executed.moved ?? executed.deleted!;
        console.error(
          `[hicortex] spaces: delete '${id}' — config.json could not be re-read after the DB commit ` +
            `(${past}: ${counts.memories} memories, ${counts.queued} queued); nothing persisted, running server unchanged — backup ${backupPath}`
        );
        res.status(500).json({
          error:
            `Delete space '${id}': the memories were ${past} (${counts.memories} memories, ${counts.lessons} lessons, ${counts.queued} queued) ` +
            `but config.json could not be read afterwards, so its state is unknown — the RUNNING server was NOT changed and still holds ` +
            `the previous spaces; the config entry may or may not still exist. Check config.json (hicortex status), fix it if needed, ` +
            `then retry the delete. Backup: ${backupPath}`,
          backupPath,
        });
        return;
      }
      let merged: Record<string, unknown>;
      if (hasSpaceEntry(latest, id)) {
        try {
          merged = deps.persist(spaceRemovalPatch(latest, id));
        } catch (err) {
          console.error(`[hicortex] spaces: delete '${id}' — config write failed after the DB commit: ${errText(err)}`);
          res.status(500).json({
            error:
              `The memories were ${past} but the config entry for '${id}' could not be removed — the space still ` +
              `exists; retry the delete. Cause: ${errText(err)}`,
            backupPath,
          });
          return;
        }
      } else {
        merged = latest;
      }
      if (!applyLive(res, merged, `delete '${id}'`)) return;

      const counts = executed.moved ?? executed.deleted!;
      res.status(200).json({ ok: true, id, memories, ...executed, backupPath, backupScope: SPACE_OPS_BACKUP_SCOPE_DELETE, removed: plan.removed });
      console.log(
        `[hicortex] spaces: deleted '${id}' (memories ${memories === "move" ? "moved to the shared pool" : "deleted"}: ` +
          `${counts.memories} memories, ${counts.lessons} lessons, ${counts.queued} queued) — backup ${backupPath} — ` +
          `applied live (persisted to config.json)`
      );
    } catch (err) {
      logAndSendInternalError(res, "spaces/delete", err);
    }
  };

  /**
   * POST /spaces/:id/rename — the delete's ordering with the re-stamp as
   * the DB step: backup → ONE transaction re-stamping both tables → THEN
   * the config key renamed in place → live apply. DB-first keeps a config
   * failure recoverable without data loss: after one the OLD id still exists
   * (the entry and its settings are intact) and the rows sit under the new
   * id, invisible until an entry claims it.
   *
   * A target id with STORED-BUT-UNCLAIMED rows (a retired id — the boot
   * warning's "unknown space ids") is REFUSED before anything runs (409,
   * planSpaceRename): the re-stamp would silently make the source's members
   * the readers of rows from a space they were never in. `POST /spaces {id}`
   * is the explicit re-claim path and reports the count in its response —
   * and it is also the way out of a config-write failure above, since a
   * re-run of the rename meets that same refusal (its target now holds
   * rows, indistinguishable from a retired id's): create `to` (re-claims,
   * with the count), then delete the now-empty source.
   */
  const rename: express.RequestHandler = async (req, res) => {
    const handle = deps.db();
    if (!handle) { res.status(503).json({ error: "Server not initialized" }); return; }
    const id = String(req.params.id ?? "");
    try {
      const fresh = deps.readConfig();
      // What the store holds under the TARGET (a malformed/blank `to` counts
      // zeros — the planner's own 400 then answers first).
      const target = countSpaceRows(handle, trimmedBodyField(req.body, "to") ?? "");
      const plan = planSpaceRename(req.body ?? null, id, fresh, target);
      if (plan.status !== 200 || !plan.patch || !plan.to) {
        res.status(plan.status).json(plan.body);
        return;
      }
      const to = plan.to;

      let backupPath: string;
      try {
        backupPath = await takeSpaceOpsBackup(deps, "rename", handle, fresh);
      } catch (err) {
        console.error(`[hicortex] spaces: rename '${id}' → '${to}' — backup failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `Rename space '${id}' → '${to}': the pre-rename backup failed — nothing was changed (the space keeps its id, ` +
            `its memories and its config entry). Cause: ${errText(err)}`,
        });
        return;
      }

      // 2a. Re-check the target RIGHT AFTER the backup, BEFORE the re-stamp.
      //     A target CREATED during the backup would otherwise be re-stamped
      //     onto and undone a moment later — a transient exposure of the rows
      //     under the new entry's roster for the length of the undo. The same
      //     discrimination the persist-time dispatch makes applies here: `to`
      //     present with `from` GONE means a concurrent call already finished
      //     this very rename (idempotent 200, nothing left to do); BOTH
      //     present is the create case (409). A null read refuses (nothing has
      //     changed yet). RESIDUAL WINDOW: a create landing between this read
      //     and the persist-time read is still caught there — by the undo path
      //     (unrestampSpace, 409).
      const afterBackup = deps.readConfig();
      if (afterBackup === null) {
        console.error(
          `[hicortex] spaces: rename '${id}' → '${to}' — config.json could not be re-read after the backup; ` +
            `nothing re-stamped, running server unchanged — backup ${backupPath}`
        );
        res.status(500).json({
          error:
            `Rename space '${id}' → '${to}': config.json could not be re-read after the backup — nothing was re-stamped ` +
            `and nothing changed; the RUNNING server was NOT changed and still holds the previous spaces. ` +
            `Check config.json (hicortex status), fix it if needed, then retry. Backup: ${backupPath}`,
          backupPath,
        });
        return;
      }
      const toAfterBackup = hasSpaceEntry(afterBackup, to);
      if (toAfterBackup && !hasSpaceEntry(afterBackup, id)) {
        // Already renamed by a concurrent call — the rows are under `to`.
        if (!applyLive(res, afterBackup, `rename '${id}' → '${to}'`)) return;
        console.log(
          `[hicortex] spaces: rename '${id}' → '${to}' — already renamed by a concurrent call; nothing re-stamped, nothing persisted — backup ${backupPath}`
        );
        res.status(200).json({ ok: true, from: id, to, restamped: { memories: 0, queued: 0 }, backupPath, backupScope: SPACE_OPS_BACKUP_SCOPE_BASE });
        return;
      }
      if (toAfterBackup) {
        if (!applyLive(res, afterBackup, `rename '${id}' → '${to}'`)) return;
        console.log(
          `[hicortex] spaces: rename '${id}' → '${to}' refused before the re-stamp — '${to}' was created during the ` +
            `backup; nothing re-stamped, nothing persisted — backup ${backupPath}`
        );
        res.status(409).json({
          error:
            `Space '${to}' was created while the rename was in progress — the rename was undone: 0 memory rows are back ` +
            `under '${id}', nothing in config.json changed; retry with a free id`,
          backupPath,
          undone: { memories: 0, queued: 0 },
        });
        return;
      }

      let restamped: SpaceRestampResult;
      try {
        restamped = restampSpace(handle, id, to);
      } catch (err) {
        console.error(`[hicortex] spaces: rename '${id}' → '${to}' — DB step failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `Rename space '${id}' → '${to}': the re-stamp could not be applied — the transaction rolled back, nothing changed ` +
            `and the space still has its id. Cause: ${errText(err)}`,
          backupPath,
        });
        return;
      }

      // 3. THEN the config key — from a FRESH read (the delete's rule: the
      //    plan's map is older than the backup + re-stamp). Four states:
      //    BOTH present → the target was CREATED in the window: nothing is
      //    persisted and the re-stamp is UNDONE by its exact ids (a rename
      //    onto someone else's fresh entry would drop the source's members/
      //    paths/llm and put the rows under a roster nobody chose); `from`
      //    present → the rename is written; `from` gone and `to` present → a
      //    concurrent call already renamed it, nothing written (idempotent);
      //    both gone → the source vanished mid-rename: the rows already carry
      //    `to` and no entry claims it — said plainly, with the backup path,
      //    and no recovery invented. A NULL read is none of these: the file
      //    is unparseable/unreadable right now — nothing persisted, the
      //    running server left as it was (never dropped to zero spaces), the
      //    500 says so.
      const latest = deps.readConfig();
      if (latest === null) {
        console.error(
          `[hicortex] spaces: rename '${id}' → '${to}' — config.json could not be re-read after the re-stamp ` +
            `(${restamped.memories} memory rows, ${restamped.queued} queued rows under '${to}'); nothing persisted, running server unchanged — backup ${backupPath}`
        );
        res.status(500).json({
          error:
            `Rename space '${id}' → '${to}': ${restamped.memories} memory rows and ${restamped.queued} queued rows were re-stamped to '${to}' ` +
            `but config.json could not be read afterwards, so its state is unknown — the RUNNING server was NOT changed and still holds the ` +
            `previous spaces; the rows are invisible until an entry claims '${to}'. Check config.json (hicortex status), fix it if needed, then ` +
            `finish by creating '${to}' explicitly (POST /spaces re-claims the rows and reports the count; copy '${id}''s members, paths and ` +
            `privacy line, and any per-space model settings from config.json — the re-created entry is appended, so check its position if intake ` +
            `precedence matters) and deleting '${id}', or by renaming the config key by hand. Backup: ${backupPath}`,
          backupPath,
        });
        return;
      }
      const fromPresent = hasSpaceEntry(latest, id);
      const toPresent = hasSpaceEntry(latest, to);
      let merged: Record<string, unknown>;
      if (fromPresent && toPresent) {
        let undone: { memories: number; queued: number };
        try {
          undone = unrestampSpace(handle, id, to, restamped);
        } catch (err) {
          console.error(`[hicortex] spaces: rename '${id}' → '${to}' — UNDO failed: ${errText(err)}`);
          res.status(500).json({
            error:
              `Space '${to}' was created while the rename was in progress and the rename could not be undone — ` +
              `${restamped.memories} memory rows and ${restamped.queued} queued rows still carry '${to}' under a space nobody ` +
              `chose; the config entries are untouched. Backup: ${backupPath}. Cause: ${errText(err)}`,
            backupPath,
          });
          return;
        }
        if (!applyLive(res, latest, `rename '${id}' → '${to}'`)) return;
        console.log(
          `[hicortex] spaces: rename '${id}' → '${to}' UNDONE — '${to}' was created while the rename was in progress; ` +
            `${undone.memories} of ${restamped.memories} memory row(s) and ${undone.queued} of ${restamped.queued} queued row(s) ` +
            `put back under '${id}' (by id: ${restamped.memoryIds.length} memory / ${restamped.queueIds.length} queue) — ` +
            `nothing persisted — backup ${backupPath}`
        );
        res.status(409).json({
          error:
            `Space '${to}' was created while the rename was in progress — the rename was undone: ` +
            `${undone.memories} memory rows are back under '${id}', nothing in config.json changed; retry with a free id`,
          backupPath,
          undone: { memories: undone.memories, queued: undone.queued },
        });
        return;
      }
      if (fromPresent) {
        try {
          merged = deps.persist(spaceRenamePatch(latest, id, to));
        } catch (err) {
          console.error(`[hicortex] spaces: rename '${id}' → '${to}' — config write failed after the DB commit: ${errText(err)}`);
          // The rows are under `to` with no entry claiming them (invisible
          // until one does). A re-run of this rename is REFUSED — its target
          // now holds rows, indistinguishable from a retired id's — so the
          // honest way out is the explicit re-claim: create `to` (it reports
          // the count), then delete the now-empty source.
          res.status(500).json({
            error:
              `${restamped.memories} memory rows were re-stamped to '${to}' but the config entry could not be renamed — ` +
              `space '${id}' still exists and the rows are invisible until an entry claims '${to}'. ` +
              `A re-run of this rename is refused (its target now holds rows); finish by creating '${to}' explicitly ` +
              `(POST /spaces — it re-claims the rows and reports the count; copy '${id}''s members, paths and privacy line, and any per-space model ` +
              `settings from config.json — the re-created entry is appended, so check its position if intake precedence matters) and deleting '${id}', ` +
              `or by renaming the config key by hand and restarting. Cause: ${errText(err)}`,
            backupPath,
          });
          return;
        }
      } else if (toPresent) {
        merged = latest;
      } else {
        console.error(
          `[hicortex] spaces: rename '${id}' → '${to}' — the source entry vanished mid-rename ` +
            `(${restamped.memories} memory rows re-stamped; no entry claims '${to}') — backup ${backupPath}`
        );
        if (!applyLive(res, latest, `rename '${id}' → '${to}'`)) return;
        res.status(409).json({
          error:
            `Space '${id}' no longer exists — it was removed while the rename was in progress; ` +
            `${restamped.memories} memory rows were re-stamped to '${to}' and no space entry claims that id.`,
          backupPath,
        });
        return;
      }
      if (!applyLive(res, merged, `rename '${id}' → '${to}'`)) return;

      res.status(200).json({ ok: true, from: id, to, restamped: { memories: restamped.memories, queued: restamped.queued }, backupPath, backupScope: SPACE_OPS_BACKUP_SCOPE_BASE });
      console.log(
        `[hicortex] spaces: renamed '${id}' → '${to}' (re-stamped ${restamped.memories} memories, ${restamped.lessons} lessons, ` +
          `${restamped.queued} queued) — backup ${backupPath} — applied live (persisted to config.json)`
      );
    } catch (err) {
      logAndSendInternalError(res, "spaces/rename", err);
    }
  };

  /**
   * POST /spaces/:id/archive | unarchive (#668) — ONE unit of work, the
   * delete's ordering with the config write as its only durable step (the DB
   * is never touched: an archive moves, deletes and re-stamps nothing — the
   * flag alone makes the space inert everywhere, and unarchive removes it):
   * (1) validation — the pure planner against a FRESH read; an
   *       already-in-state request answers 200 idempotent HERE, with no
   *       backup and no write;
   * (2) backup FIRST — nothing else is attempted if it fails (500, the
   *       space untouched);
   * (3) ONLY THEN the config entry, derived from a SECOND fresh read (the
   *       backup takes time, and persisting the plan's older map would
   *       silently overwrite any admin write that landed in the window —
   *       persistConfigUpdates replaces the whole `spaces` key). Re-validated
   *       against THAT read: the entry gone → 404, nothing written; a
   *       concurrent call of the same verb already won → 200 idempotent,
   *       nothing written; — unarchive only — the cap filled meanwhile → 403,
   *       nothing written. A NULL read is none of these: the file is
   *       unparseable right now, its state unknown — nothing persisted, the
   *       running server left as it was, the 500 says so;
   * (4) live apply (computeSpacesLiveState: the archived space's client goes
   *       null / comes back, the read gate and intake flip on the next read);
   * (5) the 200 with the counts, the moving members, the backup path + scope.
   * One factory for both verbs — they differ only in planner, word and log
   * text, so the ordering cannot drift between them.
   */
  const toggleArchive = (verb: "archive" | "unarchive"): express.RequestHandler => async (req, res) => {
    const handle = deps.db();
    if (!handle) { res.status(503).json({ error: "Server not initialized" }); return; }
    const id = String(req.params.id ?? "");
    const cap = deps.limits ?? resolveSpacesLimit;
    const past = verb === "archive" ? "archived" : "unarchived";
    const Title = verb === "archive" ? "Archive" : "Unarchive";
    const plan = (cfg: Record<string, unknown> | null): SpaceArchivePlan =>
      verb === "archive"
        ? planSpaceArchive(req.body ?? null, id, cfg, countSpaceRows(handle, id))
        : planSpaceUnarchive(
            req.body ?? null,
            id,
            cfg,
            countSpaceRows(handle, id),
            cap(activeSpaces(resolveSpaces(cfg).spaces).length),
          );
    try {
      const fresh = deps.readConfig();
      const first = plan(fresh);
      if (first.status !== 200 || !first.patch) {
        res.status(first.status).json(first.body);
        return;
      }

      let backupPath: string;
      try {
        backupPath = await takeSpaceOpsBackup(deps, verb, handle, fresh);
      } catch (err) {
        console.error(`[hicortex] spaces: ${verb} '${id}' — backup failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `${Title} space '${id}': the pre-${verb} backup failed — nothing was changed (the space's entry, its ` +
            `memories and its state are untouched). Cause: ${errText(err)}`,
        });
        return;
      }

      const latest = deps.readConfig();
      if (latest === null) {
        console.error(
          `[hicortex] spaces: ${verb} '${id}' — config.json could not be re-read after the backup; ` +
            `nothing persisted, running server unchanged — backup ${backupPath}`
        );
        res.status(500).json({
          error:
            `${Title} space '${id}': config.json could not be re-read after the backup — nothing was changed ` +
            `and the RUNNING server was NOT changed. Check config.json (hicortex status), fix it if needed, ` +
            `then retry. Backup: ${backupPath}`,
          backupPath,
        });
        return;
      }
      const now = plan(latest);
      if (!now.patch) {
        // 200 idempotent (the state changed under us — a concurrent call won)
        // or a refusal that only the second read could see (404 / the cap).
        if (now.status === 200) {
          if (!applyLive(res, latest, `${verb} '${id}'`)) return;
          console.log(
            `[hicortex] spaces: ${verb} '${id}' — the space was already ${verb === "archive" ? "archived" : "active"} ` +
              `by persist time (a concurrent call won); nothing persisted — backup ${backupPath}`
          );
        } else {
          console.log(
            `[hicortex] spaces: ${verb} '${id}' refused at persist time (${now.status}: the state changed during the backup) — nothing written — backup ${backupPath}`
          );
        }
        res.status(now.status).json({ ...now.body, backupPath, backupScope: SPACE_OPS_BACKUP_SCOPE_ARCHIVE });
        return;
      }
      let merged: Record<string, unknown>;
      try {
        merged = deps.persist(now.patch);
      } catch (err) {
        console.error(`[hicortex] spaces: ${verb} '${id}' — config write failed: ${errText(err)}`);
        res.status(500).json({
          error:
            `${Title} space '${id}': the change could not be written to config.json and was NOT applied live — ` +
            `the server keeps running with the previous spaces. Cause: ${errText(err)}`,
          backupPath,
        });
        return;
      }
      if (!applyLive(res, merged, `${verb} '${id}'`)) return;

      const counts = countSpaceRows(handle, id);
      res.status(200).json({
        ...now.body,
        memories: counts.memories,
        lessons: counts.lessons,
        queued: counts.queued,
        backupPath,
        backupScope: SPACE_OPS_BACKUP_SCOPE_ARCHIVE,
      });
      const members = (now.members ?? []).join(", ");
      console.log(
        `[hicortex] spaces: ${past} '${id}' (` +
          (verb === "archive"
            ? `frozen: ${counts.memories} memories, ${counts.lessons} lessons, ${counts.queued} queued stay exactly as they are, ` +
              `invisible to every agent until unarchive; ${(now.members ?? []).length} member(s) move to the shared pool: ${members || "none"}`
            : `restored: ${counts.memories} memories, ${counts.lessons} lessons, ${counts.queued} queued visible again, consolidation resumes; ` +
              `members back in the space: ${members || "none"}`) +
          `) — backup ${backupPath} — applied live (persisted to config.json)`
      );
    } catch (err) {
      logAndSendInternalError(res, `spaces/${verb}`, err);
    }
  };

  return {
    create,
    patch,
    remove,
    rename,
    archive: toggleArchive("archive"),
    unarchive: toggleArchive("unarchive"),
  };
}

export async function startServer(options: {
  port?: number;
  host?: string;
  dbPath?: string;
  licenseKey?: string;
} = {}): Promise<void> {
  const port = options.port ?? DEFAULT_SERVER_PORT;
  const host = options.host ?? DEFAULT_BIND_HOST;

  // ---------------------------------------------------------------------------
  // Hosted-mode boot gate (#110 §1-§2, #271 — Phase 0B).
  //
  // MUST run BEFORE resolveDbPath/initDb: in hosted mode with HICORTEX_DB_PATH
  // set, the server must refuse the attacker-chosen DB location WITHOUT first
  // touching it. The hosted signals (hostedMode from config, bypassMarkerPresent
  // from the marker file) do NOT depend on the DB, so reading them now is safe.
  // CR warning 3: this block was previously after initDb, letting a hostile
  // HICORTEX_DB_PATH create/touch a file at the chosen path before the gate.
  //
  // CR warning 1: the marker is a HOME-level file (like config.json, written by
  // init to HICORTEX_HOME). Read it from hicortexHome() — NOT stateDir, which
  // is the database's directory in the conflict outcome (#758) and drifts
  // when HICORTEX_DB_PATH relocates the DB. The
  // config key hostedMode likewise lives at <hicortexHome>/config.json.
  //
  // Decision logic lives in hosted-boot.ts (pure, unit-tested); the side-effect
  // (console.error + process.exit) is local to boot. The marker state is
  // captured once here and reused below to gate the localhost bypass in
  // createAuthMiddleware (no per-request stat). CR warning 4: the upgrade-path
  // warning is decided by the pure shouldEmitBypassWarning helper (behavior-
  // tested), not an inline branch.
  const bootConfig = readConfigFile(hicortexHome());
  const hostedMode = readStrictBoolean(bootConfig ?? {}, "hostedMode") === true;
  let bypassMarkerPresent = localhostBypassEnabled();
  const bootDecision = checkHostedBoot({
    hostedMode,
    dbPathEnvSet: !!process.env.HICORTEX_DB_PATH,
    bypassMarkerPresent,
  });
  if (!bootDecision.ok) {
    console.error(bootDecision.message);
    process.exit(1);
  }
  // Upgrade migration (CR S1): self-hosted server-mode CC MCP registration
  // carries NO bearer token (init.ts:192 — only client-mode adds the header),
  // so it relies entirely on the localhost bypass. An existing install that
  // upgrades without re-running init has no marker → the bypass silently
  // disappears → every server-mode CC MCP call 401s. Auto-write the marker on
  // first post-upgrade boot in self-hosted mode to preserve the prior
  // unconditional-bypass behaviour. Hosted mode is untouched: checkHostedBoot
  // refuses to start with a marker present, so this block — gated on
  // !hostedMode — never runs for a hosted tenant. bypassMarkerPresent is
  // reassigned so createAuthMiddleware below gates the bypass for THIS boot
  // too (the file write and the in-memory flag stay in sync).
  if (!hostedMode && !bypassMarkerPresent) {
    writeLocalhostBypassMarker(hicortexHome());
    bypassMarkerPresent = true;
    console.log("[hicortex] Localhost auth-bypass marker written (upgrade migration).");
  }
  const bypassWarning = shouldEmitBypassWarning(hostedMode, bypassMarkerPresent);
  if (bypassWarning) {
    console.warn(bypassWarning);
  }

  // Initialize core
  const dbPath = resolveDbPath(options.dbPath);
  // #758 — the daemon's home is the CONFIGURATION home, also with a
  // relocated database. One decision, taken here — before anything is read
  // — with three outcomes (the rules live in daemon-home.ts, pure over an
  // injected world):
  //   home     the state directory is the configuration home; when the
  //            database's directory IS the home (every installation we know
  //            of) the decision read and wrote nothing and logs no line;
  //   conflict a configuration or identity file differs in both places and
  //            no migration has run — this boot runs ENTIRELY on today's
  //            layout (everything beside the database), all or nothing,
  //            with a loud warning and the one-command fix;
  //   migrate  no conflict and something to take over — the state directory
  //            is the home and the migration runs before anything is read.
  // stateDir keeps its name: every other use in this file reads the
  // variable, so the whole daemon follows the decision through this one
  // assignment.
  // #758 fix round 5: the two roots are resolved ONCE, here, where the
  // decision starts — path.resolve first, then the real location when the
  // root exists — and every arm below receives only these resolved roots:
  // no environment spelling (a trailing slash, a doubled slash, a "./")
  // reaches a path comparison or a write.
  const roots = resolveDaemonHomeRoots(createDaemonHomeIo(hicortexHome()), hicortexHome(), require("node:path").dirname(dbPath));
  const configurationHome = roots.home;
  const databaseDir = roots.dbDir;
  const daemonHomeIo = createDaemonHomeIo(configurationHome);
  const daemonHomeRecord = loadState(configurationHome).filesBesideDatabase;
  const daemonHomeDecision = decideDaemonHome({ home: configurationHome, dbDir: databaseDir, record: daemonHomeRecord, io: daemonHomeIo });
  if (daemonHomeDecision.outcome === "conflict") {
    stateDir = databaseDir;
    for (const line of daemonHomeReportLines({ kind: "conflict", files: daemonHomeDecision.files })) console.warn(line);
  } else {
    stateDir = configurationHome;
    if (daemonHomeDecision.outcome === "migrate") {
      const migration = migrateDaemonHome({ home: configurationHome, dbDir: databaseDir, decision: daemonHomeDecision, io: daemonHomeIo });
      // A home-side symbolic link refused a copy: a warning, not a log line.
      for (const line of daemonHomeReportLines({ kind: "migrated", steps: migration.steps.filter((s) => s.kind === "home-link"), completed: migration.completed })) console.warn(line);
      for (const line of daemonHomeReportLines({ kind: "migrated", steps: migration.steps.filter((s) => s.kind !== "home-link"), completed: migration.completed })) console.log(line);
    } else if (daemonHomeRecord) {
      // A later boot: silent leftovers stay silent; a changed or doubled
      // file warns once per boot; an unknown file is copied once here.
      const after = checkFilesBesideDatabase({ home: configurationHome, dbDir: databaseDir, record: daemonHomeRecord, io: daemonHomeIo });
      for (const line of daemonHomeReportLines({ kind: "after-migration", findings: after.findings.filter((f) => f.what === "copied-once") })) console.log(line);
      for (const line of daemonHomeReportLines({ kind: "after-migration", findings: after.findings.filter((f) => f.what !== "copied-once") })) console.warn(line);
    }
  }
  // #688 step 4 (PR T, fix round 1, ruling B; PR T2 — ONE HOME): the
  // enforcement TRANSITION record — laid BEFORE the database is opened
  // (initDb CREATES it, and a brand-new home started by a bare `hicortex
  // server` must not land in the "only a database" arm and get a window it
  // must not have), still AFTER the hosted-mode boot gate above (a boot that
  // gate refuses writes nothing), and BEFORE the listener accepts a request.
  // The licence family's home is the CONFIGURATION home (never the
  // database's directory, which a relocated HICORTEX_DB_PATH moves): the
  // record is written there, and the database's directory is passed only as
  // the writer's SECOND place — an existence check for a configuration, so
  // an installation that relocated its database still gets its window;
  // nothing is ever written there. The function's own read of the mode is
  // the client gate. Nothing is enforced yet — the record is laid, and a
  // later pull request's switch reads it.
  // #758: the writer's second place is the DATABASE'S directory — never the
  // chosen state directory, which is the configuration home in the conflict-free
  // outcomes (the existence check must keep finding a relocated install's
  // configuration beside its database).
  ensureEnforcementRecord(hicortexHome(), new Date(), { databaseDir });
  console.log(`[hicortex] Initializing database at ${dbPath}`);
  db = initDb(dbPath);

  // LLM config: explicit config only — no silent harness auto-detection.
  // Named backends (claude-cli, ollama) → immediate config; everything else
  // goes through resolveExplicitLlmConfig which requires a user-chosen provider.
  // If nothing is configured: start recall-only with an unmissable warning.
  // One model serves all phases (#231) — no per-tier overlay here.
  const savedConfig = readConfigFile(stateDir);
  // 0.16.8 upgrade guard: per-stage keys are silently ignored now. Warn loudly
  // so a carried-over distill/reflect model doesn't silently downgrade quality.
  warnIgnoredConfigKeys(savedConfig);
  // Installs whose config predates knowledge domains still run the legacy
  // project-grouping consolidation. ONE warning per daemon run naming the
  // fix (re-run init) — the mode itself keeps working, nothing is migrated.
  warnLegacyProjectGroupingMode(savedConfig);
  // 0.16.2 activation gap: self-heal the agentId provenance field for
  // pre-0.16.2 server installs on first boot after upgrade. The server's own
  // nightly captures its sessions to localhost:8787/distill and needs this id;
  // without it every self-captured memory landed with source_agent_id NULL.
  // Hardened wrapper: throws on a malformed config instead of wiping, saves
  // only when a new id was generated. Mutate savedConfig so any downstream
  // read picks up the id even before the file is re-read.
  if (savedConfig) {
    const { agentId } = ensureAndPersistAgentId(pathJoin(stateDir, "config.json"));
    savedConfig.agentId = agentId;
  }
  // #5: token-budget enforcement. Mode-agnostic — gates on cap > 0. Self-hosted
  // uses config llmTokensPerMonth (default 0 = off); hosted uses HICORTEX_TOKEN_CAP
  // env (provider-set, tenant-immutable) which takes precedence. Initialised here
  // (after stateDir + savedConfig are known) so the warn-dedup can seed from state.
  initTokenBudget(stateDir, savedConfig?.llmTokensPerMonth);
  // #529: the distill-inbox kill switch. Default ON (queue mode) — read once
  // at boot via readStrictBoolean (the llmSingleFlight kill-switch pattern,
  // llm.ts): never coerced ("false" the STRING is invalid + ignored), applied
  // on restart like every other boot-resolved knob.
  const distillQueueEnabled = readStrictBoolean(savedConfig ?? {}, "distillQueue") !== false;
  // #7: request body-size limit. Env (HICORTEX_DISTILL_BODY_LIMIT_MB) wins;
  // else the config key; else 5 MB hosted / 25 MB self-hosted (the prior
  // fixed value → no regression). Guards the OOM vector (the body is fully
  // parsed into memory before the distiller truncates to 80K chars).
  // Legitimate capture segments are ≤60K chars (~200KB), so this never
  // constrains real flow — it's an abuse/backstop. Oversized → 413.
  // #328 item 2b: in HOSTED mode the env is the provider's tenant-immutable
  // pin — the tenant-writable /data/config.json must not be able to raise it.
  const bodyLimitMb = resolveBodyLimitMb(savedConfig?.distillBodyLimitMb, hostedMode);
  // Label the source truthfully (token-budget.ts pattern): only claim env
  // when the env value was actually used (a malformed env falls through).
  if (Number(process.env.HICORTEX_DISTILL_BODY_LIMIT_MB) === bodyLimitMb) {
    console.log(`[hicortex] Body limit: ${bodyLimitMb} MB (HICORTEX_DISTILL_BODY_LIMIT_MB env — overrides config)`);
  }
  if (savedConfig?.llmBackend === "claude-cli") {
    const claudePath = findClaudeBinary();
    if (claudePath) {
      llmConfig = claudeCliConfig(claudePath);
    } else {
      console.warn("[hicortex] claude-cli configured but claude binary not found — LLM disabled");
      llmConfig = null;
    }
  } else if (savedConfig?.llmBackend === "ollama") {
    // Ollama: no API key needed, default to localhost:11434
    llmConfig = {
      baseUrl: (savedConfig.llmBaseUrl as string | undefined) ?? "http://localhost:11434",
      apiKey: "",
      model: (savedConfig.llmModel as string) ?? "qwen3.5:4b",
      provider: "ollama",
    };
  } else {
    llmConfig = resolveExplicitLlmConfig({
      llmBaseUrl: savedConfig?.llmBaseUrl as string | undefined,
      llmApiKey: savedConfig?.llmApiKey as string | undefined,
      llmModel: savedConfig?.llmModel as string | undefined,
      llmProvider: savedConfig?.llmProvider as string | undefined,
    });
  }

  if (llmConfig) {
    // Tuning (#220: maxTokens + enableThinking; #408: the diagnostic env tier
    // for numCtx + ollama flush), validated + resolved via the shared overlay
    // (also applied in resolveSavedLlmConfig for the nightly — the ONE
    // resolution point per process). Wrong-typed values warn + drop.
    applyTierTuningOverlay(llmConfig, savedConfig as Record<string, unknown> | null);
    llm = new LlmClient(llmConfig);
    console.log(`[hicortex] LLM (one model, all phases): ${llmConfig.provider}/${llmConfig.model}`);
  } else {
    llm = null;
    console.warn("");
    console.warn("╔══════════════════════════════════════════════════════════════╗");
    console.warn("║  NO LLM CONFIGURED — running in recall-only mode            ║");
    console.warn("║                                                              ║");
    console.warn("║  search / lessons / recent: ENABLED                         ║");
    console.warn("║  /distill (capture) and consolidation: DISABLED             ║");
    console.warn("║                                                              ║");
    console.warn("║  To enable capture, run:                                    ║");
    console.warn("║    npx @gamaze/hicortex init                                ║");
    console.warn("╚══════════════════════════════════════════════════════════════╝");
    console.warn("");
  }

  // #332: the confidential model — built at the SAME funnel (boot) with the
  // same tuning overlay (buildConfidentialLlm). Absent is legal (standard-only
  // installs never need it); the loud warning below fires only when the
  // circle is actually active.
  const confidentialBuilt = buildConfidentialLlm(savedConfig);
  confidentialLlm = confidentialBuilt?.llm ?? null;
  confidentialLlmConfig = confidentialBuilt?.config ?? null;
  if (confidentialLlmConfig) {
    console.log(
      `[hicortex] Confidential LLM: ${confidentialLlmConfig.provider}/${confidentialLlmConfig.model}` +
        ` — every touch of confidential text routes here`,
    );
  }

  // One-time migration of legacy state files (no-op if state.json exists)
  migrateLegacyState(stateDir);

  // License: read from options, config file, or env var, init feature cache
  const licenseKey = options.licenseKey
    ?? (savedConfig?.licenseKey as string | undefined)
    ?? process.env.HICORTEX_LICENSE_KEY;

  await initFeatures(licenseKey, stateDir);
  if (licenseKey) {
    console.log(`[hicortex] License key configured`);
  }

  // Seed lesson on first run
  await injectSeedLesson(db);

  // Self-heal: fix pinned version in daemon config
  fixDaemonVersionPin();

  // Stats
  const stats = getStats(db, dbPath);
  console.log(
    `[hicortex] Ready: ${stats.memories} memories, ${stats.links} links, ` +
    `${Math.round(stats.db_size_bytes / 1024)} KB`
  );

  // Auth token: from config file or HICORTEX_AUTH_TOKEN env var.
  // No hardcoded default — each server install generates its own token via init.
  // Localhost connections bypass auth regardless (unchanged).
  const authToken = (savedConfig?.authToken as string | undefined)
    ?? process.env.HICORTEX_AUTH_TOKEN;
  if (!authToken) {
    console.warn(
      "[hicortex] WARNING: no authToken configured — remote connections will be rejected " +
      "(localhost still works). Run `npx @gamaze/hicortex init` to generate a token."
    );
  }
  // Optional rotation-grace token (#254): config-only (no env var — rotation is
  // an explicit, deliberate op). When set, both tokens are accepted so client
  // reconfiguration never causes failed requests.
  const authTokenPrevious = savedConfig?.authTokenPrevious as string | undefined;

  // Identity layer (0.12; renamed from context layer in 0.18 #264): resolve
  // which harnesses may inject the standing identity. Warn once per boot on
  // unknown names so typos (e.g. "herms") surface instead of silently dropping.
  const resolvedClients = resolveIdentityClientsConfig(savedConfig);
  identityClients = resolvedClients.clients;
  if (resolvedClients.legacy) {
    console.warn(
      "[hicortex] Config uses the legacy 'contextClients' key — renamed to 'identityClients' in 0.18 (#264). " +
      "The legacy key still works; update your config to silence this warning."
    );
  }
  if (resolvedClients.dropped.length > 0) {
    console.warn(
      `[hicortex] Ignoring unknown identityClients: ${resolvedClients.dropped.join(", ")} ` +
      `(known: cc, hermes, oc)`
    );
  }

  // Per-agent identity (0.13): resolve the config-declared modes. Warn once per
  // boot on dropped entries (bad key or bad mode) so typos surface. NOTE: this
  // map is boot-time; editing identityAgents needs a daemon restart. Dropping an
  // agents/<id> dir onto disk takes effect immediately (per-request presence).
  const resolvedAgents = resolveIdentityAgentsConfig(savedConfig);
  identityAgents = resolvedAgents.agents;
  if (resolvedAgents.legacy) {
    console.warn(
      "[hicortex] Config uses the legacy 'contextAgents' key — renamed to 'identityAgents' in 0.18 (#264). " +
      "The legacy key still works; update your config to silence this warning."
    );
  }

  // #408: recall/decay calibration is RELEASE-MANAGED (calibration.ts) — no
  // config keys are read here anymore. The plain configure*() calls pin this
  // process to the shipped constants (they remain the eval/test seam; see
  // retrieval.ts). The boot log still prints the active values — now sourced
  // from the calibration constants via the configure*() returns.
  //
  // #566: the ONE exception — the cross-project fence bar IS config-resolved
  // (`recallCrossProjectMinSimilarity`, the deliberate #408 exception on the
  // firstRunLookbackDays precedent: a per-install posture dial, not corpus
  // calibration). Boot-time; restart to apply.
  recallCrossProjectBar = readUnitIntervalConfig(
    savedConfig ?? {},
    "recallCrossProjectMinSimilarity",
    CALIBRATION.CROSS_PROJECT_MIN_SIMILARITY
  );
  // #567: project-identity alias map, resolved once at boot like the fence
  // bar above (restart to apply). A rejected/cycle map is null — the fold
  // degrades to mechanical trim+lowercase, and the reader has already warned
  // why. No boot log line beyond that: an absent map is the default state.
  projectAliases = parseProjectAliases(savedConfig);
  retrieval.configureDecay();
  const recallCfg = retrieval.configureRecall();
  const scoringCfg = retrieval.configureScoring();
  const sessionIntentCfg = retrieval.configureSessionIntent();
  console.log(
    // Everything on this line is release-managed EXCEPT /cross= (config-sourced, #566).
    `[hicortex] Recall (release-managed calibration): k=${recallCfg.searchLimit}/recent=${recallCfg.recentLimit}` +
    `/window=${recallCfg.recentWindowDays}d/cold=${recallCfg.coldExposureSlots}` +
    `/novelty=${CALIBRATION.NOVELTY_FLOOR_SLOTS}` +
    `/cross=${recallCrossProjectBar}` +
    ` · ` +
    `score sim=${scoringCfg.similarity}/str=${scoringCfg.strength}/conn=${scoringCfg.connections}` +
    `/K=${scoringCfg.connectionsSaturation}` +
    `/rec=${scoringCfg.recency}, head=${scoringCfg.recencyHead}@${scoringCfg.recencyHeadDays}d, ` +
    `superseded×${scoringCfg.supersededDemotion}` +
    `, intent w=${sessionIntentCfg.weight}` +
    (sessionIntentCfg.weight === 0 ? " (disabled)" : "")
  );
  // Defaults resolve inside recall-index.ts / recall-registry.ts from the
  // calibration constants (#408) — the options object stays the eval/test
  // seam for the rest, now carrying the one config-resolved recall knob.
  recallRegistry = new SessionRecallRegistry();
  recallIndexOptions = { crossProjectMinSimilarity: recallCrossProjectBar, projectAliases };
  memoryInstructionsEnabled = savedConfig?.memoryInstructions !== false;
  if (resolvedAgents.dropped.length > 0) {
    console.warn(
      `[hicortex] Ignoring invalid identityAgents entries: ${resolvedAgents.dropped.join(", ")} ` +
      `(keys must match ^[a-z0-9][a-z0-9_-]*$; modes must be override|global|off)`
    );
  }

  // #332 confidential circle: resolve the roster (boot-time, like
  // identityAgents — restart to apply). Every write path below derives the
  // classification stamp from source_agent × this roster; the read paths
  // membership-check the `agent` param against it. An empty roster is the
  // zero-change default (deriveIntakePrivacy answers standard for everything).
  const resolvedConfidential = resolveConfidentialAgents(savedConfig);
  confidentialRoster = resolvedConfidential.roster;
  if (resolvedConfidential.dropped.length > 0) {
    console.warn(
      `[hicortex] Ignoring invalid confidentialAgents entries: ${resolvedConfidential.dropped.join(", ")} ` +
      `(ids must sanitize like ?agent= — a dropped id means that agent is NOT in the circle)`
    );
  }
  // #609: workspace-path patterns resolve at the SAME boot seam (restart to
  // apply, like the roster). Dropped entries are named once — a dropped
  // pattern matches nothing, so a typo must surface in the log, never as a
  // folder silently staying standard.
  const resolvedConfidentialPaths = resolveConfidentialPaths(savedConfig);
  confidentialPathPatterns = resolvedConfidentialPaths.patterns;
  if (resolvedConfidentialPaths.dropped.length > 0) {
    console.warn(
      `[hicortex] Ignoring invalid confidentialPaths entries: ${resolvedConfidentialPaths.dropped.join(", ")} ` +
      `(entries must be absolute paths or ~/…, with * only as a full segment and ** only as a trailing /** — ` +
      `a dropped pattern matches nothing)`
    );
  }
  // #614: resolve the marker key at the SAME boot seam (restart to apply).
  // Null = client workspace markers are INERT — see the note below.
  confidentialMarkerKey = resolveConfidentialMarkerKey(savedConfig);
  if (confidentialRoster.length > 0 || confidentialPathPatterns.length > 0) {
    console.log(
      `[hicortex] Confidential circle: ${confidentialRoster.length} agent(s) rostered` +
      `${confidentialPathPatterns.length > 0 ? `, ${confidentialPathPatterns.length} path pattern(s)` : ""}` +
      // #614: name the marker arm's state on the same status line — a keyed
      // marker is the third birthplace signal, and its being armed (or not)
      // is exactly what an operator scanning the boot log needs to see.
      (confidentialMarkerKey !== null ? ", workspace markers keyed" : "")
    );
  }
  // The two "is the circle active" counts, computed ONCE for the marker-key
  // boot note below and the unconfigured-circle warning after it (the same
  // active predicate, warnIfCircleUnconfigured's).
  const confidentialRowsCount = (
    db!
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE privacy = 'confidential'")
      .get() as { c: number }
  ).c;
  const queueConfidentialCount = (
    db!
      .prepare("SELECT COUNT(*) AS c FROM distill_queue WHERE privacy = 'confidential'")
      .get() as { c: number }
  ).c;
  // #614: absent key + otherwise-active circle → the one-line inert note, so
  // a marked folder's standard stamps are explained in the log, never silent.
  // Zero-config installs stay silent (the classification zero-change rule).
  const markerKeyNote = confidentialMarkerKeyNote({
    markerKey: confidentialMarkerKey,
    roster: confidentialRoster,
    patterns: confidentialPathPatterns,
    confidentialRows: confidentialRowsCount,
    queueConfidential: queueConfidentialCount,
  });
  if (markerKeyNote) console.warn(markerKeyNote);
  // #332: the ONE loud boot warning when the circle is active without the
  // confidential model. "Active" = roster set OR path patterns set (#609) OR
  // confidential rows already stored OR confidential items already queued —
  // on a zero-config install none of those hold and the warning stays silent
  // (AC-2).
  warnIfCircleUnconfigured({
    roster: confidentialRoster,
    patterns: confidentialPathPatterns,
    confidentialLlm,
    confidentialRows: confidentialRowsCount,
    queueConfidential: queueConfidentialCount,
  });

  // #642 spaces: resolve the config map (plus the legacy confidential
  // materialization) at the SAME boot seam (a hand edit of config.json needs
  // a restart to land here; the #662 admin write routes below re-resolve
  // live). Dropped entries and warnings print ONCE here — the
  // resolveIdentityAgents pattern (a typo must surface, never silently match
  // nothing). Zero-config
  // installs print NOTHING new (the AC-1 byte-identical boot), and a
  // pure-legacy install's materialized confidential space is already
  // announced by the "Confidential circle:" line above — so the status line
  // fires only when EXPLICIT spaces are configured.
  const spaceRes = resolveSpaces(savedConfig);
  resolvedSpaces = spaceRes.spaces;
  spaceById = spaceRes.byId;
  if (spaceRes.dropped.length > 0) {
    console.warn(
      `[hicortex] Ignoring invalid spaces entries: ${spaceRes.dropped.join(", ")} ` +
      `(ids must match ^[a-z0-9][a-z0-9_-]*$ like agent ids; entries must be objects; ` +
      `'standard' is never a space id — a dropped entry matches nothing)`
    );
  }
  for (const spaceWarning of spaceRes.warnings) {
    console.warn(`[hicortex] spaces: ${spaceWarning}`);
  }
  const rawSpacesConfig = savedConfig?.spaces;
  const explicitConfidentialSpace =
    rawSpacesConfig !== null && rawSpacesConfig !== undefined &&
    typeof rawSpacesConfig === "object" && !Array.isArray(rawSpacesConfig) &&
    "confidential" in (rawSpacesConfig as Record<string, unknown>);
  if (spaceRes.spaces.some((s) => s.id !== "confidential") || explicitConfidentialSpace) {
    console.log(
      `[hicortex] Spaces: ${spaceRes.spaces.length} configured (${spaceRes.spaces.map((s) => s.id).join(", ")})`
    );
  }
  // #642 AC-7: stored space ids no configured space claims are INVISIBLE to
  // every requester (no members list can contain them — fail-closed, never
  // normalized to shared). ONE boot warning naming every id (per boot, not
  // per request) so the operator configures the space or re-stamps; the
  // nightly funnel mirrors this line so its log carries it too.
  const unknownSpaceIds = unknownStoredSpaceIds(db, knownSpaceIds({ byId: spaceRes.byId }));
  if (unknownSpaceIds.length > 0) {
    console.warn(
      `[hicortex] Unknown space ids stored in the DB: ${unknownSpaceIds.join(", ")} — ` +
        `no configured space claims them, so they are invisible to every requester ` +
        `until configured or re-stamped (#642 AC-7)`
    );
  }
  // #642 AC-9: per-space model resolution at the SAME boot seam — one line
  // per ACTIVE space with no effective client (no explicit spaces.<id>.llm*
  // and no llmConfidential* endpoint). Such a space's queued deliveries and
  // consolidation work HOLD (the nightly drain + pool-aware stages enforce
  // it; they build their own clients from the same config), never the main
  // model — this warning is how the operator learns from the log instead of
  // from a silently growing inbox. Gate on non-empty: a zero-space install
  // prints nothing (AC-1).
  {
    const spaceBundle = buildSpaceLlms(savedConfig, spaceRes.spaces, confidentialBuilt);
    // Hoisted into the module vars so the SYNC /distill path reads the
    // boot-resolved per-space clients: the handler below routes a space-
    // stamped delivery by THIS map (the same selection the nightly drain
    // makes from its own resolveLlmPair — one resolution per boot).
    spaceClients = spaceBundle.clients;
    spaceConfigs = spaceBundle.configs;
    const rowsBySpace = new Map<string, number>();
    const queueBySpace = new Map<string, number>();
    for (const table of ["memories", "distill_queue"] as const) {
      const target = table === "memories" ? rowsBySpace : queueBySpace;
      for (const row of db!
        .prepare(
          `SELECT privacy, COUNT(*) AS c FROM ${table} ` +
            `WHERE privacy IS NOT NULL AND privacy NOT IN ('standard', 'confidential') ` +
            `GROUP BY privacy`,
        )
        .all() as Array<{ privacy: string; c: number }>) {
        target.set(row.privacy, row.c);
      }
    }
    for (const warning of spaceHoldWarnings(spaceRes.spaces, spaceBundle.clients, {
      rowsBySpace,
      queueBySpace,
    })) {
      console.warn(warning);
    }
  }

  // #264 dir migration: rename <hicortex-home>/context/ → identity/ on boot
  // when only the legacy dir exists. The fallback read in identity-store.ts
  // (readSectionsWithFallback) is the safety net for a partial/no migration.
  const idMig = migrateIdentityDir(stateDir);
  if (idMig.renamed) {
    console.log(`[hicortex] Migrated identity dir: ${idMig.from} → ${idMig.to}`);
  } else if (idMig.reason && idMig.reason !== "no legacy context/ dir" && !idMig.reason.startsWith("identity/ already exists")) {
    console.warn(`[hicortex] Identity dir migration skipped: ${idMig.reason}`);
  }

  // Express app
  const app = express();
  // #786 — the frame guard, FIRST, so every answer the daemon finishes —
  // the console page, /viz, every answer those pages load from this daemon,
  // and the stack's own refusals below — carries the two refuse-to-be-framed
  // headers. The allowlisted vendor bundles are the one exception (the line
  // is drawn inside the guard, the same predicate the auth exemption uses).
  app.use(createFrameGuard());
  // #328 item 4: the Content-Length pre-check MUST precede express.json (the
  // parser buffers unauthenticated bodies up to its own limit; refusing the
  // DECLARED oversize first bounds that). See makeContentLengthGate.
  app.use(makeContentLengthGate(bodyLimitMb * 1024 * 1024));
  // Raise the body limit — whole-session denoised transcripts exceed the 100 kB default.
  app.use(express.json({ limit: `${bodyLimitMb}mb` }));
  // #7: JSON 413 on body-limit exceed (see makeBodyLimitErrorHandler). Server-side
  // only — the client capture loop treats 413 like any non-2xx (holds cursor);
  // it never fires for legitimate capture (segments ≤200KB ≪ the limit).
  app.use(makeBodyLimitErrorHandler(bodyLimitMb));

  // CORS: reflect ONLY explicitly-allowlisted origins (config.corsAllowedOrigins),
  // and never send Access-Control-Allow-Credentials. Reflecting any origin with
  // credentials — combined with the localhost auth bypass and the default 0.0.0.0
  // bind — let any web page the user visits read/mutate the memory store via
  // fetch() to localhost with no token (the browser connects from 127.0.0.1, so
  // the bypass grants access, and the reflected Allow-Origin let the page read the
  // response). The bundled UIs (/viz, /dashboard) are same-origin and need no CORS
  // headers at all; cross-origin access is opt-in per the hosted plan (#110 §2).
  // Must run before auth so allowlisted preflight OPTIONS get their headers.
  //
  // #762a — and the same list now also guards WRITES: the write guard below
  // refuses a write caused by a page on another origin (a browser connects
  // from loopback, where authentication is skipped, and the two archive
  // routes are "simple" requests a page may send without asking first), so
  // the allowlist is the ONE way a page on another origin may write — the
  // operator names it, exactly as they name it for reading.
  const corsAllowedOrigins = Array.isArray(savedConfig?.corsAllowedOrigins)
    ? (savedConfig!.corsAllowedOrigins as unknown[]).filter((o): o is string => typeof o === "string")
    : [];
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && corsAllowedOrigins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // #762a — the write guard, immediately after the CORS middleware and
  // before every route and the authentication middleware: a write caused by
  // a page on another origin is refused here, and nothing downstream of the
  // guard runs. The rule and its order live in request-origin.ts's header.
  app.use(createWriteGuard(corsAllowedOrigins));

  // Bearer token auth — ALWAYS installed, fail-closed. /health, OPTIONS, and
  // localhost bypass. With no token configured, remote requests are REJECTED
  // (not open): the default bind is 0.0.0.0, so "no token = no auth" would
  // expose the whole memory store to the network.
  // Extracted to viz.ts (createAuthMiddleware) so the middleware is
  // unit-testable; includes the narrow GET /viz?token= browser handoff (#124).
  console.log(
    authToken
      ? `[hicortex] Bearer token auth enabled`
      : `[hicortex] No auth token configured — remote access DISABLED (localhost only). Run init to generate a token.`
  );
  // Root → dashboard redirect (#249). Registered BEFORE the auth middleware so
  // the redirect itself is public — it carries no data; the destination
  // /dashboard has its own shell-exemption pattern. Gives the console one entry
  // point: http://<host>:8787/ → /dashboard.
  app.get("/", (_req, res) => res.redirect("/dashboard"));

  app.use(createAuthMiddleware(authToken, authTokenPrevious, bypassMarkerPresent, bodyLimitMb * 1024 * 1024));

  // SSE transport management — each connection gets its own McpServer instance
  const transports = new Map<string, SSEServerTransport>();

  // Health endpoint — PUBLIC minimal probe. Unauthenticated (the auth
  // middleware exempts /health) and carries NO data: just liveness for load
  // balancers, watchdogs, and anonymous probers. Tenant/install BI (memory
  // count, link count, DB size, version, the full LLM backend string) lives
  // on /health/detail, which is auth-gated (localhost bypasses auth so
  // co-located tooling — `hicortex status`, nightly preflight, `init` detect
  // — sees it without a token). #253 — spec 2026-07-27-hosted-service §6.
  app.get("/health", (_req, res) => {
    res.json(publicHealthResponse());
  });

  // Operator-only diagnostics. Goes through the standard auth middleware
  // (not in the public-path exemption list in viz.ts); localhost bypasses
  // auth, remote needs the bearer token. Keeps the public LB/watchdog path
  // cheap (no COUNT(*)) and the diagnostics off the public surface.
  app.get("/health/detail", (_req, res) => {
    const s = db ? getStats(db, dbPath) : { memories: 0, links: 0, db_size_bytes: 0, by_type: {} };
    res.json(
      detailedHealthResponse({
        memories: s.memories,
        links: s.links,
        dbSizeBytes: s.db_size_bytes,
        version: VERSION,
        llmLabel: llmConfig ? `${llmConfig.provider}/${llmConfig.model}` : "not configured",
        // #529: inbox visibility — queue depth + oldest-item age (null when
        // empty). The 24 h warning threshold itself is applied at render
        // (status/dashboard), not here.
        distillQueue: db
          ? readQueueStats(db)
          : { depth: 0, oldest_age_hours: null },
      }),
    );
  });

  // #833 (PR C of #669): the read-side gate for an EXCLUDED caller. A request
  // that carries `agent` and/or `workspace_path` (query, or the recall body) is
  // judged by the one matcher against the one strict list read; an excluded
  // caller gets the endpoint's own EMPTY answer (never an error that reveals
  // the exclusion) and nothing is recorded; an unreadable list is a 503 (the
  // clients are fail-soft and inject nothing). A request carrying neither has
  // nothing to judge and passes. Returns true when the response was sent.
  const excludedVerdictOf = (req: express.Request): { verdict: CallerGate; agent: string | undefined } => {
    const caller = callerOf(req.query, req.body);
    if (caller.agent === undefined && caller.workspacePath === undefined && caller.workspaceOrigin === undefined) return { verdict: "open", agent: undefined };
    return { verdict: gateCaller(readExclusionsFromFile(pathJoin(stateDir, "config.json")), caller), agent: caller.agent };
  };
  // Parameter validation runs BEFORE the gate on every route, so an excluded
  // caller's malformed request gets the same 400 a genuine caller's does and the
  // empty answer only ever replaces what would have been a 200 (or the unknown-id 404).
  const excludedReadGate = (
    req: express.Request,
    res: express.Response,
    empty: (agent: string | undefined) => void,
  ): boolean => {
    const { verdict, agent } = excludedVerdictOf(req);
    if (verdict === "open") return false;
    if (verdict === "unreadable") {
      res.status(503).json({ error: "excluded list unreadable" });
      return true;
    }
    empty(agent);
    return true;
  };

  // REST /learnings (canonical, #264) + /lessons (alias) — return lessons +
  // memory index for client CLAUDE.md injection. Both routes share ONE handler
  // so the alias can never drift from the canonical shape. The legacy name is
  // kept indefinitely (existing SessionStart hooks literally fetch /lessons).
  // #332: the optional `agent` query param is the circle-membership gate —
  // confidential lessons (born in the confidential reflection pool) serve to
  // members only; non-members get today's shape minus those rows.
  const learningsIndexHandler = (req: express.Request, res: express.Response): void => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    if (excludedReadGate(req, res, () => void res.json(EXCLUDED_EMPTY.learnings()))) return;
    try {
      // #642 AC-5: the visible-SPACE-SET gate (was the #332 boolean) — the
      // requester's resolved membership; lessons of other spaces are omitted.
      const visible = requesterVisibleSpaces(req.query.agent);
      const lessons = storage.getLessons(db, 30, null, { visibleSpaces: visible });
      const totalCount = storage.countMemories(db);

      // Project index
      const projects = db
        .prepare("SELECT project, COUNT(*) as cnt FROM memories WHERE project IS NOT NULL GROUP BY project ORDER BY cnt DESC LIMIT 10")
        .all() as Array<{ project: string; cnt: number }>;

      const sourceCount = (db.prepare("SELECT COUNT(DISTINCT source_agent) as cnt FROM memories").get() as { cnt: number }).cnt;
      const lessonCount = lessons.length;

      const state = loadState();
      res.json({
        lessons: lessons.map(l => ({
          content: l.content,
          created_at: l.created_at,
          base_strength: l.base_strength,
          access_count: l.access_count,
        })),
        index: {
          total: totalCount,
          lessonCount,
          sourceCount,
          projects: projects.map(p => ({ name: p.project, count: p.cnt })),
        },
        moduleIndex: state.moduleIndex ?? null,
      });
    } catch (err) {
      logAndSendInternalError(res, "learnings", err);
    }
  };
  app.get("/learnings", learningsIndexHandler);
  app.get("/lessons", learningsIndexHandler); // #264 backcompat alias

  // REST /ingest — accept pre-distilled memories from remote clients
  app.post("/ingest", async (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }

    // NOTE (#332): a client-declared `privacy` field is IGNORED here too —
    // /ingest is a write path, and the stamp is server-derived from
    // source_agent × the roster (a lying legacy client cannot smuggle itself
    // into — or out of — the confidential class).
    const { content, source_agent, source_agent_id, source_domain, source_machine, project, memory_type, source_session, session_date, corrects, supersedes } = req.body ?? {};

    if (!content || typeof content !== "string") {
      res.status(400).json({ error: "Missing or invalid 'content' field" });
      return;
    }

    // #669 backstop: an excluded agent is never stored, whatever the client
    // did or did not filter. /ingest carries no workspace path, so only the
    // agent id can match here. A 200 skip like the capture pause — nothing
    // stored, no sighting, no embedding.
    // An unreadable list is a 503 (nothing stored), never "nothing excluded".
    const excludedRead = readExclusionsFromFile(pathJoin(stateDir, "config.json"));
    if (!excludedRead.ok) {
      res.status(503).json({ error: "excluded list unreadable" });
      return;
    }
    if (isExcluded(excludedRead.res, { workspacePath: null, sourceAgent: source_agent })) {
      res.status(200).json({ skipped: true, excluded: true });
      return;
    }

    const validTypes = ACCEPTED_MEMORY_TYPES;
    if (memory_type && !validTypes.includes(memory_type)) {
      res.status(400).json({ error: `Invalid memory_type: ${memory_type}` });
      return;
    }
    // Normalize legacy raw enum (fact/episode/decision/lesson) to the
    // canonical term the DB stores (knowledge/experience/decisions/learnings).
    // Canonical values pass through unchanged.
    const normalizedType = memory_type ? normalizeMemoryType(memory_type) : memory_type;

    // #384 explicit write-time marking: `corrects` XOR `supersedes`, a single
    // memory id reference. Validated BEFORE anything is written — an unknown
    // or ambiguous target fails the WHOLE request (nothing is stored with a
    // half-applied mark). Deterministic link + status, zero LLM.
    if (corrects !== undefined && supersedes !== undefined) {
      res.status(400).json({ error: "Provide at most one of 'corrects' or 'supersedes'" });
      return;
    }
    let explicitMark: ExplicitMarkInput | undefined;
    // #671: the mark path is a write on an EXISTING memory — the caller's
    // visible set resolves BEFORE the target check, so a missing and a
    // hidden target record identically and answer identically (the exact
    // unknown-target answer). Resolved only when a mark is present: a
    // mark-less ingest stays sighting-free. The set is REQUIRED by the mark
    // functions — these two surfaces are their only production callers.
    let markVisibleSpaces: ReadonlySet<string> | undefined;
    const rawMarkValue = corrects !== undefined ? corrects : supersedes;
    if (rawMarkValue !== undefined) {
      if (typeof rawMarkValue !== "string" || !rawMarkValue) {
        res.status(400).json({ error: `'${corrects !== undefined ? "corrects" : "supersedes"}' must be a memory id (8-char prefix or full UUID)` });
        return;
      }
      markVisibleSpaces = requesterVisibleSpaces(req.query.agent);
      explicitMark = { kind: corrects !== undefined ? "corrects" : "supersedes", target: rawMarkValue };
      const check = checkExplicitMarkTarget(db, explicitMark, archivedSpacesNow(), markVisibleSpaces);
      if (!check.ok) {
        res.status(check.httpStatus).json({ error: check.error });
        return;
      }
    }

    // #688 step 4 (PR O): the capture-admission gate on the manual path —
    // the agent id is the normalized source_agent; absent, the write is
    // un-attributable and admitted. The manual-write rule: a direct write
    // records no sighting (an agent known only through /ingest does not
    // exist for the count), so this write takes no slot — but at the cap it
    // is refused, and the refusal records NOTHING (no activity row, no
    // sighting, no line): a refused manual write stays refused until an
    // active agent leaves the window. Status 200, the dedup-skip answer's
    // shape — never a retry.
    const ingestAdmission = resolveCaptureAdmission({
      db: db!,
      agentId: normalizeAgentId(typeof source_agent === "string" ? source_agent : null),
      readConfig: () => readConfigFile(stateDir),
    });
    if (ingestAdmission.skip) {
      res.status(200).json({ id: null, skipped: true, limit: true, reason: "agent_limit" });
      return;
    }

    // Dedup by source_session (idempotent — skip if already ingested)
    if (source_session) {
      const existing = (db.prepare(
        "SELECT COUNT(*) as cnt FROM memories WHERE source_session = ?"
      ).get(source_session) as { cnt: number });
      if (existing.cnt > 0) {
        res.status(200).json({ id: null, skipped: true, existing_count: existing.cnt });
        return;
      }
    }

    try {
      const embedding = await embed(content);
      const id = storage.insertMemory(db, content, embedding, {
        sourceAgent: source_agent ?? "remote-client",
        // Attribution + provenance passthrough (0.16.x); null when absent.
        sourceAgentId: typeof source_agent_id === "string" ? source_agent_id : null,
        sourceDomain: typeof source_domain === "string" ? source_domain : null,
        sourceMachine: storage.sanitizeSourceMachine(source_machine),
        sourceSession: source_session ?? undefined,
        // #567: store canonical — legacy pre-distilled ingest from an
        // un-upgraded client folds here too.
        project: canonProject(project),
        memoryType: normalizedType ?? "experience",
        // #332: server-derived stamp — same source_agent × roster rule as
        // /distill, so the legacy write path is not a stamping bypass.
        // #642: the derivation runs over the resolved spaces (agent-only, no
        // signals today — /ingest carries no workspace path or marker).
        privacy: deriveIntakeSpace(
          typeof source_agent === "string" ? source_agent : null,
          resolvedSpaces,
        ),
        createdAt: session_date ? new Date(session_date).toISOString() : undefined,
      });
      // Both are set together in the mark branch above (TS narrows the set).
      if (explicitMark && markVisibleSpaces) applyExplicitMark(db, id, explicitMark, archivedSpacesNow(), markVisibleSpaces);
      res.status(201).json({
        id,
        message: "Memory ingested",
        ...(explicitMark ? { marked: explicitMark.kind } : {}),
      });
    } catch (err) {
      res.status(500).json({ error: "Ingestion failed" });
      console.error(`[hicortex] /ingest: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  });

  // REST /search — semantic search over the memory store.
  // Common recall path for adapters (Hermes prefetch, CC push-hook). Stateless GET.
  app.get("/search", async (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    const query = typeof req.query.query === "string" ? req.query.query.trim() : "";
    if (!query) { res.status(400).json({ error: "Missing 'query'" }); return; }
    if (excludedReadGate(req, res, () => void res.json(EXCLUDED_EMPTY.results()))) return;
    // No hardcoded default: absent limit → the release-managed calibration
    // default (#408 — was the searchLimit config key).
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    // #567: fold ONCE (blank/non-string → undefined, the old truthiness
    // normalization) — retrieve and the gate below share the canonical value.
    const project = canonProject(req.query.project);
    // 0.16.x: `privacy` query param is ACCEPTED for backward compat (old
    // clients/plugins still send it) but no longer read — retrieval ignores
    // privacy entirely (the column is vestigial, never filtered).
    warnDeprecatedPrivacyParamIfPresent(req.query as Record<string, unknown>, "search");
    // #409 console polish: OPTIONAL relevance floor. Absent (every legacy
    // caller) = ungated, byte-identical behavior. The console sends the
    // recall floor (RECALL_MIN_SIMILARITY, via the /dashboard/field echo) so
    // vector nearest-neighbor junk below it never renders as "results".
    // #566: the same composed call now also carries the cross-project fence —
    // the #409 floor is unchanged in effect; the fence applies only when the
    // request carries a project (applySearchRelevanceGate is identity
    // otherwise).
    // #332: the optional `agent` param is the circle-membership gate —
    // absent/unknown = hard omit of confidential rows.
    // #642 AC-5: generalized to the visible SPACE set — rows of spaces the
    // requester is not a member of are hard-omitted at candidate-build time.
    const visible = requesterVisibleSpaces(req.query.agent);
    const minSimilarity = resolveSearchSimilarityFloor(req.query.minSimilarity);
    try {
      let results = await retrieval.retrieve(db, embed, query, { limit, project, visibleSpaces: visible });
      results = applySearchRelevanceGate(results, { minSimilarity, project, crossProjectMinSimilarity: recallCrossProjectBar });
      res.json({ results });
    } catch (err) {
      logAndSendInternalError(res, "search", err);
    }
  });

  // REST /recall-index — pushed recall index (#192). One recall logic for all
  // harnesses: CC UserPromptSubmit hook, Hermes/OC per-turn plugins. Returns a
  // compact index block (or null); exposure is recorded as shown_count ONLY
  // (#569: last_accessed is the use clock — fetches/enrich — never refreshed
  // by listing) and NOT access_count (that stays reserved for hicortex_get /
  // GET /memory — real use). {reset: true} clears the session's dedup state
  // (SessionStart/compaction).
  //
  // #476 Memory Precision: the route also wires the precision seams — the
  // factory's exposed embedPrompt (the per-request memo: the recorder
  // measures per-line similarity with ZERO extra embeds), the 24h-TTL
  // standing-context basis (lessons in /learnings order + identity only when
  // every known client is served — the redundancy reference), and the
  // fail-soft recorder. handleRecallIndex owns the fail-soft law: a
  // recording failure never touches the response.
  const standingContextBasis = createStandingContextBasis({
    // Lazy getters: identityClients is resolved at boot and stateDir is
    // assigned before the routes serve, but both land AFTER this provider is
    // created — read per cache rebuild (a config restart applies at the next
    // TTL), never captured once.
    clients: () => identityClients,
    identityDir: () => pathJoin(stateDir, "identity"),
  });
  app.post("/recall-index", async (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    // #833: an excluded caller's prompt is never embedded, recorded or answered —
    // the empty answer comes first, before any recall state is touched.
    // Validation, the reset branch, the wrapper and short-prompt answers and the
    // turn counter all run exactly as for any caller (handleRecallIndex); only the
    // retrieval and every recording are replaced by the empty answer.
    const gate = excludedVerdictOf(req);
    if (gate.verdict === "unreadable") { res.status(503).json({ error: "excluded list unreadable" }); return; }
    // Client-pushed project/privacy scoping (F1) rides through to retrieval,
    // which handles the filtered over-fetch itself. The search closure itself
    // lives in recall-index.ts (createRecallRetrieveFn): per-request prompt
    // embed memo (ONE embed for the blended + pure-prompt searches), the
    // session-intent centroid blend/EMA fold via retrieval.recallQueryVector
    // (#192 session-intent keying, 0.15.3), and the #324 pure-prompt branch
    // that searches unblended and touches no centroid state. Extracted so the
    // exact behavior is unit-testable without HTTP (blendQueryVector
    // precedent); this adapter stays thin.
    // #332: the optional body `agent` is the circle-membership gate — the
    // factory (built per request) carries it into retrieve() so the omit
    // happens at candidate-build time, not post-hoc. A client-declared
    // `privacy` body field remains ignored (0.16.x backcompat posture).
    // #642 AC-5: generalized to the visible SPACE set (requesterVisibleSpaces).
    const factory = createRecallRetrieveFn({
      db,
      registry: recallRegistry,
      embedFn: embed,
      visibleSpaces: requesterVisibleSpaces((req.body as Record<string, unknown> | null)?.agent),
    });
    const r = await handleRecallIndex(
      {
        db,
        excluded: gate.verdict === "excluded",
        registry: recallRegistry,
        retrieveFn: factory.retrieveFn,
        options: recallIndexOptions,
        precision: {
          promptEmbed: factory.embedPrompt,
          basis: standingContextBasis,
          recorder: recordRecallPush,
        },
      },
      req.body
    );
    res.status(r.status).json(r.body);
  });

  // REST /memory?id= — fetch one memory's full content (lazy-load counterpart
  // of /recall-index for REST clients: Hermes/OC plugins). Marks it as used.
  // Prefix ids resolve. 0.16.x: the `privacy` query param is accepted but
  // ignored (column is vestigial, never filtered). Logic in handleMemoryGet;
  // the #476 fetch recorder rides the same funnel (exactly one event per
  // fetch, shared with the MCP hicortex_get path).
  app.get("/memory", (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    // #833: an excluded caller reads the unknown-id answer (no strengthening, no fetch event);
    // a missing id is the same 400 a genuine caller gets.
    if (typeof req.query.id !== "string" || !req.query.id) { res.status(400).json({ error: "Missing 'id'" }); return; }
    if (excludedReadGate(req, res, () => void res.status(404).json({ error: `No memory with id ${typeof req.query.id === "string" ? req.query.id : ""}` }))) return;
    warnDeprecatedPrivacyParamIfPresent(req.query as Record<string, unknown>, "memory");
    // #332: the optional `agent` param is the circle-membership gate — a
    // confidential id fetched by a non-member answers 404 (before any
    // strengthening side effect, inside handleMemoryGet).
    // #642 AC-5: generalized to the visible SPACE set — a row of a space the
    // requester is not a member of answers 404 the same way.
    try {
      const r = handleMemoryGet(
        db,
        { id: req.query.id },
        { recordFetch: recordRecallFetch },
        { visibleSpaces: requesterVisibleSpaces(req.query.agent) },
      );
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "memory", err);
    }
  });

  // REST /recent — recent memories, optionally filtered by project.
  app.get("/recent", (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    if (excludedReadGate(req, res, () => void res.json(EXCLUDED_EMPTY.results()))) return;
    // #567: fold once (blank/non-string → undefined, the old truthiness
    // normalization folded in).
    const project = canonProject(req.query.project);
    // No hardcoded default: absent limit → the release-managed calibration
    // default (#408 — was the recentLimit config key).
    // 0.16.x: `privacy` query param accepted but ignored (vestigial column).
    // #332: the optional `agent` param is the circle-membership gate.
    // #642 AC-5: generalized to the visible SPACE set (requesterVisibleSpaces).
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    warnDeprecatedPrivacyParamIfPresent(req.query as Record<string, unknown>, "recent");
    const visible = requesterVisibleSpaces(req.query.agent);
    try {
      const results = retrieval.searchRecent(db, { project, limit, visibleSpaces: visible });
      res.json({ results });
    } catch (err) {
      logAndSendInternalError(res, "recent", err);
    }
  });

  // -------------------------------------------------------------------------
  // REST /identity — standing identity layer (0.12, spec 2026-07-12; renamed
  // from /context in 0.18 #264).
  //
  // GET  → { sections, updated_at, clients } read from <hicortex-home>/identity/.
  // PUT  → partial upsert of named sections (allowlisted names, atomic).
  //
  // This is NOT recall. The recall endpoint that previously held the /context
  // name is now /recent (§Naming). Stale-client tripwire: old recall callers
  // always send project/limit/privacy query params; identity-layer callers
  // never do — so those params on GET /identity return a loud, self-explaining
  // 400 instead of silently degrading recall to an empty {sections} response.
  //
  // Auth is the standard model (bearer; localhost bypass) via the shared
  // middleware — no special-casing here.
  // -------------------------------------------------------------------------
  // Thin adapters: all logic (tripwire, validation, allowlist, atomicity,
  // symlink safety, size warn) lives in the pure handlers in identity-store.ts,
  // which the tests exercise directly — no mirror-app drift.
  //
  // #264 backcompat: GET/PUT /context remain mounted BELOW as aliases that
  // route to the SAME handlers (Hermes/OC plugins and pre-0.18 clients keep
  // working unchanged). Both endpoints read/write the SAME identity dir.
  const identityDir = pathJoin(stateDir, "identity");

  app.get("/identity", (req, res) => {
    // #833: an unreadable list answers 503; an excluded caller's answer is the
    // empty one ONLY where the genuine handler would have answered 200 (an
    // invalid agent id or a recall-style query is the same 400 for everyone).
    const gate = excludedVerdictOf(req);
    if (gate.verdict === "unreadable") { res.status(503).json({ error: "excluded list unreadable" }); return; }
    try {
      // serveIdentityBody (#192 + #313): the ONE composition — synthetic
      // product-owned `memory` section, then the SECTION_PRECEDENCE wire
      // order. Shared with GET /context and the MCP hicortex_identity tool so
      // every surface serves byte-identical ordering.
      const r = serveIdentityBody(
        handleIdentityGet(identityDir, identityClients, req.query as Record<string, unknown>, identityAgents),
        memoryInstructionsEnabled,
      );
      if (gate.verdict === "excluded" && r.status === 200) { res.json(EXCLUDED_EMPTY.identity(gate.agent)); return; }
      // #653 roster-aware scope: the BARE (global) response carries the
      // observed-agents roster (#643 store — ids only, sanitized at intake)
      // so the editors can offer agent scopes beyond the override dirs.
      // Fail-soft by design: the store is advisory metadata, so a store error
      // OMITS the field rather than failing the identity read. /identity ONLY
      // — the /context backcompat alias below stays byte-stable for old
      // callers; consumers union this with the `agents` override map.
      const query = req.query as Record<string, unknown>;
      if (r.status === 200 && !("agent" in query) && db && r.body && typeof r.body === "object") {
        try {
          (r.body as Record<string, unknown>).observed_agents = listObservedAgents(db).map((row) => row.agent);
        } catch { /* advisory read — omit the field, keep the identity response */ }
      }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "identity", err);
    }
  });

  app.put("/identity", (req, res) => {
    try {
      // Reserved product section: never writable, loud error (no silent skip).
      const putSections = (req.body as { sections?: Record<string, unknown> } | null)?.sections;
      if (putSections && Object.keys(putSections).some((n) => isReservedSectionName(n))) {
        res.status(400).json({ error: `Section name '${MEMORY_SECTION_NAME}' is reserved for the product-owned memory instructions (config memoryInstructions to disable them)` });
        return;
      }
      const r = handleIdentityPut(identityDir, req.body, req.query as Record<string, unknown>, identityAgents);
      if (r.warn) console.warn(`[hicortex] ${r.warn}`);
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "identity", err);
    }
  });

  // #264 backcompat aliases: /context → /identity handlers (same dir, same
  // clients/agents). Kept indefinitely so external callers (the Hermes plugin,
  // pre-0.18 OC clients, operator scripts) never break. The dir is "identity"
  // in BOTH aliases — the rename + migration is server-side; clients see no
  // difference in behaviour, only the URL.
  app.get("/context", (req, res) => {
    const gate = excludedVerdictOf(req);
    if (gate.verdict === "unreadable") { res.status(503).json({ error: "excluded list unreadable" }); return; }
    try {
      // Same serveIdentityBody composition as GET /identity — the alias
      // serves byte-equal behaviour by construction.
      const r = serveIdentityBody(
        handleIdentityGet(identityDir, identityClients, req.query as Record<string, unknown>, identityAgents),
        memoryInstructionsEnabled,
      );
      if (gate.verdict === "excluded" && r.status === 200) { res.json(EXCLUDED_EMPTY.identity(gate.agent)); return; }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "context", err);
    }
  });

  app.put("/context", (req, res) => {
    try {
      const putSections = (req.body as { sections?: Record<string, unknown> } | null)?.sections;
      if (putSections && Object.keys(putSections).some((n) => isReservedSectionName(n))) {
        res.status(400).json({ error: `Section name '${MEMORY_SECTION_NAME}' is reserved for the product-owned memory instructions (config memoryInstructions to disable them)` });
        return;
      }
      const r = handleIdentityPut(identityDir, req.body, req.query as Record<string, unknown>, identityAgents);
      if (r.warn) console.warn(`[hicortex] ${r.warn}`);
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "context", err);
    }
  });

  // PUT /identity/mode — switch ONE agent's identity scope (#423 phase 3).
  // No /context/mode alias: this is a NEW endpoint with no legacy callers.
  //
  // Single-writer discipline: the daemon's boot-time identityAgents map is
  // normally read-once-at-boot — THIS route is the one live writer. The
  // adapter reads the FRESH config (not the boot snapshot) so two switches in
  // a row can never drop each other's writes, then on success (1) persists
  // the merged map as config `identityAgents` (survives restarts) and (2)
  // sets the module-level map to the SAME map — the switch is live on the
  // very next GET /identity?agent= (applies: "immediate"). Externally
  // hand-edited config still needs a restart (pre-existing posture). Note
  // the interplay: PUT /identity's black-hole guard 409s section writes while
  // config forces off/global — switching to 'override' here first unblocks
  // section editing. Bearer-only (standard auth middleware, no exemption).
  app.put("/identity/mode", (req, res) => {
    try {
      const fresh = readConfigFile(stateDir) ?? {};
      const r = handleIdentityModePut(
        identityDir,
        req.body ?? null,
        req.query as Record<string, unknown>,
        resolveIdentityAgentsConfig(fresh).agents,
      );
      if (r.status === 200 && r.agents) {
        const merged = r.agents;
        persistConfigUpdates(pathJoin(stateDir, "config.json"), { identityAgents: merged });
        identityAgents = merged;
      }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "identity/mode", err);
    }
  });

  // GET/PUT /confidential/marker-key — ONE-COMMAND marker-key provisioning
  // (#616). The pair behind `hicortex confidential`'s fetch-or-generate flow:
  // GET answers the EFFECTIVE key (the boot-resolved module var — the value
  // markers must carry) so a second machine reuses it instead of minting a
  // second key; PUT registers a generated/chosen key (first machine, or
  // rotation). Scoped to THIS key only — not a general config API (AC-4).
  //
  // Single-writer discipline, the PUT /identity/mode pattern: the key is
  // normally resolved once at boot, and THIS route is the one live writer.
  // On a successful PUT the adapter (1) persists through persistConfigUpdates
  // (survives restarts, unrelated keys untouched) and (2) assigns the
  // module-level confidentialMarkerKey to the SAME value — a rotation bites
  // at the NEXT /distill intake with no restart, where an old-marker relay
  // flips to standard + the #615 refusal warn. A PUT under the
  // HICORTEX_CONFIDENTIAL_MARKER_KEY env override 409s (the env would shadow
  // the write — no no-op success; the rule lives in the pure handler).
  // Bearer-only: the standard auth middleware above, no exemption — the key
  // is the confidential circle's secret, fetchable by token (the #616
  // accepted trade-off). Pure handlers in marker-key-api.ts.
  app.get("/confidential/marker-key", (_req, res) => {
    const r = handleMarkerKeyGet(confidentialMarkerKey);
    res.status(r.status).json(r.body);
  });
  app.put("/confidential/marker-key", (req, res) => {
    try {
      const r = handleMarkerKeyPut(req.body ?? null, process.env.HICORTEX_CONFIDENTIAL_MARKER_KEY);
      if (r.status === 200 && r.key !== undefined) {
        persistConfigUpdates(pathJoin(stateDir, "config.json"), { confidentialMarkerKey: r.key });
        confidentialMarkerKey = r.key;
        // One line, never the key value — the operator sees THAT the key
        // rotated, not WHAT it is (same discipline as the CLI output).
        console.log(
          "[hicortex] confidentialMarkerKey set — the next delivery with a matching marker stamps confidential; " +
          "markers carrying a previous key now stamp standard"
        );
      }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "confidential/marker-key", err);
    }
  });

  // GET /spaces + PUT /spaces/assign + PUT /spaces/unassign — the #642 AC-10
  // admin API behind the dashboard's space management (and the CLI). The
  // #662 management verbs (POST create, PATCH edit, DELETE, POST …/rename)
  // and the #668 archive/unarchive pair mount just below through
  // createSpacesAdminRoutes — one API, every write
  // live. GET assembles the resolved spaces, per-space memory/lesson/queue
  // counts (spaceRowCounts — the same assembly fleet.spaces uses; NULL/''/
  // 'standard' count under 'standard', which is never listed), the observed unassigned agents
  // (first-prompt discovery, AC-11), whether each space's work has a model
  // (the EFFECTIVE client: boot spaceClients, or the confidential fields for
  // the reserved id), and the edition limit. The PUTs run the pure handlers
  // (spaces-api.ts) against a FRESH config read, persist ONLY the `spaces`
  // key through persistConfigUpdates, then LIVE RE-RESOLVE — resolveSpaces
  // over the merged config reassigns resolvedSpaces/spaceById, so the read
  // gate flips on the NEXT request, no restart (the marker-key live-assign
  // precedent; boot and these routes are the only writers). The per-space
  // LLM maps (spaceClients/spaceConfigs) are NOT re-resolved by THESE two:
  // they edit members lists only, and a space's llm config comes from the
  // entry's llm* fields or llmConfidential*, neither of which they write.
  // (The #662 factory's applyLive does rebuild them — it changes the SET of
  // spaces.) Server-mode only by construction — the routes exist only on
  // this daemon. Bearer-only: the standard auth middleware above, no
  // exemption (writable by any token holder — inherent to the single-token
  // model, #642).
  app.get("/spaces", (_req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    try {
      const llmConfigured = new Set<string>();
      for (const s of resolvedSpaces) {
        // #668: an ARCHIVED space's work does not run (its client is null by
        // design, its drain items hold) — "configured" means the work runs.
        if (isArchivedSpace(s)) continue;
        if (s.id === "confidential") {
          if (confidentialLlm) llmConfigured.add(s.id);
        } else if (spaceClients.get(s.id)) {
          llmConfigured.add(s.id);
        }
      }
      // AC-P8 (PR P): the lease — the limits' input — is read only when the
      // predicate said the limits are in force; while they are off the lease
      // changes nothing and is not read at all.
      const spacesEnforced = enforcementOn();
      const r = handleSpacesGet({
        spaces: resolvedSpaces,
        // The same count assembly fleet.spaces uses (spaceRowCounts) — one
        // answer for what a space holds, incl. its lessons subset.
        counts: spaceRowCounts(db),
        observed: listObservedAgents(db),
        llmConfigured,
        // #668: the ACTIVE count — archived spaces do not count against the
        // cap. #688 step 1: the ONE resolver carries both numbers — the
        // active-agent count (activeAgentIds, windowed) beside the space
        // count; the caps ride as the edition's real numbers (LIMITS_ENFORCED
        // is true since the 0.30 flip), null while the limits are not in force.
        // #688 step 2: the verified lease's claims join as the lease input
        // (one file read + one signature check; null while keyless) — a
        // verified lease changes the caps on the wire.
        limits: resolveEditionLimits({
          activeAgentCount: activeAgentIds(db).size,
          activeSpaceCount: activeSpaces(resolvedSpaces).length,
          // PR T2: the lease read model reads the CONFIGURATION home —
          // where the commands write the lease and the key — never the
          // database's directory. PR P: read only when enforced.
          lease: spacesEnforced ? currentLeaseClaims(hicortexHome()) : null,
          // PR O: the predicate's answer beside the lease — the caps
          // reported are the caps in force.
          enforced: spacesEnforced,
        }),
      });
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, "spaces", err);
    }
  });

  const spacesWriteHandler = (verb: "assign" | "unassign") => (req: express.Request, res: express.Response): void => {
    try {
      const fresh = readConfigFile(stateDir) ?? {};
      const r = verb === "assign"
        ? handleSpacesAssign(req.body ?? null, fresh)
        : handleSpacesUnassign(req.body ?? null, fresh);
      if (r.patch && r.applied) {
        const merged = persistConfigUpdates(pathJoin(stateDir, "config.json"), r.patch);
        // LIVE RE-RESOLVE — the read gate + intake stamping flip on the next
        // request (resolvedSpaces is what requesterVisibleSpaces and
        // deriveIntakeSpace read; spaceById feeds the known-set boundary).
        const reResolved = resolveSpaces(merged);
        resolvedSpaces = reResolved.spaces;
        spaceById = reResolved.byId;
        console.log(
          `[hicortex] spaces: ${verb} '${r.applied.agent}' ${verb === "assign" ? "to" : "from"} ` +
          `space '${r.applied.space}' — applied live (persisted to config.json)`
        );
      }
      res.status(r.status).json(r.body);
    } catch (err) {
      logAndSendInternalError(res, `spaces/${verb}`, err);
    }
  };
  app.put("/spaces/assign", spacesWriteHandler("assign"));
  app.put("/spaces/unassign", spacesWriteHandler("unassign"));

  // #669 (PR A): the excluded list — folders and agents that are never part of
  // memory. GET serves it (the capturing clients fetch it before every run);
  // PUT add/remove run the pure planners (exclusions.ts) against a FRESH config
  // read and persist ONLY the `excluded` key through persistConfigUpdates. No
  // re-resolve step: /distill and /ingest read the list per request, so a write
  // is in force on the very next delivery. Bearer-only like /spaces (writable
  // by any token holder — the single-token model), server mode by construction.
  const excludedRoutes = createExcludedRoutes({
    readExclusions: () => readExclusionsFromFile(pathJoin(stateDir, "config.json")),
    readConfig: () => readConfigFile(stateDir),
    persist: (patch) => persistConfigUpdates(pathJoin(stateDir, "config.json"), patch),
  });
  app.get("/excluded", excludedRoutes.get);
  // #833: the server's own matcher answering for a client that cannot carry one
  // (the standalone Pi and opencode files): {excluded: bool} for a workspace path
  // and/or agent id. 503 when the list is unreadable (the client then injects and
  // sends nothing). Reads only — nothing is recorded.
  app.get("/excluded/check", (req, res) => {
    try {
      const caller = callerOf(req.query);
      const verdict = gateCaller(readExclusionsFromFile(pathJoin(stateDir, "config.json")), caller);
      if (verdict === "unreadable") {
        res.status(503).json({ error: "excluded list unreadable" });
        return;
      }
      res.json({ excluded: verdict === "excluded" });
    } catch (err) {
      logAndSendInternalError(res, "excluded/check", err);
    }
  });
  app.put("/excluded/add", excludedRoutes.add);
  app.put("/excluded/remove", excludedRoutes.remove);

  // #662: the create / edit / delete / rename-id routes — the daemon mounts
  // the exported factory below with its real seams; tests import the SAME
  // factory and inject through the same parameters (no mirrored glue).
  const spacesAdmin = createSpacesAdminRoutes({
    stateDir,
    db: () => db,
    readConfig: () => readConfigFile(stateDir),
    persist: (patch) => persistConfigUpdates(pathJoin(stateDir, "config.json"), patch),
    // #688 step 4 (PR O): the admin routes' limits source through the ONE
    // projection with the configuration home's lease and the predicate's
    // answer — a key-holding installation is refused at ITS caps, not at
    // Community's, and every surface agrees. resolveSpacesLimit (no lease,
    // the switch's own value) remains the pure default for every other
    // caller and its output is unchanged.
    limits: (used: number) => {
      // AC-P8 (PR P): the predicate first, the lease read only when the
      // limits are in force — while they are off the lease changes nothing
      // here and is not read.
      const enforced = enforcementOn();
      return spacesLimitProjection({ used, lease: enforced ? currentLeaseClaims(hicortexHome()) : null, enforced });
    },
    // LIVE RE-RESOLVE + the per-space LLM maps: these verbs change the SET
    // of spaces (a created space needs a client, a deleted/renamed one must
    // leave the maps), so unlike assign/unassign they rebuild them —
    // object construction only, no I/O. SURVIVING spaces whose effective
    // config did not change keep their client object (carrySpaceLlmClients):
    // a recreated client would reset its breaker / single-flight state on an
    // unrelated create. TWO-PHASE: phase 1 computes the whole state
    // (computeSpacesLiveState), phase 2 assigns all four module vars — only
    // after the whole computation succeeded, so a throw can never leave the
    // spaces ahead of the clients.
    applyLive: (merged) => {
      const next = computeSpacesLiveState(merged, spaceClients, spaceConfigs, confidentialBuilt);
      resolvedSpaces = next.spaces;
      spaceById = next.byId;
      spaceClients = next.clients;
      spaceConfigs = next.configs;
    },
  });
  app.post("/spaces", spacesAdmin.create);
  app.patch("/spaces/:id", spacesAdmin.patch);
  app.delete("/spaces/:id", spacesAdmin.remove);
  app.post("/spaces/:id/rename", spacesAdmin.rename);
  // #668: archive / unarchive — the third outcome beside move and delete.
  app.post("/spaces/:id/archive", spacesAdmin.archive);
  app.post("/spaces/:id/unarchive", spacesAdmin.unarchive);

  // REST /distill — canonical capture endpoint (0.9.0+).
  // Every machine (including the server itself) POSTs denoised session text here.
  // The server distills, embeds, stores. Body limit: see `distillBodyLimitMb`
  // (default 25 MB self-hosted / 5 MB hosted); oversized → 413 (#7).
  //
  // Accepts text (string, preferred nightly path) OR messages (array, legacy).
  // Performs session-level dedup when session_id is present without segment_id.
  // Uses cached detectChunkSize per endpoint so the probe runs once per boot.
  app.post("/distill", createDistillHandler({
    // Live module state, read at REQUEST time (getters — never a boot
    // snapshot): the admin write routes and the marker-key rotation
    // re-resolve these in place (#662, #616), and a delivery is judged by
    // the CURRENT values.
    get db() { return db; },
    get llm() { return llm; },
    get llmConfig() { return llmConfig; },
    get confidentialLlm() { return confidentialLlm; },
    get confidentialLlmConfig() { return confidentialLlmConfig; },
    get spaceClients() { return spaceClients; },
    get spaceConfigs() { return spaceConfigs; },
    get resolvedSpaces() { return resolvedSpaces; },
    get spaceById() { return spaceById; },
    get confidentialMarkerKey() { return confidentialMarkerKey; },
    // Boot-stable values.
    distillQueueEnabled,
    stateDir,
    // The per-process helpers the boot function holds today, handed in —
    // the handler module creates nothing at import (#761).
    chunkSizeCache,
    resolveDistillProbeGate,
    warnLimitSkippedAgent,
    canonProject,
    readConfigFile,
  }));

  // -------------------------------------------------------------------------
  // REST /update — update a memory (and re-embed when content changes).
  //
  // NOTE for #124: this endpoint returns the clean {updated: true, id} JSON
  // shape that the future /viz surface can consume directly — no MCP wrapping.
  // -------------------------------------------------------------------------
  app.post("/update", async (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    // NOTE (#332): `privacy` is no longer a writable field — classification is
    // server-derived at intake and changed only by the `hicortex
    // backfill-privacy` command. A body privacy field is ignored (kept out
    // of the destructure so the intent is structural).
    const { id, content, project, memory_type } = req.body ?? {};
    if (!id || typeof id !== "string") {
      res.status(400).json({ error: "Missing or invalid 'id' field" });
      return;
    }

    // #671: the seam resolves BEFORE the id — requesterVisibleSpaces records
    // the agent sighting, so a missing and a hidden id must record
    // identically (the probe must not leave a trace exactly when the probed
    // id exists; the /memory route's seam-first order).
    const visible = requesterVisibleSpaces(req.query.agent);
    const fullId = resolveMemoryId(db, id);
    if (!fullId) {
      res.status(404).json({ error: `Memory not found: ${id}` });
      return;
    }

    // #671: a memory the caller may not see IS a memory that does not exist
    // — the space check rides the same seam the read routes use (`?agent=`)
    // and answers the EXACT 404 an unknown id gets, BEFORE the
    // absorbed/archived refusals: no id prefix, no space name, no 409
    // distinguishes a hidden row from a missing one. The one helper
    // (hiddenMemoryRefusal) owns the contract — the sentence is this route's
    // own unknown-id text, never composed here.
    const target = storage.getMemory(db, fullId);
    const hidden = hiddenMemoryRefusal(target?.privacy ?? "standard", visible, `Memory not found: ${id}`);
    if (hidden) {
      res.status(404).json({ error: hidden });
      return;
    }

    // #384: an absorbed memory is invisible evidence — updating its content
    // would re-embed and resurrect a row the store deliberately folded into a
    // corrected target. Roll back the absorbing rewrite first.
    if (target?.status === "absorbed") {
      res.status(409).json({
        error: `Memory ${fullId.slice(0, 8)} is absorbed (folded into a corrected memory) — roll back the absorbing rewrite first (hicortex history --rollback)`,
      });
      return;
    }

    // #668: a row in an ARCHIVED space is frozen — refuse beside the absorbed
    // guard, before any write (same posture, same 409, the space named).
    const archivedReason = archivedSpaceRefusal(target?.privacy, archivedSpacesNow());
    if (archivedReason) {
      res.status(409).json({ error: `Memory ${fullId.slice(0, 8)}: ${archivedReason}` });
      return;
    }

    const fields: Record<string, unknown> = {};
    if (content !== undefined) fields.content = content;
    // #567: fold — a blank-after-fold label becomes SQL NULL (a whitespace
    // label is junk), never a stored variant.
    if (project !== undefined) fields.project = canonicalizeProject(project, projectAliases);

    // Validate + normalize memory_type BEFORE adding to `fields` so the
    // empty-fields check below correctly counts a memory_type-only update.
    const validTypes = ACCEPTED_MEMORY_TYPES;
    if (memory_type !== undefined && !validTypes.includes(memory_type)) {
      res.status(400).json({ error: `Invalid memory_type: ${memory_type}` });
      return;
    }
    // Normalize legacy raw enum (fact/episode/decision/lesson) to the
    // canonical term the DB stores (knowledge/experience/decisions/learnings).
    // Canonical values pass through unchanged.
    if (memory_type !== undefined) fields.memory_type = normalizeMemoryType(memory_type);

    if (Object.keys(fields).length === 0) {
      res.status(400).json({ error: "No fields to update" });
      return;
    }

    try {
      storage.updateMemory(db, fullId, fields);

      // Re-embed when content changes
      if (content !== undefined) {
        const embedding = await embed(content);
        db.prepare("DELETE FROM memory_vectors WHERE id = ?").run(fullId);
        db.prepare("INSERT INTO memory_vectors (id, embedding) VALUES (?, ?)").run(
          fullId,
          Buffer.from(embedding.buffer)
        );
      }

      res.json({ updated: true, id: fullId });
    } catch (err) {
      res.status(500).json({ error: "Update failed" });
      console.error(`[hicortex] /update: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  });

  // -------------------------------------------------------------------------
  // REST /enrich — owner corroboration (#423 phase 3).
  //
  // An enrich is EVIDENCE ABOUT IMPORTANCE: it bumps corroboration_count and
  // base_strength (+the calibration delta, capped at 1.0) — the same anchor
  // the nightly's LLM scoring writes. It must NOT touch
  // access_count (reserved for real recall use) or shown_count (index
  // exposure) — faking either corrupts the uses-per-showing adoption metric.
  // Never a stage write: stages are derived presentation (the E-reframe).
  // An absorbed memory is invisible evidence and cannot be corroborated
  // (409, same posture as /update).
  // -------------------------------------------------------------------------
  app.post("/enrich", (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    const { id } = req.body ?? {};
    if (!id || typeof id !== "string") {
      res.status(400).json({ error: "Missing or invalid 'id' field" });
      return;
    }
    // #833: an excluded caller reads the unknown-id answer below and corroborates
    // nothing; an unreadable list is the same 503 as everywhere.
    const callerGate = excludedVerdictOf(req);
    if (callerGate.verdict === "unreadable") { res.status(503).json({ error: "excluded list unreadable" }); return; }

    // #671: the /update space check, with the seam resolved BEFORE the id
    // (a missing and a hidden id record identically). The one helper owns
    // the contract — the sentence is this route's own unknown-id text.
    const visible = requesterVisibleSpaces(req.query.agent);
    const fullId = callerGate.verdict === "excluded" ? null : resolveMemoryId(db, id);
    if (!fullId) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    const target = storage.getMemory(db, fullId);
    const hidden = hiddenMemoryRefusal(target?.privacy ?? "standard", visible, "Memory not found");
    if (hidden) {
      res.status(404).json({ error: hidden });
      return;
    }

    // Same absorbed guard as /update: corroborating an invisible row would
    // strengthen evidence the store deliberately folded into another memory.
    if (target?.status === "absorbed") {
      res.status(409).json({ error: "Memory is absorbed — invisible evidence cannot be corroborated" });
      return;
    }

    // #668: a row in an ARCHIVED space is frozen — an enrich writes
    // corroboration_count + base_strength; refuse beside the absorbed guard.
    const archivedReason = archivedSpaceRefusal(target?.privacy, archivedSpacesNow());
    if (archivedReason) {
      res.status(409).json({ error: `Memory ${fullId.slice(0, 8)}: ${archivedReason}` });
      return;
    }

    try {
      const r = storage.enrichMemory(db, fullId, new Date().toISOString());
      if (!r) {
        res.status(404).json({ error: "Memory not found" });
        return;
      }
      res.status(200).json({ id: fullId, corroboration_count: r.corroborationCount, base_strength: r.baseStrength });
    } catch (err) {
      logAndSendInternalError(res, "enrich", err);
    }
  });

  // -------------------------------------------------------------------------
  // REST /delete — permanently delete a memory and its links.
  //
  // NOTE for #124: returns {deleted: true, id} — clean JSON for future /viz.
  // -------------------------------------------------------------------------
  app.post("/delete", async (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    const { id } = req.body ?? {};
    if (!id || typeof id !== "string") {
      res.status(400).json({ error: "Missing or invalid 'id' field" });
      return;
    }

    // #671: the seam resolves BEFORE the id (a missing and a hidden id
    // record identically), and the one helper owns the not-found contract —
    // the sentence is this route's own unknown-id text, before the archived
    // refusal below.
    const visible = requesterVisibleSpaces(req.query.agent);
    const fullId = resolveMemoryId(db, id);
    if (!fullId) {
      res.status(404).json({ error: `Memory not found: ${id}` });
      return;
    }
    const memory = storage.getMemory(db, fullId);
    const hidden = hiddenMemoryRefusal(memory?.privacy ?? "standard", visible, `Memory not found: ${id}`);
    if (hidden) {
      res.status(404).json({ error: hidden });
      return;
    }

    // #668: a row in an ARCHIVED space is frozen — a delete would destroy
    // what archive promised to keep. Refuse before the delete (the #384
    // absorbed posture; /delete had no absorbed guard, so this is its first
    // pre-write refusal — 409, the space named).
    const archivedReason = archivedSpaceRefusal(memory?.privacy, archivedSpacesNow());
    if (archivedReason) {
      res.status(409).json({ error: `Memory ${fullId.slice(0, 8)}: ${archivedReason}` });
      return;
    }

    try {
      storage.deleteMemory(db, fullId);
      res.json({ deleted: true, id: fullId });
    } catch (err) {
      res.status(500).json({ error: "Delete failed" });
      console.error(`[hicortex] /delete: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  });

  // -------------------------------------------------------------------------
  // REST /index — knowledge domain index (same payload as hicortex_index MCP).
  //
  // NOTE (#124): /viz consumes this JSON surface. Keep the response shape
  // clean: {domains} or {projects} fallback.
  // -------------------------------------------------------------------------
  app.get("/index", (_req, res) => {
    try {
      const state = loadState(stateDir);
      const moduleIndex = state.moduleIndex;
      if (moduleIndex && moduleIndex.domains && moduleIndex.domains.length > 0) {
        // domains[].memoryCount = PRIMARY-tag counts (unchanged). tagCounts is
        // additive: total assignments per tag across memory_tags (multi-label
        // breadth, incl. secondary tags). Absent when no tags exist yet.
        let tagCounts: Record<string, number> | undefined;
        if (db) {
          const tagRows = db.prepare(
            "SELECT tag, COUNT(*) as cnt FROM memory_tags GROUP BY tag ORDER BY cnt DESC",
          ).all() as Array<{ tag: string; cnt: number }>;
          if (tagRows.length > 0) {
            tagCounts = {};
            for (const r of tagRows) tagCounts[r.tag] = r.cnt;
          }
        }
        res.json(tagCounts ? { domains: moduleIndex.domains, tagCounts } : { domains: moduleIndex.domains });
        return;
      }
      // Fallback: flat project counts when moduleIndex is not yet built
      if (!db) { res.json({ domains: [] }); return; }
      const rows = db.prepare(
        "SELECT project, COUNT(*) as cnt FROM memories WHERE project IS NOT NULL GROUP BY project ORDER BY cnt DESC LIMIT 20"
      ).all() as Array<{ project: string; cnt: number }>;
      res.json({ projects: rows.map((r) => ({ name: r.project, count: r.cnt })) });
    } catch (err) {
      logAndSendInternalError(res, "index", err);
    }
  });

  // -------------------------------------------------------------------------
  // REST /graph — knowledge graph query (same operations as hicortex_graph MCP).
  //
  // Supported ops: neighbors, hubs, path, export
  //   GET /graph?op=neighbors&id=<id>&limit=10&relationship=<rel>
  //   GET /graph?op=hubs&limit=10&domain=<domain>
  //   GET /graph?op=path&id=<from>&target_id=<to>
  //   GET /graph?op=export&domain=&type=&tag=&minStrength=&limit=  (#124: /viz data;
  //     tag= filters to nodes CARRYING the tag at any weight — graded-schema spec)
  //
  // NOTE (#124): this endpoint is the JSON surface consumed by /viz — op=export
  // returns the full {nodes, edges, domains, types, meta} payload the page
  // renders. The response shapes are intentionally clean ({results} for
  // neighbors/path, {hubs} for hubs) — do not add MCP-style text formatting.
  // -------------------------------------------------------------------------
  app.get("/graph", (req, res) => {
    if (!db) { res.status(503).json({ error: "Server not initialized" }); return; }
    const op = typeof req.query.op === "string" ? req.query.op : "";
    const VALID_OPS = ["neighbors", "hubs", "path", "export"];
    if (!VALID_OPS.includes(op)) {
      res.status(400).json({ error: `Invalid op: must be one of ${VALID_OPS.join(", ")}` });
      return;
    }
    // #833: the content-bearing ops answer empty for an excluded caller; op=export
    // stays ungated (it feeds /viz, which carries no caller).
    if (op !== "export" && excludedReadGate(req, res, () => void res.json(EXCLUDED_EMPTY.graph(op)))) return;

    const rawLimit = req.query.limit ? Number(req.query.limit) : undefined;
    // Floor + minimum 1: negative/fractional values would otherwise reach SQL
    // LIMIT (negative = unlimited in SQLite; fractional = binding error).
    const resultLimit = rawLimit && Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 10;
    const filterDomain = typeof req.query.domain === "string" && req.query.domain ? req.query.domain : undefined;
    const filterRelationship = typeof req.query.relationship === "string" && req.query.relationship ? req.query.relationship : undefined;
    // #332: the optional `agent` param gates neighbors/hubs/path (the
    // content-bearing ops). op=export stays UNGATED — it feeds /viz, which
    // is deliberately ungated (a show-confidential toggle is a separate
    // later item).
    // #642 AC-5: generalized to the visible SPACE set — non-visible rows are
    // omitted from every op's content, and a non-visible center/endpoint id
    // reads as not found.
    const visible = requesterVisibleSpaces(req.query.agent);
    // A non-visible endpoint/center id is invisible — same 404 contract as
    // GET /memory (existence is not revealed; the 404 fires BEFORE any side
    // effect — there is none on this route, the contract is the shape).
    const visibleId = (id: string): boolean => {
      const row = db!.prepare("SELECT privacy FROM memories WHERE id = ?").get(id) as { privacy: string | null } | undefined;
      return isVisiblePrivacy(row?.privacy ?? "standard", visible);
    };

    try {
      if (op === "neighbors") {
        const idParam = typeof req.query.id === "string" ? req.query.id : "";
        if (!idParam) { res.status(400).json({ error: "id is required for neighbors operation" }); return; }
        const resolvedId = resolveMemoryId(db, idParam);
        if (!resolvedId || !visibleId(resolvedId)) { res.status(404).json({ error: `Memory not found: ${idParam}` }); return; }
        const neighbors = getNeighbors(db, resolvedId, resultLimit, filterRelationship, { visibleSpaces: visible });
        res.json({ results: neighbors });
        return;
      }

      if (op === "hubs") {
        let hubs = detectHubs(db, 2, 3, { visibleSpaces: visible });
        if (filterDomain) {
          hubs = hubs.filter((h) => h.domain === filterDomain || h.project === filterDomain);
        }
        res.json({ hubs: hubs.slice(0, resultLimit) });
        return;
      }

      if (op === "path") {
        const fromParam = typeof req.query.id === "string" ? req.query.id : "";
        const toParam = typeof req.query.target_id === "string" ? req.query.target_id : "";
        if (!fromParam || !toParam) {
          res.status(400).json({ error: "id and target_id are required for path operation" });
          return;
        }
        const fromId = resolveMemoryId(db, fromParam);
        const toId = resolveMemoryId(db, toParam);
        if (!fromId || !toId || !visibleId(fromId) || !visibleId(toId)) { res.status(404).json({ error: "One or both memory IDs not found" }); return; }
        const path = shortestPath(db, fromId, toId, 5, { visibleSpaces: visible });
        res.json({ path: path ?? null });
        return;
      }

      if (op === "export") {
        const filterType = typeof req.query.type === "string" && req.query.type ? req.query.type : undefined;
        const filterTag = typeof req.query.tag === "string" && req.query.tag ? req.query.tag : undefined;
        let minStrength: number | undefined;
        if (req.query.minStrength !== undefined) {
          const v = Number(req.query.minStrength);
          if (!Number.isFinite(v) || v < 0 || v > 1) {
            res.status(400).json({ error: "minStrength must be a number between 0 and 1" });
            return;
          }
          minStrength = v;
        }
        // Export has its own default (EXPORT_DEFAULT_LIMIT) — the shared
        // resultLimit default of 10 is for neighbors/hubs. exportGraph clamps
        // to EXPORT_MAX_LIMIT.
        const exportLimit = rawLimit && Number.isFinite(rawLimit) ? rawLimit : EXPORT_DEFAULT_LIMIT;
        res.json(exportGraph(db, {
          domain: filterDomain,
          type: filterType,
          tag: filterTag,
          minStrength,
          limit: exportLimit,
        }));
        return;
      }
    } catch (err) {
      logAndSendInternalError(res, "graph", err);
    }
  });

  // -------------------------------------------------------------------------
  // GET /viz — knowledge-graph visualization page (#124).
  //
  // Self-contained HTML (inline CSS/JS, zero external requests) served from
  // assets/viz.html. Fetches /graph?op=export from its own origin. The page
  // SHELL is public (exempted in createAuthMiddleware, like /health — it
  // carries no data); the /graph data fetch is bearer-only. The page collects
  // the token client-side: ?token= URL param (stripped on load) or an in-page
  // prompt on 401, persisted in localStorage.
  // -------------------------------------------------------------------------
  app.get("/viz", vizHandler());

  // GET /viz/vendor/:file — pinned renderer bundles for the /viz page (#139).
  //
  // STRICT allowlist (VIZ_VENDOR_FILES in viz.ts): only the exact vendored
  // filenames are served; everything else is 404. Public like the /viz shell
  // (static third-party code from the npm tarball, no data) — the exemption
  // lives in createAuthMiddleware next to the /viz one.
  app.get("/viz/vendor/:file", vizVendorHandler());

  // GET /dashboard — view-only analytics + Customization drawer page (#224;
  // the identity layer's editor surface moved in here in #653, and the
  // standalone /identity/ui page was removed in #659 — the drawer is the only
  // editor; GET/PUT /identity below stay the data contract).
  //
  // Self-contained HTML (inline CSS/JS, hand-rolled inline SVG charts, zero
  // external requests) served from assets/dashboard.html. Fetches
  // /dashboard/data from its own origin. The page SHELL is public (exempted
  // in createAuthMiddleware, like /viz — it carries no data);
  // the /dashboard/data fetch is bearer-only (localhost bypass). The page
  // collects the token client-side: ?token= URL param (stripped on load) or an
  // in-page prompt on 401, persisted in localStorage.
  app.get("/dashboard", dashboardHandler());

  // GET /dashboard/data — the metric payload (series, composition, digest).
  // Bearer-only (the auth middleware is installed at app boot); no separate
  // exemption. The handler lives in src/dashboard.ts (pure); this is the thin
  // express adapter that injects the live db + config. Read-only like every
  // /dashboard/data GET; the dashboard surface's deliberately narrow
  // mutation set lives in the scoped PUTs below (model settings #422,
  // capture-pause #423, quality verdict #578).
  app.get("/dashboard/data", dashboardDataHandler(
    () => db!,
    () => readConfigFile(stateDir),
    // #688 step 2: the same ONE lease read model GET /spaces uses — one
    // clock, one source of truth; a verified lease changes the caps on the wire.
    // PR P (AC-P8): the handler asks for the lease only when the predicate
    // said the limits are in force — while they are off this getter is
    // never called.
    () => currentLeaseClaims(hicortexHome()),
    // PR O: the predicate's answer beside the lease — the dashboard reports
    // the caps in force.
    () => enforcementOn(),
    // PR P: the licence block — the ONE read model's object, read per
    // request with no cache that outlives it. The coordinator's rule lets
    // THIS endpoint (and /account) read the licence facts whatever the
    // limits' state; the LIMITS' lease read above stays lazy regardless.
    () => gatherLicenseStatus({ db: () => db }),
  ));

  // GET /dashboard/field — the console flight-field payload (#409/#421
  // Phase 1): the whole live store as minimal fields (titles ≤100 via the
  // production memoryTitle, derived stage + effective strength, no content
  // bodies) plus every link edge {a, b, rel}. Bearer-only (auth middleware,
  // no shell exemption — it carries data); localhost bypass applies. Handler
  // + gzip adapter live in src/dashboard.ts next to its /data sibling; the
  // field is one row per memory, so Accept-Encoding: gzip clients get the
  // compressed wire form.
  app.get("/dashboard/field", dashboardFieldHandler(
    () => db!,
  ));

  // GET /dashboard/events?days=N — the console replay ledger (#409/#421
  // Phase 1): night-resolution synthesis over existing tables (created_at /
  // memory_history / dedup_log / memory_links; no schema change, no
  // event-sourcing store). ids only. Bearer-only like /dashboard/field;
  // localhost bypass applies.
  app.get("/dashboard/events", dashboardEventsHandler(
    () => db!,
  ));

  // GET/PUT /dashboard/model — the console's model-settings surface (#422
  // Phase 2): the ONE scoped writer on the dashboard (view-only everywhere
  // else). GET echoes the config's model knobs raw (null = unset) + the
  // boot-resolved provider from the daemon's in-memory llmConfig; api_key_set
  // carries ONLY the key's presence — no key material on the wire, ever. PUT
  // validates an allowlisted subset (null clears a config key) and persists
  // via init.ts persistConfigUpdates — strict load, so a malformed config.json
  // throws → 500 with the file untouched. Bearer-only (auth middleware, no
  // shell exemption — it carries install config); localhost bypass applies.
  // Applies on restart: the daemon resolves config at boot (llmConfig is the
  // boot snapshot; the card footnotes this).
  // #514: hosted mode additionally rejects backend/base_url/api_key on the
  // PUT (the hosting service owns the endpoint and credentials) and the GET
  // echoes managed:true; the boot-resolved hostedMode threads to BOTH
  // handlers. Self-hosted behavior is unchanged.
  app.get("/dashboard/model", dashboardModelGetHandler(
    () => readConfigFile(stateDir),
    () => llmConfig,
    hostedMode,
  ));
  app.put("/dashboard/model", dashboardModelPutHandler(
    (updates) => persistConfigUpdates(pathJoin(stateDir, "config.json"), updates),
    () => llmConfig,
    hostedMode,
  ));

  // PUT /dashboard/capture-pause — the console's pause/resume toggle (#423
  // phase 3, D3). Body {machine?, harness, paused}: a pause makes /distill
  // 200-skip the bundle's posts — deliberate NON-capture, the sessions are
  // not backfilled (the client cursor advances on the 200, by design). The
  // effect is IMMEDIATE — no restart — because the /distill handler reads the
  // capture_pauses table on every post. Bearer-only like /dashboard/model
  // (auth middleware, no shell exemption — it mutates operator state);
  // localhost bypass applies. Handler + adapter live in src/dashboard.ts.
  app.put("/dashboard/capture-pause", dashboardCapturePausePutHandler(
    () => db!,
  ));

  // GET /dashboard/quality/contested — the #578 quality drawer's contested
  // slice: auto-graded verdict rows below the (render-edge) confidence threshold,
  // least-confident first, with the index line AS PUSHED re-rendered through
  // the shared formatIndexLine + the stored prompt excerpt. LAZY + paginated
  // (?limit= default 20 cap 100, ?offset=) so grading data stays out of the
  // ≤ 2 KB memory_precision block. Items the owner has answered (thumbs
  // recorded) leave the list. Bearer-only (auth middleware, no shell
  // exemption — it carries grading data); localhost bypass applies. Handler
  // lives in src/quality-scoreboard.ts (pure) via a thin adapter in
  // src/dashboard.ts.
  app.get("/dashboard/quality/contested", dashboardQualityContestedHandler(
    () => db!,
  ));

  // PUT /dashboard/quality/verdict — the dashboard's THIRD scoped writer
  // (after /dashboard/model and /dashboard/capture-pause): manual review
  // (thumbs) on a contested line. Body {id, verdict: 1|-1} (numeric: 1
  // useful, -1 not) — persisted as grader='owner', a NEW verdict row against
  // the same (push, memory) so history is append-only; these rows are the
  // manual-verdict calibration reference and are NEVER pruned by the nightly
  // verdict retention. 404 on an unknown id, 400 on a malformed body.
  // Bearer-only like every dashboard writer; localhost bypass applies.
  app.put("/dashboard/quality/verdict", dashboardQualityVerdictPutHandler(
    () => db!,
  ));

  // GET /account — account identity for the console nav (name/org/plan from
  // config). The LIGHTWEIGHT twin of the account block inside /dashboard/data:
  // the /viz and /dashboard pages need only this, not the metric payload;
  // also the natural whoami for the future OAuth session (#292). Bearer-only
  // (standard auth middleware, no shell exemption — it carries data); localhost
  // bypass applies. Handler lives in src/dashboard.ts next to its twin.
  app.get("/account", accountHandler(
    () => readConfigFile(stateDir),
    // PR P: the licence block — the SAME object /dashboard/data carries, so
    // the console needs no second fetch (read per request, fail-soft by
    // construction).
    () => gatherLicenseStatus({ db: () => db }),
  ));

  // GET /account/token — the install's connection token for the console
  // account menu (#365). Echo-only (see accountTokenHandler's JSDoc): the
  // caller must already present the token (bearer or localhost bypass), so
  // this grants no privilege — it exists so the menu shows authoritative
  // server-side truth instead of a possibly-stale localStorage copy. Passes
  // the boot-resolved PRIMARY token (the one the auth middleware itself
  // accepts as current — survives rotation, never echoes the grace token).
  // Bearer-only like /account: standard auth middleware, no shell exemption
  // (it carries data); localhost bypass applies.
  app.get("/account/token", accountTokenHandler(
    () => authToken,
  ));

  // POST /license/accept — the console's acceptance overlay (#688 step 4,
  // PR P; fix round 1, item 1): the thin adapter lives in dashboard.ts
  // (licenseAcceptHandler) beside its account twins — the daemon mounts it
  // with the SERVER's home (the configuration home, where every licence
  // record lives) behind the same authentication as every other writing
  // route. Its guards, and their reasons, are documented there.
  app.post("/license/accept", licenseAcceptHandler(() => hicortexHome()));

  // PUT/DELETE /license/key — the console's key entry and clear (#841): the
  // CLI's own key switch and clear (license-cli.ts, one implementation), behind
  // the same origin guard as the acceptance and the daemon's authentication.
  // The command family is imported when used (it imports the installer's
  // configuration writer, as the installer's own key answer does). A hosted
  // home's license is the plan's, so these routes refuse there.
  const licenseKeyDeps = {
    enterKey: async (keyId: string) => (await import("./license-cli.js")).runInstallerKeyEntry(hicortexHome(), keyId),
    clearKey: async () => (await import("./license-cli.js")).clearLicenseKey(hicortexHome(), pathJoin(hicortexHome(), "config.json")),
    applicable: () => (hostedMode ? ("hosted" as const) : ("ok" as const)),
  };
  app.put("/license/key", licenseKeyEntryHandler(licenseKeyDeps));
  app.delete("/license/key", licenseKeyClearHandler(licenseKeyDeps));

  // SSE endpoint — each connection gets its own McpServer + transport
  app.get("/sse", async (req, res) => {
    const transport = new SSEServerTransport("/messages", res);
    const mcpServer = createMcpServer();
    transports.set(transport.sessionId, transport);

    transport.onclose = () => {
      transports.delete(transport.sessionId);
    };

    try {
      await mcpServer.connect(transport);
    } catch (err) {
      transports.delete(transport.sessionId);
      if (!res.headersSent) res.status(500).json({ error: "MCP connect failed" });
    }
  });

  // Message endpoint — client POSTs MCP messages here
  app.post("/messages", async (req, res) => {
    const sessionId = req.query.sessionId as string | undefined;
    if (!sessionId || !transports.has(sessionId)) {
      res.status(400).json({ error: "Invalid or missing sessionId" });
      return;
    }
    const transport = transports.get(sessionId)!;
    try {
      // Pass parsed body since express.json() already consumed the stream
      await transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) res.status(500).json({ error: "Message handling failed" });
    }
  });

  // Start listening
  const server = app.listen(port, host, () => {
    console.log(`[hicortex] MCP server listening on http://${host}:${port}`);
    console.log(`[hicortex] SSE endpoint: http://${host}:${port}/sse`);
    console.log(`[hicortex] Health: http://${host}:${port}/health`);
    console.log(`[hicortex] Graph viz: http://${host}:${port}/viz`);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[hicortex] Port ${port} is already in use. ` +
        `Another Hicortex server or service may be running.\n` +
        `  Check: lsof -i :${port}\n` +
        `  Use a different port: npx @gamaze/hicortex server --port ${port + 1}`
      );
      process.exit(1);
    }
    throw err;
  });

  // #688 step 4 (PR M): the daily licence check-in's timer, armed after
  // listen (below) and cleared here — the handle is null when nothing was
  // armed (client mode, no valid key).
  let licenseCheckinTimer: CheckinTimerHandle | null = null;

  // Graceful shutdown
  const shutdown = () => {
    console.log("[hicortex] Shutting down...");
    licenseCheckinTimer?.clear();
    for (const transport of transports.values()) {
      transport.close().catch(() => {});
    }
    transports.clear();
    server.close(() => {
      if (db) {
        db.close();
        db = null;
      }
      console.log("[hicortex] Server stopped.");
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // #329 item 2: warm the embedder NOW, in the background. The ONNX pipeline
  // lazy-loads inside the first embed() (~0.5-3s cold) — without this, the
  // first /recall-index after every restart paid that load inside its own
  // latency budget and the 1s client hook failed soft (silent recall loss).
  // Fire-and-forget AFTER listen: never blocks boot, never fatal (a failed
  // warm-up just logs once; the next real embed lazy-loads as before).
  //
  // DEPLOYMENT MEMORY IMPLICATION (accepted, #329 CR finding 3): this makes
  // the embedding model (~150-300MB resident) load in EVERY server process
  // from boot, idle ones included — previously an idle process never loaded
  // it. Accepted at current sizing: processes run under memory caps, and any
  // ACTIVE process loaded the model on first use anyway. If instance density
  // per host grows, revisit (e.g. warm on first authenticated request
  // instead of boot).
  warmEmbedder(embed);

  // #688 step 4 (PR M): arm the daily licence check-in beside the warm-up,
  // after listen — server mode only (config.mode === "client" arms nothing
  // inside scheduleCheckins), no valid key arms nothing, the timer is unref'd
  // so it never holds the process open, and every tick is fail-soft (the
  // serving paths above are untouched by a failed ask). Nothing here
  // ENFORCES anything — the seams do, through the one predicate.
  licenseCheckinTimer = scheduleCheckins({
    // PR T2 — ONE HOME, and the configuration AS IT IS NOW: the reader
    // reads the configuration home's file at boot and at EVERY tick, so a
    // key entered by hand on a running daemon is seen without a restart and
    // a removed key stops checking in; the timer is armed in server mode
    // whatever the boot-time configuration held.
    readConfig: () => readCheckinConfig(hicortexHome()),
    stateDir: hicortexHome(),
    attempt: (config) =>
      runCheckin({
        stateDir: hicortexHome(),
        config,
        now: () => new Date(),
        version: checkinVersion(),
        transport: makeCheckinTransport(),
        // The tick's own configuration: a space added after boot is counted,
        // not reported stale from a boot-time snapshot.
        readCounts: async () => readCheckinCounts(db!, config),
      }),
    // PR R (release-checklist item 7): the tick's line takes the limits'
    // state from the ONE read model — asked only after an attempt, once per
    // line, so the free-row clause of the Active state reaches this line too.
    limitsState: () => licenseLimitsState(hicortexHome()),
    now: () => new Date(),
    random: Math.random,
    delay: defaultCheckinDelay,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a short ID prefix (e.g. "a1b2c3d4") to a full memory UUID.
 * Canonical implementation lives in storage.ts (shared with handleMemoryGet).
 */
const resolveMemoryId = storage.resolveMemoryId;

/**
 * Read ~/.hicortex/config.json (persisted by init with LLM and license config).
 * Routes through loadConfigStrict: a malformed existing file (bad JSON /
 * non-object / unreadable) emits a visible WARN then fails-soft to null; an
 * absent file (ENOENT) silently returns null. Without this routing the
 * agentId self-heal's throw would be unreachable from boot (the old swallow
 * → null → `if (savedConfig)` guard skipped it).
 */
function readConfigFile(stateDir: string): Record<string, unknown> | null {
  const configPath = pathJoin(stateDir, "config.json");
  let loaded: { config: Record<string, unknown>; hadFile: boolean };
  try {
    loaded = loadConfigStrict(configPath);
  } catch (e) {
    console.warn(
      `[hicortex] ${configPath} exists but could not be parsed — server booting degraded ` +
      `(config-driven LLM knobs and agentId self-heal will not apply; decay/recall ` +
      `calibration is release-managed and unaffected). ` +
      `Fix the JSON and restart. Cause: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
  return loaded.hadFile ? loaded.config : null;
}

/**
 * Self-heal: if the daemon plist/systemd unit has a pinned version
 * (e.g. @gamaze/hicortex@0.3.4), rewrite it to use the bare package
 * name so future restarts pick up the latest version automatically.
 */
function fixDaemonVersionPin(): void {
  try {
    const os = require("node:os") as typeof import("node:os");
    const fs = require("node:fs") as typeof import("node:fs");
    const path = require("node:path") as typeof import("node:path");

    if (os.platform() === "darwin") {
      const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "com.gamaze.hicortex.plist");
      if (!fs.existsSync(plistPath)) return;
      const content = fs.readFileSync(plistPath, "utf-8");
      // Match @gamaze/hicortex@X.Y.Z (pinned to specific version)
      if (/@gamaze\/hicortex@\d+\.\d+\.\d+/.test(content)) {
        const fixed = content.replace(/@gamaze\/hicortex@\d+\.\d+\.\d+/, "@gamaze/hicortex");
        fs.writeFileSync(plistPath, fixed);
        console.log("[hicortex] Fixed daemon config: removed pinned version (will use latest on next restart)");
      }
    } else if (os.platform() === "linux") {
      const servicePath = path.join(os.homedir(), ".config", "systemd", "user", "hicortex.service");
      if (!fs.existsSync(servicePath)) return;
      const content = fs.readFileSync(servicePath, "utf-8");
      if (/@gamaze\/hicortex@\d+\.\d+\.\d+/.test(content)) {
        const fixed = content.replace(/@gamaze\/hicortex@\d+\.\d+\.\d+/, "@gamaze/hicortex");
        fs.writeFileSync(servicePath, fixed);
        console.log("[hicortex] Fixed daemon config: removed pinned version");
      }
    }
  } catch {
    // Non-fatal
  }
}

export function formatResults(results: MemorySearchResult[]): string {
  if (results.length === 0) return "No memories found.";
  // The id makes every recall surface feed the rest of the toolset: cite-on-use
  // (id + date), hicortex_get lazy-load of truncated content, hicortex_graph
  // entry points, and hicortex_update/delete self-correction (#192).
  return results
    .map(
      (r) =>
        `[${r.id}] [${labelForType(r.memory_type)}] (${(r.created_at ?? "").slice(0, 10)}, score: ${r.score.toFixed(3)}, strength: ${r.effective_strength.toFixed(3)}) ${r.content.slice(0, 500)}`
    )
    .join("\n\n");
}
