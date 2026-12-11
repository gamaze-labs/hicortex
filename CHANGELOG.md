# Hicortex Changelog

All notable changes to this project are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/).

## [0.30.1] — 2026-12-11

### Added — the console enters and clears the license key; the Agents list excludes

- **The console's License view enters and removes a license key.** On an installation without a key the view shows a masked key field and the same trial note the command prints (the key's first use is the check-in the entry makes, so a fresh free key's trial starts there); with a key it offers Remove. Both go through the command's own key switch and clear (`PUT` and `DELETE /license/key`): the key's shape (`hck-` and 32 lowercase hex characters) is checked before anything else, the daemon's bearer or localhost rule applies, a request from another origin is refused whatever the operator's origin list says, a hosted home refuses, and the key is never returned or logged (answers carry the first eight and last four characters). Removing a key keeps the license acceptance record, and the answer says so.
- **Each row of the console's Agents list has an Exclude toggle, and a header count lists what is excluded.** The toggle (two clicks to exclude) calls the existing excluded-list routes; "N excluded — show" lists the agents and folders on the list, each with an include-again control. An older server without the list shows no control.

### Changed — linked git worktrees are the project they were created from

- **A session run inside a linked git worktree is the same agent, the same workspace and the same exclusion, space and confidential-marker decision as the project it was created from.** The client translates the worktree's path to the same relative path inside the main worktree (found with `git rev-parse --git-dir --git-common-dir --show-toplevel`) and sends that as `workspace_path`, so the agent id is the main folder's name; the original folder rides next to it as `workspace_origin`. A normal checkout, and every subfolder of one, keeps exactly the id and path it had (agents that live as subfolders of a parent repository stay separate). Every folder rule judges both paths and applies when either matches: the excluded list (the capture, the Claude Code hooks, the Pi, opencode and OpenClaw plugins, the server's intake, the queue's drain re-check and `/excluded/check`), the space path patterns at the intake, and the confidential marker (found on either folder chain). git is run with an argument array and a 2 second timeout, once per distinct folder per run; if git cannot answer, the folder is used as before. The inbox gains a nullable `workspace_origin` column (a forward-only migration) so a queued segment is re-checked by both paths when its folder is excluded later. Memories already stored keep their attribution, and a worktree folder that has been deleted can no longer be translated.

### Changed — the transition window is shown

- **An existing installation inside its 30-day window now sees the window everywhere it is promised.** The license read model reported the limits as off inside the window, so `hicortex status`, `hicortex doctor` and the console never showed the end date and the console never asked the installation to accept the license. It now reports the window as its own state with one dated line, "Space limits start on <date>: Community — the default space. Register a free key before then and nothing changes." (it names the space limits only; agents are counted, not limited), and the console's acceptance overlay and what-changed banner appear inside the window until the license is accepted (`hicortex license accept` or the console's button) or dismissed for the session; accepting or declining gates nothing. An installation that has entered a key and waits for its first check-in sees "Key entered — waiting for the first check-in." on every surface and no window line. The limits themselves, the capture admission and the window's length are unchanged.

### Changed — license show and key --clear

- **`hicortex license show` on an installation without a key names the edition in force (Community) and the command that enters a key (`hicortex license key <key>`), with the free-key page.** `hicortex license key --clear` now says plainly that the license acceptance record is not touched by the command.

### Changed — agents are counted, not limited

- **The agent count no longer limits anything: no capture is refused for it, in any edition.** The console, `hicortex status` and `hicortex doctor` show how many agents captured in the last 30 days, without a cap, an over-limit label or a "not captured" note; the license block's `limits.agents` keeps `used` and reports no cap, and a lease's agent claim no longer caps the count. The edition's space limit is unchanged (creating or unarchiving a space beyond the cap is refused; existing spaces keep working). The console's plan overlay, the READMEs and the commercial summary list spaces only. `hicortex license show` and the import summary no longer print an agent line.

### Added — excluded folders and agents stop receiving memory too

- **An excluded folder or agent stops capture and the harness integrations' recall, lessons and identity injection.** For a Claude Code session in an excluded folder (or of an excluded agent) the recall hook and the session-start hook send nothing and print nothing: the hooks fetch the server's excluded list (cached for a minute in the home folder), match the session's folder locally and stop before any request, so the prompt, the folder and the session id never leave the machine. The Pi extension and the opencode plugin ask the server once a minute whether the session's folder or agent is excluded (only the folder path and agent id are sent, never a prompt) and, for an excluded session, inject nothing and answer their nine memory tools with "not available" without a request. If the list cannot be read or checked, the session injects and sends nothing; the last good answer is used for up to ten minutes so a brief outage does not silence recall (a folder excluded within that window is not caught client-side; the server's own check covers it wherever the request names the agent or folder), and an HTTP 404 from an older server proceeds. On the server, the read endpoints (`/recall-index`, `/learnings`, `/identity`, `/search`, `/memory`, `/recent`, `/enrich`, `/graph`) answer an excluded caller — named by `agent` and/or `workspace_path` — with their own empty shape (parameter validation and the recall turn counter behave as for any caller), record nothing for it, and answer 503 when the list is unreadable; `GET /excluded/check` answers whether a folder or agent is excluded. The OpenClaw plugin now sends its agent id and, where the gateway passes it, the workspace folder on its recall, identity and lessons calls (an installed plugin picks this up on its next update). Folder entries match only where a workspace path is carried; Hermes and OpenClaw carry no folder of their own, so only agent entries apply there, and a tool call over MCP carries no folder at all. This is not an access-control boundary: the server's token remains the trust boundary, and a process that holds it can still read through routes that carry no caller. (#833)

## [0.30.0] — unreleased

### Added — excluded folders and agents

- **A folder or an agent can be excluded from memory entirely.** `hicortex exclude add <folder>` (or `--agent <id>`), `remove` and `list` manage an excluded list on the server (`GET /excluded`, `PUT /excluded/add|remove`, stored in `config.json` under `excluded`, in force on the next request). A folder uses the space path syntax and always covers its subfolders; an agent id is the same harness-independent id the spaces use. The capturing machine fetches the list before every nightly run and skips a matching session before it is packed, denoised or sent — nothing from an excluded folder leaves the machine — advancing that session's cursor so it is never re-read. If the list cannot be fetched (anything but an HTTP 404 from an older server), the run captures nothing and holds every cursor and the watermark; a list the server cannot read (a corrupt `config.json`, or a malformed `excluded` value; `"excluded": null` counts as no list) is an error (503), never an empty list, and the server-mode nightly then captures and drains nothing — **while `config.json` is unreadable, `/distill`, `/ingest`, capture and the drain are stopped for all agents** (fail closed; `hicortex status` says so; fix the file and everything resumes). Segments already queued on the server before their folder or agent was excluded are dropped undistilled at the next drain. Exclusion is by a session's working folder (per entry for Claude Code), not by the files it touches; symbolic links are not resolved, `..` segments and Windows drive paths are refused. The server also refuses an excluded agent or workspace on `/distill` and `/ingest` (a 200 skip: no queue entry, no model call, nothing stored). Exclusion beats spaces and the confidential marker. It stops future captures only; stored memories are untouched. Hermes sessions carry no folder, so only an agent id matches there. (#669)

### Added — editions and license keys

- **Editions limit how many agents and spaces an installation adds; nothing else.** Community (no key): 5 agents and the default space. Registered (a free key): 15 agents and 2 spaces. Business: 50 agents and unlimited spaces. An agent is each project, folder or repository that captures; it stays active for 30 days after its last capture. Reading, search, editing, deleting and export are never limited, and nothing stored is deleted.
- **A capture from an agent beyond the limit is skipped, and says so.** The server answers with a skip, the console marks the agent *OVER LIMIT*, and `hicortex status` and the nightly log report it. An agent that captured within the last 30 days keeps capturing at any count, so the limit stops new agents only; an agent idle for more than 30 days counts as new again. Creating or unarchiving a space beyond the cap is refused with an error that names the limit.
- **`hicortex license` enters and inspects a license key.** `key <key>` enters one, `key --clear` removes it, `show` prints the edition, the limits and the validity, `accept` records acceptance of the license, `import <file|token>` installs a signed license offline, and `check-in` confirms the key online now. The daemon confirms a key online about once a day; when the service is unreachable nothing changes.
- **A free key starts a 30-day trial of the Business edition on its first use,** then the Registered limits apply.
- **Existing installations get a 30-day window.** The first start on this release opens it; nothing is refused and no limit is shown until it ends, and the console, `status` and `doctor` name the date. A key entered inside the window applies its own limits.
- **`status`, `doctor` and the console show the license.** `doctor` adds an advisory `license-key` row (it never changes the exit code); the console gets a License entry and an acceptance overlay. New installations accept the license by installing; an existing one accepts with `hicortex license accept` or the console. Declining runs `hicortex stay-on-029`.
- **The daemon's daily confirmation line names the free limits when they apply,** the same as `hicortex license check-in` does.

### Changed — console plans

- **The console's plan overlay links the free-key sign-up page.** The Registered plan's action is a link to the sign-up page when the server's license block carries its https address (`registerUrl`), else the disabled button as before; the line under the plans is now the tax and licensing note.

### Changed — license address

- **The license text is linked at `https://hicortex.gamaze.com/license`** in the acceptance lines and the console.

### Added — trusted verification keys

- **The package trusts three verification keys of the issuing service.** The public keys ship with it; a lease or a check-in reply signed by any other key is refused. (#805)

### Added — way back to 0.29

- **`hicortex stay-on-029` returns an install that moved to 0.30 to the newest 0.29.x.** It sets `updateChannel` to the 0.29 line in config.json AND regenerates the scheduled daemon, nightly and — on a client — the capture job through the installer's own functions, so what runs next is `@gamaze/hicortex@0.29` (either step alone is not enough: the units' ExecStart is written at install time). Idempotent in server and client mode; prints what it did, the exact commands that undo it, and what happens to a running daemon (it keeps its loaded code until it restarts, with the restart named); a failed step is named and exits non-zero with the unit files still written. The way back is ONE exported function (`runStayOn029`) — the command delegates to it, and anything else that returns an install to 0.29 calls the same function. The console (a dismissable banner), `hicortex status`, `hicortex doctor` (an information row, never a failure) and one line per nightly run point to the command in one sentence; an install already staying on 0.29 sees the fact instead. (#799)

### Changed — license

- **The license changes with the next release: from 0.30.0 the software is under the Hicortex License 1.0.** The repository and the npm package carry the new license together with the Edition and License Key Terms (`EDITION-TERMS.md`), both shipped in the tarball and published at hicortex.gamaze.com/license; the npm `license` field points at the file. Use stays free within the limits of the free editions, and a paid key raises the limits. Versions released before 0.30.0 keep the license they were released under. (#686)

### Changed — nightly

- **Installs still running the legacy project-grouping domain mode get one clear warning per daemon start and per nightly run.** The warning says no knowledge domains are configured and that re-running the installer moves the install to knowledge domains. The old mode keeps working exactly as before — nothing is migrated, and no default vocabulary is created behind the user's back. (#704)

### Removed — configuration

- **The retired `consolidateMaxLlmCalls` config key no longer sets anything.** A config still carrying the key gets the existing removed-key warning at boot and on every nightly run, naming `nightlyLlmCallBudget` as the key to use; the budget itself is unchanged. (#704)

### Fixed — state locks

- **A lock file that cannot be created no longer counts as a held lock.** When a full disk, a read-only or unwritable directory, or descriptor exhaustion stopped the single-flight lock file from being created, the lock reported success and the nightly capture, the license check-in and the state writer ran without mutual exclusion. The lock now fails with the error code and path. The nightly capture and the maintenance commands skip the run and print the cause; the check-in and license commands report it and change nothing; the state writer still writes, and says the lock was unavailable rather than busy. A state directory that vanishes mid-acquire is recreated and retried once. (#822)
- **A lock hold released and re-acquired by the same process is no longer mistaken for the old hold when a reclaimer re-checks the lock file.** The re-check compared the file's inode and modification time, which repeat on filesystems that reuse inode numbers (e.g. ext4) when the re-acquire lands within a few milliseconds, so the fresh hold could be removed. Each hold now records a per-hold random token beside the process id, and the re-check compares it too. Older lock files holding only a process id are still read and reclaimed as before. (#814)

- **Releasing a state lock now removes the lock file only if it still holds that hold's own token.** A holder whose lock had been reclaimed after it went stale no longer deletes the reclaimer's live lock when it finishes. The reclaim itself (re-check, remove, re-create) now runs under a short-lived guard file next to the lock, which narrows the window in which two reclaimers could both pass the re-check; a dead-guard break can still race (see the known residuals in the source header). A guard left behind by a crashed process is broken at the next contention; a live process paused for more than 5 seconds inside the reclaim can still be overtaken. A process still running an older version keeps the old unconditional release until it restarts. (#819)

## [0.29.10] — 2026-12-04

### Changed — server

- **Access token required for non-loopback connections.** Requests to `localhost`, `127.0.0.1` or `::1` need no token; any other address, including the machine's own hostname, does. Get the token from `hicortex status`; set it on a client with `init --token-file <file>`.
- **Console behind a proxy: add its origin to `corsAllowedOrigins`.** Writes from unlisted origins are rejected.

## [0.29.9] — 2026-12-02

### Changed — nightly

- **The nightly no longer rebuilds the neighbour graph of the whole corpus for the dashboard snapshot.** On a large install that silently added a quarter of an hour after "pipeline complete". The dashboard's quality block keeps the numbers that are actually shown; the stored-but-never-read corpus counts are gone from new snapshots. (#715)

### Fixed — install

- **Client installs capture on schedule again.** `init --server <url>` installs a scheduled capture job on the client — the same `hicortex-nightly` systemd timer (or launchd plist) the server gets, running `nightly --capture-only` on fixed local-hour slots (default `[8, 20]`, two hours ahead of the server's default drains so the day's sessions are distilled the same evening; the same `consolidationHours` key moves server and client slots, and the legacy `nightlyHour` is honored as before). Until now a client captured only when someone ran `hicortex nightly` by hand: the consolidation timer was server-only and the old capture watchdog had been retired, so nothing scheduled ran on a client at all. A failed timer enable now fails the client install like a server's; a platform without systemd or launchd never fails — the installer prints the command to schedule capture by hand. `hicortex doctor` gives a client the same schedule check as a server (a missing timer is a failure whose fix is re-running `init`) and says "capture scheduled" when it is in place. **Existing clients must re-run `init --server <url>` once to get the schedule** — nothing scheduled runs there yet, so no upgrade can install it by itself. Re-running `init` overwrites a hand-made `hicortex-nightly` unit with the standard one, the same contract the server has always had. (#714)

## [0.29.8] — 2026-12-01

### Changed — console

- **The Brain quadrant reads cleaner.** The Brain map's stage is one continuous depth ramp — darkest at the canvas centre, smoothly lighter to the corners — with no visible disc edge, ring or step; the centre glow is gone with them. In the Corpus block the memories row shows the total alone, with one lighter line under it: `N live · M merged` (omitted when the counts are not available); memories the nightly cleanup folded into another memory are called "merged" now, not "absorbed (kept as evidence)". In the Model block the first row is labelled **API** and reads "OpenAI-compatible" for the default wire (any other backend under its own name), and the faint line under the table that repeated the model name is gone. The Memory precision gauge keeps both readings on the one line above the bar — prompts and memories shown on the left, uses per showing on the right — so below the bar remain only the Low / Healthy / Overfetching labels.

### Changed — package

- **A fresh install is about 300 MB smaller and makes one download fewer.** The package no longer carries a second, unused copy of the ONNX runtime: the embedder runs on the copy that ships inside its model library, so the direct dependency and everything only it needed are gone from the lock file. Embedding is unchanged.

## [0.29.7] — 2026-11-30

### Added — spaces

- **A space can be archived — frozen and out of the way, restorable in one click — so deleting is no longer the only way to be done with a project.** Archive is the third outcome beside delete-with-move-to-shared and delete-with-delete: the space keeps its memories, links, tags and timestamps exactly as they are and keeps its settings (members, paths, name, privacy line, model), but is **invisible to every agent** — search, recall, the graph and the memory tools return nothing from it, and its memories refuse edits until it is unarchived — takes **no part in the nightly consolidation work** (no re-scoring, reflection, dedup, promotion or eviction touches its rows), **claims nothing on the intake paths** (its path patterns assign nothing; its members' new captures land in the shared pool), and **does not count against the edition's space limit**. **Unarchive** restores everything by construction — nothing was moved, so nothing has to move back: visibility, membership and consolidation resume, and any segments that arrived for it while it was archived distill on the next run. In the console's Spaces drawer every active space gains an **Archive** action whose confirm states the memory count, says the memories stay exactly as they are and become invisible to every agent, **names the agents that move to the shared space** (or says the space has none), and that nothing is deleted or moved. Archived spaces are listed in a collapsed **Archived** section below the main list — out of the `+` pickers, the agent badges and group-by-Space, which offer active spaces only — with **Unarchive** (one click) and **Delete** (the existing confirm, for when you are sure: archive is the safe default, delete the deliberate end state). The confidential space may be archived where a delete is refused — archiving exposes and re-stamps nothing; sessions explicitly marked confidential keep arriving in its queue and **wait there, undistilled, until it is unarchived**, and the confirm says so. The CLI twins are `hicortex space archive <space>` and `hicortex space unarchive <space>`, and `hicortex space list` marks archived rows. A backup is taken first and its path reported, as with the other destructive verbs. One console fix rides along: removing an agent from a space through its chip in the Agents list works again — the Remove/Keep confirm used to vanish the instant it appeared, because the click that opened it was mistaken for a click outside the popover. (#668)

### Added — install

- **The installer can be driven through an AI agent: `init plan` asks, `init apply --answers <file>` installs.** A person pastes one prompt to their agent; the agent runs `init plan`, which is read-only and prints what the installer found, what an install would do, every question with its options and explanations, the answers-file format and the exact command; the person answers in the conversation, the agent writes the answers to a JSON file and runs `init apply`. Both flows end in ONE shared install-step function (the terminal flow's prompts, lines and order are unchanged), so the two installs cannot drift. The questions — server or client, the server's address and token, the model, the harnesses, the Claude Desktop opt-in — live as data in one pure module: `init plan` renders them, `init apply` validates the answers against them before ANY write, and the terminal menu is built from the same option list. An open or contradictory answer prints one `OPEN: <question id> — …` line per problem and exits 2 with nothing written; a complete set installs and prints a `RESULT:` block the agent reads back (ok/incomplete, mode, server and bind, the model by name, where the auth token is stored, each harness and how it was connected, everything written, everything that failed). Secrets ride only in the answers file: the model API key has no flag at all, and `--token` / `--api-key` value arguments are refused with exit 1, because argv leaks into shell history and process lists. `--json` prints the plan and the result as one document. An instruction page for agents driving the install ships with the repository (`docs/agent-install.md`) and is linked from the README. (#670)
- **`hicortex doctor` proves the install works instead of only that it is configured.** `status` prints a configured label without ever calling the model; doctor makes the checks that matter — the server reachable (`/health/detail`, with the token in client mode), the model answering ONE small real generation through the same config the daemon resolves (the existing readiness probe: no retry ladder, never the circuit breaker), the nightly scheduled (`systemctl --user is-enabled` AND `is-active`, or `launchctl list`; the unit file alone only when the supervisor cannot be consulted), the store readable with counts and queue depth, and every harness chosen at install connected — Claude Code's MCP entry in either of its files plus its three hooks, Hermes's plugin and config, the Pi extension, the opencode plugin, OpenClaw's entry. A detected harness that was not chosen is an information line. Each failed row names the command that fixes it; the output never carries the auth token or an API key. The exit code tells the truth: 0 healthy, 2 degraded (a warning, nothing required broken — a client's nightly, which the installer does not schedule), 1 broken (a required check failed). `--json` prints the same checks as one document. Doctor never repairs, never changes config and never restarts anything. (#670)
- **`init --clients <list>` sets up only the listed harnesses** (`claude-code`, `hermes`, `pi`, `opencode`, `openclaw`), Claude Code included only when listed; the default stays every detected harness plus Claude Code. The chosen set is persisted as `clients` in config.json, which is what doctor checks against. `openclaw` is a valid choice that installs nothing — the installer never installed the OpenClaw plugin; `openclaw plugins install @gamaze/hicortex` is the user's own command, and the output says so. When Claude Code is not installed, the terminal flow's summary says its config will be written anyway so the MCP entry and hooks are ready when it arrives. (#670, #664)
- **`hicortex --version` prints the package version and exits 0.** (#670, #664)
- **Client-mode token from a file or stdin: `init --server <url> --token-file <path>` or `--token-stdin`.** Without either flag the terminal flow is unchanged (probe, ask only on a 401); with one, the prompt is skipped and the token goes straight to the verification. Misuse is loud (both flags, an empty file, nothing on stdin, a token flag without `--server`) and exits 1 with nothing written. A token that came from a file or stdin appears in no printed line — the Hermes activation hint names the source instead. (#670, #664)

### Added — maintenance

- **`hicortex purge-test-memories` removes the memories that scheduled test or release-validation runs left in the store.** A validation run launches a real harness in a throwaway folder, so capture stamps its rows with the folder's timestamp as the agent name; those rows count toward corpus size, precision metrics and recall candidates without being anyone's work. The command is server-mode only and a dry run by default: it lists every source whose agent name is a timestamp shape — `<harness>/<YYYY>` or `<harness>/<YYYYMMDD>T<HHMM>`, and nothing else — with its memories, lessons, queued segments and date range, and prints a confirm token derived from that exact set of rows. `--apply --confirm <token>` takes the capture lock, writes a backup first (`<home>/backups/pre-purge-test-memories-<ISO>.tar.gz`, pruned per `backupRetention` within its own name family; nothing else runs if it fails), re-derives the plan inside one transaction and deletes only the confirmed rows: each memory with everything keyed to it (links in both directions, tags, vector, the search row, history and recall sidecars) plus the sources' queued segments, then verifies nothing was left behind before the transaction commits — any failure rolls the whole deletion back. Merge-audit rows (`dedup_log`) are kept with their text scrubbed so a recapture cannot re-ingest those sessions. A bare numeric folder name is a real agent and never matches; the command also refuses, before any backup, when a candidate memory or queued segment is in a private or confidential space, or when a candidate's name is an agent the server has observed. The way back is the manual restore of the backup artifact (README: Backups → Restore); there is no per-memory restore. The shape rule is a stop-gap until the general exclusion feature stops these runs at the source. (#665)
### Fixed — install

- **`init` exits 1 and names the failure when the daemon or the nightly timer did not install.** Both installers now return their outcome; init collects the failures, keeps the remaining steps in order (the MCP registration and the hooks work without the daemon), prints `✗ Hicortex setup INCOMPLETE:` with one line per failure and the command that does it by hand, and returns 1. The unsupported-platform timer path, silent before, reports too. (#670, #664)
- **`init` with stdin at end of input — every agent tool shell — no longer exits 0 with nothing installed.** The prompt helper settled only from the readline callback, which never fires at EOF; it now resolves an explicit no-answer sentinel when the input closes first, and the `Continue?` confirm treats it (and an explicit `n`) as cancel: exit 1, nothing installed. An explicit empty line stays a real answer. `uninstall` shares the helper. (#670, #664)
- **`status` reads the Claude Code MCP registration from both of its files.** `claude mcp add` writes `~/.claude.json`; status read only `~/.claude/settings.json` and could print "CC MCP: not registered" right after init printed "Verified: hicortex MCP registered". One pure reader now serves status and the installer's detection; a missing or malformed file never hides a registration in the other. (#670, #664)
- **The help no longer claims `server --host` defaults to 127.0.0.1.** The server binds every interface by default; the default now lives in one module shared by the server, the installer and the help, and the help says so. (#670, #664)
- **No more false "the scheduled daemon/nightly could not run with the generated PATH" warning.** init's supervisor smoke test probes the resolved binary with `--version`, which had no handler; with the new `--version` command the test passes on installs whose `hicortex` is a durable global binary. (#670, #664)
- **The macOS nightly-schedule check looks for the plist the installer writes** (`com.gamaze.hicortex-nightly`), not a name that never existed, so a Mac install no longer always reports "no nightly schedule". (#670)

### Fixed — security

- **The per-memory write paths now respect spaces.** REST `/update`, `/enrich` and `/delete`, the explicit `corrects`/`supersedes` marks on `/ingest` and `hicortex_ingest` (a mark writes a link and a status on its target), and the MCP tools `hicortex_update` and `hicortex_delete` resolve the caller through the same space seam the read paths use (`?agent=` on REST; the MCP tools carry no identity and stay shared-only) and treat a memory outside the caller's spaces exactly like one that does not exist — the identical status and body, with no resolved-id prefix, space name or refusal in the reply to tell a hidden row from a missing one. The check runs before every other refusal on those paths, so an archived private space is indistinguishable from a missing row too, and `hicortex_delete` no longer echoes the deleted memory's text — the tool returns the id and a confirmation only. Found in a security review. (#671)
- **The wrapper-prompt classifier — the guard both recall layers share — now scans a prompt linearly instead of with bounded-lazy regexes, so a crafted prompt can no longer make it rescan megabytes of text before answering.** Element envelopes are located and paired in disjoint sweeps and interrupt-marker lines are checked one line at a time, under the same match rules as before, so every skip/keep verdict is unchanged; prompts beyond a fixed size window are answered without scanning at all, and the rare exceptions — an over-window prompt, a truncated marker line — always fall on the side of recall, never suppression. Found in a security review.

### Changed — install

- **The install output discloses the bind address.** Right after the server is in place (daemon installed or an existing local server reused), init states that the server listens on every interface, that remote callers need the auth token, and that localhost bypasses it; the plan and the RESULT block say the same. (#670, #664)
- **`init apply` never prints the auth token value.** The terminal flow still shows it (the user's own terminal); the agent-driven flow names the file it is stored in and `hicortex status` instead — an agent's transcript is captured into memory nightly, and the token should not ride into it. (#670)
- **The RESULT block carries the MCP registration's verification outcome, not the intent.** `claude mcp list` is run after the entry is written and the outcome rides into the Claude Code line: "MCP registered — confirmed by claude mcp list (connected)", "MCP registered — claude mcp list shows it; restart Claude Code to connect", "MCP written via claude mcp add but NOT confirmed by claude mcp list — run it; if hicortex is absent, re-run init apply", "MCP written …; could not verify (claude CLI not found) — run claude mcp list after installing Claude Code" — and the same for the direct-write fallback. Before, the step log could say "Could NOT confirm" while the RESULT block said "MCP registered". (#670)

### Changed — dashboard

- **The Brain map quadrant's memory field renders on a dark night-sky canvas by default — a sky of memories should read as space, and only inside its own quadrant.** The field's canvas box goes a neutral very dark grey, black-adjacent (near-black at the edges, never pure black, the faintest cool cast) with the domain regions, the maturity stars, the synapses and the waymarkers re-tuned for the dark stage: the same blue-teal family with the luminance inverted, so the stars glow instead of casting ink on paper — forming dim and cool, belief mid, truth the brightest star in the sky, fading a gray ember. The quadrant's own overlay chrome keeps the light console so it stays readable over the canvas: the domain legend, the zoom controls and the replay strip keep their white chips, and the hover tooltip keeps its white card. Nothing else changes theme — the other three quadrants, the Customization and Spaces drawers, the nav and the quadrant headers stay light, and there is no new toggle: dark is simply the default. Under the hood this is the dark token set the #644 palette pass left a slot for: a new token set plus the default selection, with the palette-shape ternaries doing the rest and the light canvas family kept as the reference set. The full-screen graph view is unchanged — its canvas was already dark. (#678)

## [0.29.6] — 2026-11-29

### Added — spaces

- **Spaces can be created, edited, id-renamed and deleted from the console's Spaces overlay — and from the CLI — with every change applied live, no restart.** The dashboard's "Spaces · N" button opens a Spaces drawer (the Customization drawer's chrome): a pinned read-only **Shared** row (the default pool's memory count; it cannot be deleted or renamed), one row per space with its display name, id, kind, memory and queued counts, path patterns and member chips (the two-step remove), and the Unassigned lane with its inline picker. **Create** takes an id (the key every memory carries — lowercase a-z 0-9 `-` `_`, never changeable later without re-tagging), a display name, optional path patterns (one per line: an exact absolute path, `*` as one full segment, or a trailing `/**`; `~/` allowed) and an optional privacy line; members are assigned afterwards from the space's row or the Unassigned lane. **Edit** changes the display name, the path patterns and the privacy line. **Rename id** is its own confirmed action — "N memories will be re-tagged from `<old>` to `<new>`" (queued segments are counted too when there are any) — because the id is the stamp on every memory and queue row: the server re-stamps them in one transaction, takes a backup first, and reports its path; links and timestamps do not change. A rename onto an id that still holds stored rows from a retired space is refused — creating a space with that id is the explicit way to re-claim them, and the create response then says how many rows it re-claimed. **Delete** requires an explicit choice for the memories, neither outcome pre-selected: move them to the shared space (an explicit confirmation, because they become visible to every agent — said in plain words for the confidential space) or delete them — the confirm names the memories and the lessons among them at stake, and the queued segments too: a space whose segments are still waiting to be distilled holds content, and moving them needs the same explicit confirmation. A backup is taken first and its path is reported with the counts; it holds the memories, not the space's settings (members, paths, name, privacy line, model), and the response says so. Every refusal names its reason in the drawer's inline error line — never an HTTP code — and nothing is written on a refused call. Display names now show everywhere a space is listed — the agent badges, the `+` pickers, group-by-Space and the drawer — with the id as the secondary text. The reserved `confidential` id cannot be renamed, and can be deleted only once nothing can re-create it (no legacy confidential keys, no marker key). The server reports the edition's space limit — none until licensing ships — and the drawer's Create control locks only at that cap, naming it. The CLI twins: `hicortex space create|edit|rename|delete`. (#662)

### Fixed — spaces

- **Assigning a harness-qualified agent row (`claude-code/atlas`) from the console no longer leaves a dead entry that matched nothing.** The write used to dash the slash and persist `claude-code-atlas`: the toast said Assigned, no chip rendered, remove was unreachable and the read gates never applied. Membership is now per agent and harness-independent — the identity is the workspace / folder / agent, never the harness, because people run the same agent from the same folder in different harnesses and access must follow the agent (a confidential agent stays confidential in every harness). One shared normalizer strips a single `<harness>/` qualifier before sanitizing on the write path and on every read-side predicate, so `claude-code/atlas` and `hermes/atlas` are the same member `atlas` — chips on every row, one remove, the gates on every harness. A value that would still need a rewrite (`My Project`) is refused with a 400 naming the id instead of being persisted; assign folds the mangled twin of the same wire value in the target space; and the console confirms the agent actually renders as a member before reporting success, naming the agent and that it covers all harnesses. Dead entries written before this fix (a dashed id such as `claude-code-atlas` in a `members` list) are folded automatically the next time the same agent is assigned from its qualified row; to clear one by hand, remove it from the space's member chips in the console or run `hicortex space unassign claude-code-atlas <space>`. (#661)

## [0.29.5] — 2026-11-24

_0.29.4 was an rc-only iteration cut the same day; its content — the Customization surface — is listed in this section._

### Removed — identity

- **The standalone identity-editor page is gone — the dashboard's Customization drawer is the editor surface.** The separate web editor and its serving route are removed; everything it did (per-section tabs, per-agent scope, save) lives in the Customization drawer, and the `GET`/`PUT /identity` API is unchanged, so harness clients are unaffected. The full-screen graph view's navigation no longer links to it. (#659)

### Changed — dashboard

- **Customization drawer button and description fixes.** The drawer's footer carries a Close button next to Save; the memory tab shows Close only (Save is absent, not disabled — the section is system-managed and read-only); and the header's close button sits at the right edge of the drawer header. A short one-line description under the tab row now explains the active tab — what the user section is for, what global rules cover, what an agent-specific instruction does, and that memory instructions are system-maintained and read-only; tabs without a description render none. (#659)

### Changed — viz

- **The full-screen graph view's header and navigation restyle onto the console's light design language.** Solid surface, hairline border, muted links with teal hover for the chrome — while the dark graph canvas, filter panel, legend, and detail view keep their existing theme. Layout and behavior unchanged. (#659)


### Deprecated

- **Custom identity section files are deprecated** (since this release). Existing custom sections keep serving; the editors no longer create them — use the standard sections (user, rules, per-agent instructions). The file allowlist remains for backward compatibility only.

### Changed — identity

- **Customization: per-agent and personal instructions, in the console.** The identity editor becomes *Customization* — a drawer in the dashboard: your personal sections and global rules live under the account menu, and clicking any agent in the Agents list opens a per-agent standing instruction injected in every session. The agent picker lists the agents the server has actually observed. Global rules can no longer be silently shadowed by a per-agent edit — the server refuses it with an explanation. The standalone editor remains for deep links, restyled to match the console. (#653)


## [0.29.3] — 2026-11-24

### Fixed — dashboard

- **The entry splash no longer waits for the brain-map field payload (~10 MB) — that fetch gated the boot and read as a dead page on slow or relayed network paths.** The console now renders from the small sources immediately; the brain map populates in the background the moment the field arrives, and a field failure degrades to a toast instead of stalling the login. (#648 hotfix)


### Fixed — integrations

- **The opencode plugin now speaks the opencode 2.x plugin API — recall, identity/lessons, and the nine memory tools work in opencode 2.x sessions.** opencode 2.x stopped loading plugins written for the 1.x API, so installs on it silently lost every client-side memory feature while capture (the nightly reads the session store directly) kept flowing. The plugin is rewritten to the 2.x entry shape — a default export with an id and a setup function; still one dependency-free `.ts` file at `~/.config/opencode/plugins/hicortex.ts`, still zero imports beyond Node built-ins, still no write into opencode's own configuration — and moves to the 2.x request hook that runs immediately before every agent model call: recall injection, identity, and lessons now ride ONE channel there, with the 1.x invariants intact. One synthetic user message is appended after the real prompt (the channel's edits affect only the outgoing model call, never persisted history), tool-loop requests re-inject the per-prompt stash instead of re-fetching, identity and lessons are memoized per session on success with a fence guard against doubling, injection fetches carry the 1000 ms timeout and tools the 10 s one, and every channel fails soft — an API drift degrades to no memory, never a broken session. The workspace-folder agent id (#600) now resolves through the session API instead of the hook input — one resolution per session, failures uncached so they retry — and still fails closed: an unresolvable workspace omits the agent param. The nine tools register through the 2.x tool transform with JSON-Schema inputs, structured `{content}` results, and the executor's cancellation signal raced into the tool timeout. The recall dedup resets moved from the 1.x event handler to the 2.x prompt-admission hook (first seen per session — the plugin edits nothing there, because prompt-hook edits persist as user input) plus the compaction hook, preserving the ordering invariant that a session's reset always lands before its next recall fetch. `hicortex init` gains a best-effort `opencode --version` check: a detected opencode 1.x skips the plugin copy and prints the pin guidance (≤ 0.28.x is the last version bundling the 1.x plugin) instead of overwriting a working 1.x plugin with a file 1.x cannot load; an absent binary, a 2.x binary, and unparseable output all copy as before. (#646)

### Changed — dashboard

- **Dashboard rebuilt as a four-quadrant, no-scroll console.** The seven overlapping surfaces (four agent sections, three analytics sections, an over-dominant visualization) consolidate into four equal quadrants in a calm blue-teal light theme: **Agents** — one table with sortable columns and flat/grouped-by-space/machine views, multi-space badges with popover assign and confirm-step unassign, the spaces panel, capture presence (ok / lag / stale / paused) and capture-pause behind the section gear; **Analytics** — a pipeline strip (distill-queue depth with the echoed staleness threshold, last nightly run, consolidation outcome), token/session/memory tiles with half-window deltas, a 30-night token chart (distill vs consolidation, backfill nights as gaps), and memories by topic; **Brain** — the memory-precision card (zone chip over the echoed uses-per-showing thresholds, a pastel health band whose stop placement derives from the echoed axis bounds, per-metric tiles with valenced trend chips, the divergence count as a hover-only affordance), the contested chip + verdict drawer, model/corpus readouts, and nightly-budget usage; **Brain map** — the same field canvas in a chrome-stripped presence mode (field, domain legend, replay timeline that walks once and rests; hover tooltips only), with full-screen inspection one expand click away in /viz. Layout and theme only: same payloads, same endpoints, same writers, no functionality change; the entry splash carries over verbatim apart from the brand-color retone, dark theme and theme toggle are removed (light only), the page fits the viewport at desktop sizes and stacks below 1080 px, and the dashboard's memory-browser panel (search floor, ranked results list, memory detail) leaves the page face — /viz gains a ranked search browser over the same endpoint (a query field with ranked results, similarity provenance, and click-through to the memory detail, beside its existing node-highlight filter and click-to-detail), so the dashboard stays browser-free while memory search returns one expand click away. (#644)
- **Feedback round 2 on the four-quadrant console.** The Agents table's machine-grouped (and flat) headers drop the space/confidential bundle badges — a carry-over from the pre-spaces confidential-circle UI that prefixed each machine name with its members' space chips, unreadable with several spaces on one server and redundant with the per-row Space badges and the space-grouped headers' privacy pill (which stays, being the grouping key); the two bundle-badge helpers are deleted from the page. "Memories by topic" moves from Analytics to the bottom of Brain — topics are corpus content and belong with the model/corpus readouts, while Analytics keeps the activity surfaces (pipeline strip, tiles, token chart, nightly budget); markup, ids, and the separable domain palette are unchanged. And the Brain map's fit-to-screen control gets its own corner-brackets frame icon so it no longer shares the header expand link's diagonal-arrows glyph — two actions, two icons. (#651)

- **The console's first feedback round on the four-quadrant layout.** Brain and Analytics swap rows — Brain takes the top-right quadrant and Analytics the bottom-left — and the nightly-budget usage moves to Analytics to sit with the pipeline numbers it measures; the Agents machine view's untracked bucket renames to "Pre-tracking" with a plain-language hint and collapses by default behind an expand control (agents captured before workspace stamping still distill, they only lack a machine label); the Brain map gains zoom and fit-to-screen controls beside the replay strip, its domain legend spans the full quadrant, domain colors move to a muted but separable multi-hue family shared with the topics bar (stage colors unchanged), and the time-lapse replays twice as fast; the token chart gains an honest derived vertical scale — gridlines and gutter labels computed from a nice 1/2/5 ceiling over the real data, with an empty gutter when no nights are metered; and the account menu's Plan & billing entry renders disabled with a self-hosted hint wherever the account carries no plan, so a self-hosted install has no clickable billing path (the hosted console remains the purchase surface). (#648)

## [0.28.0] — 2026-11-23

### Added — privacy

- **Spaces: any number of private memory pools beside the shared one — the confidential circle generalized.** The two-level classification's single confidential pool becomes N operator-defined spaces: a `spaces` config map (`"engineering": {"members": […], "paths": […], "llmBaseUrl"/"llmApiKey"/"llmModel"/"llmProvider": …, "privacyLine": …}`) where each space is a member list plus optional workspace-path patterns, an optional per-space model, and an optional reflection privacy line. An existing confidential-circle install needs no change: the legacy `confidentialAgents`/`confidentialPaths`/`llmConfidential*` keys materialize a pre-configured `confidential` space (an explicit `spaces.confidential` entry wins, with one boot warning), and installs that configure nothing at all stay byte-identical — same stamps, same gates, same prompts, same dashboard data. Capture stamps one space per delivery (per-space path patterns first, then member lists in config order, then the unchanged confidential-marker arm; no match → shared), and every agent-facing read resolves the requester's `agent` id to the set of spaces whose member lists contain it: a workspace sees the shared pool plus its spaces' memories, nothing else — other spaces' rows are hard-omitted from list results and answer 404 on single fetch, MCP tools (which carry no requester identity) stay shared-only, and the wire never carries a space list: visibility is server-side state, never client-declared. A stored space id no configured space claims is invisible to every requester and refused at write boundaries — reversing the old direction that normalized unknown column values into the shared pool — with a one-time boot warning naming such ids. Nightly consolidation is space-pure end to end: importance batches, reflection cohorts (each pool with its own privacy line; the confidential pool's prompt stays byte-identical), lesson stamps, link discovery, reconsolidation pairing, dedup clustering, and queue drainage never mix two spaces; each space's model resolution is its own explicit config, else the confidential endpoint, else its work HOLDS (queued items stay queued, cohorts retry next run) — the main model never touches non-shared text, including on the sync distill path. Management is one API, two interfaces: `GET /spaces` and `PUT /spaces/assign` / `PUT /spaces/unassign` (bearer-authenticated like every data endpoint, applying live with no restart) serve both the dashboard's new space-management view (per-space lanes with agent chips, click to assign or unassign, per-agent space badges replacing the amber circle pill) and the CLI (`hicortex space list`, `space assign <agent> <space>`, `space unassign <agent> <space>`, and `space <name>` run inside a workspace — one command, immediate assignment). A new observed-agents store (one additive schema migration) records agent names the first time they appear on a read, so a brand-new workspace shows in the dashboard within seconds of its first prompt — before any capture exists — listed as unassigned until the operator places it. `hicortex backfill-spaces` (with `backfill-privacy` kept as an alias) stamps history per space — members by the intake matcher, paths by the stored workspace path — on the same rails as before: dry run by default, `--apply` backs up and stamps under the capture lock in one transaction, and an already-stamped row never moves (no demotion, no space-to-space transfers). (#642)

### Changed — internal

- **Internal comment hygiene pass — all shipped sources generalized to product voice.** The full #575 sweep over the TypeScript sources and the bundled dashboard asset: internal decision attributions, fleet-specific names, and private corpus figures in comments were reworded to neutral product voice with the technical reasoning intact. No code, prompt, or behavior change. (#575)

## [0.27.3] — 2026-11-20

### Fixed — security

- **The opt-in weekly grading lane now samples standard-class memories only.** With quality grading enabled, the weekly population query fed every shown memory — including confidential ones — to the sampling stage, so confidential index lines and their prompt excerpts could be egressed to the third-party grading endpoint. The population is now standard-only by construction (confidential rows are excluded from both arms of the lane, revealed-useful marking and auto-grading), and the line-render path independently refuses confidential rows as a second layer — no verdict row of any grader is ever written for a confidential memory, and nothing about it leaves the machine via the lane. The lane remains off unless explicitly enabled. (#618)

- **Mid-session directory changes no longer mis-stamp the workspace birthplace of captured segments.** A session whose working directory changed partway through (a session started outside a confidential workspace that later `cd`-ed into one, or the reverse) had ALL its capture segments stamped with the first directory of the batch — later entries silently took the wrong birthplace, and confidential-workspace content could lose its classification. The Claude Code reader now records each delta entry's own working directory, and the segment packer breaks the batch at every workspace change: each POSTed segment carries the workspace its own entries ran in (with the marker-key walk resolved per segment), while readers that only know a session-level workspace keep the previous single-stamp behavior exactly. The added splits only introduce extra segment boundaries — cursor discipline, ordering, and dedup semantics are unchanged. (#619)

### Changed — internal

- **Internal comment hygiene pass over shipped sources.** Comments in the published package, its bundled dashboard asset, and the Pi/opencode client files were reworded to neutral product voice — the same technical meaning with internal decision history and framing removed. No code, prompt, or behavior change. (#575)

## [0.27.2] — 2026-11-17

### Added — privacy

- **The CC, Pi, and opencode read clients now identify themselves by their workspace folder name, extending confidential reads to those harnesses.** One concept, no new mechanism: the folder basename IS the agent id. The CC hooks send the sanitized basename on `/recall-index`, `/learnings`, and `/identity`; the Pi extension and opencode plugin send it on all six read paths (the recall body plus the `/search`, `/memory`, `/recent`, `/learnings`, `/graph` tool proxies, which read the id a per-prompt hook resolved from the session directory — never a process-cwd fallback). A circle member working in a roster-named workspace (`~/Agents/nano/` → the agent `nano`) now sees its confidential memories through those clients too. The id is sanitized like every agent id, and a basename with nothing valid left omits the param entirely — fail-closed, the request reads as a non-member, never a 400 a fail-soft hook would swallow. The per-session lessons caches store the id they fetched under and re-fetch when it changes, so a first turn without a known workspace cannot pin a standard-pool block for a member's session. CC's install-global `agentName` no longer drives the hook's identity (the basename does; `agentName` remains config/status-reported via `hicortex status`). Older clients are safe but anonymous: they send no id, read the standard pool only, and cannot see confidential memories. The Hermes plugin (0.7.11+) already sent its profile id; OpenClaw sends none. (#600)

## [0.27.1] — 2026-11-12

### Added — privacy

- **One-command marker key provisioning — `hicortex confidential` now sets up its own key.** The keyed marker (#614) required the server's `confidentialMarkerKey` on every machine that marks a folder, distributed by hand like the auth token — ceremony an owner repeated per machine. The command now provisions it: when no key is held locally it contacts the server the machine already reports to (same URL + token as every other client call) and fetches the existing key, or — when the server has none — generates one and registers it there; either way the key is cached in the local config for offline reuse. A second machine running the same command fetches the same key, so exactly one key ever exists. A new `--key <value>` flag rotates: it registers the chosen value with the server, which applies it to the very next delivery (no restart) — markers carrying a previous key then stamp standard with the existing refusal warning, so re-running the plain command re-marks affected folders. The new endpoint pair behind this, `GET/PUT /confidential/marker-key`, is bearer-authenticated like every data endpoint and scoped to this one key: GET answers the effective key and nothing else, PUT accepts a single-line non-blank value and writes only `confidentialMarkerKey` (a blank/newlined value → 400; a PUT while the server runs under the `HICORTEX_CONFIDENTIAL_MARKER_KEY` env override → 409, since the env would shadow the write). The env and local-config layers remain pure offline fast paths (no server contact), `--off` stays keyless, and the command still refuses — writing nothing — when no key exists and no server is reachable, never leaving a marker no server would honor. Being fetchable by token collapses the marker key's barrier to token = owner (an accepted trade-off: the key's real protection is against workspace processes without the token, which can copy a marker but cannot forge one). (#616)

- **The workspace confidentiality marker now carries a key the server validates — closing the one client-writable path into the confidential pool.** The workspace marker (`hicortex confidential`, #609) was an empty file: planting one, or sending `client_confidential: true`, let any capture client stamp its own deliveries confidential — a compromised agent could hide its captures from every other agent, and nothing tied the claim to an owner-granted secret. The marker's content is now the server's new `confidentialMarkerKey` config value (a single line): the nightly relays that content (`client_marker`) instead of a boolean, and the server compares it — timing-safe — against its own configured key at intake. No key configured means markers are inert (deliveries stamp standard, and a boot note names the key when the circle is otherwise active), so the feature ships disabled by default, fail-closed in both directions; a mismatched or empty marker stamps standard with a rate-limited refusal warning, and the old `client_confidential` boolean is accepted-and-ignored — the boolean alone can never stamp. `hicortex confidential` requires the key on the machine it runs on (mirrored into `~/.hicortex/config.json` like the auth token, or the `HICORTEX_CONFIDENTIAL_MARKER_KEY` env mirror, which overrides config on both ends) and refuses with instructions instead of writing a marker no server would honor; `--off` is unchanged and keyless. Version skew reads standard in both directions (both ends must upgrade for marker-derived confidentiality), pre-key markers become inert — no migration, the marker is forward-looking. (#614)
- **Confidential birthplace by workspace: a capture is stamped `confidential` by the folder it was made in, not only by the capturing agent's id.** The confidential circle previously protected by agent birthplace alone (`confidentialAgents`), which generic folder-derived agent ids slip past — sensitive content captured under an unrostered id landed in the standard pool every agent recalls. Now three birthplace signals compose at the one intake seam: a delivery is confidential iff the source agent is rostered, OR its workspace path matches a new server-side `confidentialPaths` pattern list, OR its workspace marker carries the server's `confidentialMarkerKey` (the keyed local marker — see the marker-key entry above). Pattern entries are absolute paths in three deliberately tiny forms — exact, `*` as a full path segment (matches exactly one segment), and a trailing `/**` subtree that includes the prefix itself — plus a leading `~/` that matches any user's home directory structurally (`/home/<user>/…` or `/Users/<user>/…`), so a single entry covers a mixed-OS fleet; separators normalize to `/`, comparison is case-insensitive (over-match errs toward more confidentiality, never less), and there is no glob library — the matcher is a small auditable function. Invalid entries (relative paths, `**` mid-path) are dropped at boot with a warning naming them, like invalid roster ids. Every nightly delivery now carries the session's real workspace path (`workspace_path`) and the relayed marker content on the wire — the readers already held the path (Claude Code entry `cwd`, Pi/OpenClaw session-header `cwd`, opencode's session directory) and previously reduced it to a lossy project label; Hermes sessions have no workspace and stay roster-only by design. The path is persisted on memory and queue rows (schema migration adds the nullable `workspace_path` column to both — pre-existing rows keep NULL and are never path-matched), so the new `hicortex backfill-privacy` planning reports and stamps history **per pattern** alongside its per-agent groups, on the same rails as before (dry run by default; `--apply` backs up, takes the capture lock, and stamps in one transaction; nothing is ever stamped back to standard). A new `hicortex confidential [path]` command marks a folder locally by writing a `.hicortex-confidential` marker at its root (keyed — see the marker-key entry above; the walk also checks ancestor directories, so a marked parent covers child workspaces); `--off` removes the marker and, like every removal, never demotes what was already captured. To backfill a marked folder's history, add its path to `confidentialPaths` on the server and run the backfill. The marker signal is additive only — a refused or absent marker never reduces a server rule — and installs that configure nothing see byte-identical behavior: no patterns, no marker, no warning. (#609)

## [0.27.0] — 2026-11-12

### Added — privacy

- **Two-level memory classification (standard | confidential) with a per-agent inner circle.** Operators list circle agents in the new `confidentialAgents` config key; captures from those agents are stamped `confidential` at intake — derived on the server from the delivery's source agent against the roster (the first `<harness>/` segment is stripped when matching, so a Hermes profile capturing as `hermes/<name>` matches the roster entry `<name>`). A client-declared privacy field is ignored on every write path, `/update` can no longer write the field, and the column's legacy values (`WORK`, blank, NULL) migrate to `standard`. On the read side, every agent-facing endpoint (`/recall-index`, `/search`, `/recent`, `/memory`, `/learnings` + `/lessons`, `/graph`) accepts an optional `agent` parameter: absent or unknown requesters get a hard omit of confidential rows on every channel (a single-memory fetch answers 404 with no side effects), while rostered agents see both pools — the circle is additive. MCP tools carry no requester identity and therefore never see confidential memories by design. Every language-model touch of confidential text (distillation, importance scoring, reflection, contradiction checks, domain classification, reconsolidation verdicts) routes to a separately configured second model (`llmConfidentialBaseUrl`/`llmConfidentialApiKey`/`llmConfidentialModel`/`llmConfidentialProvider`, or the `HICORTEX_LLM_CONFIDENTIAL_*` env pair); when that model is absent, confidential work holds — queued deliveries stay in the distill inbox while standard deliveries keep draining, sync-mode deliveries answer 503, and one loud boot warning names the exposure — never falling back to the main model. Nightly consolidation pools never mix classes: importance batches are single-class, reflection runs per class (lessons inherit their pool's stamp), link discovery, reconsolidation pairing, and dedup clustering are class-pure (a mixed cluster is skipped, not merged). A new `hicortex backfill-privacy` command stamps history by source agent (dry run by default; `--apply` writes a backup, takes the capture lock, then stamps), and confidential intake redacts email addresses and phone numbers (the standard pattern set is unchanged). The Hermes plugin threads its already-resolved agent id into its read calls, so a rostered profile sees its own confidential memories end-to-end. Installs that configure nothing see zero change. (#332)

### Removed — scheduling

- **The capture watchdog is retired: `init` no longer generates or enables the `hicortex-capture` timer, and re-init/uninstall now stop + remove a leftover timer/service pair (and the macOS plist) from 0.17–0.26 installs.** The watchdog (a short-interval timer firing `nightly --capture-only --watchdog`, throttled by a success-cooldown) existed to capture more often when `/distill` distilled on delivery; since the distill queue (0.24.0, #529) distillation runs on the server's scheduled drains regardless of when captures arrive, the watchdog only shortened inbox-arrival latency — which nothing consumes. Capture is unchanged where a nightly runs: capture lives in the nightly's capture phase (on server/co-located installs that is the consolidation timer's full nightly). A client install that relied on the watchdog as its only scheduled capture now schedules no capture timer of its own — capture happens whenever `hicortex nightly` runs on that machine; see #596 for the follow-up discussion. The watchdog's latent systemd self-seed failure (a unit replaced mid-boot keeps a stale `OnBootSec` anchor and never elapses again) dies with the timer; if a poll timer of this shape is ever rebuilt, it must anchor with `OnActiveSec` instead. The nightly's `--watchdog` flag, its cooldown gate (`captureCooldownHours`), and their tests are untouched — the flag remains a manual mode. (#596)

## [0.26.2] — 2026-11-10

### Changed — console

- **The Memory Precision card reads as a stat table: one metric per row, a hero value, and a single colored trend chip.** The quality face is now exactly four stat rows (clutter per prompt, foreign content, weak matches, memory churn) plus a muted denominators line: each row is a fixed three-column value/label/chip grid that can never wrap, the value is the hero (at least twice the label's size, right-aligned, neutral), and the trend chips — green improving, red worsening, gray flat or no baseline — are the only colored element on the face; each chip aggregates the window's covered change-registry entries into one net move (oldest before → newest after). Labels stay two-to-four words, with every explanation (the good direction, attribution coverage, the cross-project bar value) in row tooltips; the headline under the gauge is one never-wrapping neutral line (direction word and window caveat), and the verdict word's tooltip carries the zone's plain meaning. The "shown but ignored" divergence drawer is removed from the card entirely — that metric was the recall gauge's own reason counted twice — while the underlying data is still captured in the nightly snapshots; the contested-lines row is now presence-gated (hidden unless the weekly grading lane ran and something is actually contested, with no zero-state placeholders) and loads its count eagerly at render. A long-standing display bug is fixed alongside: the stat-row container's own display rule no longer defeats the HTML `hidden` attribute, so pre-quality payloads no longer render blank card space. Presentation only — no metric computation, payload shape, or event-store change. (#593)

## [0.26.1] — 2026-11-10

### Changed — console

- **The Memory Precision card self-interprets: plain metric names, an explicit good/bad direction on every number, and honest empty states.** Each metric row now reads in plain language with its one-line meaning ("Clutter per prompt: 4.0 memories shown — fewer is better"), and every per-change delta carries a direction arrow colored by an explicit per-metric valence map (green = improving, regardless of sign). The gauge verdict gains a plain sentence beneath it — the zone's meaning in words, a caveat when the measurement window still covers days from before a registered quality change, and a direction word derived from the covered deltas. The technical layer (similarity thresholds, attribution coverage, exact windows and definitions) moves behind row tooltips and the card's existing drawers, and the contested drawer now distinguishes "nothing graded yet — weekly grading is off or has not run" (the opt-in grading lane is not running; zero verdicts exist) from "nothing contested — the grader is confident". Presentation only — no metric computation, payload shape, or event-store change. (#591)

## [0.26.0] — 2026-11-10

### Changed — decay

- **Exposure no longer refreshes a memory's use clock.** Measured motivation: memories that were constantly *shown* in pushed recall indexes but never actually *fetched* stayed permanently fresh — every showing refreshed the decay clock, so low-value duplicates and superseded noise outranked genuinely used knowledge indefinitely. Now only real use (a fetch, a search hit, or enrichment) keeps a memory's clock alive; appearing in a pushed index still counts exposure (`shown_count`) but no longer pauses decay. A one-time migration re-anchors never-used rows to their creation date so the honest clock applies retroactively; memories with real use are untouched. Prune eligibility and ranking read the same honest clock; nothing else changes. (#569)


### Added — console

- **The Memory Precision card is a standing quality instrument: trended deterministic metrics with per-change baselines, plus weekly model-graded recall precision with a small owner-judged contested slice.** "Is recall getting better" no longer requires a hand-computed audit: recall pushes are now attributable to a project (the canonicalized request label is stored on the push; pre-change history attributes through a session-prefix join, with the coverage percent rendered beside the share), and block size (lines per prompt), cross-project share, sub-bar share, and distinct-memory recycling render for 7- and 30-day windows — each against a pinned per-change before/after from a release-managed change registry (the cross-project fence and project-label reconciliation, both 2026-10-28, are the seed entries; every future quality change pins its date the same way). A nightly corpus-health trio (near-duplicate cluster count, scope-anchor rate, canonical-label integrity) is stamped into the dashboard snapshot series so the trend outlives the event store's 90-day retention. On top, a weekly offline grading pass scores a small project-stratified sample of pushed index lines exactly as the consuming agent saw them, via a third-party decisions endpoint on its own weekly call cap: lines the agent actually fetched after seeing are marked useful at zero grading cost, low-confidence results wait in a dashboard drawer for a one-click thumbs up/down, and the owner verdicts are retained indefinitely as the calibration gold set. The grading lane is **off unless explicitly enabled** (`qualityGrading: true` plus `qualityGradeModel` in config, alongside the endpoint's API key — any of the three absent and the week is skipped with a greppable health line, never a failed nightly), and when enabled each graded item sends a redacted prompt excerpt plus the pushed index line — both scrubbed by the deterministic redaction pass — to the third-party decisions endpoint. The thresholds remain release-managed constants, the nightly LLM budget is untouched, and all graded data stays out of the compact card payload behind a lazy paginated endpoint. Recall behavior is unchanged — this only measures. (#578)

## [0.25.0] — 2026-10-28

### Added — capture

- **Project identity is canonicalized at every entry point, and a one-shot command reconciles existing rows.** The same project could arrive under different labels (`Hicortex` vs `hicortex`, source catch-alls, version-suffix numerics), splitting one project into several — same-project recall affinity silently missed, apparent cross-project leakage inflated, and project mismatch blocked near-duplicate merges. Every project string the server accepts (distill deliveries, ingest, update, search, recent, pushed recall, the MCP tools, and the scheduled inbox drain) is now trimmed, lowercased, and run through an explicit operator-curated synonym map (`projectAliases` in config — single-hop, folded at read, cycles rejected loudly, never scaffolded). Nothing is merged heuristically: without an explicit alias entry, two distinct labels never collapse. The new `hicortex reconcile-projects` command (dry run by default; `--apply` takes a backup first, holds the capture lock, and renames one transaction per label) applies the same fold to existing memories and queued deliveries, prints a surviving-label report flagging pure-numeric junk labels, and is idempotent — a second run finds nothing to rename. The Claude Code session hook folds its locally derived project label through the same function so lesson affinity converges with the canonical corpus. (#567)

### Added — recall

- **Cross-project recall is fenced behind a raised, per-install-tunable similarity bar (`recallCrossProjectMinSimilarity`, default `0.72`).** Measured motivation: multi-project sessions were seeing foreign projects' memories in the large majority of recall citations — the relevance floor was scope-blind, and admitted cross-project memories sat at nearly the same similarity as same-project ones, so no single floor could separate the two. When a recall or search request carries a project, a memory from a *different* project must now clear the raised bar on a measured cosine to be admitted; pushed recall (`/recall-index`), `GET /search`, and the `hicortex_search` tool fence identically (the search tool previously had no relevance gate at all), and same-project token matches still pass unconditionally. Same-project and unscoped recall are unchanged, byte for byte. `0` or any value ≤ the recall floor restores the previous scope-blind behavior; the key is the single deliberate exception to the release-managed-calibration rule (a per-install posture dial on the `firstRunLookbackDays` precedent). (#566)

## [0.24.1] — 2026-10-27

### Added — LLM provider

- **Azure OpenAI endpoints are supported via an explicit `llmProvider: "azure"` dialect key.** Azure's OpenAI-compatible endpoint rejects the `max_tokens` parameter and requires `max_completion_tokens`; with the dialect set (alongside `llmBaseUrl`/`llmModel`/`llmApiKey`), every phase's requests — distill, score, classify, reflect — carry `max_completion_tokens` and never the local-only `chat_template_kwargs` field (an `enableThinking` key alongside the dialect logs a warning that it is ignored). The dialect is explicit-only, never inferred from the base URL, so existing OpenAI-compatible configurations are unchanged. (#562)

### Added — console

- **The plan & billing overlay is dual-currency.** Plan prices display in USD as well as EUR (whole-number mirrors — $12/mo · $108/yr beside €12/€108 — with the annual-savings line derived per currency from the same-currency bases), the first visit defaults from the browser's timezone (US zones → USD, anything else → EUR, failing open to EUR) and a small toggle persists the choice, and a checkout request now carries the currency the buyer saw so the charge matches the display. Prices read VAT-inclusive in EUR and tax-exclusive in USD, and the USD side carries a checkout note that state sales or use tax may apply. (#411)

### Fixed — tests

- Defused the two calendar-dependent tests that turned main's CI red on a fixed date (2026-10-12) with no code change: the capture-pause fleet test now seeds its fixture days relative to today instead of fixed literals (the 30-day insert-time prune had started deleting them), and the #448 AC10 decay-reference computation pins its clock to the test file's frozen-now convention, so its frozen thresholds can no longer rot with the calendar.

## [0.24.0] — 2026-10-06

### Changed — distillation moved to the server's scheduled runs (#529)
- **Deliveries to a server are queued durably and distilled only inside the scheduled nightly runs.** A `POST /distill` delivery no longer triggers distillation on the spot: the redacted segment is stored in a server-side inbox and confirmed immediately (HTTP 201), and the scheduled run works through the inbox before consolidation — oldest first, round-robin across clients, one item committed at a time so an interrupted run resumes where it stopped. Client behavior is unchanged (a 201 already confirmed the delivery); newly captured memories become recallable at the next scheduled run instead of minutes after delivery. A fresh install's first delivery still distills immediately.
- The distill-inbox kill switch (`distillQueue: false` in config) restores distill-on-delivery for installs that want it. An optional interactive-yield signal (`drainYieldUrl`) lets the scheduled drain wait out interactive use of the model between items; unset or unreachable signals are ignored (one warning per run).
- Queue depth and oldest-item age are visible in `hicortex status`, `/health/detail`, and the console, with a warning once the oldest item passes 24 h.

### Fixed — distill inbox drain (#530 follow-up)
- **An unparseable `session_date` on a queued delivery no longer poisons the scheduled drain.** The memory timestamp is computed before distillation starts, and an unparseable date falls back to the delivery timestamp (one warning names the session) — instead of throwing after the LLM call, being mislabeled an endpoint failure, and blocking every later queued item on each scheduled run.
- The console's capture-health card now renders the inbox row the data payload already served — queue depth, oldest-item age, and a stale badge past the echoed threshold.

### Fixed — Hermes plugin, catalog review round (plugin 0.7.9)
- **The Hermes plugin's privacy wording now matches its actual data flow.** Catalog and README copy implied prompts stay on the capturing machine; in fact each user message is sent to the configured Hicortex server for recall (`POST /recall-index`, `GET /search` on pre-0.14 servers), and session distillation runs on the server. The README gained an explicit two-sided data-flow section; the capture-side story (local session-log reads, denoised-only shipping, distilled-only storage) was already accurate and is unchanged.
- **The Hermes plugin warns once at startup when the configured server URL is plain `http://` on a non-loopback host while a bearer token is set** — credentials and prompts then cross the network in cleartext; the message points at `https://` or a trusted private network. Advisory only: plain http on a private network remains a supported setup, and the URL is never rejected.
- **The Hermes plugin's HTTP client strips the `Authorization` header on any redirect that leaves the original origin** (host + port, default-port-normalized). urllib forwards the header by default, so a cross-host 302 would hand the bearer token to the redirect target; same-origin redirects keep authenticating.
- Added the documented `register(ctx)` entry point to the Hermes plugin (alongside the existing direct-import surface), and corrected the README's standing-context heading — the injected block renders as `## Identity`, not `## Context`.

## [0.23.2] — 2026-09-26

### Fixed — managed-mode model settings (npm package)
- **In managed/hosted mode the model-settings endpoint no longer accepts endpoint or credential changes (`backend`, `base_url`, `api_key`); the console marks them as managed.** Self-hosted behavior is unchanged.

### Changed — trust framing on injected lesson blocks (#516)
- Injected lesson blocks (CC hook, OpenClaw/Hermes/Pi/opencode plugins) are now delimited and carry a standing framing line plus provenance headers, marking them as recalled reference data rather than instructions.

### Changed — npm package (#518)
- **The published package no longer ships development eval tooling, and the release pipeline enforces it.** The npm tarball excludes the eval build output (`npm run eval` is unchanged from a source checkout — the build still compiles it, the scripts stay), a release-time pack-list gate fails the publish if a development-only path reappears in the tarball, and the public-mirror sync now materializes tracked files only, so local ignored state cannot reach the mirror.

## [0.23.1] — 2026-09-25

### Fixed — claude-cli LLM backend (npm package)
- **The claude-cli backend now invokes the claude binary with an argument array (no shell) and delivers the prompt on stdin (#512).** Prompts longer than the per-argument exec limit go through, and a claude binary path containing spaces works.

### Changed — one Connect dialog for every connect entry in the console (#506)
- **Every "Connect an agent" entry in the console opens one full-cover connect dialog (the account menu entry and the agents-detected card's pill), carrying the CLI install command, the MCP configuration, and copy buttons — all token-gated, so a copy never pastes a command that cannot authenticate.** The account menu no longer expands an inline snippet block, and the fleet rail's inline connect drawer is removed; the dialog closes via ×, a cover click, or ESC, and the agents list's empty state points at the account menu instead of the removed rail entry.

## [0.23.0] — 2026-09-22

### Changed — duplicates retire deterministically; junk stops at the door (#206, #489)
- **Cross-agent duplicates merge.** The dedup guard no longer refuses near-identical memories (≥0.92 similarity) just because different agents captured them — attribution is preserved on the retained row. The project rail stays. Skip reporting now separates the reason (`project_mismatch`), so a dry run sizes the remaining project-rail refusals.
- **Newest-wins canonical.** When a cluster merges, the surviving row is the most-used copy, tie-broken to the NEWEST wording (was oldest) — the freshest restatement is the memory of record.
- **The standalone supersession stage is retired** (−937 lines). True-update detection is the unified resolution pass's job (its `supersedes` verdict, confidence-gated, now also marks status); the old stage's whole-corpus backfill is complete, its cursor becomes a documented tombstone, and near-duplicate pairs stop being permanently masked from the merge verdict by mislabeled links. Existing links and retrieval demotion semantics are unchanged.
- **Recall skips harness plumbing** (task-notification / agent-message / command wrappers): wrapper-only prompts produce no recall push, no turn burn, no shown-count bump, no decay-clock refresh — client hook and server both, sharing one detector. Wrappers carrying real prose recall as before.

### Added
- **Volatile-content gate** (distill side): GitHub ticket/workflow statuses, version bumps, and commit-state entries are dropped before embedding and storage — deterministically, with durability escapes (a decision like "switched from X to Y" stays), riding the existing dropped-entries audit trail. Release-managed kill-switch constant.
- **`hicortex sweep-volatile`**: one-shot cleanup command reusing the same gate over the stored corpus — dry-run by default; `--apply` takes a backup, demotes matches to absorbed-evidence (never deletes), and writes an audit log (migration v23).

## [0.22.3] — 2026-09-21

### Fixed
- **Console boot fix.** A leftover write to the removed recall-trend element killed the page's boot whenever the recall band carried real data — the overview rendered a healthy shell around a dead "0 memories" counter. The dead writes, renderer, and CSS are removed together, and the page now carries a build-time lint: every element id the script addresses must exist in the markup, so a removed element can never again leave a live write behind (headless-browser verified against a real payload before/after).

## [0.22.2] — 2026-09-20

### Changed — the console's graph and Memory Precision card (#474 final, #476)
- **The graph: 0.22.1-rc style, corrected.** The full 18k micro-star crowd, the 3D depth pipeline, and the glow field return as shipped — with the sample layer now the **rolling 1,000 latest memories** by the replay's dateline (replacing the 120-stratified sample) at **30% bubble size**, rendered as plain filled dots without the halo/orb treatment. Links draw the full mesh (a window-gate bug starved them to near-zero — fixed). Domain label click highlights that domain's memories and links (non-members dim to ~15-18%). Replay cruise at 4× the original pacing (205ms/event).
- **Memory Precision card (#476).** The recall card becomes Memory Precision with both context levels: **Relevant / Repeated known / Off-target** — a three-bucket partition of every pushed index line, with the never-used count bundled into Off-target — plus Level 2's uses-per-showing band over the rolling window. Per-push events recorded server-side (migration v22: recall_pushes + recall_events, ≤256-char prompt excerpts, 90-day retention, zero LLM); verdicts computed at render, never baked into rows.

### Fixed — the unbind fix (#478, #477)
- **Importance settling is unbound from the batch watermark.** The pool is now row-age based (3-day settle window, a release-managed constant) and a paid-gain guard at the stage boundary stops the re-scoring overwrite from erasing promotion already paid — the stuck-watermark cohort stops re-scoring on the first post-fix nightly. With it: absorbed dedup losers exit the nofit halving loop.

## [0.22.1] — 2026-09-17

### Changed — ranking consolidation: one time curve, one scope term, log-saturating connections (#430 + #449, the #450 wave's read-side PRs)
- **One time curve.** The ranking formula's two time mechanisms — the slow recency blend (`RECENCY_HOURLY_DECAY^hours` at weight 0.15) and the additive linear fresh-memory bonus (`(1 − ageDays/7) × 0.15`) — merge into one additive term: a two-timescale piecewise exponential. A steep head with amplitude `RECENCY_HEAD_WEIGHT = 0.30` at age 0 does the freshness job (a deliberate overshoot — max total 1.15 pre-clamp; the four blend weights still sum to 1.0), joined value-continuously onto the unchanged slow curve at `RECENCY_HEAD_DAYS = 7`. The head rate is DERIVED from the continuity join (≈ −0.004626/h, head half-life ≈ 6.24 d), not a free constant, so the two regimes cannot drift apart. Memories at or beyond the join score bit-identically to 0.22.0; inside the window the curve differs by at most ≈ 0.0155 on the 0–1 scale. `FRESHNESS_BOOST_DAYS`/`FRESHNESS_BOOST_WEIGHT` are deleted; one `RECENCY` family lives in `calibration.ts`, the eval seam keys are `recencyHead`/`recencyHeadDays`, and `recency: 0` disables the whole term.
- **One scope-affinity term.** The two #203 soft-affinity boosts — flat project affinity (+0.15 on exact project match) and graded domain affinity (max overlapping domain-tag weight × 0.15), additive where both fired — merge into `max(project-match, max overlapping domain-tag weight) × SCOPE_AFFINITY_WEIGHT (0.15)`: the strongest single scope signal counts once, never stacked. Every single-signal scope — every current caller, including CC, MCP/REST `/search`, and every eval; the Hermes plugin leaves `default_project` blank by default — scores float-identically. The only behavior delta is the dual-scoped configuration (project AND `missionDomains` both matching), which loses the domain add-on (typically ≈ +0.26 stacked before, exactly +0.15 now); no default deployment produces it. `PROJECT_AFFINITY_WEIGHT`/`DOMAIN_AFFINITY_WEIGHT` are deleted; seam key `scopeAffinity` (`0` accepted and disables the term).
- **Connections credit log-saturates on the row's own degree.** The term goes from a linear share of the candidate-set max (`connectionCount / maxConnections` — a row's score depended on which OTHER rows happened to match) to `SCORE_CONNECTIONS_WEIGHT (0.15) × min(1, log1p(k) / log1p(K))`, K = `CONNECTIONS_SATURATION_DEGREE = 16`, the p99 of the real degree distribution (p50 4 / p90 8 / p99 15–16). The top ~1% of hubs tie at full credit and k = 0 contributes exactly +0, so unlinked rows score bit-identically. The `maxConnections` parameter is deleted from `computeScore` and every call site. The old set-relative normalization starved the median linked candidate (~4 of a per-query max of ~36 → ~0.017 composite); a median-connected memory now earns ~0.085, and the shape matches the research base (ACT-R fan saturation, SAM saturating returns, cue overload). Expected top-8 churn on real queries is the feature — the wave-gate battery attributes every changed top-1 (7/7) to the connections direction, with 0 queries losing a both-channel exact match from the top-3. Owner decisions: log-only (no similarity gate — the uniform credit lift IS the connectivity-recalled-with-weak-direct-evidence pathway), K = 16.
- **Ranking modifiers: 9 → 7 — the #430 consolidation is complete** (one time term, one scope term, log connections, beside the untouched similarity/strength blend weights, the both-channel boost, and superseded demotion). Every scoring term is now an absolute property of the memory and the query — no candidate-set coupling anywhere in `computeScore`, so a row's score is reproducible by construction.

### Fixed — 0.22.1 micro-batch: promotion log line, seeded eval sample, layout salt, admin-edge exclusion (#459, #460, #465, #466)
- **The promotion stage reports in the nightly log (#459):** one line in the shared stage idiom — rows examined / promoted / total strength gain, comma-separated like the supersession summary — for both the live and dry-run variants; zero-candidate runs stay silent. The stage previously reported only to the in-memory consolidation report, so confirming a promotion run meant diffing the DB.
- **The eval's cosine-drift sample is seeded (#460):** the draw moves from SQLite's unseedable `ORDER BY RANDOM()` to a client-side seeded Fisher–Yates (mulberry32, fixed `DRIFT_SAMPLE_SEED`; `seed` joins `sampleSize` as a defaulted test seam) — same build + snapshot now yields a byte-identical drift report, so before/after eval comparisons can require full-output identity.
- **The console's spiral artifact is gone (#465):** `rand01` salts at the FRONT of the hash input (`hash32(salt + ':' + s)`) instead of the end — the trailing form differed only in the last character, which FNV-1a does not diffuse, coupling radius to angle at Pearson r = 0.953 (four spiral arms per domain); the front-salt form measures r = 0.019 (noise). Every placement consumer inherits; positions shift once (hash-derived content), then re-stabilize.
- **Administrative edges pay no connection credit (#466):** `superseded_by` and `corrected_by` — the truth-management links that say "this memory was replaced" — are excluded from the connection count feeding the ranking term (`collectLinks`, both call sites: `retrieve()` and the recent path). They are 9.1% of edge mass and never semantic evidence (40% of `superseded_by` sits below even the 0.80 linking floor). Graph traversal, the belief walk, `/graph` queries, and demotion are untouched — only the credit stops.

### Changed — eval instruments: pinned clock + judge variance protocol (#458)
- **`--now <ISO>` pins the eval clock** on all five wall-clock-scoring entries (`relevance-eval`, `ranking-eval`, `recall-sweep`, `planted-eval`, `run-eval`; recall-sweep also plants both corpora at the pinned instant). Before/after runs are wall-clock-independent — killing the drift class where hours-apart runs drifted on knife-edge ties with zero code change. Invalid pins fail explicit (never a silent live fallback); default behavior (no flag) is the live clock, byte-identical. Reports and photos record `pinned <ISO> | live` so artifacts are self-describing; `retrieve()` gains the optional `now` seam (unset = live clock; no production caller passes it).
- **`relevance-eval --runs N` (default 1) measures the judge's own noise.** The judge's phases run N times over the SAME selections (one retrieve sweep feeds every run) and the report gains a "Judge variance" section: per-run headline metrics, the median, the max−min spread in points (the measured noise floor), and pairwise selection-identical flip counts — the class observed during the wave (38/380 verdict flips on bit-identical selections, a −3.7-point swing while the change under test was exactly neutral) made routine. Future gates compare against a measured band, not an assumed one; the shared `--max-calls` budget spans all runs and scales ×N unless passed explicitly.

## [0.22.0] — 2026-09-16

### Changed — the strength model: promotion stage + hardening removal (#448, with #449 item 2)
- **Used memories grow stronger — the promotion stage.** A new deterministic nightly stage (zero LLM, wired in the pre-skip deterministic zone immediately before memory-cap eviction, so quiet nights still promote and a used row is protected before eviction victims are chosen) converts each memory's `access_count` delta over a stored baseline into a `base_strength` bump: `promotion = PROMOTION_RATE × (1 − S / IMPORTANCE_CEILING) × S^(−0.3)` iterated once per new use, capped at the importance ceiling (0.95), with the input floored at `PROMOTION_STRENGTH_FLOOR` (0.01) so a weak memory's first promoted result is nonzero. Both constants live in `calibration.ts` (`PROMOTION_RATE = 0.033`, `PROMOTION_STRENGTH_FLOOR = 0.01`, release-managed, no config keys) — the rate is calibrated so the first access on a median-0.35 memory gives ~+0.03, and the shape is grounded in LTP saturation curves, the power law of practice (α ≈ 0.3), and spaced-repetition stability multipliers. Demotion-set rows (superseded/retracted/absorbed — `superseded_by`-link sources) get no bump, but their baseline still advances so a later un-mark never replays a stale delta. Until now a memory's only upward moves were birth score, LLM importance, and explicit enrich — real recall use never raised the score.
- **Migration v20** (`add_promotion_last_count`, hasColumn-guarded) adds `memories.promotion_last_count` and backfills it to `access_count`, so the first post-upgrade nightly never replays lifetime counts as fresh promotions. Additive and automatic — no operator action.
- **Dedup-merge baseline sync:** the nightly merge sums losers' `access_count` onto the canonical row — it now also sets the canonical's `promotion_last_count` to that summed count, so a merge never replays the losers' lifetime accesses as promotions either.
- **Both decay "hardening" terms are removed (behavioral break).** `effectiveStrength()` loses `0.7^accessCount` and `0.7^linkCount` — the decay-rate slowdowns that made a 10-access memory fade at 3% of the normal rate. Fade speed no longer depends on access or link history: abandoned memories fade on the same 365-day clock whether they hold 0 links or 20, and recall strengthens the trace instead of protecting it (the neuroscience grounding never supported rate-protection). All ten call sites swept: the options type shrinks to `{ importance? }`, `stageDecayPrune`/`stageMemoryCapEviction` drop their now-dead link-count loads, and the dashboard's dead `linkCountsByMemory` helper is removed.
- **The nightly hub-boost stage is gone too** (#449 item 2): the permanent +0.1 `base_strength` raise per run for highly connected memories is deleted outright (`stageHubBoost`, `HUB_BOOST`, `HUB_STRENGTH_CAP`, and the `hub_boost` report field) — it paid for connectivity twice (ranking already rewards it via the connections weight) with no research support (the fan effect predicts interference for high-degree nodes, not durability). Every hub SURFACE is untouched (the graph `hubs` operation, `/viz`, graph export); existing hubs keep their accumulated strength (a one-way door — no provenance separates boost writes from LLM importance scores; `hicortex rescore-importance` remains the corpus-wide re-judge lever).
- **What existing installs see on upgrade:** effective strengths of frequently-accessed / highly-linked rows settle downward (the wave-gate eval on a real snapshot measured the shift, and heavily-linked memories lose eviction protection — intended, since connectivity keeps its ranking weight and graph traversal), and the console's stage bands drift until re-derived in a follow-up release — deferred by design, with the before/after band photos recorded as evidence. Migration is automatic; nothing to run. The supersession/reconsolidation layer is the counterweight for promoted-then-stale content and is untouched.

### Changed — console replay: 30-day default, range selector, one-pass playback, truth captions (#452)
- **Every dashboard view defaults to the last 30 days** (faster load; more is never auto-loaded), with an opt-in range selector — 7 / 30 / 90 / 180 days, default 30 — driving both the field data and the events ledger; no fetch site keeps a hardcoded 90. Server-side, `EVENTS_DEFAULT_DAYS` drops 90 → 30 in `dashboard.ts` (`EVENTS_MAX_DAYS` stays 365 as the generic API cap; an explicit `?days=` is still honored up to it) and `/dashboard/data` accepts `range=180d`. A failed range switch reverts cleanly, never leaving a half-switched view.
- **Replay plays once to today, then rests there.** The auto-loop is removed: playback still starts on load, walks the range a single time to the present, and stops — with pause/resume during playback and a "replay again" restart from the range start. Drag/scrub behavior is unchanged, and the current date now floats above the scrub position (the night's date, "now" at the end).
- **The correction story is visible in the replay.** Three new captioned event types join Learned/Enriched/Merged: **superseded** (`superseded_by` links, keyed to the old memory — the ring events are unchanged, so supersession edges still draw), **retracted** (`corrected_by` links whose source currently carries `status='retracted'` — the link born in the same transaction as the mark is the faithful timestamp, since retraction marks write no history rows), and **rewritten** (`memory_history` rewrites with cause `reconsolidation`); `enriched` now excludes rewrite rows so one rewrite renders one "Rewritten" caption rather than two. Night-dot tooltips and the last-night ledger include the new sources; `by_agent` extends to six counters.

## [0.21.0] — 2026-09-14

### Changed — the store's confidence is honest: importance calibration + exact-match ranking (#425)
- **The importance scorer is re-anchored.** The old prompt compressed every score into 0.5–1.0 (measured on the production store: median effectiveStrength 0.788, ~14% pegged at exactly 1.0 — and a 1.0 row's decay rate is exactly 1.0, making the most overconfident memories immortal and the prune tail unreachable). The re-anchored scorer targets median 0.30–0.40 (measured: 0.400 median / 0.600 p90 / 0.800 max on real material), writes are capped at 0.95, and an `importance_scored_at` watermark (migration v19) tracks what the new scorer has seen.
- **`hicortex rescore-importance`** — the resumable one-shot backfill for existing rows: dry-run default, cursor per committed slice, backup-first, server-mode-only. On the real-store copy: 17,399 rows, ~1,740 gateway calls, zero failures; corpus after: median 0.40 / p90 0.60 / max 0.90 / zero live rows ≥0.999; the bottom tail is eventually prunable again — forgetting works.
- **Exact-token matches outrank hardened rivals: the both-channel boost (0.10).** A memory matched by BOTH retrieval channels (semantic + literal token) gets an additive composite boost — a single-channel rival must be >0.20 more similar to outrank it. The canonical failure (a genuine 0.70-similarity match ranked behind 0.64-sim hardened technical memories) flips to rank-1; planted-fixture gates pin it, and the gates are proven to fail with the boost zeroed. Composite weights are UNCHANGED — every measured rebalance only reduced ranking stability (provenance recorded).
- **Maturity bands re-derived from the honest distribution** (0.20 / 0.30 / 0.58) with measured provenance; the old edges rendered the fixed store 58% truth.

### Changed — the console, rebuilt on live data (#409)
- **An entry loading screen**: the dashboard opens on an immediate black splash — breathing green dot, flowing progress line, "Entering the Hicortex fleet brain" — painted before any script runs (it beats the page's own boot), with the dashboard loading invisibly behind it and a clean fade-in when the data is ready. Honest failure lines if the server can't be reached.
- **The daemon console at `/dashboard` is the approved design on real store data**: the flight field (dots by maturity, domain waymarkers, drag-orbit, cruise over nightly events), the memory browser (search with relevance floor + honest states: below-floor queries say "no matches"; per-row similarity; top-10 + expandable weaker matches), Update/Remove/Enrich actions, the stats band (brain overview, tokens per-night chart, capture health per machine×harness, recall-level card: gradient band Low/Healthy/Overfetching, marker + zone word colored by the band, provisional edges), model settings (API key write-only, never echoed), and the #365 account menu (token reveal/copy, connect snippets, plan & billing, sign-out; upgrade inside the menu).
- **Machine×harness identity** (migrations v15 `source_machine` + v16 `distill_activity`): the nightly stamps `machineName ?? os.hostname()`; the console groups the fleet by machine and harness with an honest "pre-tracking" bucket for legacy rows; capture health reports per-agent sessions/bytes; presence dots derive from capture activity (no heartbeats).
- **Actions**: Enrich (explicit corroboration — importance evidence, counted in `corroboration_count`, migration v17), capture pause per agent (paused agents' `/distill` returns 200 with a skip marker — deliberate non-capture, cursor advances, zero client changes; migration v18), identity mode switching per agent (live map + persisted config — immediate and restart-surviving).
- **Search endpoints**: optional `minSimilarity` on `/search` (absent = byte-identical for existing callers); `/dashboard/field` + `/dashboard/events` (night-resolution ledger from existing tables); scout counters surface in the nightly log and snapshot metrics (#427).

### Changed — reconsolidation applies confirmed merges immediately, not end-of-run (#439)
- **Confirmed resolutions apply at the candidate boundary — the end of the scan iteration that confirmed them — instead of an end-of-run batch.** Under a saturated nightly budget the end-of-run batch never got budget time: confirmed-but-unapplied merge groups held the cursor below them and were re-detected and re-judged every night — LLM spend without progress, potentially for many nights. Each judged-merge pair now applies in its own transaction at confirmation time, and each rewrite group gets its own rewrite call + transaction at the same boundary. A busy capture lock defers the boundary's merges to a same-run retry list (retried at the next boundary and once in a final drain after the scan); a deadline, a failed pre-merge backup, or a rewrite refusal holds the cursor below exactly ONE candidate's pairs, so a hold costs one re-judgment next run instead of re-litigating a growing tail. The checkpoint only ever crosses candidates whose work landed — with one deliberately clamped window: while any lock-busy retry merge is still pending (or a deadline/backup-dropped batch is re-queued for the final drain), every persisted checkpoint clamps below its earliest contributor, so a killed or stopped run re-detects that pair instead of stranding a confirmed merge behind the cursor.
- **One pre-merge backup per run** (taken lazily immediately before the first judged-merge application — a per-boundary full-DB copy would be hundreds of copies on a backlog night). The deterministic merge zone is unchanged and still runs last: judgment outranks the sweep.
- **Scan-stability guard:** the candidate row is re-read live at the top of every scan iteration — a row absorbed by an earlier boundary's merge/rewrite is skipped (`skipped_absorbed`) instead of being judged on stale content or silently re-embedded from a deleted vector.
- **Convergence is measurable:** new stage-report fields `pairs_reevaluated` / `pairs_new` (verdict calls on candidates at/below vs above the new persisted scan high-water `reconsolidationScannedRowid` — the high-water is never held back by deferred work), `skipped_absorbed`, and `merge_pairs_deferred`; the stage's summary log line gains "N re-judged / M new". A target corrected by two different candidates now takes two sequential rewrites — the second composes the already-corrected story — instead of one grouped call (a cost optimization retired, not a correctness invariant; the multi-target keep rule still resolves within one boundary). No new config keys.

### Changed — first-run capture looks back 7 days, not forever (#436)
- **A fresh install's first nightly discovers only the last 7 days of session history** (the first watermark is `now − 7 days`, not the beginning of time). A long-term AI user's entire session store is no longer distilled on night one — full-history first-run ingestion is not feasible for cloud cost or the first experience, and cloud and self-hosted ship the same default. Already-running installs are unaffected: they have a real watermark, which always wins.
- **Self-hosted override:** `firstRunLookbackDays` in config (default `7`, invalid values warn and fall back). **More history stays a deliberate act:** `hicortex nightly --recapture-window <days>` widens discovery exactly as before (`min(watermark, now−N)` — it composes with the new first-run floor); `init` now prints one line pointing at it.

## [0.20.9] — 2026-09-13

### Changed — release-managed calibration (#408)
- **The ~35 tuning keys of the 0.15–0.20 era are no longer config: they are release-managed constants** that live in one module (`calibration.ts`), each with its provenance comment (the eval / audit evidence that set it). Recall breadth (`searchLimit`, `recentLimit`, `recentWindowDays`, `coldExposureSlots`, `noveltyFloorSlots`), relevance floors (`recallMinSimilarity`, `recallMinPromptChars`, `recallTitleChars`, `recallMaxItems`, `recallReshowTurns`, `sessionIntentWeight`), ranking weights (`scoreSimilarityWeight`/`scoreStrengthWeight`/`scoreConnectionsWeight`/`scoreRecencyWeight`, `freshnessBoostDays`/`freshnessBoostWeight`, `supersededDemotion`, `projectAffinityWeight`/`domainAffinityWeight`, `rrfK`/`rrfCompositeWeight`/`rrfFtsWeight`/`rrfVectorWeight`, `bm25WeightBody`/`bm25WeightProject`/`bm25WeightDomain`), decay (`decayHalfLifeDays`), resolution thresholds (`dedupAutoMergeThreshold` + the legacy `dedupMergeThreshold`, `supersessionMinSimilarity`, `supersessionPenalty`, `correctionMinSimilarity`, `correctionRewriteMinConfidence`, `weakPrimaryFloor`) — all of it ships with each release and changes only in releases, with the eval/band-stats evidence linked in the changelog line that moves a value.
- **Config values for those keys are ignored.** The server prints a one-time boot warning naming every ignored key and pointing at the release-managed calibration policy; remove the keys to clear it. An install that never set any of them scores byte-identically to before — every constant equals the previous code default, pinned by tests.
- **The ollama-operational family moved to environment variables** (the diagnostic tier): `numCtx` → `HICORTEX_NUM_CTX`, `ollamaFlushEvery` → `HICORTEX_OLLAMA_FLUSH_EVERY`, `ollamaFlushWaitMs` → `HICORTEX_OLLAMA_FLUSH_WAIT_MS` (env > the shipped default; an invalid value warns and falls back). The config keys are ignored with a boot warning naming the replacement variable. No behavior change for installs that never set them.
- The manual `hicortex dedup --threshold` flag still overrides the merge ceiling for one run; the eval harness (`npm run eval`) still sweeps values through the same seams the tests use — that is the evidence machine calibration changes ride on.

### Changed — conflicts flag: two genuine truths are never blended into one (#393)
- **The resolution verdict gains a fifth action, `conflicts`.** Two records can both be true AS RECORDS while making claims that cannot both be true — two sources reporting different values for the same quantity. The merge verdict could not express that: near-identical wording (≥0.92 cosine) routed the pair to the deterministic merge zone, which blended them with the OLDER record surviving as canonical and the newer truth erased. The judge now answers `conflicts` for such pairs: a symmetric `conflicts` link is written and nothing else — no status change, no rewrite, no merge; both records stay live so the consumer sees both truths.
- **Both merge paths refuse a conflicts-linked pair.** The deterministic zone's clustering and the judged merge core skip any cluster or pair whose members hold a `conflicts` link (counted as `conflict_skipped` on the stage report; the manual `dedup` command lists the skipped clusters in its dry run). The link joins the protected-relationship set in the storage layer, so no later link write can silently clobber it.
- **Judgment now outranks the deterministic sweep — the zone runs LAST.** The LLM-free merge zone previously ran before the scan, so a ≥0.92 conflict pair was blended before the judge ever saw it. The stage order is now scan → judged merges → rewrites → zone: verdicts, marks, and binds land first, the zone merges only what no verdict claimed, and a `conflicts` bind set during the scan guards the same run's zone. The scout's detection question extends to contradictions, and a scout hit whose similarity-source twin sits at/above the ceiling is re-tagged to the scout source so the pair is judged instead of being left for the zone — cosine never blocks that source.
- **Stage report counters**: `conflict_flagged` (verdicts that planted the flag) and `conflict_skipped` (zone clusters + judged merges refused on the flag); the cosine-band statistics gain a `conflicts` action count. On the planted-pairs acceptance gate, the source-conflict class moves from "HARM: blended, older record canonical" to detected + bound + RESOLVED with both records live and the conflict visible; the other four classes are unchanged.

### Changed — belief walk: superseded memories never surface as competing truths (#393)
- **A superseded candidate in the final top-k of a search is now replaced in-slot by its chain's terminal.** Supersession previously demoted a memory only by a ranking penalty, so a strong stale record could still outrank — or sit beside — the weaker newer truth that replaced it; "what is true about X" was a ranking fight instead of a walk. Retrieval now follows the supersession links transitively from any superseded top-k member and surfaces the chain's END node (the newest non-superseded memory; when a node carries several superseding edges, the newest target wins). The replacement takes the ancestor's slot, not its score; when the terminal is already in the results, the ancestor is simply dropped. Search, pushed recall, and recent memories all get this through one shared code path.
- **Newest-wins by construction, not by penalty — and the safety net stays.** The demotion multiplier remains in force for rows the walk cannot reach (no outgoing link, an unfetchable or absorbed terminal, a cyclic or over-long chain — the walk aborts fail-soft and the ancestor keeps its slot, demoted). Ancestor rows stay fetchable by id as evidence; they just never compete as a truth in recall.
- **The terminal accrues the use signal.** Access strengthening now fires on the surfaced set, so the surviving truth collects the use history the dropped ancestor would have absorbed. Behavior is unchanged for unsuperseded memories (a set-lookup fast path, zero queries); no configuration or schema changes.

### Added — scout v2: reference-extraction detection for the resolution stage (#393)
- **Corrections that ride inside topically unrelated memories are now detectable.** The similarity floor (0.75 cosine) was structurally blind to the field-failure class — a correction buried in an unrelated experience memory scores ~0.5–0.6 against the record it corrects and never became a candidate (the planted-pairs baseline measured 0 detections for the class). The nightly resolution stage now runs a second detection source with the SAME judge: per newly scanned memory, ONE metered LLM call asks whether it corrects, retracts, or supersedes something previously recorded; a correction-shaped memory hands the referenced claim's distinctive terms to the existing corpus full-text search, and the hits become candidate pairs in the ordinary verdict loop. The mechanism is the field failure inverted: a correction contains the words of what it corrects, so FTS finds the old record even when the embeddings say "unrelated".
- **Cosine is a ranker for this source, never a blocker.** Scout-sourced pairs are judged regardless of their measured cosine (no floor, no ceiling skip); the measured pair cosine becomes the resolution-link strength. Pairs the similarity source also finds stay similarity-attributed (judged once), and the cosine-band verdict statistics remain similarity-source-only calibration evidence. Non-correction memories cost exactly the one shape call; a parse or endpoint failure skips the scout source for that memory and the similarity detection still runs. Zero LLM calls and zero scout work on dry-runs.
- **Per-source counters on the stage report** (`scout_scanned`, `scout_correction_shaped`, `scout_candidates_found`): the detection funnel is visible from day one; `pairs_discovered` / `pairs_discovered_unlinked` now cover both sources. On the planted-pairs gate the cross-topic correction class moves from 0/1 detected to detected + bound + RESOLVED (older record rewritten in place, correction rider absorbed), with the other four classes unchanged.

### Added — planted-pairs acceptance gate for the self-correcting store (#393)
- **A new eval measures whether the store can DETECT, BIND, and RESOLVE five planted failure classes** — before any new resolution machinery is built: a correction riding inside a topically unrelated memory (below the similarity floor), two conflicting records at near-identical wording, a three-step version chain, a same-fact paraphrase, and complementary facets of one subject. The corpus is synthetic but realistically shaped, embedded with the real local embedding model, so every cosine is measured rather than asserted; each pair declares the band its cosine must land in and drift is flagged loudly in the report.
- The gate runs the PRODUCTION nightly resolution stage against a throwaway planted database with a deterministic ground-truth judge (a perfect-judge stub), isolating the machinery from model judgment; verdict quality on a real corpus is a separate release-soak measurement. `npm run eval:planted` writes the gate tables; `--snapshot <db>` plants the same pairs into a copy of a real snapshot for a live-corpus background (the snapshot itself is never touched).
- **The baseline it records today:** the cross-topic correction is never detected (the pair never becomes a candidate), conflicting records are silently blended by the deterministic merge zone with the OLDER record surviving as canonical, and version chains resolve only partially — the newest version can be absorbed into the stale one and never even reaches judgment. Same-fact paraphrases merge and complementary facets survive correctly. Later increments of the self-correcting store must beat this table on the same harness.

### Changed — budget simplification: one deadline, one call budget (#405)
- **Two run-budget knobs replace the scattered limit machinery.** `nightlyTimeBudgetMinutes` (default 240; 0/invalid falls back to the default — a deadline always exists) creates ONE cooperative wall-clock deadline at nightly start, shared by capture and every consolidation stage and checked at safe boundaries (capture segments, stage boundaries, item loops, the deterministic merge zone). A run whose deadline fires reports consolidation status `deferred`, logs one structured line per deferred stage (`event=deadline_deferred`), and does NOT advance the consolidation watermark — the next run re-finds and drains the deferred work via the existing cursors, without redoing confirmed work. `nightlyLlmCallBudget` (default 5000; 0/invalid falls back) is the ONE per-run ceiling on LLM calls, consumed in run order — it bounds spend and endpoint load independent of latency (a fast metered or capacity-limited endpoint permits thousands of calls inside the wall-clock budget). The old `consolidateMaxLlmCalls` key is honored as a deprecated alias for one release.
- **Deleted keys** (warned as ignored at config load, each naming its replacement): `reconsolidationMaxMinutes`, `reconsolidationMaxCalls`, `supersessionMaxCalls`, `dedupNightlyMaxMerges` (the per-stage clocks/caps — the run deadline + call budget are the only bounds; the merge-pacing `0=off` switch disappears), `classifyMaxTokens` (one output ceiling: `maxTokens`, default 8192, for every call — the four per-phase wrapper methods collapsed into a single `complete()`; no call site can starve a reasoning model with a per-site cap), `llmBreakerThreshold`/`llmBreakerCooldownMs` (constants: 3 / 10 min), `llmSingleFlightWaitMs` (derived from `llmTimeoutMs`), the client preflight knobs (`preflightTimeoutMs`/`preflightAttempts`/`preflightRetryGapMs` — constants; the retry mechanism itself is unchanged), and `moduleIndexTokenBudget` (was documentation-only).
- **Retry ladder collapses to one 60 s retry** (was 30/60/120 s ×3): worst-case logical call drops from ~63 min to ~31 min. Breaker semantics unchanged; the nightly's pre-consolidation readiness probe gate is removed (the daemon's `/distill` probe gate keeps it) — a wedged endpoint is instead discovered in at most 3 ladder-exhausted calls and reported as `endpoint_down` with the watermark held.
- **Supersession checkpoints per candidate.** The supersession stage persists its cursor after every fully-considered candidate (the same hardening the correction stage received in 0.20.7), so a deferred or killed run loses at most the candidate in flight.
- **systemd `TimeoutStartSec` is derived** from the deadline (budget + 60 min slack; default 300 min) at `init`, replacing the fixed 360 min that was coupled to the old call budget; `init` warns when an existing unit drop-in could shadow the derived timeout. `llmTimeoutMs`, `llmTokensPerMonth`, and the `llmSingleFlight` kill switch survive unchanged.

## [0.20.7] — 2026-09-12

### Fixed — a hard kill during consolidation can no longer strand queued work (#401)
- **Cursor checkpoints now land below un-applied work.** Merge verdicts confirmed during the correction stage's scan are queued in memory until the post-scan merge phase, and rewrite groups accumulate in memory until the rewrite phase — a hard kill (process killed, out of memory) in that window could previously leave the persisted scan cursor past those in-memory verdicts, so the next run would skip them forever. Two changes close the window: the stage now persists its cursor after EVERY fully-considered candidate (replacing the coarser 50-candidate batch tick), and every mid-scan checkpoint is clamped to below the earliest candidate still contributing to queued-but-unapplied work, so a resumed run always re-detects and re-judges the affected pairs (dup-over-loss — a confirmed resolution is never silently dropped by the cursor passing it). The end-of-stage final write and its pending-work cursor hold are unchanged.
- No new configuration, no migration; graceful runs behave exactly as before.

## [0.20.6] — 2026-09-12

### Fixed — the reconsolidation stage completes: resumable, bounded, and no longer re-litigating its own output (#401)
- **The stage is resumable across runs.** The scan cursor (`reconsolidationCursor`) previously persisted only in the stage's single end-of-run state write — on a large corpus, a killed run (process timeout, crash, endpoint death) re-scanned from zero every night and could never reach the end. The cursor now persists at EVERY scan-loop exit path (wall-clock deadline, call-cap and budget stops, mark-verify budget stop, discovery failure) plus a periodic batch tick every 50 candidates, so a kill loses at most 49 candidates of scan progress. The end-of-stage write remains the authoritative final write (it also applies the pending-work cursor hold); the mid-scan persists are checkpoints. All writes go through the existing atomic `updateState` (temp file + rename).
- **The stage bounds its own runtime.** Two new config keys:
  - `reconsolidationMaxMinutes` (default **120**, `0` disables) — a wall-clock deadline measured from stage start (the deterministic merge zone counts against it), checked at the top of the candidate scan loop and before each rewrite-contract call. On expiry the scan breaks cleanly at the last fully-considered candidate — the cursor already points there, so the run ends consistent and the next nightly resumes.
  - `reconsolidationMaxCalls` (default **600**, `0` disables) — a per-run cap on ALL classify-tier calls the stage makes (mark verifications, pair verdicts, rewrite contracts): the `supersessionMaxCalls` pattern with a NON-ZERO default on purpose, since that knob's 0=unlimited default is what removed the last per-stage bound. Exhaustion mid-neighbor-loop stops at the candidate boundary; exhaustion before the rewrite phase defers the remaining groups (cursor hold — never a partial apply), exactly like budget exhaustion.
- **Verification no longer re-litigates the stage's own output.** The explicit-mark verification query now requires `strength >= 1.0`: operator marks (`applyExplicitMark`) are written at exactly 1.0, while every stage-MEASURED link carries a cosine strength < 1 (links derived from operator marks keep the 1.0 strength of their provenance and stay verifiable by design). Previously only links created in the CURRENT run were exempt, so each night's stage output re-entered verification the next night — a self-sustaining backlog of one LLM call per settled pair, re-verified forever. Operator marks keep their full verification path; the in-run guard stays as defense-in-depth. No migration.
- Wiring: both keys thread through `ReconsolidationOptions` (`maxMinutes` / `maxCalls`) exactly like the existing correction/dedup knobs — read from config, validated in the stage, defaults applied at read time. Other stages untouched: the deterministic zone, verdict thresholds, and mark semantics are unchanged.

## [0.20.5] — 2026-09-11

### Added — the unified resolution pass: one verdict, one merge engine (#392)
- **The nightly's correction stage is now the single place a memory pair's relationship is decided.** Its verdict gains a `merge` action alongside `corrects` / `supersedes` / `none`: one constrained LLM call per pair answers how the newer memory relates to the older — same underlying fact differing in wording or qualifiers → `merge`; new fixes/replaces old → `corrects`/`supersedes`; related but distinct → `none`.
- **Three boundaries, two engines.** Below `correctionMinSimilarity` (0.75) pairs are not candidates. Between the floor and `dedupAutoMergeThreshold` (new key, default 0.92) each unlinked pair gets the one verdict. At or above the ceiling, pairs merge deterministically through the dedup command's clustering core with ZERO LLM calls — an LLM-less night still drains duplicates, and even a skipped (quiet) consolidation run performs this zone so a pre-existing backlog keeps shrinking.
- **Merge losers are absorbed, not deleted.** A merged-away memory keeps its row as evidence (still fetchable by id), its session markers, and a `dedup_log` audit row pointing at the canonical, but leaves recall entirely — no vector row, no full-text index entry, no tags, its links re-pointed onto the canonical and its counters summed there. Canonical selection is deterministic (most-accessed, then oldest). Rewrites roll back through the history table; merges are recovered through `dedup_log` plus the retained row — not history rollback, by design.
- **Confidence gate and pacing.** A `merge` verdict below the rewrite confidence gate (`correctionRewriteMinConfidence`, 0.80) keeps both memories. `dedupNightlyMaxMerges` (new key, default 250; `0` disables the merge machinery) caps merge operations per run — zone clusters and verdict-confirmed pairs share one cap, so a large backlog drains over a few nights. A pair that cannot merge yet (cap, busy capture lock, failed backup) keeps both memories and holds the stage cursor so it is re-detected next run.
- **Self-calibration.** Per-band verdict statistics (pairs, action counts, below-gate merges, mean confidence — bands keyed by cosine range up to the ceiling) ship in the stage report and accumulate in `state.json`, so the floor and ceiling can be moved later with evidence rather than intuition.
- **The manual `hicortex dedup` command is unchanged in spirit** — dry-run by default, `--apply` executes, threshold configurable (`--threshold` > `dedupAutoMergeThreshold` > the legacy `dedupMergeThreshold` > 0.92) — but its losers are now absorbed (kept as evidence, hidden from recall) instead of deleted, matching the nightly. Pre-merge backups are retained per `backupRetention` like full backups.
- Metadata rails unchanged: a pair or cluster whose members disagree on project or source agent is never merged, counted for review.

### Fixed — classify-tier token caps are config, not constants (#391)
- **New `classifyMaxTokens` config key (default 1024) sets the output ceiling for the classify tier** — the short JSON-verdict calls: correction and supersession verdicts, rewrite contracts, and type + domain tag classification. Those calls previously carried hardcoded per-call output caps tuned for a small local model; on reasoning-style models the internal thinking stream can consume a small output cap and leave the verdict empty, so the caps are gone and the ceiling is one config knob. A ceiling, not a target — generation still stops at the model's natural end, so the higher default costs nothing on models that finish early (a local non-reasoning model is unaffected; only the ceiling moved).
- `maxTokens` continues to govern the heavy phases (distillation, reflection) — the tiers are separate knobs, and an explicit per-call argument still overrides as the caller escape hatch.

### Added — reconsolidation: the store resolves its own corrections (#384)
- **A new nightly consolidation stage detects memories that correct, retract, or supersede older ones and resolves them in the store itself** instead of leaving stale claims to outrank their corrections in recall. Each new-since-cursor memory is paired with up to five older vector neighbors above a similarity bar; one constrained classify-tier verdict per pair decides `corrects` / `supersedes` / `none` with a confidence.
- **Corrected facts are rewritten in place.** A confirmed `corrects` verdict above the confidence gate on a fact-shaped target composes the corrected story from the old content plus every confirmed correcting memory, appends a provenance footer (`previously believed "…" until <date>`), re-embeds, and records the before/after in a new `memory_history` audit table. Trigger memories that merely restate the transition are absorbed — kept as rows and links for evidence, but invisible to recall (no vector, no full-text index entry). Triggers carrying standalone substance stay live.
- **Everything else is marked, never rewritten:** below the gate, on non-fact targets (decisions/plans/experiences), or when the rewrite output fails its JSON contract, the older memory is marked `superseded`/`retracted` with links and its content left untouched. A failed contract degrades the whole group to mark-only — never a partial apply.
- **Explicit marking at write time:** `POST /ingest` and the `hicortex_ingest` tool accept an optional `corrects` or `supersedes` memory id — a deterministic link plus status, zero LLM, validated before anything is stored (an unknown or ambiguous id fails the whole request). The nightly verifies marked pairs before they can join a rewrite group; a divergent verdict is logged and the mark kept.
- **`hicortex history` — audit and one-command rollback.** `hicortex history <id>` lists a memory's rewrite events (before/after, trigger dispositions, confidence); `hicortex history --rollback <row>` restores the recorded prior content and status, re-embeds, and un-absorbs every trigger the rewrite folded away, writing its own history row.
- **Ranking follows:** retrieval now demotes memories that are superseded-by-link or marked `superseded`/`retracted`; `corrected` never demotes (it carries the fix); absorbed memories leave recall entirely while staying fetchable by explicit id as evidence. Memories with no correction relationship rank exactly as before.
- New config keys `correctionMinSimilarity` (default 0.75) and `correctionRewriteMinConfidence` (default 0.80); the stage rides the existing shared consolidation LLM budget under its own stage label and cursor, and a dry run makes zero LLM calls and zero writes.

### Added — Claude Desktop auto-configuration (#381)
- **`init` can now write the Claude Desktop MCP entry for you.** When Claude Desktop's config directory is detected (macOS or Windows), init offers — opt-in, default No — to add the `hicortex` stdio bridge to `claude_desktop_config.json`. The write is merge-safe (every existing setting and MCP server is preserved; only `mcpServers.hicortex` is touched), takes a timestamped `.bak` copy of the previous file, lands atomically, and refuses to touch a config it cannot parse — printing the ready-to-paste snippet and the file path instead. Non-interactive runs skip the step with a note rather than auto-applying it.
- **The entry pins an absolute npx path** (a GUI app does not inherit the shell PATH — a bare `npx` command is the most common reason a Desktop MCP entry silently fails) and never points at npm's ephemeral npx cache, which would break after a later cache cleanup; when no durable npx can be found, init prints the manual entry and writes nothing. Installs pointing at a remote server carry the URL and token in the entry's env; local installs need none. One manual step remains after a successful write: fully quit and restart Claude Desktop.

### Added — proactive memory in MCP clients (#383)
- **MCP standing instructions on both server surfaces.** The daemon now sets the MCP `instructions` field in its initialize result — the protocol-native way passive MCP clients (which run no hooks and receive no injected context) learn that the server is the user's persistent memory and should be searched before assuming, guessing, or re-asking the user. The stdio `mcp` bridge forwards the daemon's instructions verbatim, so both surfaces always carry the same text behind the same content source. Honors the existing `memoryInstructions: false` config switch — one switch silences both surfaces.

### Changed — behavioral tool descriptions (#383)
- **Tool descriptions now say when to call, not just what the tool is** (`hicortex_learnings`/`hicortex_lessons`, `hicortex_ingest`, `hicortex_index`, `hicortex_graph`): learnings before retrying a previously failed approach; ingest restricted to explicitly requested learnings (capture is automatic); the domain index before broad searches or when unsure what memory covers; the graph for exploring memories connected to one just fetched.
- **The same canonical descriptions ship on every client surface** — the OpenClaw, Pi, opencode, and Hermes plugins/extensions now carry the server's behavioral tool descriptions (including the strong search-before-assuming framing) instead of their older neutral copies. These clients talk to the REST API and never see the MCP initialize-result instructions, so their tool descriptions are the only behavioral channel they get; a source-level drift guard keeps all surfaces and the server in lockstep.

## [0.20.3] — 2026-09-10

npm package-page fixes; no product code changes. The npm page for ≤0.20.1 showed an empty README even though the README shipped inside every tarball (44.6 kB, verified). Root cause, established live across two republish attempts (0.20.2 tarball publish, 0.20.3 directory publish — the readme stayed 0 bytes both times): the registry `readme` field the page renders is a standalone packument field, set when the package was created and never touched by publishing. It is updated directly through the registry API (a maintainer script, #364). For scale: typescript, @angular/core, and vite also carry 0-byte packument readmes — the field is broadly decoupled from the tarball.

### Fixed — packaging
- **README headline now leads with the decided positioning** ("Shared Fleet Memory for AI Agents"); the retired "Self-Learning Memory" opener no longer fronts the npm surface.
- **repository URL** remains `github.com/gamaze-labs/hicortex` (public mirror) — republish carries it to the registry metadata.
- **A maintainer script for the package page** — direct registry readme update (GET packument → replace `readme` from the local README.md → PUT on the current Couch-style revision, with a pre-write backup and post-write verification). The mechanism that actually changes the npm page; publishing cannot, so it is not wired into the release workflow — run it whenever the README changes materially.

## [0.20.2] — 2026-09-09

Published to the `rc` channel only, superseded by 0.20.3 the next day: the README shipped in the tarball but the npm page stayed empty — the publish mechanism, not the payload, was the problem (see 0.20.3). Content identical to 0.20.3.

## [0.20.4] — 2026-09-10

The console account menu (#365), the stdio MCP entry point for registry clients (#375), a test-suite fix that a red main forced in, plus release-tooling changes that keep the npm README page rendering (#377).

### Added — console (#365)
- **Account menu in the console nav** (dashboard, viz, and identity pages): the top-right account identity is now a dropdown — reveal and copy the install's connection token (`GET /account/token`: echo-only, bearer-authenticated, the authoritative server-side value rather than a localStorage copy), ready-to-paste connect snippets for the CLI (`init --server` + token) and MCP clients (client JSON, pre-filled), a plan & billing entry jumping to the usage/upgrade section of the dashboard, and client-side sign-out that clears the stored token and returns the page to its unauthenticated prompt state. Closes #365: previously the console offered no path at all to the token an agent needs to connect.

### Changed — release tooling (#377)
- **CI publishes the package from its directory** (`npm publish .`) instead of publishing the packed tarball — directory publish is what renders the README on the npm package page; tarball publishes left the page blank even though every tarball contained the README. `npm pack` remains in the workflow as the artifact smoke test.
- **The pre-promotion README gate now checks the published tarball** (a maintainer script): `package/README.md` present, at least 1 kB, and its first line matching the repo README's first line. The previous check read the registry `readme` metadata field, which is decoupled from rendering (several major packages carry an empty field with a perfectly rendered page), so it could never pass reliably.
- **The release flow now gates both halves of the README users see:** a post-publish tarball check in CI (with retries for registry metadata lag) and a human rendered-page check at promotion — the page itself is not scriptable from CI.

### Added — stdio MCP + registry listing (#375)
- **`npx @gamaze/hicortex mcp`** — a new CLI subcommand that speaks MCP over stdin/stdout, for MCP clients that launch stdio servers (Claude Desktop, Cursor, the MCP Registry's install flow). It bridges to the Hicortex daemon's SSE endpoint rather than opening the database itself, so there is exactly one process per machine holding the DB, one embedder, and no lock contention with a running daemon. Two optional environment variables steer it: `HICORTEX_SERVER_URL` (bridge a remote server instead of the local daemon — never spawns anything) and `HICORTEX_AUTH_TOKEN` (bearer token for a remote server). When the local daemon is not running, it is started automatically as a detached process and left running after the client exits (the same persistent daemon `init` installs); concurrent clients racing to start it self-heal. Stdout carries only the MCP protocol — all diagnostics go to stderr.
- **Registry listing prep:** `mcpName` (`io.github.gamaze-labs/hicortex`) added to package.json, and a registry-validated `server.json` ships in the npm tarball (declaring the stdio transport `npx -y @gamaze/hicortex mcp` and the two optional environment variables above), so the package self-describes for the MCP Registry.

### Fixed — tests
- **De-time-bombed two dashboard tests** that pinned hard-coded snapshot dates and read back through the default 30-day window — main's CI went red the day the first date aged out of the window, unrelated to any code change. The read-backs now use `range: "all"`, matching the tests' write→read-shape intent.

## [0.20.1] - 2026-09-01

A consolidation-correctness patch (found by live soak evidence), plus the Hermes setup experience rebuilt from a real install's feedback.

### Fixed — consolidation correctness
- **The no-fit forgetting mechanism no longer stalls on quiet nights** (#194/#357/#358). A latent split-brain: the consolidation skip decision read the *ambient* state file instead of the run's own watermark — in tests that state was always empty (so tests passed), while in production a night with no new memories skipped consolidation entirely, leaving untagged memories undecayed forever. The skip decision now honors the run's `stateDir` and counts untagged (no-fit scope) rows as pending work.
- **`lastConsolidated` no longer advances when the LLM circuit breaker is open** (#357). The stages fail soft, so a mid-consolidation endpoint death left `report.status` "completed" and the timestamp advanced before the nightly's `endpoint_down` override ran — state and reported status disagreed. The advance is now gated on the same `breakerOpen` signal the nightly reads; the two sites are cross-referenced to stay in lockstep.

### Changed — Hermes install experience (plugin 0.7.4–0.7.8, from live-install feedback)
- **`hermes memory setup` asks exactly two questions: server URL + auth token.** Removed from the prompts as unanswerable-at-setup or server-owned: the deprecated privacy filter (a no-op since 0.16.2), recall limit (the pushed index is sized by server config), agent name (auto-derives from the running profile), mission domains (server's vocabulary, blank = off), and the project name (a memory-attribution bucket no new user can place). All remain config-file knobs for fleet re-installs.
- **The token prompt says where the token lives** (`hicortex status` on the server machine) instead of a stale "default token" that never existed; localhost says leave blank.
- **`init` now completes the Hermes side**: detects `~/.hermes`, copies the bundled plugin (never over a `hermes plugins install` git checkout), pre-fills the server URL (re-point-safe: init-owned URLs follow the new server; hand-set URLs are kept with a loud notice), prints the token for the one paste Hermes requires, and reminds that re-running `init` redoes the step after a later Hermes install.

## [0.20.0] - 2026-08-29

Two new harnesses join the fleet — **Pi** and **opencode** — both with the full memory experience: pushed recall on every prompt, identity + lessons at session start, and the nine memory tools. Plus serialized LLM calls and the LLM client resilience set. Every harness client in this release was live-validated in its real environment (real Pi sessions, real opencode runs) before shipping.

### Added — Pi extension (`pi-extension/hicortex/`)
- **Pushed recall per prompt.** Each user prompt is POSTed to `/recall-index` and the returned compact index block is injected into the turn (terminal UI and non-interactive `pi -p` alike); the agent lazy-loads full content with `hicortex_get`. Session start and compaction fire the dedup reset, which the first turn's recall fetch awaits — the reset can never land after it.
- **Identity + lessons in the system prompt.** The hand-edited identity layer is injected as a `## Identity` block when the server's `identityClients` resolves `pi` (listable explicitly, included in `"all"`), alongside the `## Hicortex Memory` lessons block (top-`lessonsLimit` slice). Pi resets a system-prompt override to the base prompt whenever no extension returns one, so the blocks are re-applied every turn from a per-session cache — with a marker guard so injection can never double.
- **The nine tools in-process.** `hicortex_search` / `hicortex_get` / `hicortex_recent` / `hicortex_ingest` / `hicortex_lessons` / `hicortex_index` / `hicortex_graph` / `hicortex_update` / `hicortex_delete` are registered as first-class Pi tools — direct REST proxies to the server (names, descriptions, and schemas shared with the OpenClaw plugin). The third-party MCP adapter previously documented as Pi's bridge is demoted to a generic escape hatch; it still works but is no longer needed.
- **Fail-soft by construction.** Any failure (no config, timeout, non-2xx, parse error) injects nothing and never blocks or slows a session; injection fetches carry a 1 s timeout, tool fetches 10 s; no terminal-UI calls anywhere, so print mode is safe.
- **Packaging + install.** The extension ships in the npm tarball (bundled like the Hermes plugin); `init` auto-detects `~/.pi/agent/` and installs the extension, `status` reports it, `uninstall` removes it. Capture is unchanged — Pi sessions keep flowing through the existing nightly reader.
- **Echo-safe by construction.** Injected recall blocks are written as `custom_message` records, which the nightly Pi reader skips by type — memory never distills its own injections.

### Added — opencode client (`opencode-plugin/hicortex/`)
- **Pushed recall per prompt.** Each new user prompt is POSTed to `/recall-index` and the returned compact index block is injected as one additional user message carrying it (opencode's messages-transform hook — live-validated on opencode 1.18.23; the injected message is not persisted to opencode's session store and existing messages are never mutated). One fetch per prompt — tool-loop requests of the same turn re-use the fetched block; the agent lazy-loads full content with `hicortex_get`. Session creation and compaction fire the dedup reset, which the session's next recall fetch awaits — the reset can never land after it.
- **Identity + lessons in the system prompt.** The hand-edited identity layer is injected as a `## Identity` block when the server's `identityClients` resolves `opencode` (listable explicitly, included in `"all"`), alongside the `## Hicortex Memory` lessons block (top-`lessonsLimit` slice) — appended as one fenced system entry with a marker guard so injection can never double, fetched once per session.
- **The nine tools in-process.** `hicortex_search` / `hicortex_get` / `hicortex_recent` / `hicortex_ingest` / `hicortex_lessons` / `hicortex_index` / `hicortex_graph` / `hicortex_update` / `hicortex_delete` are registered through the plugin's tool export with plain-JSON argument schemas — direct REST proxies to the server (names and descriptions shared with the other clients). A remote-MCP config remains an unmanaged, pull-only escape hatch.
- **Fail-soft by construction.** Any failure (no config, timeout, non-2xx, parse error) injects nothing and never blocks or slows a session; injection fetches carry a 1 s timeout, tool fetches 10 s.
- **Nightly capture.** A new reader distills opencode's SQLite session store (`~/.local/share/opencode/opencode.db`): per-session incremental cursor on message time (epoch milliseconds, exclusive delta, with the shrink guard), conversation text assembled from each message's text parts (tool/reasoning plumbing excluded by type, injected recall blocks skipped so memory never echoes itself), sub-agent sessions excluded, project derived from the session's working directory. No-ops on machines without opencode and shape-guards against schema drift.
- **Packaging + install.** The plugin ships in the npm tarball (bundled like the Hermes plugin and Pi extension); `init` auto-detects opencode and installs the plugin into its global plugins directory — writing nothing into opencode's own configuration — `status` reports it, and `uninstall` removes it marker-guarded, never touching third-party plugin files.

### Added — serialized LLM calls (`llmSingleFlight`, #355)
- **At most ONE in-flight LLM request per endpoint, ever — default on.** One Hicortex server is several callers at once: the daemon distills concurrent inbound captures, and the nightly's consolidation is a separate process on its own timers. Local single-user model servers can stall or OOM — taking the whole machine down — under two concurrent large-context requests, which was previously a matter of timer luck. A per-endpoint lock file (in the hicortex home, recording its own lease; dead-pid reclaim, fail-open on filesystem errors) makes the turns structural across processes; queued calls wait up to `llmSingleFlightWaitMs` (default: `max(900 s, llmTimeoutMs)`) and then fail as endpoint-down through the normal retry-ladder/circuit-breaker rules. Under contention the readiness probe queues too, with its wait capped by its own probe budget — `/distill` answers 503 quickly (captures cursor-hold and retry, lossless). **Opt out with `"llmSingleFlight": false`** if your endpoint is a multi-tenant service that parallelizes well and you want faster batches — batches then run concurrently at the endpoint's own risk.

### Added — LLM client resilience (#337/#345; also shipped as the 0.19.6 patch)
- **One timeout ceiling** (`llmTimeoutMs`, default 900000) — the only bound on every LLM call in every phase; the HTTP layer's hidden 5-minute response-header timer is disabled on the LLM paths.
- **Per-endpoint circuit breaker** (`llmBreakerThreshold` 3, `llmBreakerCooldownMs` 10 min; 0 disables) — after consecutive unreachable-endpoint failures, calls fail fast with no network I/O; one succeeding call resets it. HTTP errors with a body, parse errors, and 429s never count.
- **Readiness probe** (`llmProbeTimeoutMs` 60 s, `llmProbeTtlMs` 5 min) — one minimal generation before nightly consolidation and before `/distill` distills; a gateway that answers health checks while generation is dead is caught in seconds. The nightly reports `endpoint_down` (retried next run); `/distill` answers 503 so capture holds its cursor.

### Added — memory cap as an operator parameter (#317)
- **`HICORTEX_MEMORY_CAP`** (env) wins over the config `memorySoftCap` in every mode — a deployment operator can pin the soft cap so tenant-writable config can never raise or disable it. Nightly capacity eviction removes the lowest-strength memories until under the cap (`0` disables); `nightly --evict-only` runs eviction alone (pure DB, no capture, no LLM); the dashboard capacity stamp and live gauge resolve through the same source, so enforced and displayed caps can never disagree.

### Changed
- **`pi` and `opencode` are known identity clients** (`identityClients` may list them; `"all"` expands to include them).
- **`AGENTS.md` at the repo root** defines the machine-checkable verification contract for contributors (human or agent): "done" means the full command chain exits 0.

## [0.19.5] - 2026-08-24

The corrected hardening release. 0.19.4 was published to `rc` but **never promoted**: a controlled A/B on real session segments proved its distill-prompt reorder (instructions before transcript) silently dropped entire real sessions — the model over-fired the NO_EXTRACT escape on summary-led and long mixed sessions (a real coding segment: 15 accurate memories → 0). 0.19.5 reverts the reorder and ships the gate fix that makes the failure class visible and guarded. Everything else from the four-cluster review sweep (backup retention, banner lifecycle, uninstall completeness, 429 taxonomy, FTS repair, boot warm-up) is included unchanged.

### Fixed — distiller reliability (the 0.19.4 postmortem)
- **Prompt layout reverted** to transcript-first (the pre-0.19.4 order). The reorder is pinned out by test: it cannot return without passing the new A/B release-gate harness.
- **NO_EXTRACT gate hardened** (in the restored layout): the escape now explicitly requires a verdict on the WHOLE transcript — never on its opening — with an in-prompt counter-example of a session that opens with bookkeeping and contains real decisions later. Cross-model A/B (a local 27B and a small remote model): the incident class is eliminated (candidate zeroes nothing the baseline extracts); honest trade-off: a slight increase in ephemera-shaped bullets (+1 on one segment; the borderline noise probe leaks on both variants).
- **Silent loss made visible**: a zero-memory distillation of a >20K-char segment (bare NO_EXTRACT, empty, or zero-bullet prose — aggregated across chunks) logs a content-free warning naming the segment and its size. Empty stays a legitimate verdict; it just can't be invisible anymore.
- **Exported parser surface**: `parseDistilledEntries`, `typeFromTag`, `isNoExtractResponse` are now importable from the package — the A/B harness counts with the production parser, and a CI contract test fails if src and dist parsers diverge.

### Added — the A/B release-gate harness
Manual, LLM-optional. Two prompt builds, five canonical synthetic segments (the incident shapes), same model, greedy; FAIL if the candidate zeroes a segment the baseline extracts or manufactures all-ephemera output from the pure-noise probe; WARN on borderline drift. Every future distill-prompt change passes this gate before release — this release is the first to prove the process end-to-end.

## [0.19.4] - 2026-08-23

The hardening release: a four-agent review sweep (correctness, security, performance, field-bug hunt) over the whole 0.19.x line, every finding fixed and re-reviewed.

### Fixed — reliability & data safety
- **Backup retention** (`backupRetention`, default 7): the backup dir prunes to the N newest artifacts after each successful write — previously unbounded growth (~one full-corpus tarball per night, per install). Consolidate-only runs back up once per day via an artifact-age gate — daily coverage preserved, growth bounded.
- **Uninstall is now complete**: removes ALL installed CC hooks (the per-prompt recall hook pair previously survived — a silent process spawn on every prompt, forever).
- **429 taxonomy**: the token-budget stop is distinguished from transport rate-limiting — rate-limit 429s back off in-run (Retry-After honored) and latch the run instead of misdiagnosing "memory limit reached" and failing nightlies.
- **Watermark clamp**: a future-dated last-run (clock error) no longer permanently skips quiet sessions; the warning names the recovery tool.

### Fixed — OpenClaw plugin
- **Dead-man banner lifecycle**: injected ONCE per outage (not per turn — session-stored appends no longer accumulate duplicates) and explicitly RETRACTED when identity returns (a public agent no longer stays suspended for the rest of the session after one network blip).
- **Self-hardening installs**: the identity-outage guard line is auto-scaffolded into the agent bootstrap (idempotent, byte-exact backup, kill-switch `scaffoldDeadMan`); a one-time warning fires when the gateway's plugin trust list is unpinned. Conservative path handling (no speculative writes); non-UTF-8 bootstrap files are never touched.

### Fixed — recall quality
- **The word-search channel was silently broken** on most real prompts (FTS5 parser crash on punctuation — `?`, `-`, `(`, URLs — with the error swallowed): tokens are now quoted literals. Honest scope: with implicit AND semantics, prose recall is unchanged (zero added noise, verified by sample); short keyword queries (the search tool, legacy fallback) now actually get BM25 results. 24-token cap bounds pathological queries; the dual-search path shares one FTS execution.
- **First prompt after every server restart no longer loses recall** (embedder model warms at boot instead of loading inside the first request).
- **Novelty-floor backfill**: a topic-switch turn with an empty flavored menu now fills from the clean-search candidates instead of showing a truncated index.
- **Distiller prompt**: the decision-contract/ephemera contradiction resolved explicitly. (The static-instructions-first reorder was REVERTED before release — a deterministic A/B on real segments showed silent NO_EXTRACT over-firing on summary-led sessions; see prompts.ts.)

## [0.19.3] - 2026-08-22

### Fixed — recall novelty floor (#324)
- **Mid-conversation topic switches were invisible to the pushed recall index.** The session-intent blend (60% session flavor / 40% new message) diluted rare salient terms below the relevance floor — a memory that is the top result in a fresh session returns nothing mid-session (two live failures: a boat referenced 50 times in the corpus; a battery-bridging topic with rich matches). The index now also runs a pure (unblended) search per prompt and guarantees its top passing hit(s) slots (`noveltyFloorSlots`, default 2, 0 = off), rendered first. Continuing-intent sessions are byte-identical to before (test-pinned). Cost: one extra search per prompt (~3 ms at a 10K corpus).
- Engineering: fold-once centroid handling enforced structurally (`recallQueryVector` — the pure branch has no path to centroid state); the pure search uses the same candidate window as the blended search; exposure accounting unchanged; boot log prints the resolved knob; README gains the knob row and corrects three stale defaults.

## [0.19.2] - 2026-08-21

### Added — per-agent `agent_identity` section (#313)
- **Explicit section precedence** as a tested server-side contract: `agent_identity → user → rules → rest (alphabetical)` — previously ordering rode on directory-read order. One server fix; CC, OC, and Hermes clients all inherit it.
- **Scope display names** from a single shared map ("Agent identity" / "User" / "Global rules"), pinned against drift on every surface (renderer, UI editor, Hermes mirror).
- **OC dead-man banner**: a failed `/identity` fetch at session start injects `IDENTITY UNAVAILABLE — public actions suspended` instead of nothing. A 404 is a version-skew note (a pre-identity server must not self-suspend the agent); gated responses stay silent.
- `/identity/ui?agent=<id>` deep link (the URL param was previously ignored); prototype-chain hardening in the editor and label lookups; purely-numeric section names rejected on API writes (integer-index keys break served ordering; existing files stay readable).

### Changed — distiller ephemerа gate (#319)
- The distillation prompt now carries a closed **NEVER-RECORD** category: content whose entire value is a state that expires — issue/PR/epic/merge status, version/deploy/test-count statistics, session bookkeeping, transient readings — is **omitted, not down-scored-and-written**. Pure-ephemera segments yield zero memories (absorbed, never re-sent). Grounded in a human-graded corpus calibration: every lowest-graded memory in the sample was a status snapshot, while the distiller's own high-importance scores aligned with human value.

### Fixed — OpenClaw plugin parity with Hermes (#316)
- **Warn-once on recall HTTP errors** (per distinct status, token hint on 401/403) — previously a bad token killed per-turn recall silently.
- **Pre-0.14 server fallback**: a 404 on `/recall-index` now latches (logged) and falls back to `/search` rendered in the reference content-bearing shape, with its own 5 s ceiling and failure diagnostics — previously OC degraded to nothing against old servers.
- **Session-start dedup reset is awaited and ordered** before the first recall fetch; compaction resets can no longer race it.
- **Once-per-session identity + lessons injection** (previously re-appended every turn): runtime-verified that OC persists the appended system context on the session — memoization is also what prevents duplication. Memos decoupled so a lessons failure retries independently.
- **Hot-path timeouts to reference** (1.5 s recall + lazy-load); **config parity**: `defaultProject`, `recallLimit` (integer-strict), `HICORTEX_URL`/`HICORTEX_AUTH_TOKEN` env fallbacks; startup probe uses the resolved token; stale retired-Pro `licenseKey` ("free tier 250 cap") removed from the plugin manifest.

## [0.19.1] - 2026-08-21

### Fixed
- **OC plugin config resolution (#312).** OpenClaw hands the plugin the entire `openclaw.json` as its config; the plugin now resolves its settings through the documented `plugins.entries.hicortex.config` nesting first, falling back to the top-level `hicortex` object and bare keys — all three placements keep working. Pure resolver with per-level guards, boundary validation, and shadow-detection warnings; table-driven tests. Caught live during dogfooding.
- **OC plugin manifest version was stale** (`0.10.0` through many releases) — now tracks the package version.

## [0.19.0] - 2026-08-19

### Added — backups and console account identity
- **Backups (#281).** `hicortex backup` CLI + nightly stage: `db.backup()` snapshot, identity tree, state/cursors packaged as a tar.gz artifact; `backupCommand` offsite hook; non-destructive restore drill verified live.
- **Dashboard account identity (#286, #293).** `displayName`/`planLabel` config keys; name + plan pill in the nav on every console page; "Upgrade" entry appears for plan-less accounts. Cold long-tail relabeled "never recalled".

### Changed
- **True monthly token totals (#287/#288).** The distill meter now always records (cap only gates enforcement), and `/distill` responses carry per-segment usage so nightly snapshots attribute distill + consolidation into one honest per-run total. Dashboard shows a used-vs-cap gauge for capped installs.
- **Distiller decision contract (#290/#291).** `[D]` memories now require explicit owner confirmation in the transcript; AI proposals are recorded as experience ("AI proposed X → user declined"), with a SELF-CHECK re-tag rule. The classify-types prompt mirrors the contract; the actual failing transcript is a permanent env-gated eval.
- **Identity-framed memory instructions (#286).** The reserved `memory` section injected inside `## Identity` opens with the persistent-identity framing while staying explicitly a memory system.

### Fixed
- **`?token=` dashboard access (#285)** — browser pages can't set headers on page load; query fallback with URL stripping.

### Notes
- Backups land on the same host; wire `backupCommand` for offsite before relying on them in anger.

## [0.18.3] - 2026-08-13

### Fixed
- **Supervisor PATH now resolves `node` (#276 — silent capture death).** The launchd/systemd supervisors were baked with a PATH that never included the `node` binary's directory. For global installs via bun/pnpm/yarn (whose bin directory has no `node` sibling — especially on Apple Silicon, where node lives in `/opt/homebrew/bin`), the scheduled nightly/capture agent died at the `#!/usr/bin/env node` shebang (exit 127) and capture stopped **silently** — invisible in `status` because the shell PATH masked it. The supervisor PATH now includes the resolved node directory (via `which node`, the stable symlink — not the versioned Cellar realpath, which would stale on a `brew upgrade`), plus an install-time smoke test that warns loudly if node is unresolvable. macOS + Linux. **Recovery: re-run `npx @gamaze/hicortex init`** to regenerate the supervisor files.

## [0.18.2] - 2026-08-12

### Changed
- **Unified terminology: DB column values renamed.** `memory_type` column values changed from raw enum (`fact`/`episode`/`decision`/`lesson`) to human terms (`knowledge`/`experience`/`decisions`/`learnings`). Migration v13 converts automatically on upgrade. Old values still accepted on `/ingest`/`/update` requests (backward compat).
- **REST API returns human labels.** All JSON responses (`/search`, `/recent`, `/memory`) now return `"knowledge"` instead of `"fact"`. Request validation accepts both vocabularies.
- **`[F]` distiller tag → `[K]`.** The knowledge type tag letter changed from `[F]` (Fact) to `[K]` (Knowledge). Legacy `[F]` still accepted. Prompt section heading: "### Knowledge Learned".
- **`hicortex_identity` MCP tool** — agents can fetch identity sections on-demand, including the synthetic `memory` section + per-agent scoping via the `agent` parameter.
- **`hicortex_learnings` MCP tool + `/learnings` REST endpoint** (canonical). `hicortex_lessons` / `/lessons` kept as aliases.
- **Hermes plugin injects `## Identity`** (was `## Context`) + `Learnings:` heading (was `Lessons:`).
- **`hicortex status` shows human type labels.**

## [0.18.1] - 2026-08-12

### Added
- **`hicortex_identity` MCP tool.** Agents can now fetch their standing identity on-demand during a session (not just at SessionStart). Supports per-agent scoping via the `agent` parameter. Includes the product-owned `memory` section (same as REST `/identity`).

### Changed
- **`hicortex_learnings` MCP tool (canonical) + REST `/learnings` endpoint.** `hicortex_lessons` / `/lessons` kept as backcompat aliases. Unified terminology — all surfaces now say "Learnings."

## [0.18.0] - 2026-08-12

### Changed
- **Context Layer → Agent Identity (#264).** The hand-edited "who you are + how to work" layer is now the **identity layer**. CLI: `hicortex identity show|edit` (`context` kept as alias). API: `/identity` (`/context` backcompat alias). Files: `~/.hicortex/identity/` (auto-migrated from `context/`). Config: `identityClients`/`identityAgents` (old keys still accepted). Injected block: `## Identity`.
- **Human-term type labels.** Memory types shown as Knowledge / Experience / Decisions / Learnings across docs and UI. Internal `memory_type` enum unchanged.
- **`learnings-identity` canonical command** (`lessons-context` kept as alias for existing hooks).

### Fixed
- **Server-side redaction on /distill (#252).** Secrets scrubbed before storage/LLM, not just client-side.
- **/health minimised (#253).** Public endpoint returns `{status:"ok"}` only; diagnostics at authed `/health/detail`. Error responses sanitised (no internal endpoint leakage).
- **Constant-time token comparison + rotation grace (#254).** `authTokenPrevious` enables zero-downtime token rotation.
- **Consolidation-budget exhaustion monitoring (#255).** Dashboard shows calls-used/max + token-usage bars; exhaustion surfaced as a structured event.
- **Timer jitter (#256).** Generated timers include randomised delay to avoid thundering-herd across a fleet.
- **Nightly self-capture sends authToken.** No longer relies solely on the localhost bypass.

## [0.17.6] - 2026-08-10

### Fixed
- **`classify-types --all` no longer destroys lessons (#257).** The `--all` scope had no `memory_type != 'lesson'` guard, so a `--all --reset` run reclassified every lesson to fact/episode/decision (the prompt only emits episode/fact/decision, so the model never replied "lesson" and the "keeps its type" backstop never fired). The `--all` scope now excludes lessons (NULL-type rows are still classified — that is the backfill's job). Corrected the misleading docstring; added a regression test and a NULL-type coverage test.

## [0.17.4] - 2026-08-10

### Changed
- **Distiller classifies memory types at extraction time (#216).** Each distilled memory is now tagged `episode` / `fact` / `decision` by the LLM during distillation (single-letter prefix `[E]`/`[F]`/`[D]`, stripped from stored content). Previously everything defaulted to `episode` (98% of the corpus). The existing importance-scoring + decay formula naturally differentiates: facts (durable truths) score higher and decay slower; episodes (one-off events) score lower and fade. No new config keys, no changes to the retrieval/decay code. Lessons remain the reflection stage's product — the distiller never emits them.
- **`hicortex classify-types` backfill command.** Resumable cursor, batched (default 200), reclassifies existing episode memories. `--all` reclassifies everything; `--reset` restarts.

### Fixed
- **Hermes dashboard shows live config values (#243).** The plugin's `get_config()` returns the effective config (file ← env ← defaults) so the settings form populates with current values, not schema defaults (localhost). `save_config()` no longer clobbers a real remote URL with localhost on a no-op Save (merge guard). Token redacted in `get_config()`.

## [0.17.3] - 2026-08-09

### Added
- **Unified console navigation (#249).** Root `GET /` redirects to `/dashboard`. Shared nav bar (Dashboard · Graph · Context · Self-improvement [disabled]) on all three served pages. Consistent dark palette, system fonts, token handoff for cross-page navigation.

## [0.17.2] - 2026-08-09

### Added
- **Memory soft cap (#245).** `memorySoftCap` config key (default 10000, 0=disabled). When the corpus exceeds the cap, the lowest-effectiveStrength memories are evicted — the least-useful make room for new ones. Shown on the dashboard as a capacity gauge. Runs before the precheck skip (active even on quiet nights).
- **LLM token usage tracking (#246).** `complete()` parses real token counts from every backend (MLX, OpenAI-compatible, Ollama, Anthropic — all verified). BudgetTracker accumulates per-stage + per-run. state.json tracks per-period usage with monthly reset. `llmTokensPerMonth` (default 0=unlimited) throttles consolidation when over cap. Dashboard shows token usage + per-stage breakdown.

### Added
- **`--consolidate-only` flag (#110).** The mirror of `--capture-only`: skip capture, run consolidation only.

## [0.17.1] - 2026-08-07

Two rollout-edge fixes surfaced by the 0.17.0 fleet migration.

### Fixed
- **`init` no longer throws `ENOENT ~/.claude/settings.json` on a host with no CC client** (a server, or a Hermes-only box). `allowHicortexTools` had tried to mkdir+write a stub CC settings file when it was absent; the `writeFileSync` was the throw. Now it skips gracefully (only edits an existing CC settings file) — the MCP works either way; CC just prompts before tool use without the entry.

### Added
- **`updateChannel` config key for npx-thin installs.** `getPackageSpec`'s auto-detect pinned `@next` whenever the running version differed from `latest` — but during a pre-promotion soak the running version is ahead of both `latest` and `next`, so npx-thin hosts got pinned to `@next` (an older version). The new key overrides the spec — a dist-tag (`"rc"`, `"next"`) or an exact version (`"0.17.1"`) — so an internal fleet can ride `rc` through a soak. Default behaviour preserved (bare on `latest`, else `@next`). Validated `[\w.\-]+`. Only affects npx-thin installs; global-binary hosts use the absolute binary.

## [0.17.0] - 2026-08-07

First public release since 0.15.3. The 0.16.x versions below (one-model refactor, sharper lessons, startup warning) were internal iterations never published to `latest`/`next`; 0.17.0 bundles them with the capture/scheduling rework and ships as one release.

### Added
- **Capture watchdog (#239).** A uniform capture mechanism installed on every install (client + server/co-located): a short-interval (~20 min) timer fires `nightly --capture-only --watchdog`, throttled by a success-cooldown (`captureCooldownHours`, default 6 h) and gated by a 5 s reachability preflight. A transient fire-instant network miss now retries in minutes instead of waiting for the next daily slot — a once-daily client fire that caught a slow/flaky link previously lost ~24 h of capture per miss.
- **Memory analytics dashboard (#224).** A new view-only `/dashboard` page (alongside `/viz`) with growth/composition/recall-adoption/nightly-digest sections, a nightly `dashboard_snapshots` series (migration v12), and `uses-per-showing` as the headline metric. Strictly read-only — not an approval queue.
- **Config keys:** `captureCooldownHours` (default 6), `consolidationHours` (default [10, 22], server/co-located only), `consolidateMaxLlmCalls` (default 5000, was hard-coded 200). Every nightly log line is now ISO-timestamped (the file log had no timestamps, which made capture gaps un-diagnosable).

### Changed
- **Scheduling unification.** One capture mechanism (the watchdog) everywhere + a fixed-slot consolidation timer (`consolidationHours`) on server/co-located only. Re-init rewrites timers to the resolved standard; the legacy `nightlyHour` is honoured as a single-slot consolidation fallback when `consolidationHours` is absent. `captureHours` removed → `captureCooldownHours`. Multi-slot via native systemd `OnCalendar`×N / launchd `StartCalendarInterval` arrays; the watchdog uses `OnUnitActiveSec` / `StartInterval`.
- **Hermes open-thread discovery (#240).** The Hermes reader gated discovery on `ended_at IS NOT NULL`, but a Discord conversation is one long-lived open thread (`ended_at = NULL`) that accrues the interactive content — so it was never distilled. Open sessions with messages are now discovered and delta-sliced by the per-session cursor. cron exclusion unchanged.
- **Consolidation budget config-driven (#241).** The hard-coded 200-call ceiling (sized for a paid-cloud model that no longer applies, and shared across content-domain/link/supersession so a classification backlog starved link/supersession) is now `consolidateMaxLlmCalls`, default 5000 — a runaway backstop, not a throttle (on a free local model the binding constraint is wall-clock, not call count). Coupled to a new `TimeoutStartSec=6h` consolidation backstop (raised in lockstep).
- **Preflight per-attempt timeout 15 s → 20 s** (`preflightTimeoutMs`), to absorb a slow link re-establishing after the client wakes.

### Notes
- Consolidation `consolidation` status (`completed`/`skipped`/`failed`/`no_llm`) is now in the nightly telemetry, so a real run is distinguishable from the built-in nothing-to-do skip.
- **Upgraders from ≤0.16.7:** the 0.16.10 startup warning names any ignored per-stage model keys / `distillFallback`. Consolidate into `llmModel`/`llmBaseUrl`/`llmProvider` and remove the old keys to clear it.

## [0.16.10] - UNRELEASED

### Added
- **Startup warning for ignored config keys.** 0.16.8 made one model serve all phases and stopped reading the per-stage keys (`distillModel`/`distillBaseUrl`/`distillApiKey`/`distillProvider`, `reflectModel`/`reflectBaseUrl`/`reflectApiKey`/`reflectProvider`, `classifyModel`/`classifyBaseUrl`/`classifyApiKey`/`classifyProvider`, and the nested `models` block); #232 removed `distillFallback` entirely. For a user upgrading from ≤0.16.7 who had a larger model on a separate distill/reflect tier, the model keys are now silently ignored — distillation/reflection/classification would silently drop to `llmModel`; and a `"distillFallback": "local"` setting silently stops falling back (strict mode is default). The daemon boot and the nightly now warn loudly at config-read time, naming the ignored keys and the corrective action, so neither change is silent. The warning clears once the keys are removed (and, for the model keys, the model is consolidated into `llmModel`/`llmBaseUrl`/`llmProvider`).

## [0.16.9] - UNRELEASED

### Changed
- **`lessonsLimit` is configurable (default 10, was hardcoded 20).** Lessons injected into an agent's session-start context are now capped at 10 by default — a focused, domain-relevant digest (~500-600 tokens) instead of a ~1000-token dump. Tunable via `config.lessonsLimit` (positive integer; bad values fail soft to 10). Lessons are ranked per session by project/domain affinity + recency + strength + access, so each session sees its own most-relevant slice.
- **Reflection prompt tightened — generalizable principles only.** The nightly reflection prompt now carries an explicit generality bar: a lesson must be a transferable operating principle, NOT an incident report, changelog entry, one-event fact, or tool/name-specific recipe. Specifics get abstracted out of the lesson text (into `source_pattern` only). Stops the noise at the source — a corpus audit had found ~15% of generated "lessons" were incident notes mislabeled as lessons.
- **Telemetry: per-run `lessonsGenerated` field.** The nightly telemetry ping now **collects** how many lessons the reflection stage created *this run* (server mode only), distinct from the existing `lessons` corpus total — which drifts too slowly via decay/prune to reveal a sudden drop. The field is omitted (not 0) when reflection was skipped (e.g. endpoint offline, #232 fail-soft) so a down endpoint is distinguishable from an over-tight prompt in the raw telemetry rows. Surfacing it in the admin aggregate is a separate follow-up (a website change, which deploys on its own).

### Notes
- One-time corpus cull (manual, server-side, not code): ~16 mislabeled lessons reclassified to `episode`/`decision` or merged, cleaning the existing lessons channel to match the new prompt's bar. No data lost — reclassified rows stay in the store as base memories, just out of the lessons injection channel.

## [0.16.8] - UNRELEASED

### Changed
- **One model for all phases.** The LLM config collapsed from a 4-tier split (distill/reflect/classify/base) to a single `llmModel` used by distill, score, classify, and reflect. Removes per-tier config fields (`distillModel`, `reflectModel`, `classifyModel`, and their `baseUrl`/`apiKey`/`provider` variants), the nested `models` block, the `completeWithOverride` routing path, `applyModelsBlock`, `resolveDistillFallback`, `resolveClassifyProbeTarget`, and `probeOllamaModel`. `completeDistill`/`completeReflect`/`completeClassify` are now thin wrappers over `this.complete(this.config.model, ...)`. One `numCtx` default (8192) drives both scoring context and `detectChunkSize`'s chunk sizing, eliminating the silent-truncation class of bug. `maxTokens` has one default (8192) across all phases; scoring no longer has a separate 2048 default.
- **Health-checks removed.** The preflight blocks that probed the reflect and classify endpoints are deleted. A model that doesn't answer after `complete()`'s internal retries (30s/60s/120s) simply fails the phase soft and retries on the next nightly run (2–4×/day frequency is a timer config, not a code change).
- **`distillFallback` removed.** With one model there's nothing to fall back to; the `distillFallback` config key, the `resolveDistillFallback` function, the `distillFallbackMode` variable, and the mcp-server abort branch are all deleted. Remote-endpoint failures now 503 (strict mode) and retry next run — quality-first, no silent downgrade.

### Removed
- **Per-tier test files.** one file per tier — classify (254 lines), the `models` block normalization (388 lines), and the LLM client's rate limit (tested `completeWithOverride`'s per-client rate-limiting; `completeWithOverride` is gone, so the regression scenario is structurally impossible). A minimal test was added to verify the module-level rate-limiter map exists and is shared across LlmClient instances.

### Fixed
- **`detectChunkSize` silent-truncation fix.** `detectChunkSize` now derives chunk size from the resolved `numCtx` parameter (default 8192) instead of the model's advertised `context_length` — the request and chunker agree by construction, preventing the #228 class of bug where ollama silently truncated distillation on all-ollama installs. The function signature changed to accept `numCtx`; callers pass the resolved config value.

## [0.16.7] - 2026-08-05

### Fixed
- **Ollama flush scoped to the fast tier (scoring) only.** The flush was in the shared `completeOllama` (all ollama tiers), injecting a multi-minute pause mid-distillation on all-ollama installs + potentially unloading the wrong model. Moved to `completeFast` (provider-gated) — heavy tiers don't flush. Same threading fix as #228's numCtx scoping. (PR #229 review.)
- **`ollamaFlushEvery: 0` no longer warns.** The documented default + off-switch was rejected by `readPositiveConfig` (v > 0). Added `readNonNegativeConfig` (allows 0).
- **Flush wait skipped on unload failure.** If the `keep_alive:0` request fails (ollama down), the multi-minute wait is skipped — no dead time for a release that can't have happened.
- **Flush logged.** The deliberate multi-minute stall is now visible in the nightly log (`[hicortex] ollama flush: …`), distinguishable from the original silent hang.

## [0.16.6] - 2026-08-05

### Added
- **`ollamaFlushEvery` + `ollamaFlushWaitMs` — periodic ollama memory flush.** ollama's runner RSS grows ~171 MB per scoring call and isn't freed between requests (a known ollama behavior), which swap-thrashes RAM-constrained boxes during long consolidations. When `ollamaFlushEvery` > 0 (default 0 = off, opt-in), every Nth ollama call triggers a `keep_alive:0` unload + an `ollamaFlushWaitMs` pause (default 180000 ms = 3 min — the runner takes >90 s to exit after `keep_alive:0`, doubled for margin) for the runner to release its accumulated memory, then the next call reloads fresh. Bounds the within-run growth to N calls' worth (N=15 → ~2.5 GB/cycle). Set e.g. `ollamaFlushEvery: 15` on constrained boxes; leave 0 on boxes with ample RAM.

## [0.16.5] - 2026-08-05

### Fixed
- **`numCtx` config key for the ollama fast tier (default 2048; was hardcoded 32768 for all tiers).** Scoring/importance prompts are ~850 tokens, so 2048 fits with headroom. At `num_ctx: 32768` (hardcoded since 0.5.0), the KV-cache + prompt-cache accumulated past available RAM on memory-constrained boxes during long consolidations, swap-thrashing the nightly to a halt. Scoped to the fast tier via threading (the heavy distill/reflect/classify tiers keep 32768 — `detectChunkSize` packs ~60% of context per chunk, so lowering it for them would silently truncate distillation on all-ollama installs). `numCtx` makes the fast-tier window tunable; 2048 minimizes the accumulating footprint.

## [0.16.4] - 2026-08-04

### Added
- **LLM tuning keys.** Two optional config keys make the output budget and the model's thinking mode operator-controlled: `maxTokens` (default 8192 for the heavy phases — distillation/reflection/classification — and 2048 for scoring; the distill tier was previously hardcoded 2048. A ceiling, not a target, so a higher cap costs no latency when the model finishes early; an explicit value overrides every phase) and `enableThinking` (default false; the heavy phases only — scoring is excluded since on the local fast tier it's `think:false` regardless). The thinking toggle matters for reasoning-style models served via an OpenAI-compatible endpoint: with thinking on, such a model can spend the entire output budget on an internal reasoning stream and emit nothing, so the call returns empty. When `enableThinking` is set (true or false), the OpenAI-compatible request sends `chat_template_kwargs:{enable_thinking}`; it is threaded structurally from each heavy phase, so scoring never sends it. No effect on the Anthropic path. Wrong-typed values (e.g. `"enableThinking": "false"` as a string, which would otherwise coerce to truthy thinking-on) are rejected at the config boundary with a warn. Copied through at both LLM-config construction sites — the daemon (runs distill) and the nightly consolidation path (runs reflect + classify) — so explicit values are effective in every process.

## [0.16.3] - 2026-08-04

### Fixed
- **Pre-flight health-check retry.** The client nightly's `GET /health` pre-flight (5 s, single try) aborted the whole run whenever the server wasn't reachable within 5 s — e.g. a client that has just woken and whose network link hasn't re-established yet. Now retries 3× at 60 s apart (15 s per-attempt timeout), so a momentary unreachable-at-start no longer silently skips capture. On exhaustion the run still aborts and retries next run, but it now exits non-zero and sends an `ok: false` telemetry ping — so a persistent failure is visible in unit status and in the activity aggregate instead of looking like a clean run.

## [0.16.2] - 2026-08-03

Privacy simplification (#197). Application-level privacy filtering was rejected as structurally fragile — every query path had to remember to enforce it, and each review found new leak paths (`/search`, `/recent`, `/graph`, `/lessons`, `/index`, MCP mutations). **Isolation is now operational**: sensitive agents point at their own Hicortex server (a separate database, zero filtering code) via `init --server <url>`; shared agents stay on the team server. This release ships the cleanup + provenance that came out of that decision.

### Removed
- **Distiller privacy classification.** The distiller emitted a `PUBLIC / WORK / PERSONAL / SENSITIVE` tag per memory. Dead — the parser skips `##` headers, so the tag was never read, and the distiller cannot know private-vs-work anyway. Prompt line + rules block removed.
- **`compartment` domain-primary override.** A domain flagged `compartment: true` was forced to be the memory's primary domain whenever tagged, regardless of association weights. Removed across 7 files (`types`, `schema-prototypes`, `storage`, `classify-domains`, `consolidate`, `nofit`, `domain-classify`). Primary is now pure argmax-weight (ties → LLM tag order). A `domains` config that still sets `compartment: true` on a domain (e.g. Work, for a work/life boundary) is now silently ignored — the flag is gone (optional config cleanup, not required).

### Added
- **Agent UUID (`source_agent_id`).** `init` generates a stable `agentId` (`crypto.randomUUID()`, idempotent — never rotated); the nightly sends it; stored on the memory. Attribution that survives agent/machine renames. **Not used for filtering** — pure provenance.
- **`source_domain` (provenance).** A client may declare its topic (`config.sourceDomain` — distinct from the plural `domains` vocabulary); the nightly stamps `source_domain` on capture. Separate from the content-classified `domain` column (which stays for intra-agent topic routing). Storage + `/memory` echo only — **not** used in recall filtering or scoring.

### Notes
- **Schema migration v11** (`add_source_attribution`): adds `source_agent_id TEXT` + `source_domain TEXT` to `memories` (both `hasColumn`-guarded/idempotent, NULL on legacy rows).
- **Privacy filter AND privacy writes removed (server-side).** The `privacy` filter on `/search`, `/memory`, `/recent`, and recall-index is gone, and so are the hardcoded `privacy: "WORK"` writes — the distiller no longer classifies, so **new memories are written `NULL`**. The column is fully vestigial: still accepted on `/ingest` and `/distill` bodies for backward compat, stored, never read. Fixes a silent-empty-recall footgun where a non-WORK filter (e.g. a Hermes profile's `privacy_filter: "PERSONAL"`) matched nothing. Isolation is via separate servers, not filtering.
  - **Mixed population after upgrade:** rows written before 0.16.2 keep `privacy = 'WORK'`; everything after is `NULL`, with a hard cutover at the upgrade. Nothing reads the column, so this is inert — but any future code that compares it must handle both. The `dedup` privacy-mismatch cluster gate was removed for exactly this reason (it treated a WORK row and its NULL duplicate as a conflict and skipped the merge).
  - `?privacy=` on `/search`, `/memory`, `/recent` is accepted and **ignored**, with a one-time-per-process deprecation WARN. The Hermes plugin's `privacy_filter` is deprecated in plugin **0.7.2** (one-time warn only when explicitly set in the config file, so the default never trips it).
- **Config-wipe guard.** All `config.json` writers in `init` (LLM config, auth token, agent id, domain scaffold, agent name, client config) now load through a shared strict loader: ENOENT seeds `{}`, but a file that **exists and does not parse** throws instead of being overwritten. This closes a path where re-running `init` on a hand-edited config with a syntax slip wiped `authToken` (a 401 on every client), `licenseKey`, `distillApiKey`, `domains`, and `weakPrimaryFloor`, then re-seeded the generic domain vocabulary on top.
  - **Behaviour change:** `init` now **fails and exits 1** on a malformed `config.json` instead of "succeeding" destructively. The error names the file and the parse error.
  - **Recovery:** `hicortex init --repair-config` moves a malformed config to `config.json.corrupt-<timestamp>` and rebuilds. Nothing is deleted, and it reports the top-level key names found in the old file (names only — never secret values) so you know what to restore. Opt-in by design: rebuilding mints a fresh `authToken`, which 401s every thin client until they are updated.
  - Nightly and server boot route through the same loader but **fail soft with a visible WARN** rather than refusing to start — a broken config degrades the run, it does not take the server down.
- **No filtering code ships.** `source_agent_id`/`source_domain` never appear in a WHERE/ORDER BY/scoring clause. The vestigial `privacy` column remains (nothing reads it; dropping it is a separate, low-priority cleanup).

## [0.16.1] - 2026-08-03

Recall-quality tuning driven by the full-corpus relevance eval #3: the topic-first rewrite fixed rendering but not selection, so this closes the format loop and applies the config levers the eval supported.

### Changed
- **Topic-first distillation (format fix).** The distiller parser no longer prepends `[Section]` to each memory — the prompt already enforced topic-first bullets; the prepend was the category-first root cause the 2026-08-02 corpus rewrite had to fix. Nightly capture now arrives topic-first. Completes the earlier prompt-only fix. A nightly log line counts actor/bracket-led entries as a format-regression smoke alarm.
- **Lessons stored without the `## Lesson:` prefix.** Selection is by `memory_type='lesson'`; the prefix was redundant and defeated topic-first findability. Existing lessons still render (the prefix is stripped at display).
- **`recallTitleChars` 150→100.** Eval §5: 0.6pts apart, full CI overlap (N=40) — no measurable difference, ~13% fewer tokens per recall block.
- **`recallMinSimilarity` 0.55→0.62.** Fine 0.01 floor sweep: steady ~3:1 noise:signal removal, no knee; +2.2pts precision, 10/98 prompts silent. The floor is a noise dial, not a silence mechanism — a non-cosine relevance gate is the real fix, pursued separately.
- **`recallMaxItems` 6→5.** Per-slot decomposition: slot 6 gives no prompt its first relevant memory ("6 is wrong" is the robust finding). 4 is lower-noise but the 4-vs-5 distinction is overfitting-fragile; 5 hedges with coverage.

### Notes
- Net (eval #3, scope OFF): precision up, noise/prompt down, ~halved recall tokens. Cost: more prompts silent (the floor's doing) — the trade the owner accepted ("noise is worse than silence").

## [0.16.0] - 2026-08-01

The retrieval-precision release: recall respects scope, keyword matching is field-aware, and citations are honest. Plus fixes to the 0.15.x citation/provenance work that each missed a parallel surface.

### Added
- **Recall scoping — soft project + domain affinity (#203).** Project and domain are now graded affinity boosts in the ranking, not hard filters — a hardware session stops surfacing boat-electrics on "battery" without excluding anything. CC and OC derive `project` from the working dir; Hermes agents declare `mission_domains` per profile (a health agent gets its domain ranked up). Config: `projectAffinityWeight`, `domainAffinityWeight` (0.15). No-scope ⇒ byte-identical to 0.15.3.
- **Fielded BM25 + fusion retune (#205).** The FTS index is rebuilt multi-column (`content, project, domain`) so keyword matches in scope fields outrank body-only hits — the exact-token case affinity alone couldn't fix. Config: `bm25WeightBody/Project/Domain` (1.0/2.0/2.0), `rrfFtsWeight` (0.5), `rrfVectorWeight` (1.0); `rrfK` (60) and the composite/RRF blend (0.8) are config-ized but preserved. Eval: cross-scope contamination 0.40 → 0.00 with no recall loss.

### Changed
- **Citation confidence (#204).** Memories cite as `FETCHED` (read in full via `hicortex_get`) or `SNIPPET` (one-line index entry, unread) — so "cited" can no longer pass as "read", and the adoption metric is honest.
- **Provenance in the recall index (#202).** Every one-line entry carries the origin agent + project, so an agent can calibrate trust before fetching.
- **Removed legacy `/learn` + `/hicortex-activate` commands (#209).** `init` now removes stale copies (capture is automatic/nightly since 0.9; the auth token is the credential now).
- **Supersession covers plain facts, not just decisions (#212, = #206).** The nightly supersession stage now links stale `[Facts Learned]` / `[Project State Changes]` memories to their replacements (demoted in recall, never deleted) — previously only decision/correction shapes qualified. A reversed fact stops competing with its current value.

### Fixed
- **(#207, high)** The `FETCHED` marker reached the REST `/memory` path but not the MCP `hicortex_get` tool Claude Code actually uses — collapsed both to one shared handler (`formatMemoryGetText`), with a regression test on the MCP output.
- **(#209, high)** `openclaw.plugin.json` still listed the two deleted skill paths, breaking OC plugin load on install — removed.
- **(#200, medium)** The Hermes plugin's `hicortex_get` description still had the old cost-biased fetch wording — softened to match CC/OC.
- **(#211, critical) CORS exfil closed.** The server no longer reflects arbitrary browser origins with `Allow-Credentials`; only `config.corsAllowedOrigins` (empty by default). A visited web page could previously read/mutate the store tokenlessly via the localhost bypass — it can't now.
- **(#211, high) LLM rate-limit backoff persists across override tiers.** distill/reflect/classify built a throwaway client per call, so a 429 was re-hit immediately by the rest of the nightly batch — now backed off via a shared per-endpoint map.
- **(#211, high) Legacy-command removal is ownership-safe.** `init`/`uninstall` only delete the retired `/learn` + `/hicortex-activate` files when they're Hicortex's own (marker check) — a user's own `learn.md` is no longer destroyed.

### Notes
- **Schema migration v10** (`fts_fielded`): rebuilds `memories_fts` multi-column in one transaction (a crash rolls back to the old index). Runs once on first 0.16 startup. `rrfFtsWeight=0.5` halves the keyword contribution to fusion globally — worth a soak before promoting.

## [0.15.3] - 2026-07-31

### Added
- **Session-intent keying (#192).** Recall blends the prompt embedding with a per-session EMA centroid before the vector search, so recall follows the session's intent instead of being query-literal. EMA centroid in `SessionRecallRegistry` (α=0.4); `blendQueryVector()`; one config knob `sessionIntentWeight` (default 0.33, 0 = kill-switch). Validated by a recall@k sweep eval (focused + topic-shift): density +19%, no regressions, shift-recovery by turn-4.

### Changed
- **Softened fetch-instruction wording.** Recall header / memory instructions / `hicortex_get` tool description now say "fetch when an entry could change your action" instead of "only when relevant" — less cost-biased, per the 0.14 field-test adoption finding.

## [0.15.2] - 2026-07-30

### Changed
- **Ranking rebalanced toward relevance.** The composite score's weights are now config keys, with new defaults: similarity 0.40 -> **0.50**, effective strength 0.30 -> **0.20**, connections 0.20 -> 0.15, recency 0.10 -> 0.15. Measured on the production corpus: the margin favouring an on-topic memory over a hardened-but-irrelevant one widens ~6x, so semantic relevance decides rankings instead of merely nudging them.
- **Supersession no longer weakens memories.** A decision reversed by a later one keeps its content and strength; retrieval demotes it via an explicit score multiplier (`supersededDemotion`, default 0.50) resolved from its `superseded_by` link. The previous base_strength penalty fought the now-tunable strength weight and leaked into prune eligibility - a reversed decision should rank lower, not drift toward deletion.

### Added
- **Fresh-memory window.** A memory is born highly available and settles into normal ranking over `freshnessBoostDays` (default 7) via an additive bonus (`freshnessBoostWeight`, default 0.15) that decays linearly to zero at the window edge - so the last week's context stays sharp (a session is captured by that night's nightly and dated from when it happened, so yesterday's work ranks high today). The old slow recency term (~58-day half-life at weight 0.10) could never lift a day-old memory past a hardened old one. Set the weight to 0 to disable.

## [0.15.1] - 2026-07-30

### Added
- **Telemetry you can actually see.** `hicortex telemetry` prints the current state (and which switch set it), the anonymous install id, the endpoint, and the literal payload that would be sent. Read-only by design: telemetry is on by default, the `telemetry` key is not written into `config.json` by `init`, and opting out is a deliberate edit — add `"telemetry": false` to the config or set `HICORTEX_TELEMETRY=off`. Both routes stay fully documented; `init` now discloses telemetry at setup time instead of leaving it to the docs.
- **Adoption signal in the payload (v2):** server-mode pings add `shown`, `uses`, and `cold` — corpus-wide sums of exposure vs use plus the never-touched count, so "is memory actually helping" is measurable, not guessed. Aggregate counts only; no content, no per-memory data. Client-mode pings omit them (no local DB).
- **Every install stays on the same line:** no field marks an install as internal/dev (a rare label would be a fingerprint — i.e. no longer anonymous). Filtering the maintainer's own installs out of adoption stats is done analysis-side by anonymous id, never on the wire.
- **Admin activity endpoint** (`GET /api/admin/telemetry/activity`): active installs (day/week/month), weekly retention cohorts by first-seen week, and uses-per-showing — all derived from telemetry rows already collected, no extra client-side data.

## [0.15.0] - 2026-07-30

### Added
- **`hicortex dedup` (#100):** clusters near-duplicate memories (top-10 KNN cosine >= `dedupMergeThreshold`, default 0.92, union-find — same math as the #191 mechanical audit) and merges each cluster onto a canonical row: highest `access_count` wins (tie: oldest), losers' links are re-pointed onto the canonical (self-links and already-present links skipped), counters are summed/maxed, tags are unioned, and losers are deleted (cascading links/tags/vectors/FTS). Dry run by default — `--apply` executes, after taking a full DB backup (`~/.hicortex/backups/pre-dedup-<ISO>.db`) and holding the existing single-flight capture lock so a concurrent nightly can't race the merge. A cluster whose members disagree on project, privacy, or source_agent is skipped and listed for manual review — no `--force` in this release. New sidecar table `dedup_log` (migration v9) records each merged-away loser (including its `source_session`) as an audit trail; `/distill`'s dedup prechecks now also consult it, so a deleted loser's session marker still blocks a re-ingest (e.g. from `--recapture-window`).
- **Supersession detection (#191 Phase B):** a new nightly consolidation stage links a decision/correction that reverses, replaces, or invalidates an earlier one (`superseded_by`) and accelerates the older memory's decay (`base_strength × supersessionPenalty`, default 0.5, floored at 0.1) — without deleting it (a judgment call about content, not a duplicate merge). Scope is decision/correction-shaped memories (`memory_type='decision'` or `[Decisions Made]`/`[Corrections & Rejections]` content) scanned via a resumable cursor, gradually back-processing the whole corpus a few nights at a time (`supersessionMaxCalls`, default 30, LLM calls per run). Each candidate's KNN top-5 older same-shape neighbors (`supersessionMinSimilarity`, default 0.80) get ONE constrained classify-tier LLM call each; a parse/infra error skips just that pair (retried naturally, never mis-links).

### Changed
- `getStoredEmbedding` moved from `relink.ts` to `storage.ts` (re-exported for compatibility) so the new supersession stage can reuse it without a circular import.

## [0.14.4] - 2026-07-28

### Added
- **Product-owned memory instructions:** the "how to use your memory" norms now ship with the product instead of living in per-agent persona files or user-edited rules. The server injects a synthetic read-only `memory` section into every `GET /context` response (rendered by all harnesses through the existing shared section renderer — zero client changes, works with older plugins too): the recall index is a menu (`hicortex_get` fetches), recall before assuming, cite what you use, capture is automatic (no manual ingestion of routine content), and never inspect/modify memory infrastructure — report and stop. The section name `memory` is reserved (PUT /context rejects it); disable via config `memoryInstructions: false`. Harness personas can now carry zero memory-system content — instructions upgrade with the server, drift-free.

## [0.14.3] - 2026-07-28

### Added
- **Hermes + OC plugins adopt the unified pushed recall (#193):** both plugins now use the same server-side recall logic as Claude Code — one logic for all harnesses, tuned in one place (server config), no plugin-side constants.
  - **Hermes plugin 0.7.0:** `prefetch` now POSTs the user's message to `/recall-index` and injects the returned compact index block verbatim (null block → nothing), carrying the profile's configured `privacy_filter` and `default_project` so 0.6.x scoping survives the switch. The per-session dedup is reset synchronously at `initialize` (the Hermes `MemoryProvider` interface exposes no compaction signal; the server's turn-based re-show window covers mid-session context rebuilds). New `hicortex_get` tool (9 tools total) lazy-loads one memory behind the server-rendered citation — that fetch is what strengthens the memory (exposure ≠ use) — with the same privacy scoping. The sha1 prefetch cache is kept out of the new path (the server dedups; a client cache would double-suppress). Old-server guard: a 404 (pre-0.14 server) falls back to the 0.6.x `/search` full-content prefetch, fail-soft, re-probed every 10 minutes so a client-first rollout heals without a gateway restart. Per-turn calls use a dedicated 1.5 s timeout, and persistent non-404 errors (e.g. a bad auth token) log one WARNING per status instead of hiding at debug level.
  - **OC plugin:** the `before_agent_start` hook (which fires per inbound message in OpenClaw — it is the per-turn surface) now also POSTs `/recall-index` and appends the index block after context + lessons; new `after_compaction`/`before_reset` hooks reset the session's dedup (fire-and-forget) when the context window is rebuilt. New `hicortex_get` tool proxy to `GET /memory` with the same citation rendering. On 404 the per-turn POST is skipped (OC had no pre-0.14 per-turn recall to fall back to) and re-probed every 10 minutes; a gateway that doesn't pass `sessionId` to plugin hooks logs one warning instead of running silently dead.
  - **Server:** `POST /recall-index` accepts optional `project` and `privacy` (array or CSV) and pushes them into retrieval; `GET /memory` accepts an optional `privacy` filter (an out-of-scope memory reads as 404 — existence is never revealed) and resolves the 8-char prefix ids that citations teach, like `/update` and `/delete` (the MCP `hicortex_get` too).

## [0.14.2] - 2026-07-28

### Changed
- **Memory ids (and dates) in MCP search/recent output:** `hicortex_search` and `hicortex_recent` results now lead with the memory id and creation date, so every recall surface feeds the rest of the toolset — cite-on-use (id + date), `hicortex_get` lazy-load of truncated content, `hicortex_graph` entry points, and `hicortex_update`/`hicortex_delete` self-correction. Previously only the pushed recall index carried ids.

## [0.14.1] - 2026-07-27

### Added
- **Built-in memory provenance (cite-on-use), split by function:** transparency is now part of the mechanism, never the user's responsibility. The recall-index header carries the selection-time rules — "dates matter, newer supersedes older" and "cite any memory you rely on (id, date)", which covers agents using index snippets without fetching (the common case observed in field testing). The fetch surface carries the full use-time provenance: `hicortex_get` responses open with id, type, project, **origin agent** (shared brain — the memory may come from another agent's session), and date, plus the citation format; `GET /memory` gains a server-rendered `citation` field so plugins inherit the same norm with zero client work.

## [0.14.0] - 2026-07-27

### Added
- **Pushed recall index (#192):** new `POST /recall-index` returns a compact, per-prompt index of relevant memories (one line each — a menu, not the meal); agents lazy-load full content with the new `hicortex_get` MCP tool / `GET /memory?id=`. One recall logic for every harness: Claude Code consumes it via new `recall-hook` hooks that `init` installs (UserPromptSubmit → index injection; SessionStart → per-session dedup reset, incl. after compaction). Dedup is TURN-based server-side (`recallReshowTurns`, default 30) — suppressed ids rotate in next-ranked memories instead of silencing. Relevance gates: measured-cosine floor (`recallMinSimilarity` 0.55), BM25 matches always pass, graph-only hits excluded, short prompts skipped (`recallMinPromptChars` 20), `recallMaxItems` cap (6). Client fetch timeout 1000 ms, fail-soft.
- **Exposure ≠ use (migration v8):** appearing in the pushed index bumps the new `memories.shown_count` and refreshes `last_accessed` (mild, temporary strengthen — the decay clock resets) but never `access_count`; fetching via `hicortex_get`/`GET /memory` is real use (access_count + hardening + prune shield). Uses-per-showing becomes an honest adoption metric.
- **Config-driven recall breadth:** `searchLimit` (8), `recentLimit` (12), `recentWindowDays` (180, was 30), `coldExposureSlots` (2 top-k slots reservable for never-accessed candidates) — calibration is a config edit + restart, never a release.

### Changed
- **Decay is ~6× gentler:** half-life at importance 0.5 is now ~1 year (was ~115 days), configurable via `decayHalfLifeDays`. Long-term remembering is the product; time preference stays, but mild. Server and nightly share one decay clock.
- **Filtered search no longer starves:** project filter is pushed into the FTS SQL, and the vector leg over-fetches when filters are active (was a flat limit×3 that intersected a global top-15 with a ~1% project slice).
- MCP tool descriptions rewritten as behavioral guidance (search before assuming; recent at start of project work; get = deliberate use).

## [0.13.3] - 2026-07-27

### Changed
- **Privacy scrub of all shipped surfaces:** internal hostnames, agent names, and owner-specific examples removed from source comments, CLI messages, the OpenClaw plugin manifest, the mirrored Hermes plugin, and the shipped domains example — everything now uses generic placeholders. No functional changes.

## [0.13.2] - 2026-07-25

### Fixed
- **Multi-day sessions lose content after the first capture (#189):** a long-running session was captured whole on the first nightly, then session-level dedup skipped it on every later night — so everything added after night 1 was silently dropped (and anything past the 80K distill cap was lost even on night 1). Capture is now **incremental**: each reader (Claude Code, Pi, OpenClaw, Hermes) slices a discovered session down to its unseen delta using a **per-session cursor**, the delta is packed into ordered ≤60K segments (below the server's 80K cap — no more silent truncation), and each segment POSTs with a deterministic `segment_id`. The cursor advances only on server-confirmed success, so a failed segment is retried (dup-over-loss) and nothing is lost.
  - Cursors are stored per session in `~/.hicortex/capture-cursors.json` (atomic write, 90-day prune). JSONL readers cursor on parsed-entry count; Hermes cursors on `messages.id`, so a resumed-and-re-ended session yields only its new turns.
  - **Server** — `/distill` gains a segment-exact dedup (skip iff this exact `<sid>#<segment_id>` is already stored). The legacy whole-session dedup is unchanged, so a ≤0.13.1 client behaves exactly as before. Per-night `session_date` now dates each segment from its own delta, not night 1.
  - **Concurrency** — a single-flight lock (`~/.hicortex/capture.lock`) makes `nightly` and `nightly --capture-only` safe to overlap.
  - **Recovery** — `hicortex nightly --recapture-window <days>` re-discovers sessions that went quiet before the upgrade (widens the discovery window only — never narrows it). **This fix activates when the CAPTURING machine upgrades** (it is client-led). See the developer changelog / PR for the recovery framing and mixed-version matrix.
  - **Hardening (post-review):** watermark held on a 429/401 stop and on a cursor-write failure (fail-explicit); `/distill` inserts a segment's chunks in one all-or-nothing transaction; capture lock has a 24h TTL + reclaim re-race and is acquired before the cursor store is read; a full nightly waits out an overlapping `--capture-only` run and still runs consolidation if it can't; shrink-guard resets tag a generation into the segment id so post-reset ids can't collide; Hermes cursors on `messages.id` ordered by id.

## [0.13.1] - 2026-07-24

### Fixed
- **Distiller substance gate (#156):** content-free distillation artifacts (empty section fragments like `[Specific AI Content:]`, template-placeholder echoes, metadata-only lines) are dropped at distill time instead of entering the memory store and riding the decay path. Precision-first structural rules only — no word-count threshold, so genuine short memories (bracketed payloads, deadline facts, non-Latin scripts) are never discarded; a kept borderline artifact is pruned by no-fit decay, while the gate rejects only structurally-empty shapes. Every dropped fragment is logged server-side AND returned in the `/distill` response (`dropped: string[]`, additive), which the nightly writes to its file-persisted log — a durable audit trail for an irreversible discard.

### Added
- **Nested `models` config block (#154):** configure per-stage LLM overrides as one block — `"models": { "distill": {"model", "baseUrl", "apiKey", "provider"}, "reflect": {...}, "classify": {...}, "score": {...} }` — instead of 12+ flat keys. The happy path stays ONE model for everything; flat legacy keys (`distillModel`, `reflectBaseUrl`, …) keep working with precedence nested > flat > base. Fail-explicit validation: invalid shapes, non-string fields, and fields that cannot take effect (tier `apiKey`/`provider` without `baseUrl`; `score.apiKey` under an ollama base) warn instead of silently degrading. `init` now recognizes nested-only configs as configured. Resolver unification deferred to #188.

## [0.13.0] - 2026-07-18

### Added — per-agent context (#179)
- **Each agent can have its own standing context**, resolved server-side into one of three modes: `override` (the agent's sections win per section name, falling back to the global set for anything it doesn't define), `global` (the shared set — 0.12 behavior), or `off` (inject nothing). One server serves many distinct-persona agents without forcing one identity on all of them.
- **REST** — `GET`/`PUT /context?agent=<id>` selects a per-agent scope. The server does the merge and returns `{ sections, updated_at, clients, agent, mode }` (plus `origins` per section in override mode); the bare `GET /context` gains an additive `agents` map for the UI. The agent id is on the same strict allowlist as section names (it is joined into a path); an invalid id → `400` (never a silent fall-through to global). Per-agent sections live at `<home>/context/agents/<id>/*.md`; the global reader skips the reserved `agents/` subdir. Symlinked or non-directory `agents/<id>` paths are refused on read and write.
- **Resolution** — config `contextAgents` (`{ "<id>": "override" | "global" | "off" }`, boot-time — restart to apply) wins; otherwise a dropped-in `agents/<id>/` directory alone means `override` (immediate, per-request); otherwise `global`. `updated_at` reflects only the files that won the merge.
- **Per-agent scoping by harness** — Hermes and OC scope context per profile/agent automatically (each profile/agent is a distinct identity on one box). **CC is global by default**: all CC installs for one user share the global context (one user = one identity across machines), so the SessionStart hook sends **no** `?agent=`. `agentName` is an explicit opt-in only — `hicortex init --agent-name <name>` sets it (written only when the flag is passed; re-init overwrites only with an explicit flag), and only then does the hook send `?agent=<config.agentName>`. `hicortex init --agent-name ""` clears it back to global; an empty/whitespace value equals unset everywhere. `hicortex status` prints the agent name, or `(not set — global context)` when unset.
- **Web editor** — an agent scope selector (`Global` | `<agent>`, plus add-agent), inherited-from-global sections shown dimmed; editing an inherited section saves it to the agent scope (becomes an override).
- **CLI** — `hicortex context show|edit --agent <id>` targets a per-agent scope (omit → global).
- **Config** — `contextAgents` (per-agent modes) and `agentName` (this install's id).

### Added — Hermes + OC context consumption (#181)
- **Hermes plugin 0.6.0** — `system_prompt_block()` now fetches the standing context layer (`GET /context?agent=<profile>`) and injects a `## Context` block **above** the lessons block. The profile id is resolved from config `agent_name` → `HERMES_PROFILE` env → a `HERMES_HOME` ending in `profiles/<name>` → none (bare fetch → global). New optional `agent_name` config field (leave blank to auto-derive). Injection gates: `"hermes"` in the server-resolved `clients`, a non-empty resolved section set, and — when an agent id was sent — an `agent` echo in the response (old-server guard). Context and lessons fail soft independently. Merging this release syncs the plugin to its public mirror.
- **OC plugin** — `before_agent_start` now fetches `/context?agent=<agentId>` and `/lessons` concurrently, injecting the same `## Context` block before the lessons block, with the identical gates (`"oc"` in `clients`, non-empty sections, echo guard when an agent id was sent) and independent fail-soft.

### Backward compatibility
- Purely additive: no `?agent=` and no `contextAgents`/`agents/` dir → every agent gets the global set (0.12 behavior). No migration.
- The server echoes `agent`+`mode` in **every** mode (including `global`/`off`) so upcoming Hermes/OC plugins can guard on the echo when talking to an older server that ignores `?agent=`.

## [0.12.1] - 2026-07-18

### Fixed
- **Client installs no longer wire to the ephemeral npx cache (#176).** When `hicortex init --server <url>` was run via `npx -y @gamaze/hicortex init` (the standard thin-client path), the SessionStart hook and nightly `ExecStart` (+ its `PATH`) were pointed at `~/.npm/_npx/<hash>/…`, which npm garbage-collects — silently breaking recall injection and capture later. `resolveBinaryArgs` now rejects an `_npx` path and emits the durable `npx -y @gamaze/hicortex <cmd>` form.

### Internal
- Single `hicortexHome()` resolver in `src/paths.ts` — all commands now honor `HICORTEX_HOME` consistently (#174).
- Rename internal `retrieval.searchContext` → `searchRecent`, aligning with the 0.12 public `context`→`recent` rename (#175).

## [0.12.0] - 2026-07-15

### Breaking — recall renamed `context` → `recent`
- REST `GET /context` → `GET /recent` (same behavior, same response shape).
- MCP tool `hicortex_context` → `hicortex_recent` (CC + OC).
- Hermes plugin: `hicortex_recall_recent` alias removed — its function merges into `hicortex_recent`; tool surface 9 → 8. Plugin version bumped (breaking).
- **No compatibility alias.** Upgrade the server first, then all clients — a 0.12 plugin against a pre-0.12 server (or vice versa) loses queryless recall until both sides match. The `context` name is reassigned to the new hand-edited context layer; the new `GET /context` (landing in this release) returns an explanatory 400 to old recall-style callers.

### Added — context layer (L2)
- **Hand-edited standing context** — a new layer distinct from episodic memory (auto-distilled, decays) and lessons: Markdown files at `<hicortex-home>/context/*.md` (one file = one section; recommended starter sections are `user.md` and `rules.md`, which you create — nothing is auto-populated, a fresh install starts empty), injected verbatim into every CC session at start. It lives OUTSIDE the `memories` table and is **never read or written by `consolidate.ts`/`distiller.ts`** — never scored, decayed, or pruned.
- **REST** — `GET /context` returns `{ sections, updated_at, clients }`; `PUT /context` is a partial upsert of the named sections (`{ sections: { "<name>": "<md>" } }`) — omitted sections are left untouched, deletion is filesystem-only. Section names are allowlisted (`^[a-z0-9][a-z0-9_-]*$`, max 64; the server appends `.md`); reads skip symlinks (`lstat`), writes go temp-file-then-rename and keep a one-generation `<name>.md.bak` undo. Missing dir → fail-soft `{ sections: {} }`. Total size > 16 KB logs a warning (no rejection). Stale-recall tripwire: recall-style query params (`project`/`limit`/`privacy`) on `GET /context` return `400` pointing at `/recent`.
- **Web editor** — `GET /context/ui`, a self-contained page (one tab per section, Save → `PUT /context`), same shell-served-without-auth pattern as `/viz`.
- **CLI** — `hicortex context show [name]` (print sections) and `hicortex context edit <name>` (edit a section in `$EDITOR`, PUT only if changed), round-tripping to the configured server.
- **Config** — `contextClients` (default `["cc"]`; accepts `"all"` or any subset of `cc`/`hermes`/`oc`). The server normalizes the raw value, logs a warning for dropped unknown names, and echoes the resolved list in `GET /context` so each harness self-gates.
- **Delivery** — the CC SessionStart hook (`lessons-context.ts`) fetches `/context` concurrently with `/lessons` (each with its own timeout and independent fail-soft) and, when `"cc"` is in the resolved `clients`, prepends a `## Context` block before the lessons block. Hermes/OC delivery is a tracked fast-follow (zero server change — same endpoint).

### Naming
- One word per concept, no overlap: **`context`** is the standing context layer (hand-edited, non-decaying, injected every session — "who you are + how to work"), and **`recent`** is queryless recall of the latest memories by project (importance-ranked, distinct from `/search`). The pre-existing recall endpoint/tool that was called `context` returned *recent memories* — that is recall, not context — so it was renamed to `recent` to free the name for this layer.

### Fixed
- **/viz requested at most 2000 nodes no matter what the Node-limit control said (#162).** A leftover client-side `Math.min(lim, 2000)` from the v1 limits silently capped every export request; the input field and the server both already supported 10000. The client cap is removed entirely — the server's `EXPORT_MAX_LIMIT` clamp is the single authority, so the two can never drift apart again.
- **`GET /graph` neighbors/hubs `limit` param is validated** (floored, minimum 1). Negative values previously meant "unlimited" in the SQL `LIMIT`; fractional values threw a binding error surfacing as a 500.

## [0.11.0] - 2026-07-08

### Changed
- **No-fit = EMPTY tag set — the "Unsorted" fallback category is gone (owner amendment 07.07 to the graded-schema spec).** The classifier prompt now instructs `{"tags": []}` when no configured domain genuinely fits, and `parseTagReply` returns the distinct result `{tags: []}` for an explicit empty array (null stays reserved for infra errors → memory skipped untouched and retried later; the #150 discipline is unchanged). `resolveFallbackDomain`/`DEFAULT_UNSORTED` are removed: no configured domain is ever auto-assigned on a no-fit, and a config WITHOUT any "Unsorted" domain is the norm (one that still has it is just a normal domain). What happens to a no-fit memory instead (owner-approved lifecycle: tagged → lives, weak association → lives humbly, no association → forgotten; implemented in the new `src/nofit.ts`, shared by the nightly stage and `hicortex classify-domains`):
  - **Weak-primary floor** — the memory earns a WEAK primary from pure embedding association: argmax cosine across ALL domain prototypes, when the best cosine ≥ the new optional `weakPrimaryFloor` config key (default 0.45 — tune it from the corpus weight distribution, e.g. the lower tail of the memory_tags.weight histogram of LLM-tagged rows). Tagged with that single domain (the primary derives naturally), logged distinctly (`weak-primary <domain> w=0.52`).
  - **No-association decay** — below the floor the memory is NOT tagged: its base_strength is HALVED (floored at 0.05) and its domain stays NULL, so every subsequent run re-attempts it as prototypes evolve and re-halves only while it is still a below-floor no-fit (exactly one halving per run). This is what makes the existing prune stage reachable at all: at base_strength 0.5 a memory can NEVER prune (effectiveStrength's asymptotic floor 0.5²×0.1 = 0.025 sits above the 0.01 prune threshold); four halvings reach the 0.05 strength floor, where prune fires once the memory is ~143 days unaccessed (and past the 90-day minimum age). Rescue paths: a single access permanently shields it from pruning (prune only considers access_count = 0 memories), and a later classification or weak primary stops the halving (strength is not restored — only access does that).
  - New counters: `weak_primary` / `no_association_decayed` in the nightly stage report, `weakPrimary` / `noAssociationDecayed` in the classify-domains report.
- **Graded schema memory tags — prototype-derived per-tag weights, DERIVED primary; the LLM now emits discrete tags only** (supersedes the LLM-picked primary from the multi-tag change below). Domains now behave like human memory schemas with graded membership: each configured domain gets a **prototype** — the L2-normalized centroid of its member embeddings, seeded from the embedded config description ("Name: description") while a domain has fewer than 5 members — stored in the new `domain_prototypes` table, and every tag assignment gets an association **weight** = cosine(memory embedding, domain prototype) in the new `memory_tags.weight` column (**migration v7**). The **primary** (`memories.domain` — viz colour, `/index` counts, lesson affinity) is now fully mechanical: the argmax-weight tag, overridden by any tagged domain flagged `compartment: true` in config (deliberate compartmentalization — the work/life firewall), with the LLM's most-relevant-first order breaking exact-weight ties. The classifier prompt asks for ONLY `{"tags": [...]}` (1–4 domains, most relevant first, with a generic multi-tag emphasis: things the owner builds usually carry BOTH the venture/project domain AND the life topic they touch); no LLM-emitted primary, weights, or ranks — audits showed LLM primaries were a coin-flip on overlapping spheres and LLM-invented numbers were noise. Legacy `{primary, tags}` replies are still parsed for tolerance, but the primary is ignored. Prototypes, ALL weights, and ALL primaries are **recomputed every nightly** (and after `hicortex classify-domains`) so categories drift with the data — reconsolidation without re-classification runs. Query surface: `GET /graph?op=export` node payloads order `tags` by weight descending and add a parallel `tagWeights: number[]` (rounded 4dp), and op=export gains a `tag=` filter ("everything touching X" — tag match at any weight, unlike `domain=` which matches only the derived primary).
- **Memories now carry MULTIPLE tags (a primary + additional) from the config vocabulary — supersedes the single-domain classification.** The single-domain approach (added earlier this cycle; see below) forced each memory into exactly one life-sphere, which mis-modelled memories that genuinely span spheres (a "set up the home server" memory is both Hardware and Ventures) and produced a ~14% Unsorted pile of misfiled technical memories. Classification now returns a `primary` tag plus every additional tag that genuinely applies, all drawn from the same `config.domains` controlled vocabulary. **Low-churn design:** the existing `memories.domain` column keeps its meaning as the PRIMARY tag (so viz colour, `/index`, and lesson-selection are unchanged); a new `memory_tags(memory_id, tag)` sidecar table (migration v6) holds the full multi-label set including the primary. The classifier is one constrained reflect-model call per memory; the memory's `project` name is now passed as a **classification hint** ("content wins, project only breaks ties"), which rescues terse technical memories from terse project codenames that the single-label path punted to Unsorted. Multi-label makes the Unsorted fallback rare. New `classifyMemoryTags` replaces `classifyMemoryDomain`; the nightly stage and `hicortex classify-domains` both write via `storage.setMemoryTags`. The nightly re-files rows that are NULL, out-of-vocabulary, OR have no `memory_tags` rows yet (so single-domain memories from the earlier approach are backfilled). `GET /graph?op=export` nodes gain a `tags: string[]` field (primary stays the colour); `/index` gains an optional `tagCounts` map. Config key unchanged (`domains`).
- **Linking is now heuristic-only (`extends` / `relates_to`); LLM/uppercase edge classification retired.** A 672-link audit (17 LLM judges) of the current linking output found only **31% of typed links overall** were correct/defensible. The LLM-classified UPPERCASE types were near-useless (**CONTRADICTS 4%** acceptable, SUPERSEDES 29%, DEPENDS_ON 26%, CAUSED_BY 24%, VALIDATES 44%), and the lowercase heuristics `updates`/`derives` were also weak (~31%); only `extends` (57%) and `relates_to` (53%) held up. In response: (1) `classifyLinkCandidates` no longer calls the LLM — it assigns each candidate its heuristic type (the `llm`/`budget` params are retained but ignored for call-site stability); (2) `classifyRelationship` collapses to exactly two labels — same-project + cosine above `CONSOLIDATE_LINK_THRESHOLD` → `extends`, otherwise → `relates_to` (`updates`/`derives` no longer emitted); (3) new **cross-project strength floor** — a candidate whose source/target are in different projects is rejected unless cosine ≥ `CROSS_PROJECT_LINK_THRESHOLD` (0.80), since cross-project links audited 65% wrong-link vs 6% same-project and strength predicts quality (wrong-link 42%→6% across strength quartiles); same-project keeps the 0.75 floor. The five UPPERCASE types stay in `VALID_RELATIONSHIP_TYPES` so pre-existing rows still validate — they are **retired, not deleted**, and may return only when a future classifier passes the audit harness at ≥ 70% acceptable. LLM edge classification is not re-enabled by this change. `relink` is heuristic-only too — its `--no-llm`, `--max-llm-calls`, `--llm-base-url`/`--llm-model` flags are gone (the LLM setup/preflight is removed).

### Fixed
- **`hicortex status` / `hicortex nightly --status` no longer report "Last run: never" on migrated installs (#161).** Both printers still read the legacy `nightly-last-run.txt`, which the state migration deletes after moving its value into `state.json.lastNightly`. A new shared `describeLastNightly()` in `state.ts` reads state.json and falls back to the legacy file for installs that haven't run the migration yet; both commands use it (duplicated age/staleness logic removed).
- **Retrieval relevance scoring recalibrated — semantic similarity is now computed correctly (true cosine) across the full range; lesson-contradiction detection now fires as intended (fixes #145).** The last two `1 − L2` "similarity" instances from the #143/#144 bug class are gone: (1) `computeScore` in `retrieval.ts` used `max(0, 1 − distance)`, which compressed real cosines (cos 0.8 scored 0.37) and flattened everything below cos 0.5 to exactly 0 — the composite score's similarity component now uses the shared `l2ToCosine` (`cos = 1 − d²/2`, valid for our L2-normalized embeddings), with the 0-clamp kept at the correct scale (negative cosine = truly unrelated). Blend weights (0.4/0.3/0.2/0.1) are deliberately unchanged in this pass — similarity values roughly double for related content, and rebalancing is a data-driven follow-up after a measured before/after comparison. (2) The `stageReflection` contradiction check (`1 − n.distance > 0.80`) effectively required cosine > 0.98 and almost never fired; it now triggers at TRUE cosine 0.80 (new `isContradictionCandidate` / `REFLECTION_CONTRADICTION_MIN_COSINE`), the original intent. Also scale-coupled: the placeholder distance for FTS-only/graph-discovered candidates (`DEFAULT_GRAPH_DISTANCE`) moves 0.5 → 1.0 so those candidates keep their neutral similarity of 0.5 instead of jumping to 0.875. `l2ToCosine` now lives in `retrieval.ts` (dependency root) and is re-exported by `consolidate.ts` for existing importers.
- **Infra errors during classification no longer mis-file memories as Unsorted (closes the #150 robustness item).** `classifyMemoryTags` distinguishes a genuine no-fit (a valid model reply that matched no vocabulary tag → `primary = Unsorted`) from an infrastructure error (the reflect endpoint throws after the one retry → returns `null`). On `null` the nightly SKIPS that memory (leaves it unclassified for a later run) and `hicortex classify-domains` ABORTS cleanly after committing the last full batch — the cursor sits at the last successfully-classified row and nothing is written as Unsorted. Previously an endpoint that died mid-run would file good technical memories into Unsorted.
- **Link similarity was computed as 1−L2, not cosine — linking was effectively a near-duplicate detector.** `discoverLinkCandidates` treated sqlite-vec's L2 `distance` as a similarity (`1 − distance`); with the 0.55 threshold that silently required cosine > 0.90, so only 12% of memories on the 2945-memory production corpus got links and the /viz graph was nearly disconnected. Embeddings are L2-normalized, so the honest conversion is `cos = 1 − d²/2` (new `l2ToCosine`). The threshold is recalibrated to **0.75 in true cosine space** (measured top-10 neighbor cosine histogram on the production corpus: top-1 median 0.823) with a new **top-3 cap per memory** (`CONSOLIDATE_LINK_TOP_K`) — together ≈ 2.2 candidate links/memory. **Migration v5** rescales existing `memory_links.strength` values (stored on the old 1−L2 scale; LLM-classified links also stored candidate similarity as strength, so all rows are rewritten) to cosine via `1 − (1−s)²/2`. The nightly linking stage and `hicortex relink` share this code and change behavior identically. (Note: `classifyRelationship`'s cosine boundaries were subsequently simplified to two labels — see the linking audit under Changed.)

### Added
- **`init` scaffolds generic default memory domains (issue #150 — packaging/docs pass).** Server-mode `init` now writes an editable 5-domain starting set to `~/.hicortex/config.json` when the config has no `domains` key: **Work, Personal, People, Health, Finance** (`GENERIC_DEFAULT_DOMAINS` in `init.ts`), with a printed hint that the list is user-owned and can be life areas OR project/topic areas. Non-clobber, same philosophy as the auth token: an existing `domains` key — even an empty array — is never touched. Upgrading installs get the scaffold when they re-run init; installs that never re-run init keep the legacy project-grouping. There is deliberately NO fallback category in the defaults (no "Unsorted" — the no-fit weak-primary/decay lifecycle handles unclassifiable memories automatically), and no interactive per-domain wizard — edit the JSON to taste. Classification activates automatically once an LLM is configured (strict-skip until then).
- **`domains.example.json` shipped in the npm package.** The 5 generic defaults as a copy-paste config snippet, plus a power-user example showing a narrower life-sphere set with `compartment: true` on Work (work/life firewall) and a custom `weakPrimaryFloor`.
- **Domains documented for release:** npm README gains a "Memory Domains & Tags" section (what domains are, editing config, the graded weight/derived-primary model, `hicortex classify-domains` backfill with flags, `weakPrimaryFloor`), install section notes the init scaffold, CLI help lists the scaffold under `init`, and the repo CLAUDE.md MODULE_INDEX section now describes the content-based multi-tag model vs the legacy project-grouping fallback.
- **Optional dedicated LLM tier for memory tag classification (`classifyModel`/`classifyBaseUrl`).** New optional config keys in `~/.hicortex/config.json`: when set, `classifyMemoryTags` (nightly content-domain stage + `hicortex classify-domains`) runs on `classifyModel@classifyBaseUrl` via the new `LlmClient.completeClassify`; when absent, classification falls back to the reflect tier exactly as before (zero behavior change for existing installs). If only `classifyModel` is set, it runs on the reflect endpoint (else the base endpoint). Pre-flight (the nightly `contentDomainsReady` gate and the classify-domains preflight) now probes the endpoint classification will ACTUALLY use, resolved by the shared pure `resolveClassifyProbeTarget`. Chosen after an A/B benchmark: gemma4:31b-mlx scored 83.7% vs qwen3.6:35b-a3b 65.4% primary accuracy on a 104-memory judged sample — while reflection/lesson extraction stays on the reflect model.
- **Content-based per-memory domain classification (config-owned domain list).** _(Superseded within this same 0.11.0 cycle by multi-tag classification — see Changed above. Retained here for history.)_ The nightly previously set each memory's `domain` by grouping PROJECTS into LLM-invented domains and assigning every memory its project's domain — wrong when "projects" are agent names and one agent produces memories spanning many life areas. When `~/.hicortex/config.json` carries a `domains` array (`[{ name, description }, …]` — e.g. Work, Ventures, Hardware, Finances, Property, Vehicles, Boating, Health, Family, People, Travel, Unsorted), the nightly instead classifies **each memory into one life-sphere by its CONTENT** via one constrained reflect-model (35B) call, replacing the project-grouping path. Only NULL or stale-domain rows are (re)classified, so re-runs are cheap and editing the list re-files affected rows. Strict, quality-first: if the reflect endpoint fails pre-flight, domain classification is **skipped** for the run (no fall-back to a weak model or to project grouping). No-match/low-confidence memories fall to the `Unsorted` bucket. `moduleIndex` becomes the configured domains + live per-domain counts, so `/index` and lesson selection keep working. **When `domains` is absent, the legacy project-grouping behaviour is unchanged** (backward compatible for other installs). Sub-labels within a sphere (e.g. Ventures→Work/Personal, Work→employer/workstream) are a **future phase** — this ships sphere-level `domain` only.
- **`hicortex classify-domains` — resumable content-domain backfill command.** Server-mode-only backfill over the corpus (needs `config.domains`), same discipline as `relink`: rowid-ordered batches (default 200), a `domainCursor` in state.json persisted per committed batch (interrupt-safe), reflect-endpoint pre-flight with clean abort, and a per-domain summary. Default scope classifies only NULL/stale-domain rows; `--all` reclassifies every memory; `--reset` restarts from the beginning; `--batch <n>` sets batch size.
- **`hicortex relink` — resumable link-discovery pass over the ENTIRE corpus (closes #143).** The nightly's linking stage only processes memories that are new since the last consolidation, so everything ingested before it existed (e.g. a migrated corpus where most memories had no links) never went through link discovery, leaving the knowledge graph and /viz artificially sparse. `relink` back-fills the graph by reusing the exact nightly machinery (extracted from `stageLinks` into shared `discoverLinkCandidates`/`classifyLinkCandidates`): all memories are processed in rowid-ordered batches (default 200) using their STORED embeddings (no re-embedding), with the same candidate rules as the nightly (top-10 neighbors, cosine above `CONSOLIDATE_LINK_THRESHOLD` — `CROSS_PROJECT_LINK_THRESHOLD` for cross-project pairs — top-3 cap; see the linking fix under Fixed and the audit under Changed) and the same heuristic-only classification. A `relinkCursor` in state.json is persisted after every committed batch, so the run is safe to interrupt and resumes where it stopped; pairs already linked in either direction are never duplicated, making re-runs idempotent. Flags: `--dry-run` (counts only, zero writes), `--batch <n>`, `--reset`. Server-mode only; run manually, not part of the nightly.
- **Memory visualization: `GET /viz` knowledge-graph page (closes #124).** The server now serves a self-contained HTML page (inline CSS/JS, zero external requests — no CDN, works offline) that renders the memory knowledge graph on a hand-rolled canvas force-directed layout. Nodes are colored by knowledge domain, sized by effective (decayed) strength, hubs get a halo; edges are styled by relationship type (similarity, CONTRADICTS, SUPERSEDES, DEPENDS_ON, CAUSED_BY, VALIDATES). Pan/zoom/drag, hover tooltips, click-to-read detail panel, server-side filters (domain, memory type, min strength, node limit) and client-side search-to-highlight.
- **`GET /graph?op=export`** — the JSON surface feeding /viz: `{nodes, edges, domains, types, meta}`. Nodes ranked by effective strength, capped at 500 by default (hard max 2000); edges included only when both endpoints made the cut. Implemented as `exportGraph()` in `graph.ts`.
- **Browser auth for /viz.** The page shell is served without auth (like `/health` — it contains no data or secrets; all memory content comes from the bearer-only `/graph` endpoint). Remote browsers authenticate client-side: paste the token once into the in-page prompt (persisted in localStorage), or open `/viz?token=<authToken>` (the page strips the token from the URL on load). Localhost needs no token, as before. All data routes remain header-only.
- **/viz v2: 3D graph by default + 2D toggle, always-visible labels, redesigned controls (closes #139).** Follow-up on owner feedback that the hand-rolled 2D canvas was not intuitive (anonymous dots, unclear controls).
  - **3D default view** rendered with `3d-force-graph`; one-click toggle to a 2D view (`force-graph`). Same data (`/graph?op=export`) and same encodings in both: node color = knowledge domain, size = effective strength, halo = hub, edge color = relationship type (dashed CONTRADICTS in 2D; color-only in 3D).
  - **Vendored renderers, still zero external requests.** Pinned standalone bundles of three.js 0.183.0, 3d-force-graph 1.80.0, and force-graph 1.51.4 (all MIT) ship inside the package under `assets/vendor/` and are served same-origin by the daemon — no CDN, works offline. Versions, copyrights, and full license texts in the new `THIRD_PARTY_NOTICES.md`.
  - **`GET /viz/vendor/:file`** — new public asset route with a strict four-filename allowlist (anything else 404s; the served path is never built from request input). Auth exemption is as narrow as the /viz shell's: GET-only, exact allowlisted paths; all data routes stay bearer-only.
  - **Always-visible labels.** Hubs and the strongest memories are labeled permanently (canvas-texture sprites in 3D, canvas text in 2D, ~40 chars); the remaining labels fade in as you move the camera closer (3D) or zoom in (2D). Label density is adjustable.
  - **Controls redo.** Grouped left panel — Filters (domain, type, min strength, node limit, Apply), View (3D/2D toggle, similarity-edge threshold, label density), Search (matches highlighted, everything else dimmed) — plus a collapsible "How to read this" hint. Weak similarity edges are hidden by default (threshold slider reveals them). Click a node for the full memory; Esc closes.

## [0.10.1] - 2026-07-03

### Fixed
- npm README: added the missing "Install — Hermes" section (mirror-repo install + `hermes memory setup hicortex`); harness ordering. Identical code to 0.10.0.

## [0.10.0] - 2026-07-03

### Added
- **Domain-aware lesson selection restored into core (closes #123).** PR #122 deleted `src/pro/selection.ts` with the Pro loader instead of promoting it into core; free personal self-host = the full product, so the scoring selector is now THE default for every install. Recovered from git history to `src/lesson-selection.ts` (`domainAwareLessonSelector`) and registered as `defaultLessonSelector` in `extensions.ts` (the `setExtensions` override hook is unchanged). Scores lessons by project match (1.0 exact / 0.5 same-domain via `moduleIndex` / 0.3 global) + recency (30-day half-life) + base_strength + access affinity, then dedups near-identical lessons by normalized prefix. Metadata-free lesson pools keep their input order (stable sort), matching the old slice behaviour. Both selection call sites (CC SessionStart `lessons-context`, OC plugin `before_agent_start`) already pass `moduleIndex`.
- **Unified tool surface (closes #125).** All three clients now expose the same 8 memory tools: `hicortex_search`, `hicortex_context`, `hicortex_ingest`, `hicortex_lessons`, `hicortex_index`, `hicortex_graph`, `hicortex_update`, `hicortex_delete`. Previously: MCP had all 8; OC plugin had 4; Hermes plugin had 2.
  - REST: `POST /update` (re-embeds on content change, 404 on unknown id), `POST /delete` (cascade via `storage.deleteMemory`), `GET /index` (module/domain index), `GET /graph?op=neighbors|hubs|path` (graph queries). All endpoints use the same bearer-auth/localhost-bypass as existing routes. The `/graph` JSON shape (`{results}`, `{hubs}`, `{path}`) is designed for future reuse by the `/viz` feature (#124).
  - OC plugin: `hicortex_index` → `GET /index`, `hicortex_graph` → `GET /graph`, `hicortex_update` → `POST /update`, `hicortex_delete` → `POST /delete`. Added to `ensureToolsAllowed` list.
  - Hermes plugin (`hermes-plugin/hicortex/`): adds `hicortex_context`, `hicortex_ingest`, `hicortex_lessons`, `hicortex_index`, `hicortex_graph`, `hicortex_update`, `hicortex_delete` (7 new tools). `client.py` gains `_post()` for the write operations plus `index()`, `graph()`, `ingest()`, `update()`, `delete()` methods. Plugin bumped to v0.4.0.
  - `hicortex_recall_recent` (Hermes-specific alias for context recall) is retained as a 9th tool in the Hermes plugin.


### License
- **License changed from MIT to PolyForm Noncommercial 1.0.0.** Personal and noncommercial use remains fully free. Commercial use (for-profit businesses, client work, revenue-generating products) requires a per-seat license. Versions ≤ 0.7.1 published to npm remain MIT-licensed and are not affected. Copyright holder: Aironic Ventures Ltd.
- **All feature gates removed.** The 250-memory cap, remote-ingest restriction, and 10/20 lessons split are gone. The product is fully featured for all self-hosted users. The `licenseKey` config key is still accepted and now controls only the "licensed to" display line in `hicortex status`.
- **Pro loader retired.** `src/pro-loader.ts`, `src/pro/`, and `tsconfig.pro.json` have been deleted. The `ProActivationContext` / `ProPackage` interfaces and `createProActivationContext` factory in `extensions.ts` are removed. The OSS `defaultLessonSelector` and `defaultPromptStrategy` remain and are the only active implementations.

### Changed
- **Server-mode `init` generates a random auth token** (`hctx-<32 hex chars>`) on first run and stores it in `~/.hicortex/config.json`. The token is printed once with its storage location. Re-running `init` never overwrites an existing token. `hicortex status` displays the active token in server mode so clients can retrieve it without manual file inspection. The hardcoded default `hctx-default-token` has been removed — servers without an explicit `authToken` in config and without `HICORTEX_AUTH_TOKEN` set now start unauthenticated with a prominent warning.
- **LLM selection is now user-controlled.** `init` detects candidates from all harnesses on the machine (Ollama, Claude CLI, env vars, Hermes `.env`, Claude Code settings, OpenClaw auth-profiles) and presents a numbered list. The user picks one. Nothing is auto-applied — not even when exactly one candidate is detected.
- **Explicit-only LLM resolution at runtime.** The server resolves LLM config only from explicit config-file backends (`llmBackend: "claude-cli"`, `llmBackend: "ollama"`) or explicit config/env overrides (`llmBaseUrl + llmApiKey`, `HICORTEX_LLM_BASE_URL + HICORTEX_LLM_API_KEY`). Ambient env keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`) are detection signals at init time, not silent runtime defaults.
- **Recall-only degradation when no LLM is configured.** The server now starts successfully even without an LLM. An unmissable startup warning explains the state. Search, lessons, and context continue to work; `/distill` and consolidation are disabled until `npx @gamaze/hicortex init` is run. `/health` reports `llm: "not configured"` in this state.
- **OpenClaw plugin migrated to the recall-only adapter model** (refs #113), exactly like the Hermes plugin. The plugin requires a Hicortex server (`npx @gamaze/hicortex init`). No local database, embedder, LLM, or capture code runs inside the OC process.
- **Capture: new `oc-transcript-reader.ts` in the nightly.** OpenClaw persists sessions at `~/.openclaw/agents/<agentId>/sessions/*.jsonl` in the Pi v3 event format, so the existing Pi parser reads them — canonical nightly-from-logs, identical to CC JSONL and Hermes `state.db`. The harness store is the retry queue (watermark semantics unchanged); provenance is `openclaw/<agentId>`. Wired into both server- and client-mode nightly runs. Known limitation: rotated `*.jsonl.reset.*` files are not read.
- **Lessons: `before_agent_start` hook** fetches `GET /lessons` at agent start (3s timeout). Fail-soft: any error or timeout returns `{}` — the agent starts unblocked. Replaces the in-process `storage.getLessons()` call.
- **Tools become HTTP proxies.** `hicortex_search` → `GET /search`, `hicortex_context` → `GET /context`, `hicortex_ingest` → `POST /ingest`, `hicortex_lessons` → `GET /lessons`. Auth header included when `authToken` is configured. `hicortex_update` and `hicortex_delete` are removed (no REST equivalent on the server).
- **Config keys** `serverUrl` (default `http://127.0.0.1:8787`) and `authToken` replace `llmBaseUrl`, `llmApiKey`, `llmModel`, `reflectModel`, `consolidateHour`, and `dbPath` in `openclaw.plugin.json`.
- **`scheduleConsolidation` removed** from the OC plugin. Consolidation is owned exclusively by the server nightly.
- `openclaw.plugin.json` version bumped to `0.10.0`.

### Removed
- `resolveLlmConfig` (OpenClaw-config auto-pull) and its private helpers (`readOpenClawConfig`, `readOcProviderBaseUrl`, `readOcAuthKey`, `resolveFromEnv`, `getEnvKeyForProvider`) from `llm.ts`.
- `preferOllamaForBatch` — dead export, no callers since 0.9.0.
- Implicit env-key fallbacks (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`) from runtime LLM resolution; Claude CLI and Ollama silent fallbacks removed.
- In-process `initDb`, `embed`, `distillSession`, `runConsolidation`, `scheduleConsolidation`, `LlmClient`, `autoConfigureLlm`, `persistProviderConfig` from `index.ts`.
- `session_end` hook (opportunistic consolidation logic).
- `hicortex_update` and `hicortex_delete` tools (no server REST equivalent).

### Capture-path decision record
An initial implementation captured via the `agent_end` hook with a local pending-payload queue, on the assumption that OC's session store was unreadable. Inspection of real OC session files disproved this: they are plain JSONL in the **Pi v3 event format** (`session`/`model_change`/`message`/`custom` — OpenClaw is Pi-runtime based), which `pi-transcript-reader.ts` already parses. The hook capture and pending queue were removed in favor of the nightly reader — one capture model for every harness.

### Fixed
- **Server-mode `init` now installs the nightly job** (refs #116). Previously only client installs got a scheduled nightly; a fresh server-mode install never captured or consolidated (masked pre-0.9.2 by the daemon's internal scheduler, which was removed). Defaults are staggered — client 02:00, server 03:00 local — so clients push sessions before the server's capture + consolidation run. Override with `nightlyHour` (0–23) in `~/.hicortex/config.json`. Existing schedule files are never overwritten on re-init.

## [0.9.2] - 2026-07-02

### Added
- **`nightly --capture-only` flag.** In server mode: runs the full capture pipeline (read → denoise → POST /distill) but skips consolidation and the telemetry ping. Designed for sub-daily capture schedules on machines that host Hermes agents, where the "dream" (consolidation) should still run exactly once per day via the regular nightly timer. Watermark semantics are identical to a full run: `lastNightly` is only advanced on a clean capture. In client mode the flag is accepted and has no effect (client nightly is already capture-only).

## [0.9.1] - 2026-07-02

### Changed
- **Strict distill fallback by default.** When a separate `distillBaseUrl` is configured and the remote probe fails, distillation now aborts immediately without falling back to the weak base model. The nightly watermark is not advanced, so the session is re-shipped on the next run (harness stores retain raw sessions for 30–90 days — the retry is the queue). Produces no memories rather than low-quality ones.
- `resolveDistillFallback` gains a `mode` parameter: `"strict"` (default) or `"local"` (restores 0.9.0 fall-back-to-base behaviour). Configure via `distillFallback: "local"` in `~/.hicortex/config.json`.
- `/distill` 503 response text now explicitly mentions retry: `"Distill endpoint unavailable — session will be retried next run"`.

### Fixed
- **Embedding model cache moved to `~/.hicortex/models`.** It previously defaulted to a cache inside the installed package directory — root-owned for global installs (every `/distill` failed with EACCES) and wiped on every upgrade (~130 MB re-download). The cache now survives upgrades and works under `npm install -g`.

## [0.9.0] - 2026-07-02

### Changed
- **Unified capture via POST /distill.** Every machine — including the server's own nightly — now captures by denoising locally and POSTing to `/distill`. No local LLM required for capture on any machine; all distillation happens on the server. Removes the two-path architecture that caused duplication and quality variance.
- **Clients no longer need a local LLM.** `runClientNightly` strips all LLM machinery (distillation, chunk detection, fallback probing). Client = read → denoise → POST.
- **Query-time lessons via CC SessionStart hook.** A new `hicortex lessons-context` command fetches `/lessons` at session start and prints a compact Markdown block to stdout (CC context). Replaces file-based `injectLessons`/`injectLessonsFromServer`. Fail-soft: any error = silent exit 0.
- **`/distill` is now the canonical capture endpoint.** Extended to accept `text` (string) in addition to `messages` (array); `session_date` sets `created_at`; session-level dedup (LIKE-escaped prefix); `resolveDistillFallback` per request; cached `detectChunkSize` per endpoint. Body limit raised to 25 MB.
- **Single consolidation owner.** Removed `scheduleConsolidation` from the MCP server daemon. Consolidation runs exclusively via the nightly timer. The OC in-process plugin keeps its own scheduler (unchanged).

### Removed
- `injectLessons` (claude-md.ts) and `injectLessonsFromServer` (nightly.ts) — replaced by `lessons-context` SessionStart hook.
- `lessonTarget` config key — no longer used; lessons are query-time, not written to files.
- `consolidateHour` option on `startServer` — consolidation is now nightly-only.
- Client-mode LLM config, `preferOllamaForBatch`, `distillSession`, `detectChunkSize` from `runClientNightly`.

### Added
- `src/lessons-context.ts` — new module + CLI command for CC SessionStart lesson injection.
- `init` installs the SessionStart hook and strips old static CLAUDE.md blocks on upgrade.
- `uninstall` removes the SessionStart hook entry.

## [0.8.0] - 2026-07-02

### Added
- **Hermes support** — a recall-only `MemoryProvider` plugin (`hermes-plugin/hicortex/`) plus a nightly `state.db` reader (`readHermesSessions`) so Nous Hermes agent sessions are captured and recalled like Claude Code.
- Graceful distill fallback: if the remote distill endpoint is unreachable, the nightly falls back to the local model instead of stalling capture.

### Changed
- **Capture model confirmed: nightly-from-logs.** A per-machine nightly reads each harness's own durable store (Claude Code JSONL, Hermes `state.db`, Pi sessions), distills server-side, and discards raw. The event-driven "capture at compaction" direction was evaluated and rejected — both CC and Hermes persist full history on disk.
- The Hermes plugin is **recall-only** (search + lesson injection); capture is the nightly reader's job, not the plugin's.
- Per-chunk `source_session` dedup so a multi-chunk session isn't collapsed to a single memory.

### Fixed
- Hermes `init` no longer edits `config.yaml` with regex (which had corrupted live agent setups) — it installs plugin files and defers activation to `hermes memory setup`.

## [0.7.1] - 2026-04-21

### Added
- **LLM-assisted edge classification** (#92) — new semantic relationship types
  (CONTRADICTS, SUPERSEDES, DEPENDS_ON, CAUSED_BY, VALIDATES) alongside existing
  heuristic types. Batched LLM classification (8 pairs/call) with per-pair
  heuristic fallback on failure or budget exhaustion.
- **Relationship filter** on `hicortex_graph` MCP tool — filter neighbors by
  edge type (e.g., `relationship: "CONTRADICTS"`).

## [0.7.0] - 2026-04-21

### Added
- **Graph-based community detection** (#88) — Louvain algorithm discovers
  knowledge domains from the memory link graph. Zero LLM cost, runs during
  consolidation. OSS users now get meaningful domain clustering instead of
  the flat project=domain fallback.
- **Hub node detection + strength boost** (#89) — memories with link count
  above 2x median (minimum 3) get a +0.1 base_strength boost during
  consolidation. Foundational insights surface higher in lesson selection.
- **`hicortex_graph` MCP tool** (#91) — three graph traversal operations:
  `neighbors` (connected memories), `hubs` (most connected nodes, filterable
  by domain), `path` (shortest path between two memories via BFS).
- New `graph.ts` module: pure-JS Louvain community detection, hub detection,
  neighbor query, shortest path. No external dependencies.

## [0.6.0] - 2026-04-12

### Added
- **Knowledge domain routing (MODULE_INDEX)** — memories are automatically
  grouped into knowledge domains during nightly consolidation. Pro users get
  LLM-curated domains (one cheap batch call per nightly, only when projects
  change); OSS users get project-based grouping.
- **Domain-aware lesson injection** — the Memory Index section in CLAUDE.md /
  EXPERIENCE.md is now structured by domain with memory counts, lesson counts,
  and keywords. Replaces the flat `project: count` format.
- **Domain-aware Pro selector** — lessons from the same knowledge domain as the
  current project score 0.5 (previously 0.0 for non-exact matches). Exact
  project match remains 1.0, global 0.3.
- **`hicortex_index` MCP tool** — agents can query the knowledge domain index
  to understand what topics are stored in memory before searching.
- **Configurable injection token budget** — `moduleIndexTokenBudget` in
  config.json controls how many tokens the domain index occupies in the
  injection block. Default: 500.
- Schema migration v3: `domain` column on memories table with index.

### Changed
- `/lessons` REST endpoint now includes `moduleIndex` in the response for
  client-mode domain-aware injection.
- `runConsolidation()` accepts optional `stateDir` parameter for consistent
  state management across all stages.

## [0.5.3] - 2026-04-12

### Added
- **Pre-ingestion redaction** (#78) — scrubs API keys, tokens, paths, and
  generic secrets from transcripts BEFORE they reach the distillation LLM or
  storage. 12 default patterns (Anthropic, OpenAI, Stripe, GitHub, Google,
  AWS, Bearer, Hicortex, generic key=value, macOS paths, Linux paths).
  Configurable via `redaction` in config.json. Opt-out: `redaction.enabled: false`.
- **Contradiction detection** (#73) — during nightly reflection, each new
  lesson candidate is checked against existing lessons via vector similarity.
  If a semantically similar lesson exists (>0.80 cosine) and the LLM judges
  them contradictory, the new lesson is suppressed. Prevents the "false
  coherence" failure mode where wrong lessons reinforce themselves. Fully
  autonomous, logged for audit.

## [0.5.0] - 2026-04-11

### Added
- **Pi agent support** — first-class support for the Pi coding agent framework.
  - New Pi transcript reader (`pi-transcript-reader.ts`) reads session JSONL from
    `~/.pi/agent/sessions/` in Pi's v3 format (session, model_change, message
    with role: user/assistant/toolResult, custom events).
  - Nightly pipeline auto-detects Pi sessions alongside CC sessions — both are
    processed in the same run, stored in the same DB, share the same lessons.
  - MCP tools work via `pi-mcp-adapter` connecting to `http://localhost:8787/sse`.
  - Pi agents receive lessons via a configurable injection target (see below).
- **Configurable lesson injection target** — new `lessonTarget` field in
  `~/.hicortex/config.json`. Set it to your agent's learning file path
  (e.g., `.pi/EXPERIENCE.md` for Pi agents) instead of the default
  `~/.claude/CLAUDE.md`. The injection uses the same managed block pattern
  (`<!-- HICORTEX-LEARNINGS:START -->`) and is idempotent.
- **Pro extension infrastructure** — the OSS client can now download, verify,
  and dynamically load commercial Pro extension packages at runtime.
  - `ProActivationContext` interface in `extensions.ts` — narrow API that Pro
    packages receive at boot to register their extensions.
  - `pro-loader.ts` — downloads Pro tarball from the license API, verifies
    sha256, extracts to `~/.hicortex/pro/`, dynamic-imports and activates.
  - Fails soft — if Pro download/load/activation fails, OSS defaults apply
    and the host keeps running without a crash.
- **Pro tarball distribution endpoints** on the license API:
  - `GET /api/pro/meta` — returns `{ version, sha256, url }` for the latest
    Pro release. Requires a valid paid license key.
  - `GET /api/pro/download?v=<version>` — streams the tarball with Bearer auth
    and rate limiting (10/min per IP).
  - Path-traversal protection on version string + resolved-path containment check.
- **Release tooling** — the release script builds, packs, and (optionally)
  deploys Pro tarballs to the VPS.

### Changed
- Package directory renamed: `packages/openclaw-plugin/` → `packages/hicortex/`.
  The npm package name (`@gamaze/hicortex`) is unchanged.
- `extractConversationText` now correctly detects user/assistant roles from
  Pi's `message.role` field (previously only checked CC's `entry.type`).
- `toolResult` / `tool_result` entries are now skipped during distillation —
  tool output (file listings, JSON state, command output) is noisy bulk that
  adds nothing to knowledge extraction.
- Copyright updated to Aironic Ventures Ltd. (the legal entity behind Gamaze)
  in both the MIT LICENSE and package.json.

## [0.4.6] - 2026-04-07

### Fixed
- **Nightly data-loss bug** — when the distillation LLM was unreachable or
  the required model was missing, the nightly pipeline would silently log
  "0 memories extracted" for every session and then advance the `lastRun`
  watermark anyway. Those sessions were permanently lost — they'd be older
  than the new watermark next run and never retried.
  - Root cause: `distillChunk` caught all LLM errors and returned an empty
    array, making transient failures indistinguishable from legitimate
    "nothing to extract" outcomes.
  - Fix (5 parts):
    1. `distillChunk` now throws on transient LLM errors; returns `[]` only
       for legitimate empty results (NO_EXTRACT, empty response).
    2. `distillSession` rethrows if ALL chunks fail; returns partial
       results with a warning if some chunks succeed.
    3. Nightly pipeline (both server + client mode) tracks `hadTransientFailure`
       and only advances `lastRun` if every session was processed cleanly.
    4. Server-mode adds per-session dedup (`source_session` check) before
       distilling — makes retries idempotent, matches client-mode behaviour
       which already had this via the server's `/ingest` endpoint.
    5. Pre-flight health check on remote Ollama distill endpoints via a new
       `probeOllamaModel` helper — verifies both reachability AND that the
       required model is present in `/api/tags`. Aborts early with a clear
       message if unreachable or model missing, avoiding minutes of timeouts.
  - Added 7 regression tests for the new error-propagation contract.

## [0.4.5] - 2026-04-07

### Changed
- Pre-public OSS hardening: scrubbed internal references (hostnames, internal
  framework names, personal config), removed first-class support for personal
  base-URL overrides, updated outdated LLM model versions to current releases.
  License remains MIT, repository remains `gamaze-labs/hicortex`.

### Fixed
- `openclaw.plugin.json` version field updated to match `package.json`
- `openclaw.plugin.json` free tier description corrected (was "100", actual is 250)

## [0.4.4] - 2026-04-06

### Added
- **Centralized feature gating** (`src/features.ts`) — single source of truth
  for tier-dependent values. Replaces 8+ scattered `getFeatures()` call sites.
- **Extension interfaces** (`src/extensions.ts`) — `LessonSelector` and
  `PromptStrategy` define the seam for future commercial Pro features.
  The OSS client ships default implementations preserving current behaviour;
  Pro features plug in at runtime via `setExtensions()`.
- **Versioned schema migrations** — `schema_version` table + migration runner
  with transactional application. Replaces ad-hoc `ALTER TABLE` on every boot.
- **Consolidated state file** — single `~/.hicortex/state.json` replaces four
  separate state files. One-time legacy migration on first boot.
- **`src/pro/` IP boundary** — `tsconfig.json` excludes `src/pro/**` from build
  so commercial code can never compile into `dist/` and reach npm.
- **96 vitest tests** for features, extensions, schema versioning, and state
  migration (all passing in <1s).

### Fixed
- **License validation race** — Pro users could see free-tier features during
  the async validation window because `getFeatures()` was sync but
  `validateLicense` was async with a module-global cache. Now `initFeatures()`
  reads a persisted tier from `~/.hicortex/state.json` synchronously at boot,
  awaits validation only on first run, and re-validates in background on
  subsequent boots.
- **Dynamic-import-in-loop bug** in `consolidate.ts` reflection stage — was
  added to dodge a circular import. Now resolved via the centralized
  `features.ts`.

### Changed
- `injectLessons()` is now async (callers updated).
- `LessonSelector` is generic over `T extends SelectableLesson` so the same
  interface works for `Memory[]` (server mode) and HTTP-shape lessons
  (client mode).
- License is now **MIT**. Repository moved to `gamaze-labs/hicortex`.

### Removed
- Python backend prototype (no longer maintained or deployed).

## [0.4.3] - 2026-04-06

### Fixed
- **Client mode lesson injection** — clients now fetch lessons + memory index
  from server and inject into CLAUDE.md on every nightly run. Previously,
  client mode never updated CLAUDE.md (no local DB), so agents on client
  machines saw zero lessons.
  - New `GET /lessons` REST endpoint on server returns lessons + memory index
  - Client `nightly` calls server `/lessons` after distill/ingest, formats
    block, writes `~/.claude/CLAUDE.md`
  - Same format as server-mode injection (lessons, memory index, getting-
    started tips when empty)

## [0.4.0] - 2026-03-28

### Added
- **Multi-client architecture** — connect multiple clients to one shared
  memory server.
  - Client mode: `npx @gamaze/hicortex init --server <url>` (no local DB,
    no daemon)
  - `POST /ingest` REST endpoint for remote memory ingestion with dedup
  - Clients distill sessions locally (privacy), POST extracted memories to
    a central server
  - Default auth token on all endpoints (baseline security)
- **Auto-detect LLM** — init detects Ollama models (ranked by size), Claude
  CLI, API keys, and OpenClaw config.
  - Recommends largest local model (9b+), shows all options in one prompt
  - Ollama streaming mode for large prompts (fixes Node.js headers timeout)
  - 3 retries with exponential backoff (30s, 60s, 120s) for transient failures
- **Split LLM configuration** — separate models for scoring, distillation,
  and reflection (`distillModel`, `reflectModel`, `reflectBaseUrl`,
  `reflectProvider` in config.json). Supports different Ollama instances on
  different machines (e.g. local 9b + remote 27b).
- **6 MCP tools** — added `hicortex_update` and `hicortex_delete`.
  - Update with re-embedding on content change, returns before/after diff
  - Delete with cascade (memory + vector + links), returns deleted content
  - Short ID prefix resolution (8+ chars, must be unambiguous)
- **Balanced reflection prompt** — extracts lessons from both successes AND
  failures.
  - Lesson types: reinforce, correct, principle
  - Feeds recent 7-day lessons to prevent duplicates and enable escalation
  - Privacy guard: no personal data in lesson text
- **Named relationship types** — link classification during consolidation
  (`updates`, `derives`, `extends`, `relates_to`). Heuristic, zero extra
  LLM cost.
- **`updated_at` timestamp** on memories for audit trail.
- **License tier enforcement** — Free (250 mems, multi-client trial), Pro
  (unlimited, single client), Team (unlimited, multi-client).

### Changed
- MCP tool permissions auto-added to CC settings during init
- CORS middleware before auth (fixes preflight 401 for remote browser clients)
- Anthropic URL construction handles both `/v1`-suffixed and bare base URLs

### Fixed
- Node.js `fetch` headers timeout on large Ollama prompts — switched to
  streaming mode
- Race condition in concurrent LLM calls with overridden base URLs
- Express SSE/messages handlers wrapped in try/catch (no unhandled rejections)

## Earlier releases

The 0.1.x – 0.3.x series was an internal Python prototype. Hicortex was
re-implemented in TypeScript starting with 0.4.0 (the first npm release)
and the Python prototype is no longer maintained.
