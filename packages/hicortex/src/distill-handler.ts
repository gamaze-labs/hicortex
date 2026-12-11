/**
 * #761 — the capture intake handler (/distill), extracted from the daemon's
 * boot function so a test can run it. The handler's body is the one that
 * lived in mcp-server.ts, MOVED not rewritten: same statements, same branch
 * order, same responses, same log lines, same comments — the only change is
 * that each value it closed over is now read from `deps` (the boot function
 * builds that object from exactly the values it held; the inverse
 * substitution reproduces the old body byte-for-byte, which is the review's
 * repeatable proof).
 *
 * Every captured segment from every installation arrives at this handler.
 * The order of its branches is load-bearing and pinned by tests that read
 * this file's text: the capture pause; the admission gate; the agent
 * sighting; the queue mode; the no-model guard; the per-space model refusal;
 * the text resolution; the redaction; the segment-exact dedup; the
 * session-level dedup; then the queue branch or the synchronous path.
 *
 * NOTHING is created when this module is imported — the per-process helpers
 * (the probe gate, the once-per-process limit warning, the chunk-size cache)
 * and the per-boot values are handed in by the boot function, so the daemon
 * has exactly one of each per boot and every test gets fresh ones. The
 * mutable members are read at REQUEST time: the daemon builds them as
 * getters over its live module state (the admin write routes and the
 * marker-key rotation re-resolve those values in place, and a delivery is
 * judged by the current ones, never a boot-time snapshot).
 */

import { join as joinPath } from "node:path";
import type express from "express";
import type Database from "better-sqlite3";
import { extractConversationText, distillSession, detectChunkSize } from "./distiller.js";
import { countExistingSegment, countExistingSession } from "./dedup.js";
import { enqueueDistill, countQueuedSegment, countQueuedSession, resolveQueueMode } from "./distill-queue.js";
import { redact } from "./redact.js";
import { recordDistillActivity, type DistillOutcome } from "./capture-health.js";
import { capturePauseKey, isCapturePaused } from "./capture-pause.js";
import { isExcluded, readExclusionsFromFile, type ExclusionsRead } from "./exclusions.js";
import { deriveIntakeSpace, warnRefusedMarker } from "./classification.js";
import { resolveCaptureAdmission } from "./capture-admission.js";
import { captureSightingId, recordCaptureSighting } from "./observed-agents.js";
import { spaceOf, knownSpaceIds, type SpaceDef } from "./spaces.js";
import { isTokenBudgetExceeded, recordDistillUsage } from "./token-budget.js";
import * as storage from "./storage.js";
import { embed } from "./embedder.js";
import type { LlmClient, LlmConfig } from "./llm.js";

/**
 * The intake handler's dependencies — the contract the daemon builds and a
 * test uses from now on (#761). Member by member, what each stands for.
 */
export interface DistillHandlerDeps {
  /** The database — null before boot (the handler answers its 503). */
  readonly db: Database.Database | null;
  /** The main model client (null = none configured; queue mode needs none). */
  readonly llm: LlmClient | null;
  /** Its configuration — the sync path's chunk-size and probe-gate keys. */
  readonly llmConfig: LlmConfig | null;
  /** The confidential pool's dedicated client (#332), or null. */
  readonly confidentialLlm: LlmClient | null;
  /** Its configuration. */
  readonly confidentialLlmConfig: LlmConfig | null;
  /** The per-space clients (#642): space id → client (null/absent = no model). */
  readonly spaceClients: Map<string, LlmClient | null>;
  /** The per-space configurations, keyed the same way. */
  readonly spaceConfigs: Map<string, LlmConfig | null>;
  /** The resolved spaces — the intake derivation's paths and members arms. */
  readonly resolvedSpaces: SpaceDef[];
  /** The same spaces by id — the enqueue's known-space set. */
  readonly spaceById: Map<string, SpaceDef>;
  /** The resolved marker key (#614) — null makes every relayed marker inert. */
  readonly confidentialMarkerKey: string | null;
  /** The queue kill switch: `distillQueue: false` forces the sync flow. */
  readonly distillQueueEnabled: boolean;
  /** The state directory — the admission gate's configuration read and the
   *  token budget's home. */
  readonly stateDir: string;
  /** The chunk-size cache, keyed "<provider>/<model>@<baseUrl>" — one per
   *  process, handed in. */
  readonly chunkSizeCache: Map<string, number>;
  /** The readiness probe gate (#337) — one per process, handed in. */
  readonly resolveDistillProbeGate: (
    llm: { probe(timeoutMs?: number): Promise<boolean> },
    llmConfig: { provider: string; model: string; baseUrl: string; probeTtlMs?: number },
  ) => Promise<boolean>;
  /** The once-per-process "limit skipped" warning (#688) — handed in. */
  readonly warnLimitSkippedAgent: (agent: unknown) => void;
  /** The project-label canonicalizer (#567) — the boot-resolved alias map's
   *  fold, shared with every other project entry point. */
  readonly canonProject: (v: unknown) => string | undefined;
  /** The configuration reader the admission gate is handed (called only
   *  past the enforcement predicate — the path with the limits not in force stays free). */
  readonly readConfigFile: (stateDir: string) => Record<string, unknown> | null;
  /**
   * #669: the excluded list as the backstop reads it (three-state: empty /
   * list / unreadable). Defaults to the strict `config.json` reader — the
   * daemon passes nothing; a test may inject a failure.
   */
  readonly readExclusions?: (stateDir: string) => ExclusionsRead;
}

const defaultReadExclusions = (stateDir: string): ExclusionsRead => readExclusionsFromFile(joinPath(stateDir, "config.json"));

/**
 * Build the /distill request handler. The daemon registers the result with
 * one line; a test mounts it in its own Express application. The body is the
 * moved handler — see the module header.
 */
export function createDistillHandler(deps: DistillHandlerDeps): express.RequestHandler {
  return async (req, res) => {
    if (!deps.db) { res.status(503).json({ error: "Server not initialized" }); return; }

    // #422: destructured ABOVE the no-LLM guard (it used to sit below) so the
    // attribution fields exist at EVERY exit incl. the 503 — capture-health
    // accounting records held posts there too. Nothing else reads them before
    // the guard, so semantics are unchanged.
    // NOTE (#332): a client-declared `privacy` body field is IGNORED — the
    // classification stamp is server-derived below from source_agent × the
    // roster. The field is deliberately not even destructured.
    // NOTE (#614): the pre-#614 `client_confidential` BOOLEAN is ignored the
    // same way (accepted-and-ignored, deliberately not destructured) — it was
    // the client-writable classification channel the marker key closes; only
    // the relayed marker CONTENT (`client_marker`), validated server-side
    // below, can stamp a delivery confidential from the client end.
    // #609/#614: `workspace_path` (the session's workspace) and `client_marker`
    // (the marker file's relayed content) join the destructure — the two
    // client-carried birthplace signals, composed below. An old client sends
    // neither; a new client against an old server is a no-op (unknown fields
    // are never read).
    const { text, messages, source_agent, source_agent_id, source_domain, source_machine, workspace_path, workspace_origin, client_marker, project, session_id, segment_id, session_date } = req.body ?? {};
    // typeof guards at the one boundary — anything malformed reads as absent.
    const workspacePath = typeof workspace_path === "string" && workspace_path ? workspace_path : null;
    // #843: the original folder, sent next to a linked worktree's translated path; every
    // folder rule below judges either. An old client sends none.
    const originPath = typeof workspace_origin === "string" && workspace_origin ? workspace_origin : null;
    // #614: unlike workspace_path, an EMPTY string stays PRESENT — an empty
    // pre-#614 marker file relays as "" and is refused (warned) below, never
    // silently treated as "no marker".
    const clientMarker = typeof client_marker === "string" ? client_marker : null;

    // #669 backstop — FIRST, before anything derives, logs or records from this
    // delivery: an excluded agent or workspace is never queued, distilled or
    // stored, and its path must not reach a log line (the refused-marker warning
    // below prints the workspace) or an activity row (a paused-and-excluded
    // delivery must leave none). The client enforces the list before it sends
    // (its denoised text never leaves a machine for an excluded folder); this is
    // the server's own check for a client that is older, misconfigured or did
    // not fetch the list. The list is read per POST (a change is in force on the
    // next one). An UNREADABLE list is a 503 — nothing queued or stored, the
    // client holds its cursor — never "nothing excluded". Same 200-skip contract
    // as the pause for a match (the client's cursor advances; the segment is
    // never re-sent): no queue entry, no model call, no store, no activity row,
    // no agent sighting.
    const excludedRead = (deps.readExclusions ?? defaultReadExclusions)(deps.stateDir);
    if (!excludedRead.ok) {
      res.status(503).json({ error: "excluded list unreadable" });
      return;
    }
    if (isExcluded(excludedRead.res, { workspacePath, sourceAgent: source_agent }) || (originPath !== null && isExcluded(excludedRead.res, { workspacePath: originPath, sourceAgent: source_agent }))) {
      res.status(200).json({ skipped: true, excluded: true });
      return;
    }


    // #567: fold the wire project ONCE, right after the destructure — the
    // queue enqueue, the sync distill prompt, and the insert opts below all
    // carry the canonical value, so an un-upgraded client's raw label never
    // lands as a stored variant (old npx clients, frozen plugin copies, and
    // un-refreshed extensions all canonicalize for free at the server).
    const canonProjectVal = deps.canonProject(project);

    // #332: the classification stamp, derived ONCE per delivery from the
    // source agent × the boot-resolved roster (deterministic, by birthplace —
    // never a content judgment and never client-declared). Every downstream
    // landing (queue row, sync insert) carries THIS value.
    // #609: the derivation composes the birthplace signals — roster agent OR
    // confidentialPaths pattern OR the marker arm.
    // #614: the marker arm is now KEY-VALIDATED server-side — the boot-resolved
    // deps.confidentialMarkerKey compared timing-safe against the relayed content
    // (an absent key makes every marker inert; a refused marker never reduces
    // a server rule).
    // #642: the derivation is now space-aware (deriveIntakeSpace): per-space
    // PATH patterns first, then per-space MEMBER lists, then the confidential
    // marker arm — over the boot-resolved deps.resolvedSpaces (on a zero-space
    // install the value is byte-identical: the materialized confidential
    // space answers every arm exactly as the old roster+paths call did).
    const derivedPrivacy = deriveIntakeSpace(
      typeof source_agent === "string" ? source_agent : null,
      deps.resolvedSpaces,
      {
        workspacePath,
        originPath,
        markerContent: clientMarker,
        markerKey: deps.confidentialMarkerKey,
      },
    );
    // #614: the rate-limited refusal warn at the intake seam. Marker content
    // arrived and did NOT validate — no key configured (the arm is inert), or
    // a mismatch (stale pre-key marker / rotated key / forgery). One guard
    // covers both cases; warnRefusedMarker itself is once-per-process and
    // never echoes the content or the key. A matching marker never warns; an
    // absent marker (null) never warns.
    if (clientMarker !== null && clientMarker !== deps.confidentialMarkerKey) {
      warnRefusedMarker({ markerKey: deps.confidentialMarkerKey, workspacePath });
    }

    // #422 capture health: normalize the wire fields ONCE so every exit below
    // records with a one-liner (recordDistillActivity re-sanitizes machine/
    // agent — the builder only forwards + picks the byte count). bytes = the
    // resolved (post-redaction) conversationText length, 0 while unresolved.
    const capEntry = (bytes: number, outcome: DistillOutcome) => ({
      machine: source_machine,
      agent: source_agent,
      sessionId: session_id,
      segmentId: segment_id,
      bytes,
      outcome,
    });

    // #423 phase 3 (D3): operator capture pause — server-side 200-skip. The
    // pause table is read per POST, so a pause takes effect on the very next
    // /distill (no restart). Deliberately ABOVE the no-LLM guard: a paused
    // bundle must skip regardless of LLM state — a 503 there would hold the
    // client's cursor on a box that is deliberately not capturing. The 200 is
    // the point: capture.ts treats every 200 as confirmed and advances its
    // cursor, so paused sessions are deliberately NOT captured and never
    // re-sent/backfilled. Zero client changes.
    const pause = capturePauseKey(source_machine, source_agent);
    if (isCapturePaused(deps.db, pause.machine, pause.harness)) {
      recordDistillActivity(deps.db, capEntry(0, "paused"));
      res.status(200).json({ skipped: true, paused: true, machine: pause.machine, harness: pause.harness });
      return;
    }

    // #688 step 4 (PR O): the capture-admission gate — AFTER the pause
    // branch (a deliberately paused bundle is not a limit question), BEFORE
    // the sighting (a refused delivery leaves no sighting: the agent never
    // counts as active by being refused). The capture-pause precedent's
    // shape: status 200, so the client's cursor advances past the segment —
    // the ruled accepted loss, never a retry loop. The path with the
    // limits not in force (the window, a client or hosted home) resolves
    // nothing and changes nothing.
    const admissionAgent = captureSightingId(workspacePath, source_agent);
    const admission = resolveCaptureAdmission({ db: deps.db!, agentId: admissionAgent, readConfig: () => deps.readConfigFile(deps.stateDir) });
    if (admission.skip) {
      recordDistillActivity(deps.db, capEntry(0, "limit_skipped"));
      deps.warnLimitSkippedAgent(admissionAgent ?? source_agent);
      res.status(200).json({
        skipped: true,
        limit: true,
        reason: "agent_limit",
        agent: admissionAgent,
        edition: admission.edition,
        agentsUsed: admission.agentsUsed,
        agentsCap: admission.agentsCap,
      });
      return;
    }

    // #688 step 1 (PR B): the capture-side agent sighting — one upsert per
    // delivery, completing the observed-agents registry into THE agent
    // registry (the read seam already upserts there). Deliberately AFTER the
    // pause branch above: a deliberately paused bundle does not refresh
    // activity. Identity ladder (observed-agents.ts): the workspace_path
    // basename when it sanitizes to an id (#600 rule), else source_agent
    // normalized, else NOTHING — an un-attributable delivery is never
    // counted, never refused. Fail-soft like the read seam: a store hiccup
    // warns once and never fails the capture.
    recordCaptureSighting(deps.db, workspacePath, source_agent);

    // #529 queue mode: the ONE branch condition into the sync flow. Queue
    // mode = the kill switch is ON (default) AND this is not a fresh brain
    // (empty memories + empty inbox distills synchronously — the bootstrap
    // carve-out keeps first-ever memories immediate). Computed once, used at
    // the no-LLM guard below (queue mode needs no LLM to accept a delivery —
    // the drain defers when none is configured) and at the queue branch after
    // the dedup prechecks. `distillQueue: false` lands here as false ALWAYS →
    // the sync flow below runs byte-identically to pre-#529.
    const queueMode = resolveQueueMode(deps.db, deps.distillQueueEnabled);

    if (!deps.llm || !deps.llmConfig) {
      if (!queueMode) {
        recordDistillActivity(deps.db, capEntry(0, "held"));
        res.status(503).json({ error: "No LLM configured — run npx @gamaze/hicortex init. Session will be retried." });
        return;
      }
      // Queue mode with no LLM: fall through — the queue branch below stores
      // the delivery without any LLM call and the nightly drain defers until
      // an LLM is configured.
    }

    // #642: the sync path's per-space client resolution — the drain's
    // selection (distill-queue.ts) mirrored at the HTTP boundary. 'standard'
    // → the main client; 'confidential' → the dedicated confidential fields;
    // any other stamp → the BOOT-RESOLVED per-space client (buildSpaceLlms at
    // the spaces seam: explicit spaces.<id>.llm* wins, else the inherited
    // llmConfidential* endpoint — the same client object the confidential pool
    // uses). Absent = HOLD, never a fallback: the main model is not a
    // representable answer for non-shared text.
    const deliverySpace = spaceOf(derivedPrivacy);
    const syncDeliveryPair = (): { client: LlmClient; config: LlmConfig } | null => {
      if (deliverySpace === "confidential") {
        return deps.confidentialLlm && deps.confidentialLlmConfig
          ? { client: deps.confidentialLlm, config: deps.confidentialLlmConfig }
          : null;
      }
      if (deliverySpace !== "standard") {
        const client = deps.spaceClients.get(deliverySpace);
        const config = deps.spaceConfigs.get(deliverySpace);
        return client && config ? { client, config } : null;
      }
      return deps.llm && deps.llmConfig ? { client: deps.llm, config: deps.llmConfig } : null;
    };

    // #332/#642 sync-mode refusal: a NON-SHARED delivery whose space has no
    // client answers 503 — the client holds its cursor and retries (the
    // strict-mode watermark precedent). It is NEVER distilled on the main
    // model. 'confidential' keeps its exact #332 wording; every other space
    // id gets the same hold naming itself and its config pointer. Queue mode
    // stores the delivery and the drain holds it instead (per-item
    // skip-and-continue); a fresh install's first delivery derives a space
    // only when members/paths are configured, and a space configured without
    // a model refuses HERE — the fresh-brain immediate-distill carve-out can
    // never route non-shared text to the main model either.
    if (!queueMode && deliverySpace !== "standard" && !syncDeliveryPair()) {
      recordDistillActivity(deps.db, capEntry(0, "held"));
      res.status(503).json({
        error:
          deliverySpace === "confidential"
            ? "Confidential delivery held — no confidential model configured " +
              "(llmConfidentialBaseUrl/ApiKey). It will be retried; it is never distilled on the main model."
            : `Delivery held — space '${deliverySpace}' has no model configured ` +
              `(spaces.${deliverySpace}.llmBaseUrl + llmApiKey, or the llmConfidential* endpoint). ` +
              `It will be retried; it is never distilled on the main model.`,
      });
      return;
    }

    // Resolve the conversation text from either the pre-denoised string or raw messages array.
    // `fromTextBranch` is captured once so the redaction gate below uses the SAME
    // discriminator as the resolution (avoids re-redacting the messages-derived
    // text in the `{text: "", messages: [...]}` edge case — harmless only because
    // redaction is idempotent, but the comment/code must agree).
    const fromTextBranch = typeof text === "string" && text.length > 0;
    let conversationText: string;
    if (fromTextBranch) {
      conversationText = text;
    } else if (Array.isArray(messages) && messages.length > 0) {
      // The messages branch already redacts via extractConversationText
      // (distiller.ts), which calls redact() as its final step. #332: it
      // receives the SAME redaction config (the extended preset for
      // non-shared deliveries) so both branches redact identically.
      // #642: the preset keys on the delivery's SPACE, not the literal
      // 'confidential' — redaction strength follows the class (any private
      // pool's captures are the contact-identifier-rich kind).
      conversationText = extractConversationText(messages, {
        extended: deliverySpace !== "standard",
      });
    } else {
      res.status(400).json({ error: "Provide either 'text' (string) or 'messages' (array)" });
      return;
    }

    // SERVER-SIDE REDACTION (#252): scrub secrets/PII from the text branch
    // BEFORE it reaches the distillation LLM or storage. Client-side redaction
    // (capture.ts) is customer-disableable; a processor cannot base a privacy
    // claim on scrubbing the caller can switch off, and unredacted secrets
    // would reach the LLM subprocessor. Unconditional + idempotent — safe for
    // self-hosted too (a second pass over already-redacted text is a no-op;
    // the [REDACTED] marker is excluded by the generic_secret pattern's
    // negative lookahead, and format-specific patterns don't match it). The
    // messages branch is already covered above. Disable-resistance
    // (hostedMode) is Phase 0b.
    // #332 redaction pilot: CONFIDENTIAL deliveries use the extended preset
    // (DEFAULT_PATTERNS + emails + phone numbers) — the material a
    // confidential-circle agent captures is exactly the contact-identifier-rich
    // kind (#558). Standard deliveries keep today's set byte-identically.
    // #642: the preset keys on the delivery's SPACE, not the literal
    // 'confidential' — every private pool's deliveries redact identically.
    if (fromTextBranch) {
      const { text: redacted, count } = redact(conversationText, {
        extended: deliverySpace !== "standard",
      });
      if (count > 0) {
        console.log(`[hicortex] Redacted ${count} secret(s) from /distill text`);
      }
      conversationText = redacted;
    }

    // Segment-exact dedup (#189): an incremental capture POST carries
    // segment_id "<start>-<end>[.pN]". Skip iff THIS exact segment's chunks are
    // already stored (keys "<sid>#<segment_id>#<i>"). This is what lets a failed
    // segment be safely retried with the same id, and a legacy session-level row
    // (key "<sid>#<i>", no segment) does NOT match — so the #189 recovery
    // re-ingest is never blocked by night-1's whole-session rows.
    // ALSO consults dedup_log (#100): a merged-away loser's source_session
    // marker survives there after the `memories` row is deleted, so a
    // `hicortex dedup --apply` merge can't be undone by a retried/recaptured
    // segment silently re-ingesting the same content.
    // #529: ALSO consults the distill inbox — a QUEUED-but-undistilled
    // segment re-POST answers 200 skipped (same client contract as a stored
    // duplicate: the cursor advances, the segment is never queued twice). In
    // sync mode the inbox is empty by construction, so behavior there is
    // unchanged.
    if (session_id && segment_id) {
      const existingCount =
        countExistingSegment(deps.db, session_id as string, segment_id as string) +
        countQueuedSegment(deps.db, session_id as string, segment_id as string);
      if (existingCount > 0) {
        recordDistillActivity(deps.db, capEntry(conversationText.length, "skipped"));
        res.status(200).json({ skipped: true, existing_count: existingCount });
        return;
      }
    }

    // Session-level dedup: when session_id is present and this is a whole-session
    // POST (no segment_id — legacy ≤0.13.1 clients), skip if any chunk of this
    // session is already stored (memories OR dedup_log — see above).
    // #529: the inbox is mirrored here too (any queued row of the session).
    // Unchanged: legacy clients keep exact behaviour.
    if (session_id && !segment_id) {
      const existingCount =
        countExistingSession(deps.db, session_id as string) +
        countQueuedSession(deps.db, session_id as string);
      if (existingCount > 0) {
        recordDistillActivity(deps.db, capEntry(conversationText.length, "skipped"));
        res.status(200).json({ skipped: true, existing_count: existingCount });
        return;
      }
    }

    // #529 queue branch: store the redacted segment durably and answer the
    // SAME 201 shape with zeroed counts + `queued: true` — the client
    // contract (cursor advances on 201) is untouched; capture.ts only swaps
    // its log line when `queued` is present. NO LLM call: the probe gate,
    // chunk-size detection, and the token gate all live in the nightly's
    // drain now. Redaction already happened above, so the inbox never holds
    // unredacted text (#529 ruling: same protection as the DB).
    // The enqueue's UNIQUE(session_id, segment_id) insert is idempotent — a
    // duplicate (only reachable via a racing identical POST; the prechecks
    // above already answered the sequential re-POST) returns the same
    // 200-skip contract.
    if (queueMode) {
      const { duplicate } = enqueueDistill(deps.db, {
        text: conversationText,
        source_agent,
        source_agent_id,
        source_domain,
        source_machine,
        // #609: the workspace path rides the queue row so the drain's inserts
        // keep it and backfill-privacy can path-match queued rows.
        workspace_path: workspacePath,
        workspace_origin: originPath,
        project: canonProjectVal,
        session_id,
        segment_id,
        session_date,
        // #332: the queue row carries the DERIVED stamp — the drain trusts it
        // (and routes the item to the matching model). #642: the third arg is
        // the boot-resolved known space set so a space stamp SURVIVES the
        // normalize boundary (the handler derives only ids deps.resolvedSpaces
        // knows, so the fail-closed THROW of AC-7 never fires for them).
        privacy: derivedPrivacy,
      }, knownSpaceIds({ byId: deps.spaceById }));
      recordDistillActivity(deps.db, capEntry(conversationText.length, duplicate ? "skipped" : "ok"));
      if (duplicate) {
        res.status(200).json({ skipped: true, existing_count: 0 });
        return;
      }
      res.status(201).json({
        ids: [],
        distilled: 0,
        dropped: [],
        // #287 shape kept (zeros — no LLM ran) so pre-#529 clients parse the
        // body unchanged; `queued: true` is the new signal.
        usage: { prompt: 0, completion: 0, total: 0 },
        queued: true,
      });
      return;
    }

    // #529: from here on queueMode is false, so the no-LLM guards above have
    // already answered 503 in every path that reaches this line. Restated so
    // the sync flow keeps its non-null llm/llmConfig typing unchanged.
    if (!deps.llm || !deps.llmConfig) {
      res.status(503).json({ error: "No LLM configured — run npx @gamaze/hicortex init. Session will be retried." });
      return;
    }

    // #332/#642 per-pool client selection (the sync path's mirror of the
    // drain's selection), routed by SPACE: standard → the main client;
    // 'confidential' → the confidential fields; any other stamp → its
    // boot-resolved per-space client. The refusal above guarantees the pair
    // exists by here ('standard' by the no-LLM guard just above) — the 503
    // backstop below is defensive only, but refusing beats a silent `!` if
    // that invariant ever breaks: there is no code path that answers "give me
    // SOME client for this space". The probe gate + chunk-size cache below
    // use the SELECTED endpoint's config.
    const syncPair = syncDeliveryPair();
    if (!syncPair) {
      recordDistillActivity(deps.db, capEntry(conversationText.length, "held"));
      res.status(503).json({
        error:
          "The model configured for this delivery's space vanished mid-request — " +
          "held; it is never distilled on the main model. It will be retried.",
      });
      return;
    }
    const syncLlm: LlmClient = syncPair.client;
    const syncLlmConfig: LlmConfig = syncPair.config;

    // #337: readiness gate — cached minimal generation probe BEFORE
    // detectChunkSize + distillSession, so a dead endpoint never even pays the
    // chunk-size probe. Placed AFTER the dedup short-circuits (a duplicate
    // costs nothing and must not trip the gate). On failure: 503 with the
    // diagnosis — the capture client treats non-201/200 as transient and holds
    // its cursor (capture.ts), so the segment is retried next run, never lost.
    if (!(await deps.resolveDistillProbeGate(syncLlm, syncLlmConfig))) {
      recordDistillActivity(deps.db, capEntry(conversationText.length, "held"));
      res.status(503).json({ error: "LLM endpoint not generating — session will be retried" });
      return;
    }

    // Cache detectChunkSize per endpoint so we probe at most once per server boot.
    // numCtx is passed so chunk size derives from the request's ACTUAL context
    // window (#231, #228) — the chunker and the request agree by construction.
    const cacheKey = `${syncLlmConfig.provider}/${syncLlmConfig.model}@${syncLlmConfig.baseUrl}`;
    if (!deps.chunkSizeCache.has(cacheKey)) {
      deps.chunkSizeCache.set(cacheKey, await detectChunkSize(syncLlmConfig.provider, syncLlmConfig.model, syncLlmConfig.baseUrl, syncLlmConfig.numCtx));
    }
    const chunkSize = deps.chunkSizeCache.get(cacheKey)!;

    const date = typeof session_date === "string" && session_date ? session_date : new Date().toISOString().slice(0, 10);

    // Per-entry idempotency prefix for the legacy segment_id path.
    const sourcePrefix = session_id
      ? `${session_id as string}${segment_id ? `#${segment_id as string}` : ""}`
      : undefined;

    // #5: declared outside the try so the finally can record tokens spent even
    // when distillSession throws partway through (the LLM calls already happened).
    let distillUsage = { prompt: 0, completion: 0, total: 0 };
    try {
      // #5: token-budget gate — refuse (429) BEFORE the LLM call if the tenant is
      // already at/over the monthly cap. Placed after the dedup short-circuits so
      // a skipped duplicate neither trips the gate nor consumes budget. The client
      // capture loop holds its cursor on 429 (dup-over-loss, capture.ts:303).
      if (isTokenBudgetExceeded(deps.stateDir)) {
        recordDistillActivity(deps.db, capEntry(conversationText.length, "held"));
        res.status(429).json({ error: "token budget exceeded", retry: "next billing period" });
        return;
      }
      // Collect gate-dropped entries so they can ride back in the response and
      // land in the caller's file-persisted nightly log (#156 audit trail); the
      // server-side per-entry console.log in distillChunk stays as well.
      const dropped: string[] = [];
      const entries = await distillSession(
        // #332/#642: the per-pool selection — syncLlm is the delivery's
        // SPACE client (confidential fields for 'confidential', the per-space
        // client otherwise; guaranteed non-null by the refusal).
        syncLlm, conversationText, canonProjectVal ?? "unknown", date, chunkSize, dropped,
        (u) => {
          distillUsage.prompt += u.prompt_tokens ?? 0;
          distillUsage.completion += u.completion_tokens ?? 0;
          distillUsage.total += u.total_tokens ?? 0;
        },
        // #339: identify this POST in the NO_EXTRACT over-firing warning —
        // segment_id (incremental capture), else session_id (legacy), else none.
        typeof segment_id === "string" && segment_id
          ? segment_id
          : typeof session_id === "string" && session_id
            ? session_id
            : undefined,
      );

      // Phase 1 — embed every chunk up front (async). If ANY embed fails we
      // never reach the insert, so nothing is stored.
      const createdAt = new Date(date).toISOString();
      const toStore: Array<{ content: string; memoryType: string; embedding: Float32Array; i: number }> = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (typeof entry !== "object" || !entry.content || !entry.content.trim()) continue;
        toStore.push({
          content: entry.content,
          memoryType: entry.memoryType,
          embedding: await embed(entry.content),
          i,
        });
      }

      // Phase 2 — insert all chunks in ONE transaction (fix 4). A segment's
      // chunks are all-or-nothing: any insert failure rolls back the whole set
      // and returns 500, so the content-blind segment-exact dedup never sees a
      // half-stored segment and the retry re-distills cleanly. (Applies to the
      // legacy whole-session path too — same loop.)
      const insertAll = deps.db!.transaction((): string[] => {
        const out: string[] = [];
        for (const { content, memoryType, embedding, i } of toStore) {
          out.push(
            storage.insertMemory(deps.db!, content, embedding, {
              sourceAgent: source_agent ?? "unknown",
              // Attribution + provenance only (0.16.x): client-declared, never
              // filtered. Default null for older clients that don't send them.
              sourceAgentId: typeof source_agent_id === "string" ? source_agent_id : null,
              sourceDomain: typeof source_domain === "string" ? source_domain : null,
              // #609: the workspace path (metadata for the path backfill +
              // attribution); null for deliveries that carried none.
              workspacePath,
              sourceMachine: storage.sanitizeSourceMachine(source_machine),
              // Per-chunk key: "<session_id>[#<segment_id>]#<i>". The prefix
              // matches the dedup checks above, so a re-run is idempotent.
              sourceSession: sourcePrefix ? `${sourcePrefix}#${i}` : undefined,
              // #567: canonical (folded once above the queue/sync branch).
              project: canonProjectVal,
              // #216: the distiller now classifies each entry as
              // experience/knowledge/decisions via the [E]/[K]/[D] tag parsed in
              // distiller.ts. Pre-#216 distiller output (no tag) defaults to
              // experience in the parser, so this is backward compatible.
              memoryType,
              // #332: the DERIVED stamp — same value the queue branch would
              // have carried (client-declared privacy never reaches here).
              privacy: derivedPrivacy,
              createdAt,
            }),
          );
        }
        return out;
      });
      const ids = insertAll();

      recordDistillActivity(deps.db, capEntry(conversationText.length, "ok"));
      res.status(201).json({
        ids,
        distilled: ids.length,
        dropped: dropped.map((d) => (d.length > 120 ? `${d.slice(0, 120)}…` : d)),
        // #287: this segment's metered usage — the same breakdown
        // recordDistillUsage accrues below. Lets the capturing nightly
        // attribute distill tokens in its dashboard snapshot
        // (new_this_run.tokens_by_stage.distill). Always present (zeros when
        // no chunk reached an LLM call); pre-#287 clients ignore it.
        usage: distillUsage,
      });
    } catch (err) {
      recordDistillActivity(deps.db, capEntry(conversationText.length, "held"));
      res.status(500).json({ error: "Distillation failed" });
      console.error(`[hicortex] /distill: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    } finally {
      // #5: record tokens spent against the monthly budget — in finally so a
      // mid-distil throw (some chunks' LLM calls already happened) still counts.
      // No-op when cap=0 (enforcement off) or distillUsage.total=0 (gate refused
      // / no chunk reached an LLM call).
      if (distillUsage.total > 0) recordDistillUsage(deps.stateDir, distillUsage);
    }
  };
}
