# @gamaze/hicortex — Shared Fleet Memory for AI Agents

<img src="https://raw.githubusercontent.com/gamaze-labs/hicortex/main/docs/dashboard-composition.png" alt="The Hicortex console: agents, memory precision, nightly analytics and the brain map" width="800">

**Many agents. One shared memory. Wisdom compounds.**

Hicortex is shared long-term memory for AI agents. Install once, and every agent you run — Claude Code, Hermes, OpenClaw, Pi, OpenCode, any MCP client — draws on one memory: sessions are captured automatically, distilled into knowledge, decisions and learnings overnight, and a compact recall index is pushed into each prompt in every supported coding agent. What one agent learns, the whole fleet knows. A **console** shows the whole fleet — agents, analytics, the memory brain and its map — and **spaces** keep each team's or client's memories private beside the shared pool.

**Install — one command, ~2 minutes:** `npx @gamaze/hicortex init`

Self-hosted: raw sessions never leave your machine. Zero LLM calls at recall. Free to start.

**Website:** [hicortex.gamaze.com](https://hicortex.gamaze.com) · **Docs:** [hicortex.gamaze.com/docs](https://hicortex.gamaze.com/docs/)

## Install — Server Mode (single machine)

```bash
npx @gamaze/hicortex init
```

Detects available LLM candidates (Ollama models, Claude CLI, API keys from env/Hermes/.env/Claude Code settings/OpenClaw), presents a numbered list, and asks you to choose. Installs a persistent MCP server daemon and registers with Claude Code. One command.

Init also scaffolds five editable default [memory domains](#memory-domains--tags) (Work, Personal, People, Health, Finance) in `~/.hicortex/config.json`. Domain classification activates automatically once an LLM is configured — no extra setup.

### Install — with your agent

Prefer not to drive the terminal yourself? Paste one prompt to your AI agent and answer its questions in the conversation. The agent runs `init plan` (read-only — what the installer found and the questions it asks), relays the questions one at a time, and installs with `init apply --answers <file>`; `hicortex doctor` then proves the install works. Nothing is chosen on your behalf, and secrets never touch a command line. Step-by-step instructions for the agent: [Installing Hicortex with your agent](https://github.com/gamaze-labs/hicortex/blob/main/docs/agent-install.md).

## Install — Client Mode (multi-client)

```bash
npx @gamaze/hicortex init --server https://your-server.example.com
```

Connects to a remote Hicortex server. No local database or local LLM needed. `init` schedules a capture-only nightly job on the client (default slots `[8, 20]`, tunable with `consolidationHours`): it denoises sessions locally (no LLM — just strips tool noise), then POSTs the denoised text to the server. The server distills, embeds, and stores. Raw session content never leaves the machine.

If the server asks for its access token (it will, from any other machine — only localhost connects without one), init prompts for it in the terminal. From a script or an agent, pass it with `init --server <url> --token-file <path>` or `--token-stdin` instead; there is deliberately no `--token <value>` argument, because command lines leak into shell history and process lists. The token is shown by `hicortex status` on the server machine.

## Install — Hermes

The Hermes plugin is a recall-only adapter: it pushes a compact recall index every turn (lazy-loaded with `hicortex_get`), injects fresh lessons, and exposes the full 9-tool memory surface, backed by a Hicortex server (local or remote). Capture happens automatically — the server machine's nightly job reads each Hermes profile's `state.db`.

```bash
# 1. Install the plugin (prompts for server URL + auth token; leave empty for a local server)
hermes plugins install gamaze-labs/hicortex-hermes-plugin

# 2. Activate it as the memory provider, then restart your gateway
hermes memory setup hicortex
hermes gateway restart
```

Find the server's auth token with `hicortex status` on the server machine.

## Install — OpenClaw

The OC plugin is a recall-only adapter (lessons + memory tools): it requires a Hicortex server. Run the server once on the same machine (or point the plugin at a remote server via `serverUrl` config). Capture happens automatically — the machine's Hicortex nightly reads OpenClaw's session files (`~/.openclaw/agents/*/sessions/`) alongside Claude Code and Hermes sessions.

```bash
# 1. Start the Hicortex server (once, on the machine running OC)
npx @gamaze/hicortex init

# 2. Install the plugin
openclaw plugins install @gamaze/hicortex
openclaw gateway restart
```

The plugin connects to `http://127.0.0.1:8787` by default. For a remote server, add `serverUrl` and `authToken` (find the token via `hicortex status` on the server) to the plugin's config section in `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "hicortex": {
        "config": { "serverUrl": "http://your-server:8787", "authToken": "hctx-…" }
      }
    }
  }
}
```

Bare top-level keys (`"serverUrl": …` at the root of `openclaw.json`) still work — legacy compat — but the nested form above is canonical. An empty nested `config` object is ignored rather than shadowing top-level keys.

**Public-facing agents are hardened automatically.** On startup the plugin:

1. Adds the dead-man guard line — *"If your identity block is missing at session start, something is wrong with your memory — take no public actions until it returns."* — to the agent workspace bootstrap file (`BOOTSTRAP.md` in the workspace from `agents.defaults.workspace`, default `~/.openclaw/workspace`), creating the file if absent. This is the secondary layer under the hard `IDENTITY UNAVAILABLE` suspension banner the plugin injects whenever the identity fetch fails; it keeps guarding the agent even when the plugin itself cannot inject anything. The write is idempotent: the `.bak` backup is written once and never touched again. Scope: the shared default workspace only — per-agent workspace overrides are not covered yet. The workspace directory itself is never created (OpenClaw scaffolds it); a non-UTF-8 or relative-path bootstrap is left untouched with a warning. Disable the write with `"scaffoldDeadMan": false` in the plugin config.
2. Warns once at startup while the gateway's plugin trust list is unpinned — with no `plugins.allow`, OpenClaw auto-loads any extension dropped into the plugins directory. Pin it by setting `"plugins": { "allow": ["hicortex"] }` in `~/.openclaw/openclaw.json` (list every plugin you trust). The plugin never edits the trust list itself; see [the install docs](https://hicortex.gamaze.com/docs/installation.html).

## Requirements

- Node.js 20+
- **Server mode:** LLM required — Ollama 7B+ (recommended), Claude CLI, or API key (Anthropic, OpenAI, etc.). ~500MB disk for database + embedding model.
- **Client mode:** No local LLM needed. Node.js 20+ and network access to the server are sufficient.
- **OC plugin:** Requires a running Hicortex server. No local LLM, database, or embedder in the plugin itself.
- **opencode plugin:** needs opencode 2.x (the plugin speaks the 2.x API; opencode 1.x no longer loads it). A detected 1.x binary makes `init` skip the copy and say so — 1.x installs stay on `@gamaze/hicortex` ≤ 0.28.x.

## What Happens Automatically

| When | What | How |
|------|------|-----|
| Agent start | Standing identity (`## Identity`) + recent lessons fetched fresh and injected | CC SessionStart hook (calls `hicortex learnings-identity`; `lessons-context` kept as an alias so existing installed hooks don't break) / Hermes plugin `system_prompt_block` / OC `before_agent_start` hook |
| Every prompt (0.14) | A compact **recall index** of relevant memories is injected — one line per memory; the agent lazy-loads full content with `hicortex_get` only when needed | All five harnesses call server `POST /recall-index` per turn: CC UserPromptSubmit hook (`hicortex recall-hook`), Hermes plugin `prefetch` (0.7.0; falls back to `/search` injection against a pre-0.14 server), OC `before_agent_start` hook (fires per inbound message), Pi extension `before_agent_start` (0.20), opencode plugin request hook (plugin since 0.21; the 2.x hook since 0.29.3). Turn-based dedup per session; resets on new session/compaction. Fail-soft. Harness plumbing (task-notifications, command envelopes) is skipped deterministically at BOTH the hook and the server — a wrapper carrying real prose still recalls on the full text |
| Nightly | Denoise sessions → POST /distill → server distills + embeds + stores → consolidate (score, reflect, link, decay) | Automatic pipeline — no manual steps. Volatile status entries (GitHub ticket states, version bumps, commit/push states) are dropped at a deterministic entry gate beside the substance gate — every drop rides the `/distill` response's `dropped` audit trail; decision/policy wording ("switched from X to Y", "never relicense…") always escapes the gate |

**Exposure vs use (0.14):** appearing in the recall index only marks a memory as *shown* — exposure only, the decay clock never refreshes on listing; fetching it with `hicortex_get` marks it as *used* (durable strengthening). Memory importance is driven by what agents actually use, not by what was pushed at them.

## Spaces (0.28)

Beside the shared pool, a server can hold any number of **private memory pools** — a space each for a team, a client, a project. This is the single confidential circle of earlier releases generalized. A space is one entry in the `spaces` map of `~/.hicortex/config.json`: a member list (agent ids), optional workspace-path patterns, an optional per-space model, and an optional privacy line for reflection. An install that configures nothing stays exactly as before; an existing confidential-circle install materializes a pre-configured `confidential` space.

- **Capture** stamps every delivery with one space — path patterns first, then member lists in config order, then the confidential-marker arm; no match → shared.
- **Patterns and worktrees:** backfill-spaces re-assigns stored memories by their main-project path; set patterns on the main project, not on a worktree folder. (A session in a linked git worktree is captured under its main project's path.)
- **Reads** resolve the requester's `agent` id on the server: an agent sees the shared pool plus the spaces it belongs to, nothing else. Other spaces' rows are omitted from lists and answer 404 on fetch; MCP tools (which carry no requester identity) stay shared-only — the tools that change or delete a memory too, a memory outside the shared pool answering exactly as an unknown id. The wire never carries a space list — visibility is server-side state, never client-declared.
- **Nightly consolidation** is space-pure: scoring, reflection, linking, dedup and queue drainage never mix two spaces, and each space's model is its own explicit config — the main model never touches non-shared text.
- **Archive** freezes a space without deleting it: its memories stay exactly as they are but are invisible to every agent, it takes no part in consolidation, claims nothing on intake, and does not count against the space limit; **unarchive** restores everything. Delete stays the deliberate end state — move the memories to the shared pool, or delete them; both take a backup first.
- **Manage** from the console's Spaces drawer or the CLI: `hicortex space list | create | edit | rename | delete | archive | unarchive | assign | unassign`, and `hicortex space <name>` inside a workspace assigns that workspace in one command. Every change applies live, no restart; the same API serves both — `GET /spaces`, `PUT /spaces/assign`, `PUT /spaces/unassign`, plus the lifecycle routes behind the CLI (`POST /spaces`, `PATCH /spaces/:id`, `POST /spaces/:id/rename`, `POST /spaces/:id/archive`, `POST /spaces/:id/unarchive`, `DELETE /spaces/:id`). Membership is per agent, never per harness — the same agent gets the same access in every tool it runs in.

## Memory Domains & Tags

Domains are your top-level memory spheres — the handful of areas your life or work actually splits into. Every memory gets **multiple weighted tags** from your domain list plus one **primary** domain, so a memory that spans areas (a work project that touches your finances) lives in both instead of being forced into one bin. Domains drive the knowledge index, graph coloring, and lesson selection.

`hicortex init` scaffolds five generic defaults: **Work, Personal, People, Health, Finance**. They are a starting point, not a taxonomy — edit them to match how *you* think. Life areas or project/topic areas both work. Your existing list is never overwritten by init.

Edit `~/.hicortex/config.json` on the server machine:

```json
{
  "domains": [
    { "name": "Work", "description": "Your job and professional life — employer, clients, workstreams" },
    { "name": "Personal", "description": "Private life — home, hobbies, everyday matters" },
    { "name": "People", "description": "Relationships — family, friends, social life, network" },
    { "name": "Health", "description": "Fitness, wellbeing, medical" },
    { "name": "Finance", "description": "Money — budgeting, spending, investing" }
  ]
}
```

A richer power-user example (a wider life-sphere set) ships as `domains.example.json` in the package.

**How classification works:** the LLM decides only *which* of your domains apply to a memory — never weights or rankings. The weight of each tag is derived from your own data: each domain builds a prototype from the memories already in it, and a tag's weight is how strongly the memory's embedding matches that prototype. The primary domain is picked deterministically from those weights, and everything is recomputed each nightly, so your categories drift with your data instead of going stale. Memories that genuinely fit nothing get a weak association when they are close enough to some domain — and otherwise fade away over time. No junk drawer, no "Unsorted" pile.

How close a no-fit memory must be to its nearest domain to earn that weak association (instead of fading) is a release-managed calibration constant — it ships with each release and changes only with published eval evidence, not a config key.

**Backfill an existing corpus** (server mode, needs `domains` in config):

```bash
npx @gamaze/hicortex classify-domains              # classify unfiled/stale memories
npx @gamaze/hicortex classify-domains --all        # reclassify every memory
npx @gamaze/hicortex classify-domains --batch 100  # memories per batch (default: 200)
npx @gamaze/hicortex classify-domains --reset      # restart from the beginning (ignore saved cursor)

# Reclassify memory types (experience/knowledge/decisions) — fixes the 98%-episode default
npx @gamaze/hicortex classify-types                # reclassify all episodes (default scope)
npx @gamaze/hicortex classify-types --all          # reclassify every memory
npx @gamaze/hicortex classify-types --batch 100    # memories per batch (default: 200)
npx @gamaze/hicortex classify-types --reset        # restart from the beginning

# Re-judge every memory's importance under the current scoring rubric
npx @gamaze/hicortex rescore-importance            # dry run: report what would be re-judged
npx @gamaze/hicortex rescore-importance --apply    # execute (backs up the DB first)
npx @gamaze/hicortex rescore-importance --apply --batch 100  # rows per invocation (default: 500)
npx @gamaze/hicortex rescore-importance --reset    # restart from the beginning
```

The run is resumable — interrupt it any time and it continues where it stopped. New memories are classified automatically by the nightly; the backfill is only needed once for a pre-existing corpus or after you reshape your domain list.

## Tools

10 canonical tools available via MCP (plus `hicortex_lessons` as a backcompat alias of `hicortex_learnings`):

- **hicortex_search** — Search shared long-term memory (all agents, all sessions)
- **hicortex_get** — Fetch ONE memory's full content by id — lazy-load from the recall index or search results; fetching marks the memory as used
- **hicortex_recent** — Get recent memories, optionally filtered by project
- **hicortex_ingest** — Store a new memory in long-term storage (explicitly requested learnings only — capture is otherwise automatic). Optional `corrects`/`supersedes` mark an existing memory as corrected or superseded at write time (deterministic, no LLM)
- **hicortex_learnings** — Get actionable Learnings — auto-generated insights about mistakes to avoid
- **hicortex_lessons** — Alias for `hicortex_learnings`
- **hicortex_index** — Get the knowledge domain index — what topics and projects are stored in memory, grouped by domain
- **hicortex_graph** — Query the memory knowledge graph — find connected memories, hub nodes, or paths between memories
- **hicortex_update** — Update an existing memory (re-computes the embedding when content changes)
- **hicortex_delete** — Permanently delete a memory and its links
- **hicortex_identity** — Fetch your standing identity — the hand-edited 'who you are + how you work' layer (personality, rules, preferences)

Explicit learnings: call `hicortex_ingest` directly (capture is otherwise automatic, nightly).

### Connect an MCP client (stdio)

MCP clients that launch stdio servers (Claude Desktop, Cursor, the MCP Registry's install flow) should run:

```bash
npx -y @gamaze/hicortex mcp
```

The command speaks MCP over stdin/stdout and bridges to the Hicortex daemon — it does not open the database itself. Two optional environment variables control where it connects:

- `HICORTEX_SERVER_URL` — URL of a remote Hicortex server (e.g. `https://your-server:8787`). Omit to use the local machine.
- `HICORTEX_AUTH_TOKEN` — bearer token for a remote server (the server prints it via `hicortex status`). A local server needs no token.

With no server running, a local one is started automatically (detached; it keeps running after the MCP client exits — the same persistent daemon `init` installs). Registry/stdio configs (Claude Desktop, Cursor, etc.) point at the command above.

## Console (0.29)

The server ships with a web console — the dashboard at `http://<server>:8787/` (it redirects to `/dashboard`). It is token-gated like every data endpoint: the login card asks for the install's token, which `hicortex status` shows on the server machine (a self-hosted install lets localhost connections through without it). Four quadrants, one screen:

- **Agents** — one table of every agent the server has observed, flat or grouped by space or by machine, with sortable columns, per-row space badges (assign from a popover, unassign behind a confirm), and capture presence per agent (ok / lag / stale / paused) with capture-pause behind the section gear.
- **Analytics** — the pipeline strip (distill-queue depth, last nightly run, consolidation outcome), token / session / memory tiles with half-window deltas, a 30-night token chart, the nightly-budget usage, and memories by topic.
- **Brain** — the memory-precision card (per-metric health against the echoed thresholds, trend chips), the contested chip and its verdict drawer, model and corpus readouts.
- **Brain map** — the memory field with its domain legend and a replay timeline; one click opens the full-screen graph at `/viz`.

Two drawers edit the standing layers live, no restart: **Customization** (the account menu — your personal sections and the global rules; click an agent in the Agents list for that agent's standing instruction; a per-agent edit cannot silently shadow the global rules — the server refuses with an explanation) and **Spaces** (see above). Every write applies on the server at once.

## Identity Layer

Beyond auto-distilled memories and lessons, Hicortex holds a **hand-edited identity layer** — standing "who you are + how to work" Markdown injected into every session at start. Unlike memories, it is **never distilled, scored, or decayed**: what you write stays verbatim until you change it.

- **Storage:** plain files on the server at `~/.hicortex/identity/*.md` — one file per section (standard sections `user.md` and `rules.md`, which you create — nothing is pre-populated; the per-agent standard section is `agent_identity.md` under `identity/agents/<id>/`; custom-named files still serve for backward compatibility). It lives outside the memories table; consolidation never touches it.
- **Edit:** the Customization drawer in the dashboard (`http://localhost:8787/dashboard`, account menu → Customization), or the CLI `hicortex identity show [name]` / `hicortex identity edit <name>`.
- **Delivery:** injected into the harnesses listed in `identityClients` (default `["cc"]`; `"all"` or any subset of `cc`/`hermes`/`oc`/`pi`/`opencode` — CC/Hermes/OpenClaw since 0.13, Pi since 0.20, opencode since 0.21).
- **Deletion** is filesystem-only — remove the file on the server (as the daemon user).

### Per-agent identity (0.13)

One server serves a fleet of distinct-persona agents. Each agent can have its **own** identity, resolved server-side into one of three modes:

- **`override`** (default when an `agents/<id>/` dir exists) — the agent's sections win **per section name**, falling back to the global set for any section it doesn't define.
- **`global`** — the shared global set (the 0.12 behavior).
- **`off`** — inject nothing for that agent.

- **Agent id:** Hermes and OC scope per profile/agent automatically. **CC is global by default** — it sends no `?agent=`, so all your CC machines share one global identity (one user = one identity across machines). `agentName` is an explicit opt-in: set it with `init --agent-name <name>` and CC will send `?agent=<config.agentName>`; clear it with `init --agent-name ""` to return to global. The id is on the same strict allowlist as section names (it becomes a path). Shown by `hicortex status` (or `(not set — global identity)` when unset).
- **Storage:** per-agent sections live at `~/.hicortex/identity/agents/<id>/*.md`; the global reader never descends into `agents/`.
- **Config:** `identityAgents` maps agent id → mode; a dropped-in `agents/<id>/` dir alone means `override` with no config. Editing `identityAgents` needs a daemon restart; dropping in a dir takes effect immediately.
- **Edit:** the console's Customization drawer — the global rules under the account menu, a per-agent standing instruction by clicking the agent in the Agents list (the standalone editor page was removed in 0.29.5) — or `hicortex identity show|edit --agent <id>`.
- **Backward compatible:** no `?agent=` and no `identityAgents`/`agents/` dir → every agent gets the global set.

## CLI Commands

```bash
npx @gamaze/hicortex server                    # Start MCP server (port 8787)
npx @gamaze/hicortex mcp                       # Speak MCP over stdio (bridge to the local daemon or HICORTEX_SERVER_URL)
npx @gamaze/hicortex init                      # Set up server mode
npx @gamaze/hicortex init --server <url>       # Set up client mode
npx @gamaze/hicortex init --clients <list>     # Only these harnesses: claude-code, hermes, pi, opencode, openclaw
                                               # (default: every detected harness + Claude Code)
npx @gamaze/hicortex init plan                 # Read-only: what an install finds, the questions it asks with their
                                               # options, and the answers-file format — for an agent driving the install
npx @gamaze/hicortex init apply --answers <f>  # Install from the answers file (secrets only in the file; exit 2 = an
                                               # answer is open, 1 = the install ran and something failed)
npx @gamaze/hicortex doctor                    # Prove the install works: server reachable, model answering, nightly
                                               # scheduled, harnesses connected (exit 0 healthy / 2 degraded / 1 broken)
npx @gamaze/hicortex --version                 # Print the package version
npx @gamaze/hicortex nightly                   # Run distill + consolidate (full nightly)
npx @gamaze/hicortex nightly --capture-only    # Capture only, skip consolidation (safe for sub-daily runs)
npx @gamaze/hicortex nightly --consolidate-only  # Consolidate only, skip capture
npx @gamaze/hicortex nightly --evict-only      # Memory-cap eviction only — pure DB, no capture, no LLM (idempotent; honors --dry-run)
npx @gamaze/hicortex nightly --dry-run         # Preview without changes
npx @gamaze/hicortex nightly --status          # Nightly pipeline health check
npx @gamaze/hicortex nightly --recapture-window <days>  # Discover sessions older than the watermark (first run defaults to the last 7 days — this widens)
npx @gamaze/hicortex classify-domains          # Backfill domain tags over the corpus (see Memory Domains & Tags)
npx @gamaze/hicortex classify-types            # Reclassify memory types (experience/knowledge/decisions)
npx @gamaze/hicortex dedup                     # Preview near-duplicate memory clusters (dry run, no changes)
npx @gamaze/hicortex dedup --apply             # Merge near-duplicate clusters (backs up the DB first)
npx @gamaze/hicortex relink                    # Resumable link-discovery pass over the whole corpus (dry run by default)
npx @gamaze/hicortex reconcile-projects        # Canonicalize stored project labels to the case fold + projectAliases (dry run by default)
npx @gamaze/hicortex sweep-volatile            # Preview volatile GitHub-status/version rows the gate would retire (dry run)
npx @gamaze/hicortex sweep-volatile --apply    # Retire them via absorb (backs up the DB first; audit trail; never deletes)
npx @gamaze/hicortex history <memory-id>       # Show a memory's rewrite history; --rollback <row> undoes one rewrite
npx @gamaze/hicortex backfill-spaces           # Stamp history by space membership/paths (alias backfill-privacy; dry run by default)
npx @gamaze/hicortex space list                 # Spaces: members, counts, and the agents assigned to none (see Spaces)
npx @gamaze/hicortex space create <id> --name <n>   # Create a space (optional --members a,b --paths p1,p2 --privacy-line <s>; live, no restart)
npx @gamaze/hicortex space edit|rename|archive|unarchive <id> …   # Manage a space (archive freezes it, unarchive restores)
npx @gamaze/hicortex space delete <id> --move|--delete   # Delete a space: memories to the shared pool, or removed (backup first)
npx @gamaze/hicortex space assign|unassign <agent> <space>      # Membership per agent (live)
npx @gamaze/hicortex space <name>               # Inside a workspace: assign this workspace to <name> in one command
npx @gamaze/hicortex confidential [path]        # Mark a workspace folder confidential (one-command marker key)
npx @gamaze/hicortex purge-test-memories [--apply --confirm <token>]   # Internal maintenance: remove memories left by scheduled test runs (dry run by default)
npx @gamaze/hicortex identity show [name]       # Print the standing identity layer (see Identity Layer)
npx @gamaze/hicortex identity edit <name>       # Edit an identity section in $EDITOR
npx @gamaze/hicortex identity show --agent <id> # Show a specific agent's resolved identity (0.13)
npx @gamaze/hicortex init --agent-name <name>   # Opt in to a per-agent identity id (default: unset — shared global identity)
npx @gamaze/hicortex init --agent-name ""       # Clear it back to global identity
npx @gamaze/hicortex init --repair-config      # Recover from a malformed config.json (see below)
npx @gamaze/hicortex telemetry                 # Show exactly what anonymous telemetry sends
npx @gamaze/hicortex status                    # Show config, DB stats
npx @gamaze/hicortex uninstall                 # Remove CC integration (keeps DB)
```

## Architecture

```
  Client A                  Server                    Client B
  ┌──────────┐              ┌──────────────┐          ┌──────────┐
  │CC sessions│              │   Shared DB   │          │CC sessions│
  │    ↓      │  POST        │              │  POST    │    ↓      │
  │ Denoise   │──/distill──→│Distill+Store  │←/distill─│ Denoise   │
  │ (no LLM)  │              │      ↓       │          │ (no LLM)  │
  │           │  MCP         │ Consolidate  │   MCP    │           │
  │    CC    ←│──(search)───│ (score,link,  │──(search)→│   CC     │
  │           │              │  reflect)    │          │           │
  └──────────┘              └──────────────┘          └──────────┘

Shared core:
  ├── SQLite + sqlite-vec + FTS5
  ├── bge-small-en-v1.5 embeddings (ONNX, local CPU)
  ├── BM25 + vector search with RRF fusion + graph traversal
  └── Multi-provider LLM (Ollama, Claude CLI, 20+ cloud providers)
```

## Configuration

Config at `~/.hicortex/config.json`. Created by `init`. Key options:

| Field | Description |
|-------|-------------|
| `mode` | `"server"` (default) or `"client"` |
| `serverUrl` | Remote server URL (client mode) |
| `llmModel` | The one model used by all phases (distill, score, classify, reflect). Set via `init`. |
| `llmProvider` | Explicit request dialect for the OpenAI-compatible path. The only recognized value today: `"azure"` — requests send `max_completion_tokens` instead of `max_tokens` (Azure rejects the latter) and never the local-only `chat_template_kwargs` field. Absent/empty → the provider is detected from the base URL; the dialect is never inferred from the URL. |
| `enableThinking` | Toggle the model's internal reasoning ("thinking") stream for OpenAI-compatible endpoints (default false). Only meaningful for local chat-template-aware servers (ollama, mlx-lm); leave unset for cloud OpenAI/OpenRouter/Groq endpoints (they 400 on the unknown `chat_template_kwargs` field). With `llmProvider: "azure"` the key is ignored (one warning per boot) — always leave it unset there. |
| `maxTokens` | Max output tokens for all phases (default 8192). A ceiling, not a target — the model stops early when done. |
| `llmTimeoutMs` | The ONE timeout ceiling on every LLM call in every phase (default 900000 = 15 min). The LLM request paths disable the HTTP client's hidden 5-minute response-header timer, so this knob is the only bound — one place to tune when the endpoint is slow, no per-phase special cases. |
| `llmProbeTimeoutMs` | Patience of the readiness probe — one minimal 1-token generation request the daemon sends before distilling (default 60000 = 1 min). Catches a gateway that answers health/model-list queries while generation is dead; a failed probe answers `/distill` with a 503 so capture holds its cursor. The nightly no longer probes — its dead-endpoint signal is the circuit breaker (`endpoint_down`, retried next run) |
| `llmProbeTtlMs` | How long the daemon caches a `/distill` probe outcome (default 300000 = 5 min). A healthy capture cadence pays at most one probe per window; a dead endpoint turns into fast cached 503s instead of every request paying the probe timeout. |
| `llmSingleFlight` | **Serialized LLM calls — default `true`.** At most ONE request in flight per endpoint at any moment, across every process (the daemon distilling concurrent captures, the nightly consolidating, CLI backfills take turns via a per-endpoint lock file). One Hicortex server is several callers at once, and local single-user model servers (a Mac mini or laptop serving one big-context model) can stall or crash — taking the machine with them — under two concurrent large requests. Queued calls wait their turn; batches run back-to-back. **Set `false` if your endpoint is a beefy multi-tenant service that parallelizes well and you want faster consolidation** — you opt into responsibility for the endpoint's concurrency safety. |
| `authToken` | Bearer token for endpoint auth. Generated on first `init` in server mode. Find the active token with `hicortex status` or in `~/.hicortex/config.json`. |
| `corsAllowedOrigins` | Browser origins allowed to read cross-origin responses, e.g. `["https://ui.example.com"]` — and the page origins allowed to WRITE. The server refuses a write caused by a page on another origin; an origin in this list is the one way across. **Empty by default** — the server sends no `Access-Control-Allow-Origin` and never `Allow-Credentials`, so no external web page can read its data. The bundled `/viz` and `/dashboard` pages are same-origin and need no entry, and a console whose pages and requests share one origin — also behind a proxy — needs nothing either. |
| `licenseKey` | The license key (`hck-…`), written by `hicortex license key <key>` — enter it with the command, not by hand. Absent: the Community edition. See [Editions and limits](#editions-and-limits) |
| `backupRetention` | How many of the newest backup artifacts (`hicortex-*.tar.gz`) the backup dir keeps after each successful write (default: 7; `0` keeps all). See [Backups](#backups) |
| _env_ `HICORTEX_DISTILL_BODY_LIMIT_MB` | Environment override for the `/distill` body limit — **wins over the `distillBodyLimitMb` config key in every mode** (that is the point: a deployment operator pins it so tenant-writable config cannot raise it). Unset = config/default applies. |
| _env_ `HICORTEX_MEMORY_CAP` | Environment override for the memory soft cap — a **positive** value wins over the `memorySoftCap` config key in every mode; `0`/negative/malformed fall through to the config key, then the 10000 default (an env can pin a cap, never disable one — config `memorySoftCap: 0` still disables when the env is unset). Mode-agnostic operator knob: nightly eviction, the dashboard-snapshot capacity stamp, and the live dashboard gauge all resolve through the same resolver, so the enforced and displayed caps can never disagree. Drives `nightly --evict-only` the same way. |
| `domains` | Your memory domain list (`[{name, description}]`). Scaffolded by `init`; edit freely — see [Memory Domains & Tags](#memory-domains--tags) |
| `projectAliases` | Explicit project-label synonyms (`{ "raw": "canonical" }`), applied on top of the automatic case fold (every project string is trimmed + lowercased at every entry point — ingest, distill, search, recall). Single-hop: point every synonym directly at its canonical label. Keys and targets are folded at read (case/whitespace insensitive); an alias cycle rejects the whole map with a warning (mechanical fold still applies); a blank target drops just that entry. **Never scaffolded by `init`** — the map is yours to curate; `hicortex reconcile-projects` (dry run by default, `--apply` after review) renames existing rows to match. Boot-time (restart to apply) |
| `lessonsLimit` | Max lessons injected into an agent's session-start context (default: 10). Lessons are ranked per session by project/domain affinity + recency + strength + access, so each session sees its most-relevant slice. Lower = leaner system prompts. |
| `identityClients` | Which harnesses inject the [identity layer](#identity-layer) at session start (default `["cc"]`; `"all"` or any subset of `cc`/`hermes`/`oc`/`pi`/`opencode`) |
| `identityAgents` | Per-agent identity modes (0.13): `{ "<id>": "override" \| "global" \| "off" }`. Absent + no `agents/<id>/` dir → every agent gets the global set. Boot-time (restart to apply) — see [Per-agent identity](#per-agent-identity-013) |
| `agentName` | This install's configured identity name, reported by `hicortex status` (#600: no longer sent on the wire — the hooks identify by the workspace folder basename instead; see `confidentialAgents`). **Unset by default** (CC shares the global identity). Explicit opt-in via `init --agent-name <name>`; `init --agent-name ""` clears it. An empty/whitespace value equals unset |
| `confidentialAgents` | The **confidential circle** roster (#332): agent ids (same sanitized namespace as `identityAgents`/`?agent=`; `"finance-bot"`, not `"hermes/finance-bot"` — the first `<harness>/` segment is stripped when matching captures). Captures from rostered agents are stamped `confidential` at intake, server-derived (client-declared privacy is ignored); only rostered agents — sending their id as the optional `agent` param on `/recall-index`, `/search`, `/recent`, `/memory`, `/learnings`, `/graph` — see those memories (absent/unknown agent = omitted, single fetch 404). Members see both pools. **Reads need an identifying client:** Hermes plugin 0.7.11+ sends its profile id (plugin installs are pinned at install — update if older); CC/Pi/opencode identify by the workspace folder NAME — roster the folder's basename (sessions under `~/Agents/research/` are the agent `research`; npx clients auto-update, the copied Pi/opencode extension files need a re-`init` or manual copy); OpenClaw sends no id (non-member reads). Older client versions are safe — fail-closed, standard pool only — they simply appear anonymous. **Empty by default = no circle, zero change.** Boot-time (restart to apply); `hicortex backfill-spaces` (alias `backfill-privacy`; dry run by default) stamps history by source agent. Space membership follows the same rule — it is assigned to the agent (its workspace folder), not the harness, and applies in every harness the agent runs in, because people run the same agent from the same folder in different harnesses and access must follow the agent |
| `confidentialPaths` | Workspace-path patterns for the confidential circle (#609) — the **advanced** arm for the two jobs a local marker cannot do: retroactive backfill (with `hicortex backfill-spaces`) and central fleet management (one config edit covers every machine, no command to run). A capture made in a matching folder is stamped `confidential` at intake **regardless of agent id** (Claude Code agent ids are folder-derived generics — the roster alone misses a sensitive folder captured by an unrostered id). Entries are absolute paths in three forms — exact (`/home/me/finance`), `*` as a full segment (`/home/*/finance`), trailing `/**` subtree *including* the prefix itself (`/home/me/**`) — plus a leading `~/` that matches any user's home structurally (`/home/<user>/…` or `/Users/<user>/…`, so one entry covers a multi-OS fleet). Separators normalize to `/` and comparison is case-insensitive (over-match is the safe direction); invalid entries (relative, `**` mid-path) are dropped at boot with a warning naming them. Every nightly delivery carries the session's workspace path (`workspace_path`) plus the relayed workspace-marker content (`client_marker`, see `confidentialMarkerKey` below), and the path is stored on the row — so `hicortex backfill-spaces` reports and stamps history **per pattern** too (rows stored before the column exists have no path and are never path-matched). Prefer marking a folder right where you are? `hicortex confidential` (optionally `[path]`, `--off` to unmark) writes a local `.hicortex-confidential` marker carrying the server's `confidentialMarkerKey` — and provisions that key itself (see the next row); the nightly relays the marker's content and the server validates it. Add the folder here to backfill its history. **Empty by default = zero change.** Boot-time (restart to apply) |
| `confidentialMarkerKey` | The owner-set key a workspace marker must carry (#614): `hicortex confidential` writes it into the `.hicortex-confidential` marker file (single line), the nightly relays that content as `client_marker`, and the server stamps `confidential` only when the content **matches this key** — compared timing-safe, server-side, at intake. This closes the client-writable classification channel: the pre-#614 empty marker (and the `client_confidential` boolean) let any capture client mark its own deliveries confidential, and a client sending `client_confidential: true` without valid marker content is now ignored. **Provisioned by that very command (#616) — no manual key mirroring**: on a machine with no local key the command fetches the server's existing key, or generates one and registers it there (`GET`/`PUT /confidential/marker-key`, token-gated), then caches it in this machine's `~/.hicortex/config.json` for offline reuse; `confidential --key <value>` rotates (the server applies the new key to the next delivery, no restart; markers carrying a previous key then stamp standard). An env or config key already on the machine is used as-is, no server contact; the command refuses when no key exists AND no server is reachable. **Absent/blank (default) = markers are INERT, fail-closed both directions** — marker-carrying deliveries stamp standard, and a boot note names the key when the circle is otherwise active. Operators can still set it by hand: config (restart to apply) or the env mirror `HICORTEX_CONFIDENTIAL_MARKER_KEY`, which overrides config — and while that env is set on the server, rotation PUTs answer `409` instead of shadow-writing |
| `llmConfidentialBaseUrl` | The confidential model's endpoint (#332). With `llmConfidentialApiKey` (both required; `llmConfidentialModel` optional; `llmConfidentialProvider` selects the dialect like `llmProvider`), a second model handles **every** LLM touch of confidential text — distillation, importance scoring, reflection, contradiction checks, domain classification, reconsolidation verdicts. Env mirrors: `HICORTEX_LLM_CONFIDENTIAL_BASE_URL`/`_API_KEY`/`_MODEL` |
| `llmConfidentialApiKey` | The confidential model's API key (see `llmConfidentialBaseUrl`). **When the circle is active but this pair is unset, confidential work HOLDS**: queued deliveries stay in the distill inbox (standard deliveries keep draining) and sync-mode deliveries answer 503 — nothing confidential ever touches the main model, and a loud boot warning names the exposure |
| `llmConfidentialModel` | The confidential model's id (see `llmConfidentialBaseUrl`) |
| `llmConfidentialProvider` | Explicit request dialect for the confidential model's OpenAI-compatible path (the `llmProvider` precedent; today only `"azure"`). Absent/empty → detected from the base URL |
| `captureCooldownHours` | Success-cooldown (hours) for **manual capture-watchdog runs** (`nightly --watchdog`, 0.17 #239). The watchdog *timer* was retired (#596) — obsolete since the distill queue (#529): distillation runs on the server's scheduled drains, so capture-arrival latency serves nothing, and capture now lives in the nightly's capture phase (a client's scheduled capture-only nightly shares the `hicortex-nightly` unit name; no short-interval capture timer exists). When the flag is run manually, it captures only if more than this has elapsed since the last *successful* capture (`state.lastNightly`). Default `6` |
| `firstRunLookbackDays` | Days of session history the FIRST nightly run discovers (default `7`). A long-term AI user's entire session store is deliberately not distilled on night one — the first watermark is `now − this many days`, not the beginning of time. Already-running installs are unaffected (they have a real watermark). To import more history, run `hicortex nightly --recapture-window <days>` once — widening-only, per-session cursors keep the re-scan cheap. Invalid value → warn + default (#436) |
| `recallCrossProjectMinSimilarity` | The cross-project recall fence bar (default `0.72`, fence **ON when the key is absent**). When a recall or search request carries a project, a memory from a *different* project must clear this similarity on a measured cosine to be admitted — pushed recall (`/recall-index`), `GET /search`, and the `hicortex_search` tool all fence identically; same-project and unscoped recall are unchanged. `0` or any value ≤ the recall floor (`0.62`) turns the fence off (today's scope-blind behavior). Clamped to `[0,1]`; a wrong type → warn + default. Boot-time (restart to apply) |
| `consolidationHours` | Hours (0–23, local) for the scheduled nightly — the full **consolidation** nightly (capture + distill + score + reflect + link) on server/co-located machines, the **capture-only** nightly (`nightly --capture-only`) on clients. Server default `[10, 22]`: the 22:00 evening slot distills the day's sessions the same day; the 10:00 morning slot catches the night's and the previous evening's tail. Client default `[8, 20]` — two hours ahead of the server's default drains, so the day's sessions are distilled the same evening. Setting the key moves both roles' slots; `hicortex doctor` reports whether the schedule is in place |
| `timerJitterSeconds` | Max random delay (seconds) added to **generated** consolidation timers (#256), so a fleet doesn't all fire on the same minute (thundering-herd → LLM-backend contention). systemd: a single `RandomizedDelaySec=<n>`; launchd has no native equivalent so a per-install randomized `Minute` offset is baked into every `StartCalendarInterval` dict (sub-60s values no-op on launchd). Default `3600` (≈±30 min spread on the 2-slot/day cadence); `0` disables. Affects timers on the next `init` (re-init rewrites the unit files; installs that don't re-init keep their existing timers) |
| `nightlyTimeBudgetMinutes` | The ONE wall-clock budget (minutes) for a nightly run: capture and every consolidation stage share one cooperative deadline, checked at safe boundaries (capture segments, stage boundaries, item loops, the merge zone). A run whose deadline fires reports consolidation `deferred` and resumes from its cursors next run — no work lost, none redone. Default `240`; `0`/invalid → default (a deadline always exists — there is no "off"). The systemd unit's `TimeoutStartSec` is derived from this (+60 min slack) at `init` |
| `nightlyLlmCallBudget` | The ONE per-run ceiling on LLM calls across the whole pipeline. Consumed in run order — a stage that exhausts it defers its remainder via its cursor. Bounds money/load independent of latency: a fast metered or capacity-limited endpoint permits thousands of calls inside the wall-clock budget, so time alone cannot protect it. Default `5000`; `0`/invalid → default |
| `memorySoftCap` | Soft cap on the memory corpus (default 10000). When the corpus exceeds this, the nightly's capacity-eviction stage removes the lowest-`effectiveStrength` memories (ties broken by oldest access) until under the cap — the active forgetting mechanism that bounds DB size, vector-index RAM, and consolidation workload. `0` disables eviction (indefinite growth — the pre-#245 behaviour). The evicted tail is cold by construction (effectiveStrength is the same decay-weighted score the recall ranker uses, so these were not surfacing in the top-k anyway). At 10K memories the load + JS sort is <100 ms |
| `updateChannel` | Release channel pinned into the generated daemon/timer ExecStart for **npx-thin** installs (global-binary installs use the absolute binary and are unaffected). A dist-tag (`"rc"`, `"next"`) or an exact version (`"0.17.1"`). E.g. `"rc"` → the timer runs `npx -y @gamaze/hicortex@rc nightly`, so the host tracks the rc dist-tag (an internal fleet can ride rc through a pre-promotion soak). Validated as `[\w.\-]+` (rejects anything that'd break the unit/plist templates). Absent → auto-detect (bare on `latest`, else `@next`). (0.17.1) |
| `nightlyHour` | **Deprecated (0.17) single-slot fallback.** Local hour (0–23) honoured only when `consolidationHours` is absent — yields one daily consolidation slot at that hour (preserves the pre-0.17 "one daily job" intent). New installs should use `consolidationHours` |
| `qualityGrading` | Explicit opt-in for the weekly recall-quality grading pass (default **off**). The pass sends a redacted prompt excerpt and the pushed index line to a third-party decisions endpoint for scoring; with the key off (or absent) the stage skips and logs a health line. Also requires the endpoint API key (OPENROUTER_HICORTEX_KEY env) and `qualityGradeModel`. |
| `qualityGradeModel` | The model id the grading lane requests when `qualityGrading` is on. No default — absent → the stage skips (greppable health line). |
| `telemetry` | Anonymous usage telemetry. **On by default and not written into config by `init`** — add `"telemetry": false` yourself (or set `HICORTEX_TELEMETRY=off`) to opt out. Inspect exactly what is sent with `hicortex telemetry` |

**Calibration is release-managed.** The ~35 tuning keys earlier releases exposed (recall breadth, relevance floors, ranking weights, decay speed, dedup/supersession/correction thresholds, the weak-primary floor) are no longer config: they are constants that ship with each release and change only in releases, with the eval evidence linked in the changelog. Config values for them are ignored — the server prints a one-time boot warning naming each ignored key. Your config file now describes your *install* (mode, model, schedules, identity, budgets), not the brain's tuning. The one deliberate exception is `recallCrossProjectMinSimilarity` — on the `firstRunLookbackDays` precedent, it is a per-install posture dial rather than corpus calibration, so it stayed a live config key.

**Diagnostic tier (environment).** Three niche, ollama-only operational values moved from config to environment variables: `HICORTEX_NUM_CTX` (context window for ollama, default 8192), `HICORTEX_OLLAMA_FLUSH_EVERY` (flush ollama's accumulated memory every N LLM calls; default 0 = off), and `HICORTEX_OLLAMA_FLUSH_WAIT_MS` (post-flush wait, default 180000). Pin them in a service unit's environment when needed; the old config keys are ignored with a boot warning naming the replacement.

Full docs: [hicortex.gamaze.com/docs/configuration.html](https://hicortex.gamaze.com/docs/configuration.html)

## REST API

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/health` | GET | No | Public liveness probe — `{status:"ok"}` only, no data |
| `/health/detail` | GET | Yes | Operator diagnostics: version, memory/link counts, DB size, model label, distill-inbox depth |
| `/distill` | POST | Yes | Canonical capture endpoint (0.9.0+). Accepts denoised session text (`text` string or `messages` array); by default the redacted segment is queued (201 `queued:true`, no LLM at delivery) and the nightly drain distills it. Used by both server-mode and client-mode nightly jobs. |
| `/search` | GET | Yes | Semantic memory search |
| `/recall-index` | POST | Yes | Pushed recall index (0.14): `{session_id, prompt}` → compact one-line-per-memory block (or `null`); `{session_id, reset: true}` clears the session's dedup state. Appearing in the index marks memories *shown*, never *used* |
| `/memory` | GET | Yes | Fetch one memory by `?id=` (0.14). Marks it as used (strengthens) — the lazy-load counterpart of `/recall-index`. Response includes a server-rendered `citation` (id, date, origin agent) — agents are instructed to cite memories that shape their answers, so memory influence is always visible to the user (0.14.1) |
| `/recent` | GET | Yes | Recent memories, queryless recall (renamed from `/context` in 0.12) |
| `/identity` | GET / PUT | Yes | Standing [identity layer](#identity-layer): read all sections / partial-upsert named sections. `?agent=<id>` selects a [per-agent scope](#per-agent-identity-013) (server resolves override/global/off + merge); invalid id → 400. Recall-style query params on GET → 400 (use `/recent`). (`/context` remains as a backcompat alias.) The web edit surface is the dashboard's Customization drawer (`/dashboard`). |
| `/learnings` | GET | Yes | Learnings + memory index (used by CC SessionStart hook). `/lessons` is a backcompat alias for the same handler |
| `/ingest` | POST | Yes | Explicit write: accept a single pre-distilled memory (backs `hicortex_ingest`; `/distill` is the session-capture path) |
| `/update` / `/delete` | POST | Yes | Update a memory (re-embeds on content change) / permanently delete one and its links |
| `/enrich` | POST | Yes | Corroborate a memory — bumps corroboration + base strength (never the recall use/exposure counters) |
| `/index` | GET | Yes | Knowledge domain index |
| `/graph` | GET | Yes | Graph queries: `op=neighbors\|hubs\|path\|export` |
| `/spaces` + `/spaces/*` | GET/PUT/POST/PATCH/DELETE | Yes | Spaces admin API behind the console's Spaces drawer and `hicortex space` (see [Spaces](#spaces-028)) |
| `/viz` | GET | Shell only | The knowledge-graph page; its data comes from bearer-only `/graph` |
| `/dashboard` | GET | Shell only | The web console; its data comes from bearer-only `/dashboard/data` and friends |
| `/account` | GET | Yes | Display identity for the console nav (name/org/plan from config) |
| `/sse` | GET | Yes | MCP SSE stream for agent connections |
| `/messages` | POST | Yes | MCP message endpoint |

## Editions and limits

The edition an installation runs in is set by the license key it finds, or by the absence of one. Editions differ by limits only — every feature is in every edition.

| Edition | Spaces |
|---|---|
| Community (no key) | the default space only |
| Registered (a free key) | 2 |
| Business | unlimited |

An agent is each project, folder, or repository an agent works in, whichever harness runs it; separate sessions count once. **Agents are counted, not limited:** an agent counts as active for 30 days after it last captured, and no capture is refused for the agent count. **Only adding spaces is limited.** Reading, search, editing, deleting, and export are never limited, and nothing that has become a memory — or has been accepted into the capture queue — is ever deleted.

**A free key.** Register with your email on the Hicortex website, then enter the key:

```bash
npx @gamaze/hicortex license key hck-…
```

The first use of a free key starts a trial of the Business edition for 30 days; afterwards the Registered limits apply. The software confirms the key online about once a day; when it cannot reach the service, nothing changes. `hicortex license show` prints the edition, the limits, and how long the license is valid.

**Offline.** An air-gapped installation enters a signed license with `hicortex license import <file>` (or the token as the argument). The license is stored in `~/.hicortex/lease.json` — keep a copy of that file, because the backup archive does not include it.

**Existing installations.** The first start on 0.30 opens a window of 30 days in which nothing is refused and no space limit is shown; the console, `hicortex status`, and `hicortex doctor` name the date it ends. Register a free key before then and nothing changes for you. At the end of the window, an installation without a key runs as Community.

**When the space limit is reached.** Creating or unarchiving a space beyond the cap is refused with an error naming the limit; existing spaces keep working. Agents are counted, not limited: the console, `hicortex status` and `hicortex doctor` show how many agents captured in the last 30 days, and no capture is refused for the agent count.

**Accepting the license.** New installations accept the license by installing. An existing installation — upgraded automatically or by hand — keeps working and records its acceptance with `hicortex license accept` or the console's Accept button. Until then 0.30 keeps working: capture and recall run and nothing pauses. To decline, run `hicortex stay-on-029`: it returns the installation to the newest 0.29 release, which keeps the license it was released under.

## License

Hicortex is **source available** under the [Hicortex License 1.0](https://hicortex.gamaze.com/license), together with the Edition and License Key Terms; both texts ship with the package (`LICENSE` and `EDITION-TERMS.md`) and are published at [hicortex.gamaze.com/license](https://hicortex.gamaze.com/license).

Use is free within the limits of the free editions: without a key, the default space; with a free key (register with your email), two spaces and 30 days of the Business edition to start. A paid Business key raises the limits — unlimited spaces. Agents are counted, not limited. Building Hicortex into a product or service provided to others requires a separate commercial license.

Versions released before 0.30.0 keep the license they were released under; versions ≤ 0.7.1 published to npm remain MIT-licensed.

## Uninstall

```bash
npx @gamaze/hicortex uninstall    # Claude Code
openclaw plugins uninstall hicortex  # OpenClaw
```

Database preserved by default. Remove all data: `rm -rf ~/.hicortex`

## Configure — OpenClaw

Optional config (add to plugin entry in `~/.openclaw/openclaw.json`):

| Field | Default | Description |
|-------|---------|-------------|
| `serverUrl` | `http://127.0.0.1:8787` | Hicortex server URL. Change for remote servers. |
| `authToken` | _(none)_ | Bearer token. Not needed when the browser or program addresses the server as `localhost` or a loopback address; addressed through a machine name — also on the same machine, also through a proxy that forwards the public name — it is asked for. Get the token from `hicortex status` on the server. |
| `defaultProject` | _(none)_ | Project name sent on recall, search, recent, and ingest whenever the gateway supplies no project (Hermes `default_project` parity). |
| `recallLimit` | `8` | Max memories per recall on the pre-0.14 `/search` fallback. The pushed recall index is sized by the server's release-managed calibration — the server accepts no client limit. |
| `scaffoldDeadMan` | `true` | Auto-scaffold the dead-man identity-guard line into the agent workspace bootstrap (`BOOTSTRAP.md`) at startup. Set `false` to disable the write and any file creation entirely. |

If `serverUrl`/`authToken` are absent from the config, the `HICORTEX_URL` and `HICORTEX_AUTH_TOKEN` environment variables are used as fallbacks (config always wins).

## LLM Configuration

LLM selection is **user-controlled**: `npx @gamaze/hicortex init` detects candidates and asks you to choose. Nothing is silently auto-applied at runtime.

| Method | Config key | Notes |
|--------|-----------|-------|
| Ollama (local) | `llmBackend: "ollama"` | Set by init; no API key needed |
| Claude CLI | `llmBackend: "claude-cli"` | Uses CC subscription; no API key needed |
| Custom provider | `llmBaseUrl` + `llmApiKey` | Any OpenAI-compatible endpoint. **Keyless local endpoints (LM Studio, llama.cpp, an MLX server) still need a non-empty `llmApiKey`** — the pair is what selects this method, so set any placeholder, e.g. `"llmApiKey": "local"`; it is sent as the bearer and ignored by the server |
| Azure OpenAI (AI Foundry) | `llmProvider: "azure"` + `llmBaseUrl` + `llmApiKey` (+ `llmModel`) | The OpenAI-compatible path with the Azure dialect: requests carry `max_completion_tokens` (Azure 400s on `max_tokens`) and Bearer auth; `enableThinking` is ignored — leave it unset |
| Hicortex env vars | `HICORTEX_LLM_BASE_URL` + `HICORTEX_LLM_API_KEY` (+ `HICORTEX_LLM_MODEL`) | Read by a **foreground** `hicortex server` / `hicortex nightly` only. The installed daemon and nightly timer do not inherit your shell environment, so for the installed service put the values in `config.json` — `hicortex doctor` probes the model through that file |

If no LLM is configured, the server starts in **recall-only mode**: search, lessons, and identity work; `/distill` and consolidation are disabled. Run `npx @gamaze/hicortex init` to configure (or answer the model question in `init apply`), then confirm with `hicortex doctor` — a configured model that does not answer is reported as broken, not as configured.

## Database

Canonical location: `~/.hicortex/hicortex.db`. The OC plugin no longer owns its own database — it is a thin client to the server. Previously, OC installations at `~/.openclaw/data/hicortex.db` were migrated automatically on upgrade; this migration path remains in the server's `resolveDbPath` for any pre-0.10.0 installations.

## Backups

The live DB runs with WAL on, so a plain `cp`/`tar` of `hicortex.db` is **torn** (the `-wal` file holds uncommitted pages → a copy that looks fine until you restore it). `hicortex backup` uses SQLite's online-backup API (`db.backup()`) to fold the WAL into a single consistent snapshot, then packages it with the hand-edited identity layer and capture state into one `tar.gz`.

**Run a backup:**

```bash
npx @gamaze/hicortex backup
# → writes ~/.hicortex/backups/hicortex-<ISO>.tar.gz
```

The artifact contains the irreplaceable data only: `hicortex.db`, the whole `identity/` tree (global + per-agent `agents/<id>/`), `state.json`, and `capture-cursors.json`. It deliberately **excludes** `config.json` (secrets: `authToken`/`llmApiKey`), `models/`, logs, and the `backups/` dir itself.

**Offsite copy via a hook.** Set `backupCommand` in `~/.hicortex/config.json` and it runs after every backup with the artifact path appended as the last arg (cloud creds + alerting stay in your wrapper, out of the product):

```jsonc
{
  "backupDir": "/mnt/backups/hicortex",          // optional; default <home>/backups
  "backupCommand": "rclone copyto",              // invoked: rclone copyto <path> remote:hicortex/
  "backupRetention": 7                           // keep the N newest artifacts (default 7; 0 = keep all)
}
```

**Retention.** After every successful write, the backup dir is pruned to the `backupRetention` newest artifacts — without it each nightly adds a tar.gz forever. Only files matching the product's own `hicortex-*.tar.gz` pattern are ever removed; anything else you keep in the dir is untouched. That pattern is the pruner's — **do not name your own copies `hicortex-*.tar.gz`**: a manual copy kept in the backup dir under that shape counts against retention and will be deleted once it falls past the boundary. Name operator copies differently (e.g. `manual-2026-08-19.tar.gz`). Applies to the nightly stage and `hicortex backup` alike (not to `--stdout`, which writes nothing on disk).

A failing, missing, or timed-out hook (5 min) reports failure and **never throws** — the artifact is already on disk; only the offsite copy didn't land. Both `hicortex backup` (non-zero exit) and the nightly stage surface the failure.

**Stream to stdout** (pipe to any offsite transport, no on-disk artifact):

```bash
npx @gamaze/hicortex backup --stdout | rclone rcat remote:hicortex/$(date -I).tar.gz
```

`--stdout` is mutually exclusive with `--out`/`backupDir`.

**Nightly stage.** Every full nightly run takes a backup automatically after consolidation and runs the hook if configured — and prunes per `backupRetention`. `--consolidate-only` runs back up too, but at most once a day: the stage is skipped only while the newest existing artifact is younger than ~20 hours (so a timer that fires several times a day still yields exactly one backup per day, bounded by retention). `--capture-only` never backs up (it is frequent and stateless). Backup failure does NOT fail the nightly — capture + consolidation have already succeeded; the failure surfaces as `backupOk:false` in the dashboard snapshot and telemetry for alerting.

**Restore (manual):**

```bash
# 0. Stop the server (so no writer is touching the DB).
# 1. Save a current artifact (if the server is still up):
npx @gamaze/hicortex backup --stdout > save.tar.gz
# 2. Extract it:
mkdir /tmp/restore && tar xzf save.tar.gz -C /tmp/restore
# 3. Drop the snapshot into place + restore the identity/state files.
#    ONE place per file: the database at the path the server ACTUALLY uses
#    (check `hicortex status` for the resolved DB path — it is
#    ~/.hicortex/hicortex.db by default, BUT if you set HICORTEX_DB_PATH or
#    run a hosted tenant, where the DB lives at /data/hicortex.db, restore
#    there instead); identity, state and capture cursors in the Hicortex home
#    (whatever HICORTEX_HOME names — ~/.hicortex is the default; the same
#    home the configuration lives in, never beside a relocated database):
DB=~/.hicortex/hicortex.db          # ← verify with `hicortex status`
cp /tmp/restore/hicortex.db "$DB"
cp -r /tmp/restore/identity/* ~/.hicortex/identity/
cp /tmp/restore/state.json ~/.hicortex/state.json
cp /tmp/restore/capture-cursors.json ~/.hicortex/capture-cursors.json
# 4. Restart the server and verify (hicortex status).
```

**Restore drill — required before relying on this.** A backup you haven't restored is unverified. Before the first paying customer (and periodically after), run the full restore procedure above into a throwaway `HICORTEX_HOME` and confirm the server opens the DB, recall returns seeded memories, and the identity layer renders. A future `hicortex restore` command is planned; the manual drill is the bar for now.

## Development

```bash
cd packages/hicortex
npm install
npm run build
npm test
```

## Troubleshooting

**Start with `hicortex doctor`.** It checks the things `status` only labels: is the server reachable, does the configured model answer one small real call, is the nightly scheduled (enabled and active), is the store readable, is every harness chosen at install connected. Each failed row names the command that fixes it; the exit code tells the truth — 0 healthy, 2 degraded (a warning, nothing required broken), 1 broken. `--json` prints the same checks as one document. Doctor never repairs, never changes config, never restarts anything, and never prints the auth token or an API key.

**The server listens on every interface (0.0.0.0), not just localhost.** That is by design — thin clients and remote agents must reach it. It is not an exposure: every route except the public `/health` probe requires the server's auth token, and only connections from the server's own machine bypass it. Remote callers (another machine's Claude Code, Hermes, OpenClaw, an MCP client) need the token `hicortex status` shows on the server machine; for a client install, hand it over with `init --server <url> --token-file <path>` or `--token-stdin`.

**`init` fails with "Refusing to write ~/.hicortex/config.json":** the file exists but is not valid JSON — usually a hand-edit slip (a trailing comma, a truncated write). `init` refuses rather than overwriting it, because overwriting would lose `authToken`, `licenseKey`, and your `domains` list. Two ways out:

1. **Preferred — fix the JSON.** The error names the parse failure and its position. Correct it and re-run `init`. Nothing is lost.
2. **`npx @gamaze/hicortex init --repair-config`.** Moves the broken file to `config.json.corrupt-<timestamp>` and rebuilds from scratch. Nothing is deleted, and it prints the top-level key names it found (names only — never secret values) so you know what to copy back. **This mints a new `authToken`**, so every thin client pointing at this server must be updated or its recall will silently 401 (recall is fail-soft — you will see no error, just no memories).

The nightly and the server behave differently on purpose: a malformed config makes them log a warning and run degraded rather than refuse to start, so a broken config never takes recall offline.

**Dashboard shows a login card:** the console needs the install's token — `hicortex status` on the server machine prints it; localhost connections skip it. `hicortex doctor` confirms the server is reachable.

**Tools not visible to agent (OC):** The plugin auto-adds tools to `tools.allow` on startup. Restart the gateway after install.

**OC plugin: "Server unreachable":** The plugin requires a running Hicortex server. Run `npx @gamaze/hicortex init` on the same machine, or set `serverUrl` in the plugin config (`plugins.entries.hicortex.config` in `~/.openclaw/openclaw.json`; bare top-level keys also work) to point at a remote server.

**LLM auto-config failed:** Check logs for `[hicortex] WARNING`. Add `llmBaseUrl` to plugin config or set `HICORTEX_LLM_BASE_URL` env var (applies to server setup, not the OC plugin itself).

**No lessons generated:** Reflection requires an LLM. Check that your provider is accessible and has sufficient quota.

**First startup slow:** The embedding model (~130MB) downloads on first run. Allow up to 2 minutes.

**Server won't start (CC):** Check `~/.hicortex/nightly.log` for errors. Verify port 8787 is free: `lsof -i :8787`.

**Multiple CC sessions:** The HTTP server handles multiple concurrent sessions. Do not use stdio transport — it spawns separate processes per session.

**Ollama timeout on large sessions:** Hicortex uses streaming mode with one 60 s retry on a total failure (a second consecutive failure counts toward the endpoint breaker instead). If the first call fails while the model loads, the retry usually covers it.
