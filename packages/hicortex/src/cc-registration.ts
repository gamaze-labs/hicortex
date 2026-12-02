/**
 * ONE reader for the Claude Code MCP registration — shared by init's detect()
 * and `hicortex status` (#664/#670).
 *
 * `claude mcp add` writes ~/.claude.json; init's own fallback (no claude CLI
 * on PATH) and older or hand-managed setups use ~/.claude/settings.json.
 * status read only the latter and could print "CC MCP: not registered" right
 * after init printed "Verified: hicortex MCP registered". Pure on the home
 * dir; a file that is missing, unreadable or malformed is skipped — it must
 * never hide a registration in the other file.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CcMcpRegistration {
  /** A `hicortex` entry exists in either file's mcpServers. */
  registered: boolean;
  /** The entry's url when it has one (an SSE entry; a stdio entry has none). */
  url?: string;
  /** The file the entry was read from. */
  file?: string;
}

/** The two files, in precedence order: the canonical location first. */
export function ccRegistrationFiles(home: string): string[] {
  return [join(home, ".claude.json"), join(home, ".claude", "settings.json")];
}

export function readCcMcpRegistration(home: string): CcMcpRegistration {
  for (const file of ccRegistrationFiles(home)) {
    let servers: unknown;
    try {
      servers = (JSON.parse(readFileSync(file, "utf-8")) as { mcpServers?: unknown }).mcpServers;
    } catch {
      continue; // missing, unreadable or malformed — the other file may still carry it
    }
    if (servers === null || typeof servers !== "object") continue;
    const entry = (servers as Record<string, unknown>).hicortex;
    // A real entry is an object; a bare key with a non-object value is a
    // hand-edit CC will not load, not a registration.
    if (entry === null || typeof entry !== "object") continue;
    const url = (entry as Record<string, unknown>).url;
    return typeof url === "string" ? { registered: true, url, file } : { registered: true, file };
  }
  return { registered: false };
}
