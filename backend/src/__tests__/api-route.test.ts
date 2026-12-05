import { describe, expect, it } from "bun:test";
import { catching, routeLabel } from "../api-route";
import { LifecycleError } from "../services/lifecycle-service";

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
});

describe("routeLabel", () => {
  it("fills path params into the label", () => {
    expect(routeLabel("DELETE", "/api/projects/:prefix", { prefix: "wm" })).toBe("DELETE /api/projects/wm");
  });

  it("keeps placeholders without a value", () => {
    expect(routeLabel("PUT", "/api/agents/:id")).toBe("PUT /api/agents/:id");
  });
});
