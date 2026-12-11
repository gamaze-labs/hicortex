# Hicortex — AI Fleet Memory

[![Hicortex MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/gamaze-labs/hicortex/badges/score.svg)](https://glama.ai/mcp/servers/gamaze-labs/hicortex)

<img src="docs/dashboard-composition.png" alt="The Hicortex console: agents, memory precision, nightly analytics and the brain map" width="800">

[![npm](https://img.shields.io/npm/v/@gamaze/hicortex.svg)](https://www.npmjs.com/package/@gamaze/hicortex)
[![Downloads](https://img.shields.io/npm/dt/@gamaze/hicortex.svg)](https://www.npmjs.com/package/@gamaze/hicortex)
[![License: Hicortex License 1.0](https://img.shields.io/badge/License-Hicortex_License_1.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

**Shared memory for AI agents — it corrects itself overnight, and what one agent learns, the whole fleet knows.** One memory across every agent, every project, every machine — they stop assuming and start knowing.

- **One brain, every harness** — Claude Code, Hermes, OpenClaw, Pi, OpenCode, and any MCP-compatible agent share the same memory.
- **Pushed, not pulled** — in every supported coding agent, a compact recall index is injected on *every prompt*, so the decisions, corrections, and context an agent needs are already in front of it. No re-explaining, no copy-paste, nothing to maintain. **Zero LLM calls per turn** — no API cost or rate-limit hit from recall.
- **Consolidates overnight** — each night it reads the day's sessions, distills what matters, and turns it into Learnings, links, and a knowledge graph.
- **Local-first** — raw sessions never leave the machine; only distilled memory is stored.

## Install

```bash
npx @gamaze/hicortex init
Claude Desktop: one "yes" during init.
```

Auto-detects your environment, configures one LLM (Ollama, the Claude CLI, or an API key), installs a local daemon (launchd on macOS, systemd on Linux), and registers MCP tools with Claude Code.

**Or install with your agent:** paste one prompt to your AI agent and answer its questions in the conversation — the agent runs `init plan` (read-only: what the installer found and what it asks), relays the questions one at a time, installs with `init apply --answers <file>`, and proves the result with `hicortex doctor`. Nothing is chosen on your behalf and secrets never touch a command line. The agent's instructions are in [docs/agent-install.md](docs/agent-install.md).

For multi-machine setups, point thin clients at a shared server — no local DB or LLM on the clients, and capture stays automatic on every machine (each client schedules its own capture-only nightly):

```bash
npx @gamaze/hicortex init --server https://your-server.example.com
```

`init` auto-detects the other harnesses and installs their clients: a Pi extension (`~/.pi/agent/extensions/hicortex.ts` — pushed recall, identity + lessons, the nine tools; or copy `pi-extension/hicortex/index.ts` there manually), an OpenCode plugin (`~/.config/opencode/plugins/hicortex.ts` — the same trio; or copy `opencode-plugin/hicortex/index.ts` there manually), and the Hermes plugin — only the harnesses it detects or you name with `init --clients`. OpenClaw is the exception: its plugin is installed by `openclaw plugins install @gamaze/hicortex`, not by init. [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter) remains a generic MCP escape hatch for any harness (verified against the SSE endpoint) — Pi no longer needs it. See the [install docs](https://hicortex.gamaze.com/docs/installation.html).

## How it works

```
CAPTURE (nightly)        CONSOLIDATE (nightly)             RECALL (every prompt)
sessions → denoise       score · reflect · link            a compact index of
→ POST /distill          decay · dedup · supersede         relevant memories is
                         (one model, all phases)           pushed into the prompt
                                                           → full text lazy-loaded
```

Memories strengthen when agents use them, fade when they don't, and link to related ones automatically. Retrieval is hybrid BM25 + vector search — zero-LLM at query time.

The first nightly run captures the last 7 days of sessions by default (not your entire history) — run `hicortex nightly --recapture-window <days>` once to import more.

## Features

- **Per-prompt recall push** — relevant memory lands in context every turn; the agent fetches full content with `hicortex_get` only when it needs it.
- **A console for the whole fleet** at `/dashboard` — agents (flat, by space, by machine), analytics, the memory brain and its map, and two live drawers: Customization (the standing identity) and Spaces.
- **Spaces — private memory pools** beside the shared one: per-space members, workspace patterns and an optional model; capture is stamped, reads are gated on the server, consolidation never mixes spaces, and a space can be archived (frozen, invisible, restorable) instead of deleted.
- **Knowledge graph** at `/viz` — memories clustered by domain, connected by relationship edges.
- **Domains & tags** — multi-tag classification with a configurable vocabulary; your categories drift with your data.
- **Learnings from reflection** — nightly reflection extracts general, reusable Learnings, not just Experience logs.
- **Self-correcting store** — every night, stale facts are rewritten in place with dated provenance; near-duplicates resolve into one (verbatim copies kept free, merges recoverable); superseded decisions are demoted, never re-surfaced. No zombie memory.
- **Unprompted by design** — coding agents get recall injected via hooks; instruction-capable clients (Claude Desktop, Cursor-class) get standing instructions, so memory is used without being asked. Plain MCP clients keep full search.
- **Self-calibrating** — recall, decay and merge boundaries report their own statistics; tuning is measured, never guessed.
- **Standing context layer** — hand-edited "who you are / how to work" Markdown, injected every session, never decayed.

## MCP

Ten MCP tools — `hicortex_search`, `hicortex_get`, `hicortex_recent`, `hicortex_ingest`, `hicortex_learnings` (`hicortex_lessons` kept as an alias), `hicortex_identity`, `hicortex_index`, `hicortex_graph`, `hicortex_update`, `hicortex_delete` — plus a bundled memory skill (`hicortex-memory`) for OpenClaw agents covering the same tools. [Full reference →](https://hicortex.gamaze.com/docs/)

## Stack

TypeScript · Node.js 20+ · SQLite + sqlite-vec + FTS5 (semantic + full-text in one DB) · ONNX embeddings (bge-small-en, CPU) · MCP over HTTP/SSE · one configurable LLM (Ollama, Claude CLI, or any OpenAI-compatible endpoint).

## Development

```bash
git clone https://github.com/gamaze-labs/hicortex.git
cd hicortex
```

Before you open a pull request, build the package and make sure it compiles: `cd packages/hicortex && npm install && npm run build`. The project's test suite is not part of the public repository; the maintainers run it before every release.

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Links

- **Website:** [hicortex.gamaze.com](https://hicortex.gamaze.com)
- **Docs:** [hicortex.gamaze.com/docs](https://hicortex.gamaze.com/docs/)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **npm:** [@gamaze/hicortex](https://www.npmjs.com/package/@gamaze/hicortex)
- **Issues:** [gamaze-labs/hicortex/issues](https://github.com/gamaze-labs/hicortex/issues)
- **Security:** [SECURITY.md](SECURITY.md)

## License

Hicortex is **source available** under the [Hicortex License 1.0](LICENSE), together with the Edition and License Key Terms — both texts are published at [hicortex.gamaze.com/license](https://hicortex.gamaze.com/license) and ship with the software ([EDITION-TERMS.md](EDITION-TERMS.md)).

Use is free within the limits of the free editions: without a key, the default space; with a free key (register with your email), two spaces and 30 days of the Business edition to start. A paid Business key raises the limits — unlimited spaces. Agents are counted, not limited. Building Hicortex into a product or service provided to others requires a separate commercial license — see [COMMERCIAL.md](COMMERCIAL.md).

The limits, the free key, the 30-day window for existing installations, and how to decline are described in [Editions and limits](packages/hicortex/README.md#editions-and-limits). Versions released before 0.30.0 keep the license they were released under.
