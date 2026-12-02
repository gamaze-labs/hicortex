/**
 * The MCP/REST server's bind defaults — ONE source of truth shared by the
 * server (startServer), the installer's bind disclosure and the CLI help, so
 * the three cannot disagree. #664 found the help claiming `--host` defaulted
 * to 127.0.0.1 while the server bound every interface: the default was an
 * inline literal in startServer with no shared name.
 */

export const DEFAULT_SERVER_PORT = 8787;

/**
 * Every interface, by design: thin clients and remote agents must reach the
 * server. Not an exposure — every route but /health requires the bearer token,
 * and only localhost bypasses it (the marker-gated bypass).
 */
export const DEFAULT_BIND_HOST = "0.0.0.0";

/**
 * How the SAME machine addresses its own server (init's detect(), `doctor`,
 * the harness registrations): the bind host above is what the server LISTENS
 * on — not a connectable address — so loopback is spelled out, from the port.
 */
export const LOOPBACK_SERVER_URL = `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
