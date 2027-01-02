import { expect, it } from "bun:test";
import { BROWSER_CLOSE_CODES } from "@webmux/api-contract";
import { reachableUrl, runBrowserScript } from "./browser-script";

it("opens localhost at the dashboard's address only when the browser is on another machine", () => {
  const remote = "https://box.tail1234.ts.net";
  expect(reachableUrl("http://localhost:4100/a?b=1#c", remote)).toBe("https://box.tail1234.ts.net:4100/a?b=1#c");
  expect(reachableUrl("http://127.0.0.1:4100/", "http://10.0.0.5:5111")).toBe("http://10.0.0.5:4100/");
  expect(reachableUrl("http://localhost/", remote)).toBe("https://box.tail1234.ts.net:80/");
  expect(reachableUrl("https://localhost:4443/", "http://10.0.0.5:5111")).toBe("https://10.0.0.5:4443/");
  expect(reachableUrl("https://example.com/", remote)).toBe("https://example.com/");
  for (const origin of ["http://localhost:5111", "http://127.0.0.1:5111", "http://[::1]:5111"]) {
    expect(reachableUrl("http://localhost:4100/", origin)).toBe("http://localhost:4100/");
  }
});

it("rejects everything a script waits for when the browser drops", async () => {
  const browser = { name: "Chrome 159", extensionVersion: "1.0.0", origin: "http://localhost:5111" };
  const relay = Bun.serve({
    port: 0,
    fetch: (req, server) => (server.upgrade(req) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ type: "ready", browser })),
      // Never answers: the browser drops with the first command still pending.
      message: (ws) => ws.close(BROWSER_CLOSE_CODES.noBrowser, "The browser disconnected"),
    },
  });
  const source = `
    const calls = [tabs.get(1).title(), tabs.get(1).waitFor("Page.loadEventFired")]
    const outcomes = await Promise.allSettled(calls)
    outcomes.push(...await Promise.allSettled([tabs.list()]))
    throw new Error(outcomes.map(({ reason }) => reason.message).join(", "))`;
  const run = runBrowserScript({
    url: `ws://localhost:${relay.port}`,
    worktreeId: "w1",
    source,
    filename: "/script.js",
    timeoutMs: 4000,
    cwd: "/",
    notify: () => {},
  });
  try {
    await expect(run).rejects.toThrow(Array(3).fill("The browser disconnected").join(", "));
  } finally {
    await relay.stop(true);
  }
});
