import { isIP } from "node:net";
import { BROWSER_EXTENSION_ORIGIN } from "@webmux/api-contract";

/** Interface the server binds unless `WEBMUX_HOST` says otherwise. */
export const DEFAULT_BIND_HOST = "127.0.0.1";

const ALL_INTERFACES: readonly string[] = ["0.0.0.0", "::"];

export type BindHost = { ok: true; hostname: string; exposed: boolean } | { ok: false; error: string };

/** The interface `WEBMUX_HOST` asks for. The CLI and the agent hooks always call the server on loopback,
 *  so an address that leaves loopback out would break both. */
export function resolveBindHost(raw: string | undefined): BindHost {
  const hostname = raw?.trim() || DEFAULT_BIND_HOST;
  const exposed = ALL_INTERFACES.includes(hostname);
  if (exposed || hostname === DEFAULT_BIND_HOST) return { ok: true, hostname, exposed };
  return {
    ok: false,
    error: `WEBMUX_HOST=${hostname} is not supported: use ${DEFAULT_BIND_HOST} (default), or ${ALL_INTERFACES.join(" or ")} for every interface.`,
  };
}

const LOCAL_HOSTNAME = "localhost";
/** MagicDNS names. Tailscale controls this zone, so nobody can point one of its names at a victim's loopback. */
const TAILNET_SUFFIX = ".ts.net";

export interface AccessHeaders {
  host: string | null;
  origin: string | null;
  forwardedHost: string | null;
}

/** Who may call a route from a browser: the dashboard, or only our browser extension. */
export type AccessCaller = "dashboard" | "browserExtension";

export type AccessDecision = { ok: true } | { ok: false; error: string };

/** Hostnames from a comma-separated `WEBMUX_ALLOWED_HOSTS`. Ports are ignored. */
export function parseAllowedHosts(raw: string | undefined): ReadonlySet<string> {
  const hostnames = new Set<string>();
  for (const entry of (raw ?? "").split(",")) {
    const url = parseHost(entry.trim());
    if (url) hostnames.add(url.hostname);
  }
  return hostnames;
}

/** A `host[:port]` value as a URL, which normalizes its case and default port; null when it is anything else. */
function parseHost(value: string): URL | null {
  if (value === "" || /[/\\?#@\s]/.test(value)) return null;
  return URL.parse(`http://${value}`);
}

function isIpLiteral(hostname: string): boolean {
  return isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
}

/** Whether a hostname is safe from DNS rebinding: an attacker can't make a page's own address one of these. */
function isTrustedHostname(hostname: string, allowedHosts: ReadonlySet<string>): boolean {
  return (
    hostname === LOCAL_HOSTNAME ||
    isIpLiteral(hostname) ||
    hostname.endsWith(TAILNET_SUFFIX) ||
    allowedHosts.has(hostname)
  );
}

/** `host[:port]` without the default port of either scheme: behind a TLS proxy the origin is https, the request http. */
function hostKey(url: URL): string {
  return url.port === "" || url.port === "80" || url.port === "443" ? url.hostname : url.host;
}

function refuseOrigin(origin: string | null): AccessDecision {
  return { ok: false, error: `Origin not allowed: ${origin ?? "(none)"}` };
}

/** Refuse requests other websites make through the user's browser. The Host must be a trusted name, which
 *  stops DNS rebinding, and an Origin (sent with every cross-site write and WebSocket) must be the dashboard's own.
 *  Requests without an Origin, such as the CLI's and the agent hooks', only need the Host. A route of the
 *  browser extension accepts that extension's Origin and nothing else. This does not
 *  authenticate anyone: whoever can reach the port still has full access. */
export function checkAccess(
  headers: AccessHeaders,
  allowedHosts: ReadonlySet<string>,
  caller: AccessCaller = "dashboard",
): AccessDecision {
  const host = parseHost(headers.host ?? "");
  if (!host || !isTrustedHostname(host.hostname, allowedHosts)) {
    return {
      ok: false,
      error: `Host not allowed: ${headers.host ?? "(none)"}. Add it to WEBMUX_ALLOWED_HOSTS to use webmux at this address.`,
    };
  }
  if (caller === "browserExtension") {
    return headers.origin === BROWSER_EXTENSION_ORIGIN ? { ok: true } : refuseOrigin(headers.origin);
  }
  if (headers.origin === null) return { ok: true };

  const origin = URL.parse(headers.origin);
  if (origin) {
    if (hostKey(origin) === hostKey(host)) return { ok: true };
    // A proxy that rewrites Host reports the address the browser used here. Pages can't set it cross-site.
    const forwarded = parseHost(headers.forwardedHost?.split(",")[0]?.trim() ?? "");
    if (forwarded && isTrustedHostname(forwarded.hostname, allowedHosts) && hostKey(origin) === hostKey(forwarded)) {
      return { ok: true };
    }
  }
  return refuseOrigin(headers.origin);
}
