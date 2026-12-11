/**
 * #752 — the ONE request path for every HTTP client of the package: a
 * redirect is REFUSED. The fetch default is to follow, and on a 307/308 the
 * request BODY is re-sent wherever the redirect points — the denoised
 * session text, the user's prompts, the identity text, the marker key, a
 * configured licence key. (The bearer token does NOT leave the origin: the
 * implementation deletes it on a cross-origin redirect. The bodies do.)
 *
 * `redirect: "manual"` plus a status check of our own, so the failure is
 * classified by OUR code and never by a library's private message string.
 * Any 3xx answer throws {@link RedirectedError}.
 *
 * WHAT THE ERROR MAY CARRY: the CONFIGURED address (ours, trusted) and the
 * status. WHAT IT MAY NEVER CARRY — logged, in a message, anywhere: the
 * `Location` value, the response's headers, any body. The `Location` is
 * chosen by whoever answered and can carry anything; with "manual" it is
 * readable even cross-origin, so not reading it is a discipline this module
 * exists to keep.
 *
 * The caller's options spread unchanged — a `signal`, headers, a body, and
 * the `dispatcher` the two undici paths in llm.ts pass — so no call site
 * changes shape. Those paths call undici's OWN fetch: they hand it in as
 * `opts.fetch` (one status check, one error type).
 */

/** What the configured address is used as — the error's message names it. */
export type RedirectTargetKind = "server" | "model";

/**
 * #752 fix rounds 1–2 — the address the error NAMES: the ORIGIN ONLY of the
 * configured base — scheme://host[:port] — the same rule in both halves of
 * this change. NEVER the base's path (a path prefix included: a base with a
 * prefix stays SUPPORTED for the requests themselves, only the echo is
 * trimmed), never a query, never any user:password@ part, never a fragment;
 * and the request's own path and query never enter either (the query of a
 * search is the user's own prompt). An address that does not parse is named
 * without being echoed — a fixed phrase, nothing of the string repeated.
 */
function namedAddress(url: string, base: string | undefined): { ok: true; address: string } | { ok: false } {
  try {
    return { ok: true, address: new URL(base ?? url).origin };
  } catch {
    return { ok: false };
  }
}

/** A redirect answered the request; nothing was re-sent anywhere. Carries the
 *  ORIGIN of the CONFIGURED address — scheme://host[:port] and nothing else —
 *  and the status: never the base's path, query or userinfo, never the
 *  `Location` value, never the request's own path or query. */
export class RedirectedError extends Error {
  readonly url: string;
  readonly status: number;

  constructor(url: string, status: number, kind: RedirectTargetKind = "server", base?: string) {
    const what = kind === "model" ? "model endpoint" : "server address";
    const named = namedAddress(url, base);
    const sentence = named.ok
      ? `The configured ${what} \`${named.address}\` answered with a redirect (status ${status}). Set the ${what} to the final address.`
      : `The configured ${what} answered with a redirect (status ${status}) and its address could not be read as a URL. Set the ${what} to the final address.`;
    super(sentence);
    this.name = "RedirectedError";
    this.url = named.ok ? named.address : "";
    this.status = status;
  }
}

/** The standard request options, plus the `dispatcher` undici's own fetch
 *  takes (it rides the spread; the global fetch ignores it). */
export type NoRedirectInit = RequestInit & { dispatcher?: unknown };

/** The helper's own knobs: which fetch implementation to call (the two undici
 *  paths in llm.ts pass undici's own — its RequestInit differs structurally
 *  from the global one, hence the loose parameter types here; the helper
 *  itself is typed at its own boundary), and what the configured address is
 *  used as (a model endpoint's message says so). */
export interface NoRedirectOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch?: (url: any, init?: any) => Promise<any>;
  kind?: RedirectTargetKind;
  /** The CONFIGURED base (the package's `serverUrl`, a target's `baseUrl`, a
   *  plugin's `cfg.serverUrl`). The error names its ORIGIN only — scheme,
   *  host, port — instead of the request's own URL. Absent for the model
   *  endpoints: those name their origin too. */
  base?: string;
}

/**
 * Fetch, refusing a redirect: the caller's options plus `redirect: "manual"`,
 * then the status check — any 3xx is {@link RedirectedError} naming the
 * CONFIGURED address and the status. Everything else (a network error, a
 * timeout, a plain answer) behaves exactly as the caller's fetch did.
 */
export async function fetchNoRedirect(
  url: string,
  init: NoRedirectInit = {},
  opts: NoRedirectOptions = {},
): Promise<Response> {
  const call = (opts.fetch ?? fetch) as (u: string, i: NoRedirectInit) => Promise<Response>;
  const response = await call(url, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) throw new RedirectedError(url, response.status, opts.kind, opts.base);
  return response;
}
