import { describe, expect, it } from "bun:test";
import { BROWSER_EXTENSION_ORIGIN, hubApiPaths } from "@webmux/api-contract";
import { guardRoutes } from "../api-route";
import {
  checkAccess,
  DEFAULT_BIND_HOST,
  parseAllowedHosts,
  resolveBindHost,
  type AccessHeaders,
} from "../domain/access-policy";

function allowed(headers: Partial<AccessHeaders>, allowedHosts = ""): boolean {
  return checkAccess(
    { host: "localhost:5111", origin: null, forwardedHost: null, ...headers },
    parseAllowedHosts(allowedHosts),
  ).ok;
}

describe("checkAccess", () => {
  it.each(["localhost:5111", "LOCALHOST", "127.0.0.1:5111", "[::1]:5111", "100.64.0.1:5111", "vps.tail1234.ts.net"])(
    "accepts a request without an Origin at %s",
    (host) => {
      expect(allowed({ host })).toBe(true);
    },
  );

  it.each([
    null,
    "",
    "evil.example:5111",
    "ts.net.evil.example",
    "evilts.net",
    "localhost.evil.example",
    "a@localhost",
  ])("refuses the host %p", (host) => {
    expect(allowed({ host })).toBe(false);
  });

  it("accepts the dashboard's own origin", () => {
    expect(allowed({ origin: "http://localhost:5111" })).toBe(true);
    expect(allowed({ host: "vps.tail1234.ts.net", origin: "https://vps.tail1234.ts.net" })).toBe(true);
    expect(allowed({ host: "vps.tail1234.ts.net:443", origin: "https://vps.tail1234.ts.net" })).toBe(true);
  });

  it.each(["https://evil.example", "http://localhost:3000", "https://other.tail9999.ts.net", "null", "garbage"])(
    "refuses the foreign origin %s",
    (origin) => {
      expect(allowed({ origin })).toBe(false);
      expect(allowed({ host: "vps.tail1234.ts.net", origin })).toBe(false);
    },
  );

  it("refuses a rebound domain even though its origin matches", () => {
    expect(allowed({ host: "evil.example:5111", origin: "http://evil.example:5111" })).toBe(false);
    expect(allowed({ host: "evil.example:5111", forwardedHost: "localhost:5111" })).toBe(false);
  });

  it("accepts the hosts in WEBMUX_ALLOWED_HOSTS, whatever their port", () => {
    const hosts = " Webmux.example.com , devbox:5112,";
    expect(allowed({ host: "webmux.example.com", origin: "https://webmux.example.com" }, hosts)).toBe(true);
    expect(allowed({ host: "devbox:5111" }, hosts)).toBe(true);
    expect(allowed({ host: "sub.webmux.example.com" }, hosts)).toBe(false);
  });

  it("matches the origin against a trusted X-Forwarded-Host when a proxy rewrites Host", () => {
    const headers = { origin: "https://webmux.example.com", forwardedHost: "webmux.example.com" };
    expect(allowed(headers, "webmux.example.com")).toBe(true);
    expect(allowed(headers)).toBe(false);
  });
});

describe("resolveBindHost", () => {
  it.each([undefined, "", " 127.0.0.1 "])("listens on loopback for %p", (raw) => {
    expect(resolveBindHost(raw)).toEqual({ ok: true, hostname: "127.0.0.1", exposed: false });
  });

  it.each(["0.0.0.0", "::"])("listens on every interface for %s", (raw) => {
    expect(resolveBindHost(raw)).toEqual({ ok: true, hostname: raw, exposed: true });
  });

  it.each(["100.64.0.1", "::1", "devbox"])("refuses %s, which the CLI and agent hooks can't reach", (raw) => {
    expect(resolveBindHost(raw).ok).toBe(false);
  });
});

describe("guardRoutes", () => {
  it("guards method handlers and WebSocket upgrades of a live server", async () => {
    let calls = 0;
    const handler = (): Response => {
      calls++;
      return new Response("ok");
    };
    const server = Bun.serve({
      hostname: DEFAULT_BIND_HOST,
      port: 0,
      routes: guardRoutes({ "/api/things": { POST: handler }, "/ws/:id": handler }, new Set()),
      fetch: () => new Response("Not Found", { status: 404 }),
      websocket: { message(): void {} },
    });
    try {
      const url = `http://${DEFAULT_BIND_HOST}:${server.port}`;
      const foreign = { Origin: "https://evil.example" };
      expect((await fetch(`${url}/api/things`, { method: "POST", headers: foreign })).status).toBe(403);
      expect((await fetch(`${url}/ws/1`, { headers: foreign })).status).toBe(403);
      expect(calls).toBe(0);

      expect((await fetch(`${url}/api/things`, { method: "POST" })).status).toBe(200);
      expect((await fetch(`${url}/ws/1`, { headers: { Origin: url } })).status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  it("keeps the browser extension's socket to the extension, and the extension to its socket", async () => {
    const ok = (): Response => new Response("ok");
    const server = Bun.serve({
      hostname: DEFAULT_BIND_HOST,
      port: 0,
      routes: guardRoutes({ [hubApiPaths.browserExtensionSocket]: ok, [hubApiPaths.fetchBrowser]: ok }, new Set()),
      websocket: { message(): void {} },
    });
    try {
      const url = `http://${DEFAULT_BIND_HOST}:${server.port}`;
      const status = async (path: string, headers: Record<string, string>): Promise<number> =>
        (await fetch(`${url}${path}`, { headers })).status;
      const extension = { Origin: BROWSER_EXTENSION_ORIGIN };
      const socket = hubApiPaths.browserExtensionSocket;

      expect(await status(socket, extension)).toBe(200);
      expect(await status(socket, {})).toBe(403);
      expect(await status(socket, { Origin: url })).toBe(403);
      expect(await status(socket, { Origin: "chrome-extension://another" })).toBe(403);
      expect(await status(socket, { ...extension, Host: "evil.example" })).toBe(403);
      expect(await status(hubApiPaths.fetchBrowser, extension)).toBe(403);
    } finally {
      await server.stop(true);
    }
  });
});
