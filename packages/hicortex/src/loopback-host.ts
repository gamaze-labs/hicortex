/**
 * #762b — the loopback HOST test: the token-less access answers only to a
 * loopback address. The auth middleware's loopback bypass looked only at the
 * CONNECTION's address, and a browser connects from loopback — so a site
 * NAME made to point at loopback counted as same-origin and reached
 * everything, including the route that answers the connection token (#584).
 * The bypass therefore also demands that the request's own `Host` header be
 * a loopback form; this predicate decides what that means.
 *
 * TRUE, and only then:
 * - the header is absent — a program may omit it; a browser never does;
 * - `localhost`, any letter case, with or without a port;
 * - `127.x.y.z` — exactly four decimal groups, each 0 to 255 with no
 *   leading zero, the first group exactly `127` — with or without a port;
 * - `[::1]`, with or without a port.
 *
 * Everything else is FALSE: a machine name, a name that merely RESOLVES to
 * loopback (the name is not a loopback form; resolution is the resolver's
 * business, not the server's), `localhost.` with a trailing dot,
 * `sub.localhost`, `localhost.example.com`, `127.0.0.1.example.com`, the
 * shorthands `127.1`, `0x7f.0.0.1` and `0177.0.0.1`, `0.0.0.0`, `::1`
 * without its brackets, an empty value, a port that is not a port, and
 * anything that does not parse. Deliberately SYNTACTIC: no DNS, no network —
 * a name that resolves to loopback but is spelled like a name is refused.
 *
 * A same-box proxy that forwards the public name is caught by this and needs
 * the token — the intended behaviour; the console reaches the server as
 * `localhost` (or a loopback address), which is what the bundled setup uses.
 *
 * SELF-CONTAINED ON PURPOSE: this module imports nothing at all (pure string
 * work), so the fix carries by hand to a release line that does not have
 * main's work.
 */

/**
 * One decimal group of an IPv4 address: 0 to 255, no leading zero. `0` alone
 * is the only form a zero may take; `00` and `01` are shorthands browsers
 * may normalize differently than the server would, so they are refused
 * rather than guessed at.
 */
function isOctet(value: string): boolean {
  if (!/^\d{1,3}$/.test(value)) return false;
  if (value.length > 1 && value.startsWith("0")) return false;
  return Number(value) <= 255;
}

/** A port as HTTP writes it: one to five digits, at most 65535. A colon with
 *  nothing after it is not a port, and neither is anything alphanumeric. */
function isPort(value: string): boolean {
  if (!/^\d{1,5}$/.test(value)) return false;
  return Number(value) <= 65535;
}

/**
 * True when the `Host` header is a loopback form (see the module header for
 * the rule and its reasons). Pure — no request object, no I/O — so every
 * form is testable without a listener, and the middleware stays a one-line
 * caller.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  // Absent: a program may omit the header; a browser never does (an HTTP/1.1
  // request from a browser always carries one).
  if (host === undefined) return true;
  const value = host.trim();
  if (value === "") return false;

  // Split off the port at the LAST colon — but a bracketed IPv6 literal ends
  // in "]" and carries its colons inside the brackets, so it is never split
  // there. `::1` WITHOUT brackets therefore splits ("::1" → name ":" port
  // "1"), and the bare ":" matches no accepted form: refused, as ruled.
  let name = value;
  let port: string | undefined;
  if (!value.endsWith("]")) {
    const at = value.lastIndexOf(":");
    if (at !== -1) {
      name = value.slice(0, at);
      port = value.slice(at + 1);
    }
  }
  if (port !== undefined && !isPort(port)) return false;

  if (name === "[::1]") return true;
  if (name.toLowerCase() === "localhost") return true;
  const groups = name.split(".");
  if (groups.length !== 4 || groups[0] !== "127") return false;
  return isOctet(groups[1]) && isOctet(groups[2]) && isOctet(groups[3]);
}
