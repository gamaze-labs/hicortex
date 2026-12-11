#!/usr/bin/env node
/**
 * Hicortex CLI — entry point for `npx @gamaze/hicortex <command>`.
 *
 * Commands:
 *   --version  Print the package version (one line) and exit 0
 *   server     Start the MCP HTTP/SSE server (persistent daemon)
 *   mcp        Speak MCP over stdio (bridge to the local daemon or HICORTEX_SERVER_URL)
 *   init       Detect existing setup and configure for CC/OC
 *              init plan / init apply --answers <file>   the agent-driven interview (#670)
 *   doctor     Prove the install works (server, model, nightly, harnesses) — exit 0/1/2
 *   nightly    Run capture + consolidate (manual trigger)
 *              nightly --capture-only     Capture only, skip consolidation
 *              nightly --consolidate-only Consolidate only, skip capture (hosted service)
 *              nightly --evict-only       Memory-cap eviction only — pure DB, no LLM (#317)
 *              nightly --status           Show nightly pipeline health check
 *   relink     Resumable link-discovery pass over the entire corpus (issue #143)
 *   dedup      Cluster + merge near-duplicate memories (issues #100, #392)
 *              dedup --apply           Execute the merge (default: dry run);
 *                                      losers are absorbed (kept as evidence,
 *                                      hidden from recall), not deleted
 *   reconcile-projects  One-shot project-label reconciliation (issue #567)
 *              reconcile-projects --apply  Execute the renames (default: dry
 *                                      run); canonicalizes existing rows via
 *                                      the case fold + the projectAliases map
 *   purge-test-memories  Remove memories left by scheduled test/validation runs
 *              purge-test-memories --apply --confirm <token>  Delete them (default:
 *                                      dry run); timestamp-shaped agent names only,
 *                                      backup first, one verified transaction
 *   sweep-volatile  One-shot sweep of volatile GH-status/version rows (#489)
 *              sweep-volatile --apply  Demote matches via absorb (default:
 *                                      dry run; backup first, audit trail)
 *   history    Show a memory's rewrite history, or roll one back (issue #384)
 *              history --rollback <row>  Undo one rewrite + un-absorb triggers
 *   status     Show config, DB stats, adapter status
 *   uninstall  Clean removal of CC integration
 *   exclude    Folders and agents never part of memory (#669): list, add,
 *              remove — nothing under an excluded folder leaves its machine
 *   space      Manage spaces — private memory pools (#642): list, assign,
 *              unassign, or `space <name>` inside a workspace (one command)
 *   license    The licence path's commands (#688): key <hck-…> enters a key
 *              (probe first, the switch only on a verified reply; --clear
 *              removes it), accept records the licence acceptance, show
 *              prints the current license, import installs a signed license
 *              offline, check-in asks for a signed reply now (the old `lease`
 *              word remains as a hidden alias)
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readValueFlag, resolveCommandAlias } from "./cli-args.js";
// Type-only: erased at compile time, so cli.ts still imports nothing heavy statically.
import type { ApplyFlags, InstallMode } from "./install-questions.js";

const command = resolveCommandAlias(process.argv[2]);

switch (command) {
  case "--version": {
    // Must exist and exit 0: init's supervisor smoke test (#276) probes the
    // resolved binary with `--version`, so without this handler every install
    // whose `which hicortex` is a durable global binary printed the false
    // "could not run with the generated PATH" warning (#664). No
    // process.exit — the process ends with 0 once stdout (a pipe under an
    // agent) has flushed.
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")) as { version: string };
    console.log(pkg.version);
    break;
  }

  case "doctor": {
    // #670: prove the install WORKS (server reachable, the model answers,
    // capture scheduled, harnesses connected) — not merely that it is
    // configured. The exit code tells the truth: 0 healthy, 1 a required
    // check failed, 2 degraded (a warning). exitCode, not exit(): an agent
    // reads the report through a pipe and process.exit() can truncate it.
    // #758: --keep-files beside-database|home is the ONE repair the doctor
    // names (the files-beside-the-database fix); an unknown value is refused
    // with the two allowed ones. It is an action, not a diagnosis: the fix
    // runs and the checks do not.
    const keepIdx = process.argv.indexOf("--keep-files");
    if (keepIdx !== -1) {
      const choice = process.argv[keepIdx + 1];
      import("./doctor.js").then(({ runDoctorKeepFiles }) => {
        runDoctorKeepFiles(choice).then((code) => {
          if (code !== 0) process.exitCode = code;
        }).catch((err: unknown) => {
          console.error("[hicortex] Doctor failed:", err);
          process.exit(1);
        });
      });
      break;
    }
    const json = process.argv.includes("--json");
    import("./doctor.js").then(({ runDoctor }) => {
      runDoctor({ json }).then((code) => {
        if (code !== 0) process.exitCode = code;
      }).catch((err: unknown) => {
        console.error("[hicortex] Doctor failed:", err);
        process.exit(1);
      });
    });
    break;
  }

  case "server": {
    const portArg = process.argv.indexOf("--port");
    const port = portArg !== -1 ? parseInt(process.argv[portArg + 1], 10) : undefined;
    const hostArg = process.argv.indexOf("--host");
    const host = hostArg !== -1 ? process.argv[hostArg + 1] : undefined;

    import("./mcp-server.js").then(({ startServer }) => {
      startServer({ port, host }).catch((err) => {
        console.error("[hicortex] Server failed to start:", err);
        process.exit(1);
      });
    });
    break;
  }

  case "mcp": {
    // Stdio MCP bridge (#375): speak MCP on stdin/stdout, backed by the
    // daemon's SSE endpoint (or a remote server via HICORTEX_SERVER_URL).
    // Registry clients (Claude Desktop, Cursor, the MCP Registry's install
    // flow) launch stdio commands — this is the command the registry's
    // server.json declares (`npx -y @gamaze/hicortex mcp`). Starts a local
    // daemon when the target is loopback and none is running; never spawns
    // for remote targets. stdout carries ONLY the MCP protocol — all
    // diagnostics go to stderr (the bridge owns that discipline internally).
    import("./mcp-stdio.js").then(({ runMcpStdio }) => {
      runMcpStdio().catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] mcp bridge failed: ${err}`);
        process.exit(1);
      });
    }).catch((err) => {
      console.error("[hicortex] Failed to load the mcp bridge:", err);
      process.exit(1);
    });
    break;
  }

  case "init": {
    // #670: secrets never travel as command-line values — argv leaks into
    // shell history and process lists. Refused before anything else runs; the
    // message names the safe sources, never the value.
    const secretFlags: Array<[string, string]> = [
      ["--token", "Pass the token with --token-file <path> or --token-stdin instead."],
      [
        "--api-key",
        'Put the model API key in the answers file ("model": { "choice": "openai-compatible", "apiKey": "…" }) and run `init apply --answers <file>`.',
      ],
    ];
    for (const [flag, how] of secretFlags) {
      if (process.argv.some((a) => a === flag || a.startsWith(`${flag}=`))) {
        console.error(
          `[hicortex] init: ${flag} is never accepted as a command-line argument — argv leaks into shell history ` +
            `and process lists. ${how}`,
        );
        process.exit(1);
      }
    }
    const usage = (msg: string): never => {
      console.error(`[hicortex] init: ${msg}`);
      process.exit(1);
    };
    /** A value flag's value; `-` is a value (`--answers -` reads stdin). A missing value is a usage error. */
    const valueFlag = (flag: string, hint: string): string | undefined => {
      const i = process.argv.indexOf(flag);
      if (i === -1) return undefined;
      const val = process.argv[i + 1];
      if (val === undefined || (val.startsWith("--") && val !== "-")) usage(`${flag} requires a value, e.g. ${hint}`);
      return val;
    };
    const json = process.argv.includes("--json");
    const repairConfig = process.argv.includes("--repair-config");
    let agentName: string | undefined;
    try {
      agentName = readValueFlag(process.argv, "--agent-name");
    } catch {
      console.error("[hicortex] init: --agent-name requires a value, e.g. --agent-name my-agent");
      process.exit(1);
    }
    let tokenFile: string | undefined;
    try {
      tokenFile = readValueFlag(process.argv, "--token-file");
    } catch {
      console.error("[hicortex] init: --token-file requires a file path, e.g. --token-file ~/.hicortex-token");
      process.exit(1);
    }
    const tokenStdin = process.argv.includes("--token-stdin");
    const setExitCode = (code: number): void => {
      // Non-zero = cancelled, refused or incomplete (the output names it). exitCode,
      // not exit(): stdout is a pipe when an agent runs the CLI and process.exit()
      // can truncate it (#664/#670).
      if (code !== 0) process.exitCode = code;
    };
    const failWith = (err: unknown): void => {
      // Operator-fixable failures (a malformed config.json) carry a complete,
      // actionable message — print that alone. A stack trace would bury it.
      // Anything else is a real bug and gets the full error object.
      const operatorFixable = err instanceof Error && /^Refusing to (read|write) /.test(err.message);
      console.error("[hicortex] Init failed:", operatorFixable ? err.message : err);
      process.exit(1);
    };

    // The interview flow (#670): `init plan` reads, `init apply` installs from
    // the answers. A subcommand is argv[3] and never a flag.
    const subcommand = process.argv[3];
    if (subcommand === "plan") {
      import("./init.js").then(({ runPlan }) => {
        runPlan({ json }).then(setExitCode).catch(failWith);
      });
      break;
    }
    if (subcommand === "apply") {
      const mode = valueFlag("--mode", "--mode server");
      if (mode !== undefined && mode !== "server" && mode !== "client") usage(`--mode must be server or client (got ${JSON.stringify(mode)})`);
      const flags: ApplyFlags = {
        mode: mode as InstallMode | undefined,
        server: valueFlag("--server", "--server https://myserver.example.com"),
        modelChoice: valueFlag("--model-choice", "--model-choice ollama"),
        ollamaModel: valueFlag("--ollama-model", "--ollama-model qwen3.5:4b"),
        baseUrl: valueFlag("--base-url", "--base-url https://api.example.com/v1"),
        llmModel: valueFlag("--llm-model", "--llm-model gpt-example"),
        clients: valueFlag("--clients", "--clients claude-code,pi"),
        claudeDesktop: process.argv.includes("--claude-desktop") ? true : undefined,
        tokenFile,
        tokenStdin,
      };
      import("./init.js").then(({ runApply }) => {
        runApply({ answers: valueFlag("--answers", "--answers hicortex-answers.json"), json, flags, agentName, repairConfig })
          .then(setExitCode)
          .catch((err: unknown) => {
            if (json) {
              console.log(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
              process.exitCode = 1;
              return;
            }
            failWith(err);
          });
      });
      break;
    }

    const serverArg = process.argv.indexOf("--server");
    const serverUrl = serverArg !== -1 ? process.argv[serverArg + 1] : undefined;
    // --clients <list>: only these harnesses are set up (#664 item 6).
    const clients = valueFlag("--clients", "--clients claude-code,pi");
    import("./init.js").then(({ runInit }) => {
      runInit({ serverUrl, agentName, repairConfig, tokenFile, tokenStdin, clients })
        .then(setExitCode)
        .catch(failWith);
    });
    break;
  }

  case "nightly": {
    const args = process.argv.slice(3);
    if (args.includes("--status")) {
      import("./nightly-status.js").then(({ showNightlyStatus }) => {
        showNightlyStatus().catch((err) => {
          console.error("[hicortex] Status check failed:", err);
          process.exit(1);
        });
      });
    } else {
      const dryRun = args.includes("--dry-run");
      const captureOnly = args.includes("--capture-only");
      const consolidateOnly = args.includes("--consolidate-only");
      const evictOnly = args.includes("--evict-only");
      const watchdog = args.includes("--watchdog");
      if (captureOnly && consolidateOnly) {
        console.error("[hicortex] nightly: --capture-only and --consolidate-only are mutually exclusive");
        process.exit(1);
      }
      if (evictOnly && (captureOnly || consolidateOnly)) {
        console.error("[hicortex] nightly: --evict-only is mutually exclusive with --capture-only and --consolidate-only");
        process.exit(1);
      }
      // Timestamp every log line. The nightly writes to a file (launchd /
      // systemd StandardOutput append) with NO per-line timestamp, which made
      // diagnosing capture gaps impossible (the #239 investigation couldn't
      // tell when a fire aborted). The daemon is unaffected — it logs to
      // journald, which already timestamps. Scoped to this process only.
      const origLog = console.log, origWarn = console.warn, origErr = console.error;
      const ts = () => `[${new Date().toISOString()}]`;
      console.log = (...a: unknown[]) => origLog(ts(), ...a);
      console.warn = (...a: unknown[]) => origWarn(ts(), ...a);
      console.error = (...a: unknown[]) => origErr(ts(), ...a);
      // #189 Tier-2 recovery: re-discover sessions that went quiet before the
      // upgrade by widening the discovery window to now−N days for one run.
      let recaptureWindowDays: number | undefined;
      const rwIdx = args.indexOf("--recapture-window");
      if (rwIdx !== -1) {
        recaptureWindowDays = parseInt(args[rwIdx + 1], 10);
        if (isNaN(recaptureWindowDays) || recaptureWindowDays <= 0) {
          console.error("[hicortex] nightly: --recapture-window requires a positive integer (days)");
          process.exit(1);
        }
      }
      import("./nightly.js").then(({ runNightly }) => {
        runNightly({ dryRun, captureOnly, consolidateOnly, evictOnly, watchdog, recaptureWindowDays }).catch((err) => {
          console.error("[hicortex] Nightly pipeline failed:", err);
          process.exit(1);
        });
      });
    }
    break;
  }

  case "relink": {
    const args = process.argv.slice(3);
    const intFlag = (name: string): number | undefined => {
      const idx = args.indexOf(name);
      if (idx === -1) return undefined;
      const val = parseInt(args[idx + 1], 10);
      if (isNaN(val)) {
        console.error(`[hicortex] relink: ${name} requires an integer value`);
        process.exit(1);
      }
      return val;
    };
    const relinkOptions = {
      dryRun: args.includes("--dry-run"),
      reset: args.includes("--reset"),
      batchSize: intFlag("--batch"),
    };
    import("./relink.js").then(({ runRelink }) => {
      runRelink(relinkOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] Relink failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "classify-domains": {
    const args = process.argv.slice(3);
    const intFlag = (name: string): number | undefined => {
      const idx = args.indexOf(name);
      if (idx === -1) return undefined;
      const val = parseInt(args[idx + 1], 10);
      if (isNaN(val)) {
        console.error(`[hicortex] classify-domains: ${name} requires an integer value`);
        process.exit(1);
      }
      return val;
    };
    const classifyOptions = {
      all: args.includes("--all"),
      reset: args.includes("--reset"),
      batchSize: intFlag("--batch"),
    };
    import("./classify-domains.js").then(({ runClassifyDomains }) => {
      runClassifyDomains(classifyOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] classify-domains failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "rescore-importance": {
    // #425 — one-shot LLM backfill: re-judge the corpus under the
    // re-anchored importance rubric. classify-domains shape (resumable
    // cursor, --batch, --reset) + dedup discipline (dry-run default,
    // --apply, DB backup before any write).
    const args = process.argv.slice(3);
    const intFlag = (name: string): number | undefined => {
      const idx = args.indexOf(name);
      if (idx === -1) return undefined;
      const val = parseInt(args[idx + 1], 10);
      if (isNaN(val)) {
        console.error(`[hicortex] rescore-importance: ${name} requires an integer value`);
        process.exit(1);
      }
      return val;
    };
    const rescoreOptions = {
      apply: args.includes("--apply"),
      reset: args.includes("--reset"),
      batchSize: intFlag("--batch"),
    };
    import("./rescore-importance.js").then(({ runRescoreImportance }) => {
      runRescoreImportance(rescoreOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] rescore-importance failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "classify-types": {
    const args = process.argv.slice(3);
    const intFlag = (name: string): number | undefined => {
      const idx = args.indexOf(name);
      if (idx === -1) return undefined;
      const val = parseInt(args[idx + 1], 10);
      if (isNaN(val)) {
        console.error(`[hicortex] classify-types: ${name} requires an integer value`);
        process.exit(1);
      }
      return val;
    };
    const classifyTypeOptions = {
      all: args.includes("--all"),
      reset: args.includes("--reset"),
      batchSize: intFlag("--batch"),
    };
    import("./type-classify.js").then(({ runClassifyTypes }) => {
      runClassifyTypes(classifyTypeOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] classify-types failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "backup": {
    // Backup — transactionally-consistent snapshot of the irreplaceable data
    // (#6, Phase 0B). Mirrors `dedup`: flags parsed here, the runner (config
    // load + DB open + createBackup + hook + close) lives in backup.ts so this
    // switch stays thin and the heavy module is lazily imported.
    const args = process.argv.slice(3);
    let outDir: string | undefined;
    try {
      outDir = readValueFlag(args, "--out");
    } catch {
      console.error("[hicortex] backup: --out requires a directory path");
      process.exit(1);
    }
    const stdout = args.includes("--stdout");
    // `--out` is the output DIRECTORY (the artifact is auto-named
    // hicortex-<ISO>.tar.gz inside it) — matches the `backupDir` config and the
    // natural "put the backup here" invocation. Omit for the default <home>/backups.
    const backupOptions = { outDir, stdout };
    import("./backup.js").then(({ runBackupCli }) => {
      runBackupCli(backupOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] backup failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "dedup": {
    const args = process.argv.slice(3);
    let threshold: number | undefined;
    try {
      const raw = readValueFlag(args, "--threshold");
      if (raw !== undefined) {
        threshold = parseFloat(raw);
        if (isNaN(threshold)) {
          console.error("[hicortex] dedup: --threshold requires a numeric value, e.g. --threshold 0.9");
          process.exit(1);
        }
      }
    } catch {
      console.error("[hicortex] dedup: --threshold requires a value, e.g. --threshold 0.9");
      process.exit(1);
    }
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] dedup: --db requires a path value");
      process.exit(1);
    }
    const dedupOptions = { apply: args.includes("--apply"), threshold, dbPath };
    import("./dedup.js").then(({ runDedup }) => {
      runDedup(dedupOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] dedup failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "reconcile-projects": {
    // One-shot project-label reconciliation (#567): canonicalize EXISTING
    // rows under the case fold + the projectAliases map. Mirrors `dedup`:
    // dry-run default, --apply explicit (backup first, one transaction per
    // rename group); flags parsed here, the runner lives in
    // reconcile-projects.ts so this switch stays thin.
    const args = process.argv.slice(3);
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] reconcile-projects: --db requires a path value");
      process.exit(1);
    }
    const reconcileOptions = { apply: args.includes("--apply"), dbPath };
    import("./reconcile-projects.js").then(({ runReconcileProjects }) => {
      runReconcileProjects(reconcileOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] reconcile-projects failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "backfill-spaces": {
    // One-shot space stamping for EXISTING rows (#642 AC-14; the #332
    // `backfill-privacy` command generalized — the legacy spelling resolves
    // here via resolveCommandAlias, flags identical): every still-SHARED row
    // whose source_agent matches a space's members, or whose stored
    // workspace_path matches a space's pattern, flips to that space; an
    // already-stamped row NEVER moves. Mirrors `dedup`/`reconcile-projects`:
    // dry-run default, --apply explicit (backup + capture lock + ONE
    // transaction); flags parsed here, the runner lives in
    // backfill-privacy.ts so this switch stays thin.
    const args = process.argv.slice(3);
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] backfill-spaces: --db requires a path value");
      process.exit(1);
    }
    const backfillOptions = { apply: args.includes("--apply"), dbPath };
    import("./backfill-privacy.js").then(({ runBackfillSpaces }) => {
      runBackfillSpaces(backfillOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] backfill-spaces failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "confidential": {
    // #609: mark/unmark a workspace folder confidential via the local
    // .hicortex-confidential marker file; the nightly's marker walk reads the
    // file at the next capture. #616: the marker key is provisioned in ONE
    // command — no local key → fetch it from the server (or generate +
    // register one there); --key <value> rotates (PUTs the new value).
    // Precedent: backfill-privacy (thin switch, runner in its own module).
    const args = process.argv.slice(3);
    const off = args.includes("--off");
    let key: string | undefined;
    try {
      key = readValueFlag(args, "--key");
    } catch {
      console.error("[hicortex] confidential: --key requires a value");
      process.exit(1);
    }
    // Positional path: the first bare arg that is not a --key value pair.
    const pathArg = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--key");
    import("./confidential-marker.js").then(({ runConfidentialCommand }) => {
      runConfidentialCommand({ path: pathArg, off, key }).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] confidential failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "space": {
    // #642 AC-13 + #662: space management against the admin API — the SAME
    // endpoints the console's Spaces overlay drives (one API, two
    // interfaces). `space list|create|edit|rename|delete|assign|unassign`
    // and the #668 `space archive|unarchive` are the explicit forms (every
    // write applies live on the server — no
    // config.json edit, no restart); ANY other argv[3] is a SPACE NAME — the
    // one-command form that assigns the CURRENT workspace (its #600 sanitized
    // basename as the agent id). Bare `space` prints the usage. The runner
    // owns URL/token resolution + authed fetch (the identity-cli layout);
    // this stays thin.
    const args = process.argv.slice(3);
    import("./spaces-cli.js").then(({ runSpacesCommand, SpacesCliError }) => {
      runSpacesCommand(args).catch((err) => {
        if (err instanceof SpacesCliError) console.error(err.message);
        else console.error("[hicortex] space command failed:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
    }).catch((err) => {
      console.error("[hicortex] space command failed:", err);
      process.exit(1);
    });
    break;
  }

  case "exclude": {
    // #669: the excluded list — folders and agents that are never part of
    // memory. The same API the console will drive, over HTTP in both modes
    // (like `space`); the runner owns resolution, the authed fetch and the
    // wording, this stays thin.
    const args = process.argv.slice(3);
    import("./exclude-cli.js").then(({ runExcludeCommand, ExcludeCliError }) => {
      runExcludeCommand(args).catch((err) => {
        if (err instanceof ExcludeCliError) console.error(err.message);
        else console.error("[hicortex] exclude command failed:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
    }).catch((err) => {
      console.error("[hicortex] exclude command failed:", err);
      process.exit(1);
    });
    break;
  }

  case "sweep-volatile": {
    // One-shot store sweep of volatile GH-status/version rows (#489,
    // deliverable iii): reuses the distill path's deterministic gate over the
    // stored corpus. Mirrors `dedup`: dry-run default, --apply explicit
    // (backup first, absorb — never delete, volatile_sweep_log audit trail).
    const args = process.argv.slice(3);
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] sweep-volatile: --db requires a path value");
      process.exit(1);
    }
    const sweepOptions = { apply: args.includes("--apply"), dbPath };
    import("./sweep-volatile.js").then(({ runSweepVolatile }) => {
      runSweepVolatile(sweepOptions).catch((err) => {
        console.error(err instanceof Error ? err.message : `[hicortex] sweep-volatile failed: ${err}`);
        process.exit(1);
      });
    });
    break;
  }

  case "purge-test-memories": {
    // #665 item 2b: remove the memories scheduled validation / test runs left
    // in the store — timestamp-shaped agent names ONLY (a bare number such as
    // `claude-code/7` is a real agent and never matches). Mirrors `dedup`:
    // dry-run default, --apply explicit (capture lock → backup → ONE
    // transaction, verified before commit), plus `--confirm <token>` — the
    // token the dry run prints, binding the deletion to the list the
    // operator saw. Flags parsed here, the runner lives in
    // purge-test-memories.ts so this switch stays thin.
    const args = process.argv.slice(3);
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] purge-test-memories: --db requires a path value");
      process.exit(1);
    }
    let confirmToken: string | undefined;
    try {
      confirmToken = readValueFlag(args, "--confirm");
    } catch {
      console.error(
        "[hicortex] purge-test-memories: --confirm requires a value — run the dry run first " +
          "(`hicortex purge-test-memories`) and pass the token it prints"
      );
      process.exit(1);
    }
    const purgeOptions = { apply: args.includes("--apply"), dbPath, confirmToken };
    import("./purge-test-memories.js").then(({ runPurgeTestMemories, PurgeRefusedError }) => {
      runPurgeTestMemories(purgeOptions).catch((err) => {
        // A refusal carries a complete, actionable message (and the true
        // "nothing was changed") — print that alone; anything else is a bug.
        if (err instanceof PurgeRefusedError) console.error(err.message);
        else console.error(err instanceof Error ? err.message : `[hicortex] purge-test-memories failed: ${err}`);
        process.exit(1);
      });
    }).catch((err) => {
      console.error("[hicortex] purge-test-memories failed:", err);
      process.exit(1);
    });
    break;
  }

  case "history": {
    // Rewrite history: audit + one-command rollback (#384). Listing is
    // read-only; --rollback mutates (restores prior content/status and
    // un-absorbs triggers). Mirrors `dedup`: flags parsed here, the runner
    // (config load + DB open + print/rollback + close) lives in
    // reconsolidation.ts so this switch stays thin.
    const args = process.argv.slice(3);
    let rollbackId: number | undefined;
    try {
      const raw = readValueFlag(args, "--rollback");
      if (raw !== undefined) {
        rollbackId = parseInt(raw, 10);
        if (isNaN(rollbackId)) {
          console.error("[hicortex] history: --rollback requires a numeric history row id");
          process.exit(1);
        }
      }
    } catch {
      console.error("[hicortex] history: --rollback requires a history row id (see `hicortex history <memory-id>`)");
      process.exit(1);
    }
    let dbPath: string | undefined;
    try {
      dbPath = readValueFlag(args, "--db");
    } catch {
      console.error("[hicortex] history: --db requires a path value");
      process.exit(1);
    }
    const positional = args.filter((a) => !a.startsWith("-") && a !== dbPath);
    const memoryId = positional[0];
    const historyOptions = { dbPath, memoryId, rollbackId };
    import("./reconsolidation.js").then(({ runHistoryCommand }) => {
      runHistoryCommand(historyOptions)
        .then((code) => process.exit(code))
        .catch((err) => {
          console.error(err instanceof Error ? err.message : `[hicortex] history failed: ${err}`);
          process.exit(1);
        });
    }).catch((err) => {
      console.error("[hicortex] history failed:", err);
      process.exit(1);
    });
    break;
  }

  case "identity": {
    // Standing identity layer edit surface (spec §6; renamed from context in
    // 0.18 #264): show|edit against the configured server. The dashboard's
    // Customization drawer is the primary surface (#659); this remains for
    // headless boxes. The legacy `context` command is
    // kept as a hidden backcompat alias via resolveCommandAlias so old scripts
    // and muscle memory keep working.
    const args = process.argv.slice(3);
    import("./identity-cli.js").then(({ runIdentityCommand, IdentityCliError }) => {
      runIdentityCommand(args).catch((err) => {
        if (err instanceof IdentityCliError) console.error(err.message);
        else console.error("[hicortex] identity command failed:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
    });
    break;
  }

  case "lease": {
    // #688 step 4 (PR N): the HIDDEN alias over the license family — the
    // same runner, the same exit table, and the word itself in no help text
    // and no output. Kept as its own case (not folded into resolveCommandAlias)
    // so the alias module stays the one file that owns it.
    const args = process.argv.slice(3);
    import("./lease-cli.js").then(({ runLeaseCommand, LeaseCliError }) => {
      runLeaseCommand(args).then((code) => {
        if (code !== 0) process.exitCode = code;
      }).catch((err) => {
        if (err instanceof LeaseCliError) console.error(err.message);
        else console.error("[hicortex] license command failed:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
    });
    break;
  }

  case "license": {
    // #688 step 4 (PR M): the `license` family starts with `check-in` — one
    // attempt by hand, the same single attempt the daemon's daily timer
    // makes. The exit codes are a script's contract: 0 a verified reply was
    // applied, 1 no attempt was made, 2 a verified refusal, 3 no verified
    // reply. The runner owns the attempt and its wording
    // (checkin-client.ts); this stays thin.
    const args = process.argv.slice(3);
    import("./license-cli.js").then(({ runLicenseCommand, LicenseCliError }) => {
      runLicenseCommand(args).then((code) => {
        if (code !== 0) process.exitCode = code;
      }).catch((err) => {
        if (err instanceof LicenseCliError) console.error(err.message);
        else console.error("[hicortex] license command failed:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
    });
    break;
  }

  case "telemetry": {
    // Transparency surface: reports what anonymous telemetry sends. Read-only
    // by design — opting out is a deliberate config/env edit (0.15.1).
    import("./telemetry-cli.js").then(({ runTelemetryCommand }) => {
      runTelemetryCommand(process.argv.slice(3));
    }).catch((err) => {
      console.error("[hicortex] telemetry command failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
    break;
  }

  case "status":
    import("./status.js").then(({ runStatus }) => {
      runStatus().catch((err) => {
        console.error("[hicortex] Status failed:", err);
        process.exit(1);
      });
    });
    break;

  case "stay-on-029":
    // #799: the way back to the newest 0.29.x. ONE call into the ONE
    // exported function (runStayOn029) — the command itself does nothing
    // the function does not do (pinned by test).
    import("./stay-on-029.js").then(({ runStayOn029 }) => {
      runStayOn029().then((code) => {
        if (code !== 0) process.exitCode = code;
      }).catch((err: unknown) => {
        console.error("[hicortex] stay-on-029 failed:", err);
        process.exitCode = 1;
      });
    });
    break;

  case "uninstall":
    import("./uninstall.js").then(({ runUninstall }) => {
      runUninstall()
        .then((code) => {
          if (code !== 0) process.exitCode = code; // same discipline as init
        })
        .catch((err) => {
        console.error("[hicortex] Uninstall failed:", err);
        process.exit(1);
      });
    });
    break;

  case "recall-hook":
    // CC UserPromptSubmit + SessionStart hook: pushed recall index (#192).
    // Reads the CC hook payload from stdin, POSTs to the server, prints the
    // index block (UserPromptSubmit) or resets session dedup (SessionStart).
    // Fail-soft — any error = silent exit 0, never blocks a CC session.
    import("./recall-hook-cli.js").then(({ runRecallHook }) => {
      runRecallHook()
        .then(() => process.exit(0))
        .catch(() => process.exit(0));
    }).catch(() => process.exit(0));
    break;

  case "learnings-identity": {
    // CC SessionStart hook: fetch identity + lessons from the configured server
    // and print a Markdown block to stdout. Canonical command name since #264;
    // the legacy `lessons-context` subcommand is kept as a backcompat alias via
    // resolveCommandAlias so existing installed hooks keep working. Fail-soft —
    // any error = silent exit 0 so a broken hook never blocks a CC session.
    import("./learnings-identity.js").then(({ fetchLessonsIdentity }) => {
      fetchLessonsIdentity()
        .then((block) => {
          if (block) process.stdout.write(block + "\n");
          process.exit(0);
        })
        .catch(() => process.exit(0));
    }).catch(() => process.exit(0));
    break;
  }

  default:
    console.log(`Hicortex — Human-like memory for self-improving AI agents

Usage: hicortex <command> [options]

Commands:
  --version       Print the package version and exit
  server          Start the MCP HTTP/SSE server (server mode)
  mcp             Speak MCP over stdio (bridge to the local daemon or HICORTEX_SERVER_URL)
  init            Set up Hicortex (server mode, local DB + daemon)
                  Scaffolds 5 editable default memory domains (Work, Personal,
                  People, Health, Finance) in ~/.hicortex/config.json
  init --server <url>  Set up as client (remote server)
  init --server <url> --token-file <path> | --token-stdin
                        Client mode: the server's auth token from a file or from stdin —
                        never a --token <value> argument (argv leaks into shell history
                        and process lists); the token is never printed
  init --agent-name <name>  Opt in to a per-agent identity id (default: unset — shared global identity)
                            Pass --agent-name "" to clear it back to global
  init --repair-config  Recover from a malformed ~/.hicortex/config.json: move it to
                        config.json.corrupt-<timestamp> and rebuild. Nothing is deleted.
                        Mints a NEW authToken — every thin client must be updated.
  init --clients <list>  Only these harnesses are set up: a comma list of claude-code, hermes,
                        pi, opencode, openclaw (Claude Code included only when listed).
                        Default: every detected harness + Claude Code
  init plan       Read-only: what an install finds, the questions it asks with their options,
                  and the answers-file format — for an agent driving the install (#670)
  init apply --answers <file> | -   Install from the answers (a JSON file; - reads stdin).
                        Nothing is written while an answer is open or contradictory
                        (OPEN lines, exit 2). Non-secret answers may be flags — --mode,
                        --server, --model-choice, --ollama-model, --base-url, --llm-model,
                        --clients, --claude-desktop — and flags override the file.
                        Secrets ride ONLY in the file: there is no --api-key and no --token
                        value flag (both are refused)
  doctor          Prove the install WORKS, not merely that it is configured: the server
                  reachable, the model answers (one small real call), the nightly scheduled
                  (enabled AND active), the store readable, every harness chosen at install
                  connected. Read-only — never repairs, never changes config, never restarts
                  anything. Exit 0 healthy / 2 degraded (a warning, e.g. a client's unscheduled
                  nightly) / 1 broken (a required check failed). --json: one JSON document
                  on stdout
  nightly         Run nightly denoise + capture + consolidate
  relink          Resumable link-discovery pass over the ENTIRE corpus (server mode)
  dedup           Cluster + merge near-duplicate memories (server mode; dry run by default)
  reconcile-projects  Canonicalize existing project labels (server mode; dry run by default)
  purge-test-memories  Remove memories left by scheduled test/validation runs (server mode;
                    dry run by default — --apply --confirm <token> deletes; backup first)
  backfill-spaces  Stamp history by space assignment — members + path patterns, per space
                    (#642; server mode; dry run by default — --apply executes: backup +
                    capture lock + stamp; never moves an already-stamped row)
                    (alias: backfill-privacy — the pre-#642 name, kept for backcompat)
  confidential    Mark a workspace folder confidential via a local marker file
                    (#616: the marker carries the server's confidentialMarkerKey,
                    provisioned by this very command — fetched from the server,
                    or generated + registered there on first use; --key <value>
                    rotates); confidential [path] writes, --off [path] removes
  space           Manage spaces — private memory pools (#642)
                    space list                       spaces, members, counts, unassigned agents
                    space create <id> --name <n>     create a space (applies live, no restart)
                    space edit <id> [flags]          edit name / paths / privacy line (applies live)
                    space rename <old> <new>         rename a space's id (re-stamps its rows, backup first)
                    space delete <id> --move|--delete delete a space (memories to the shared pool, or removed)
                    space archive <id>                freeze a space: memories stay, invisible to every agent (#668)
                    space unarchive <id>              restore an archived space: visible again, consolidation resumes
                    space assign <agent> <space>     add an agent to a space (applies live)
                    space unassign <agent> <space>   remove an agent (it drops to shared-only)
                    space <name>                     inside a workspace: assign it in one command
  exclude         Folders and agents that are never part of memory (#669)
                    exclude list                     what is excluded
                    exclude add <folder>             nothing under <folder> is captured (applies live)
                    exclude add --agent <id>         nothing from this agent is captured
                    exclude remove <folder>|--agent <id>   undo it
  history         Show a memory's rewrite history, or roll one back (server mode)
                  history <id>                List rewrite events (read-only)
                  history --rollback <row>    Undo one rewrite + un-absorb its triggers
  backup          Snapshot the DB + identity + state to a tar.gz (online, WAL-safe)
  classify-domains  Backfill content-based domain tags over the corpus (server mode, needs config.domains)
  classify-types    Backfill episode→fact/decision type tags over the corpus (server mode)
  rescore-importance  Re-judge all memories' importance under the current rubric
                      (server mode; dry run by default — --apply executes; resumable)
  learnings-identity  Fetch identity + lessons and print Markdown to stdout (CC SessionStart hook)
                      (alias: lessons-context — the pre-#264 name, kept for backcompat)
  recall-hook    Pushed recall index for the current prompt (CC UserPromptSubmit/SessionStart hook)
  identity        Standing identity layer (show|edit) against the configured server
                  (alias: context — the pre-0.18 name, kept for backcompat)
  telemetry       Show exactly what anonymous telemetry sends (read-only)
  status          Show current configuration and stats
  uninstall       Remove CC integration (preserves DB)

Options:
  server --port <n>    Port (default: 8787)
  server --host <h>    Bind address (default: 0.0.0.0 — every interface, so remote
                       agents can connect). Remote callers need the auth token;
                       localhost bypasses it
  nightly --dry-run         Preview without changes
  nightly --capture-only    Capture only, skip consolidation (safe to run multiple times/day)
  nightly --consolidate-only  Consolidate only, skip capture (hosted-service per-tenant runs)
  nightly --evict-only      Memory-cap eviction only — pure DB, no capture, no LLM (#317)
  nightly --recapture-window <days>   Re-discover sessions quiet since <days> ago (one-shot #189 recovery)
  nightly --status          Show nightly pipeline health
  relink --dry-run          Discovery + counts only, zero writes, cursor untouched
  relink --batch <n>        Memories per batch (default: 200)
  relink --reset            Restart from the beginning (ignore saved cursor)
  dedup --apply             Execute the merge (default: dry run, report only)
                            Losers are absorbed — hidden from recall, kept as
                            evidence (fetchable by id; dedup_log audit) — not deleted
  dedup --threshold <t>     Override the threshold for one run (default: the
                            release-managed calibration ceiling, 0.92)
  dedup --db <path>         DB path override (defaults to the configured DB)
  reconcile-projects --apply  Execute the project renames (default: dry run, report only)
                             Backup first; renames memories + distill_queue only
  reconcile-projects --db <path>  DB path override (defaults to the configured DB)
  purge-test-memories            Dry run by default: list every timestamp-shaped test source (memories,
                             lessons, queued segments, date range) and print a confirm token — zero writes
  purge-test-memories --apply --confirm <token>  Delete them: capture lock → backup (<home>/backups/
                             pre-purge-test-memories-<ISO>.tar.gz) → ONE transaction, verified before commit;
                             refuses without the token the dry run printed
                             ONLY <harness>/<YYYY> and <harness>/<YYYYMMDD>T<HHMM> names are selected —
                             a bare number (claude-code/7) is a real agent and never matches; refuses if a
                             candidate is in a private/confidential space or is an observed agent
  purge-test-memories --db <path>  DB path override (defaults to the configured DB)
  backfill-spaces --apply   Execute the stamps (default: dry run, report only)
                             Backup + capture lock first; stamps memories + distill_queue
                             shared → space ONLY (per-space member rosters + path patterns
                             over the stored workspace_path); an already-stamped row NEVER
                             moves (no demotion, no space→space); NULL-path rows are never
                             path-matched
  backfill-spaces --db <path>  DB path override (defaults to the configured DB)
                             (the legacy 'backfill-privacy' spelling remains as a hidden alias)
  confidential [path]       Mark a folder confidential — writes .hicortex-confidential carrying
                             the server's confidentialMarkerKey at its root (default path: cwd).
                             ONE command, no manual key mirroring (#616): no local key → fetch
                             the server's, or generate + register one there on first use; the
                             fetched/generated key is saved into ~/.hicortex/config.json for
                             offline reuse. An env (HICORTEX_CONFIDENTIAL_MARKER_KEY) or config
                             key already on this machine is used as-is, no server contact.
                             Refuses when no key exists AND no server is reachable (an
                             unvalidated marker would be inert). A marked parent covers child
                             workspaces; unmarking never demotes already-captured memories
  confidential --key <v> [path]  ROTATION: register <v> as the server's confidentialMarkerKey
                             (PUT), save it locally, write the marker — markers carrying a
                             previous key then stamp standard. The server refuses (409) while
                             its HICORTEX_CONFIDENTIAL_MARKER_KEY env override is set
  confidential --off [path]  Remove the marker (succeeds when absent; no key needed, no network)
  space list                 Every configured space (members, memory counts, llm posture) plus the
                             observed agents assigned to no space (#642)
  space create <id> --name <n>  Create a space (#662; optional --members a,b --paths p1,p2
                             --privacy-line <s>) — applies live, no restart
  space edit <id> [flags]    Edit a space's display name / paths / privacy line (--name <n>
                             --paths p1,p2 --privacy-line <s> --clear-privacy-line; ≥ 1 flag)
  space rename <old> <new>   Rename a space's id — re-stamps its memory + queue rows (a backup is
                             taken first); the target must be a free id
  space delete <id> --move|--delete  Delete a space: --move sends its memories to the shared pool
                             (add --confirm-expose to confirm every agent will see them), --delete
                             removes them; a backup is taken first
  space archive <id>         Freeze a space (#668): its memories stay exactly as they are but become
                             invisible to every agent and leave the nightly consolidation; its members move
                             to the shared pool; nothing is deleted or moved; a backup is taken first
  space unarchive <id>       Restore an archived space (#668): its memories are visible to its members
                             again, the members move back in, consolidation resumes; a backup is taken first
  space assign <agent> <space>   Add an agent to a space (writes the server's config, applies live)
  space unassign <agent> <space> Remove an agent from a space (it drops to shared-only; already-
                                 captured memories stay stamped)
  space <name>               Run INSIDE a workspace: assigns THIS workspace (its folder name, the
                             #600 agent grammar) to space <name> — the one-command form. Every
                             space write applies live — no config.json edit, no restart
  history --rollback <row>  Roll back history row <row>: restores prior content/status, un-absorbs triggers
  history --db <path>       DB path override (defaults to the configured DB)
  backup --out <dir>        Write the artifact into <dir> as hicortex-<ISO>.tar.gz (default: <home>/backups)
  backup --stdout           Stream the tar.gz to stdout (offsite pipe: hicortex backup --stdout | rclone rcat …)
  classify-domains --all    Reclassify every memory (default: only NULL/stale-domain rows)
  classify-domains --batch <n>  Memories per batch (default: 200)
  classify-domains --reset  Restart from the beginning (ignore saved cursor)
  classify-types --all      Reclassify every memory (default: only episodes)
  classify-types --batch <n>  Memories per batch (default: 200)
  classify-types --reset    Restart from the beginning (ignore saved cursor)
  rescore-importance --apply  Execute the importance backfill (default: dry run, report only)
                             Takes a DB backup first; resumable via a state.json cursor
  rescore-importance --batch <n>  Rows per invocation (default: 500; LLM calls are 10 rows each)
  rescore-importance --reset    Restart from the beginning (ignore saved cursor)
  identity show [name]      Print all identity sections, or just <name> (raw, pipeable)
  identity edit <name>      Edit a section in $EDITOR; PUT only if changed
  identity … --agent <id>   Target a per-agent scope instead of the global set
  (the legacy 'context' command remains as a hidden alias for 'identity')

Examples:
  npx @gamaze/hicortex server
  npx @gamaze/hicortex init
  npx @gamaze/hicortex nightly --status
  npx @gamaze/hicortex init --server https://myserver.example.com
  npx @gamaze/hicortex status`);
    process.exit(command ? 1 : 0);
}
