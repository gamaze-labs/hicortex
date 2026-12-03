# Installing Hicortex with your agent

Give this page to your AI agent — paste the line below, or link the page. The agent runs the installer for you and asks you, in the conversation, every question the installer needs answered. You never need to open a terminal.

> Install Hicortex on this machine. Read https://raw.githubusercontent.com/gamaze-labs/hicortex/main/docs/agent-install.md and follow it. Ask me every question one at a time, exactly as the installer asks it, and never choose a model for me.

## What you will be asked

1. **Where should memory live?** On this machine (a new memory server), or on a server you already run (its address — and its token only if that server asks for one).
2. **Which model?** One model does all the distilling and consolidation. The options are exactly the ones the installer detects on your machine: a local Ollama model (nothing leaves the machine), the Claude CLI (uses a Claude subscription), an API key it found (named by where it came from — the key itself is never shown), or any OpenAI-compatible API you name (address, key, model). You can also skip: the server then runs recall-only until you choose.
3. **Which agents should be connected?** Claude Code, Hermes, Pi, opencode, OpenClaw — only the ones you list are set up.

## The steps the agent follows

The installer is an interview with two commands: `init plan` reads the machine and asks (it writes nothing); `init apply` installs from the answers. A third, `hicortex doctor`, proves the result. Use the wording these commands print — the ids, the option labels, the `OPEN:` and `RESULT:` lines — rather than paraphrasing them.

1. **Run `npx @gamaze/hicortex init plan`.** It prints what it found (the machine, an existing install, the agents present, any model already configured), what an install would do, the questions with their options, the answers-file format, and the exact apply command.

2. **Relay the questions to the user ONE AT A TIME, in the plan's order, with the options exactly as the plan lists them.** Ask before choosing a model — never pick one for the user, not even the entry marked "recommended" (that is only the terminal menu's default). Stop at each question and wait for the answer.

3. **Write the answers to a JSON file as they arrive** (for example `hicortex-answers.json`), keyed by the ids the plan prints: `mode`, `client.serverUrl`, `client.token` (only if the server asks for one — it can also name a `client.tokenFile` path), `model` (`choice` plus the fields that choice needs), `harnesses`, `claudeDesktop`. The model API key and the server's access token go in that file — or the token in a file you pass with `--token-file <path>` or over standard input with `--token-stdin` — never on the command line.

4. **Run `npx @gamaze/hicortex init apply --answers hicortex-answers.json`.**
   - **Exit 2** — an answer is open or contradictory. The `OPEN: <question id> — …` lines say which. Relay them to the user, wait for the answer, update the file, run apply again. Nothing was written.
   - **Exit 1** — the install ran and something failed. Show the user the `RESULT:` block's `Failed:` lines and the fix each names. Do not retry blindly.
   - **Exit 0** — installed. Show the user the `RESULT:` block (mode, server, model, where the auth token is stored, each agent and how it was connected, everything written).

5. **Run `npx @gamaze/hicortex doctor` and show the user its output as it is — do not summarize it away.** It proves the install works rather than that it is configured: the server reachable, the model answering (one small real call), the nightly scheduled, the store readable, every agent chosen at install connected. Then:
   - `result: HEALTHY` (exit 0) — done.
   - `result: DEGRADED` (exit 2) — show the `⚠` rows and their `fix:` lines.
   - `result: BROKEN` (exit 1) — show the `✗` rows and their `fix:` lines; fix only what the user agrees to, then run doctor again.

6. **What the agent must never do:**
   - Echo the auth token or a model API key into the conversation, a log, or a command line. `init apply` names the file the token is stored in and points at `hicortex status`; leave it at that.
   - Pick a model, a server address, or a set of agents on the user's behalf.
   - Run `init` without answers and call it installed — from an agent's non-interactive shell the model question is silently skipped and the server lands recall-only, which is not what the user answered. Always go through `init plan` / `init apply --answers`.
   - Pass secrets as command-line arguments (`--token`, `--api-key`): the installer refuses them by design.
   - Hand-edit `~/.hicortex/config.json` to "finish" an install; add the answer to the file and re-run `init apply`.

## Notes

- The installer connects Claude Code, Hermes, Pi and opencode itself. **OpenClaw is not connected by the installer**: the user runs `openclaw plugins install @gamaze/hicortex` and restarts the gateway (the plugin needs a running server). If OpenClaw was chosen, `hicortex doctor` reports it as not connected until that is done.
- The memory server accepts connections from other machines on your network; they need the install's token (`hicortex status` shows it on the server machine). Connections from the machine itself need no token.
- The install writes `~/.hicortex/` (config, database, identity), the connections for the agents you listed, and a systemd/launchd schedule for the nightly job — the full nightly on a server install, a capture-only nightly on a client. It sends anonymous usage statistics (counts only, no content); tell the agent "disable telemetry" if you want that off.
- Works on macOS and Linux. Windows is not supported for the server.
