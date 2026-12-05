import { describe, expect, it } from "bun:test";
import type { BunRequest } from "bun";
import { WorktreeIdParamsSchema, WorktreeTabParamsSchema } from "@webmux/api-contract";
import { catching, mergeRoutes, paramsRoute, route, routeLabel, worktreeRoute, type RouteHandler } from "../api-route";
import { parseParams } from "../api-validation";
import { LifecycleError } from "../services/lifecycle-service";

function makeRequest(params: Record<string, string>): BunRequest {
  const req: BunRequest = Object.assign(new Request("http://localhost/api/test"), {
    params,
    cookies: new Bun.CookieMap(),
    clone: (): BunRequest => req,
  });
  return req;
}

function expectParseFailure(params: Record<string, string>, schema: typeof WorktreeIdParamsSchema): Response {
  const parsed = parseParams(params, schema);
  if (parsed.ok) throw new Error("expected params to be rejected");
  return parsed.response;
}

describe("catching", () => {
  it("passes through the handler's response", async () => {
    const res = await catching("GET /api/projects", async () => new Response("ok", { status: 201 }));

    expect(res.status).toBe(201);
    expect(await res.text()).toBe("ok");
  });

  it("maps a LifecycleError to its status and message", async () => {
    const res = await catching("POST /api/projects", async () => {
      throw new LifecycleError("x", 409);
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "x" });
  });

  it("maps other errors to a 500 with the error message", async () => {
    const res = await catching("POST /api/agents", async () => {
      throw new Error("boom");
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "boom" });
  });

  it("maps an error thrown before the handler's first await to a 500", async () => {
    const res = await catching("POST /api/agents", (): Promise<Response> => {
      throw new Error("sync boom");
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "sync boom" });
  });
});

describe("routeLabel", () => {
  it("fills path params into the label", () => {
    expect(routeLabel("DELETE", "/api/projects/:prefix", { prefix: "wm" })).toBe("DELETE /api/projects/wm");
  });

  it("keeps placeholders without a value", () => {
    expect(routeLabel("PUT", "/api/agents/:id")).toBe("PUT /api/agents/:id");
  });
});

describe("route", () => {
  it("passes the request to the handler", async () => {
    const req = makeRequest({});
    const received: BunRequest[] = [];
    const res = await route("GET", "/api/project", async (r) => {
      received.push(r);
      return new Response("ok");
    })(req);

    expect(received).toEqual([req]);
    expect(await res.text()).toBe("ok");
  });

  it("maps a thrown LifecycleError to its status", async () => {
    const res = await route("POST", "/api/worktrees", async () => {
      throw new LifecycleError("conflict", 409);
    })(makeRequest({}));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "conflict" });
  });
});

describe("worktreeRoute", () => {
  it("calls the handler with the worktree id and request", async () => {
    const req = makeRequest({ id: "feature/search" });
    const calls: Array<[string, BunRequest]> = [];
    const res = await worktreeRoute("POST", "/api/worktrees/:id/open", async (id, r) => {
      calls.push([id, r]);
      return new Response("ok");
    })(req);

    expect(calls).toEqual([["feature/search", req]]);
    expect(await res.text()).toBe("ok");
  });

  it("returns the same 400 response as parseParams for invalid params", async () => {
    let called = false;
    const handler = worktreeRoute("POST", "/api/worktrees/:id/open", async () => {
      called = true;
      return new Response("ok");
    });

    for (const params of [{ id: "" }]) {
      const res = await handler(makeRequest(params));
      const expected = expectParseFailure(params, WorktreeIdParamsSchema);
      expect(res.status).toBe(400);
      expect(res.status).toBe(expected.status);
      expect(await res.json()).toEqual(await expected.json());
    }
    expect(called).toBe(false);
  });

  it("passes ids with an encoded % through Bun's routing decoded exactly once", async () => {
    const ids: string[] = [];
    const server = Bun.serve({
      port: 0,
      routes: {
        "/api/worktrees/:id": worktreeRoute("GET", "/api/worktrees/:id", async (id) => {
          ids.push(id);
          return new Response("ok");
        }),
      },
    });
    try {
      for (const encoded of ["a%2525b", "100%25"]) {
        const res = await fetch(`http://localhost:${server.port}/api/worktrees/${encoded}`);
        expect(res.status).toBe(200);
      }
    } finally {
      server.stop(true);
    }

    expect(ids).toEqual(["a%25b", "100%"]);
  });

  it("maps a thrown LifecycleError to its status", async () => {
    const res = await worktreeRoute("DELETE", "/api/worktrees/:id", async () => {
      throw new LifecycleError("Worktree not found", 404);
    })(makeRequest({ id: "wt" }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Worktree not found" });
  });
});

describe("paramsRoute", () => {
  it("calls the handler with every parsed param", async () => {
    const calls: Array<{ id: string; tabId: string }> = [];
    const res = await paramsRoute(
      "POST",
      "/api/worktrees/:id/tabs/:tabId/select",
      WorktreeTabParamsSchema,
      async (params) => {
        calls.push(params);
        return new Response("ok");
      },
    )(makeRequest({ id: "wt", tabId: "2" }));

    expect(calls).toEqual([{ id: "wt", tabId: "2" }]);
    expect(await res.text()).toBe("ok");
  });

  it("returns a 400 for invalid params without calling the handler", async () => {
    let called = false;
    const res = await paramsRoute(
      "POST",
      "/api/worktrees/:id/tabs/:tabId/select",
      WorktreeTabParamsSchema,
      async () => {
        called = true;
        return new Response("ok");
      },
    )(makeRequest({ id: "wt" }));

    expect(res.status).toBe(400);
    expect(called).toBe(false);
  });
});

describe("mergeRoutes", () => {
  const handler: RouteHandler = () => new Response("ok");
  const other: RouteHandler = () => new Response("other");

  it("combines the methods two tables define on the same path", () => {
    const merged = mergeRoutes({ "/worktrees": { GET: handler }, "/ws": handler }, { "/worktrees": { POST: other } });

    expect(merged).toEqual({ "/worktrees": { GET: handler, POST: other }, "/ws": handler });
  });

  it("throws on a path and method defined twice", () => {
    expect(() => mergeRoutes({ "/worktrees": { GET: handler } }, { "/worktrees": { GET: other } })).toThrow(
      "Duplicate route: GET /worktrees",
    );
  });

  it("throws when a bare handler shares its path with another entry", () => {
    expect(() => mergeRoutes({ "/ws": handler }, { "/ws": { GET: other } })).toThrow("Duplicate route: /ws");
  });
});
