/**
 * #762a — the WRITE GUARD: writes caused by a page on another origin are
 * refused. Stands before the authentication middleware and before every
 * route, so nothing downstream of a refusal runs.
 *
 * WHY IT EXISTS: the daemon skips authentication for connections from the
 * machine's own loopback address, and a browser connects from loopback — so
 * a page the user visits can send requests as if it were a local program.
 * The browser only lets such a page send a request without asking first
 * when the request is "simple", and the guard judges exactly the requests a
 * page can cause: every method that is not a read.
 *
 * THE RULE, decided in this order (each line one step, each with its
 * reason):
 * 1. GET, HEAD or OPTIONS → pass. Reads are out of scope by ruling.
 * 2. An Origin on the operator's allowlist → pass, BEFORE the browser's
 *    verdict. The operator named that origin explicitly, it is a documented
 *    feature, and nobody outside gets onto that list.
 * 3. A Sec-Fetch-Site header — the browser's own verdict, written before
 *    any proxy sees the request, which a page cannot set: same-origin
 *    passes. Everything else is refused: cross-site, same-site, none, and
 *    any value the guard does not know.
 * 4. No Sec-Fetch-Site (a program, or a browser too old to send it): no
 *    Origin → pass. A browser always sends an Origin on a cross-origin
 *    write, so a write without one did not come from a page on another
 *    site; it came from a program on this machine or a remote program. An
 *    Origin that is the request's own origin → pass. Anything else →
 *    refuse.
 *
 * "Own origin": the Origin header parses as an http or https URL and its
 * host (name and port, lowercased) equals the Host header's authority
 * normalized the same way — the scheme is not compared, because a proxy in
 * front may terminate TLS. If either does not parse, the origin is not its
 * own. (`Origin: null` is never its own.)
 *
 * SELF-CONTAINED ON PURPOSE: this module imports nothing but express types
 * and Node's built-ins, so the fix carries by hand to a release line that
 * does not have main's work. It adds no configuration read — the guard
 * reuses the corsAllowedOrigins array startServer already computes.
 */

import type express from "express";

/** The guard's verdict — every pass names WHY, every refusal names the
 *  reason (the warn line and the tests speak these names). */
export type WriteVerdict =
  | { ok: true; by: "not-a-write" | "no-browser-mark" | "same-origin" | "own-origin" | "allowlisted" }
  | { ok: false; reason: "cross-site" | "same-site" | "no-context" | "unknown-mark" | "foreign-origin" };

/**
 * Judge one request. Pure — no request object, no I/O, so the whole matrix
 * is testable without a listener. `origin`, `host` and `fetchSite` are the
 * request's headers (absent → undefined); `allowedOrigins` is the array the
 * operator configured (`corsAllowedOrigins`), compared EXACTLY, as the CORS
 * middleware compares it.
 */
export function judgeWrite(
  input: { method: string; origin?: string; host?: string; fetchSite?: string },
  allowedOrigins: readonly string[],
): WriteVerdict {
  // 1. Reads are out of scope by ruling.
  const method = input.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true, by: "not-a-write" };
  }

  // 2. The operator's allowlist, BEFORE the browser's verdict: the operator
  //    named that origin explicitly, and nobody outside gets onto the list.
  if (input.origin !== undefined && allowedOrigins.includes(input.origin)) {
    return { ok: true, by: "allowlisted" };
  }

  // 3. The browser's own verdict, which a page cannot set: same-origin
  //    passes, everything else is refused.
  if (input.fetchSite !== undefined) {
    if (input.fetchSite === "same-origin") return { ok: true, by: "same-origin" };
    if (input.fetchSite === "cross-site") return { ok: false, reason: "cross-site" };
    if (input.fetchSite === "same-site") return { ok: false, reason: "same-site" };
    if (input.fetchSite === "none") return { ok: false, reason: "no-context" };
    return { ok: false, reason: "unknown-mark" };
  }

  // 4. No browser verdict (a program, or a browser too old to send one). A
  //    browser always sends an Origin on a cross-origin write, so a write
  //    without one did not come from a page on another site; it came from a
  //    program on this machine or a remote program.
  if (input.origin === undefined) return { ok: true, by: "no-browser-mark" };
  if (isOwnOrigin(input.origin, input.host)) return { ok: true, by: "own-origin" };
  return { ok: false, reason: "foreign-origin" };
}

/** True when the Origin header is the request's own origin (see the module
 *  header: http/https, host name and port equal, scheme aside, both sides
 *  parseable; `Origin: null` never). */
function isOwnOrigin(origin: string, host: string | undefined): boolean {
  if (origin === "null" || host === undefined || host === "") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  // URL.host is already lowercase and carries the port unless it is the
  // scheme's default — the same shape a Host header carries.
  const originHost = parsed.host;
  const requestHost = host.trim().toLowerCase();
  return originHost !== "" && originHost === requestHost;
}

/** The refusal body's one sentence: what was refused and the one setting
 *  that legitimately crosses origins. */
const REFUSAL_ERROR =
  "A page on another origin may not write to this server; a console served through a proxy on another origin needs its origin in the server's corsAllowedOrigins setting.";

/** Once per process: a misconfigured console refuses every write, and the
 *  line must say so once, not per request (the daemon's existing
 *  once-per-process idiom). */
let warnedWriteRefused = false;

function warnWriteRefused(method: string, path: string, reason: string): void {
  if (warnedWriteRefused) return;
  warnedWriteRefused = true;
  // Method, path and the verdict's reason ONLY — never a header's value
  // (an Origin or Host a page controls is not echoed into the log).
  console.warn(`[hicortex] write refused: ${method} ${path} (${reason}) — a page on another origin may not write to this server`);
}

/**
 * The middleware. Refusals answer 403 with the one-sentence JSON body and
 * stop the chain — nothing downstream runs (the guard stands before the
 * authentication middleware and before every route). Passes call `next()`
 * untouched: the request continues exactly as before, authentication
 * included.
 */
export function createWriteGuard(allowedOrigins: readonly string[]): express.RequestHandler {
  return (req, res, next) => {
    const rawFetchSite = req.headers["sec-fetch-site"];
    const verdict = judgeWrite(
      {
        method: req.method,
        origin: req.headers.origin,
        host: req.headers.host,
        fetchSite: Array.isArray(rawFetchSite) ? rawFetchSite[0] : rawFetchSite,
      },
      allowedOrigins,
    );
    if (verdict.ok) {
      next();
      return;
    }
    warnWriteRefused(req.method, req.path, verdict.reason);
    res.status(403).json({ error: REFUSAL_ERROR });
  };
}
