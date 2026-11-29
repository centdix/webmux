import { describe, expect, it } from "bun:test";
import { planTerminalResize } from "../services/terminal-resize-plan";

describe("planTerminalResize", () => {
  it("attaches on the first resize", () => {
    expect(planTerminalResize({ attached: false, attachId: null })).toEqual({ kind: "attach" });
  });

  it("defers a resize that arrives while the attach is still resolving", () => {
    expect(planTerminalResize({ attached: true, attachId: null })).toEqual({ kind: "defer" });
  });

  it("resizes the attached session once attached", () => {
    expect(planTerminalResize({ attached: true, attachId: "wt:1" })).toEqual({ kind: "resize", attachId: "wt:1" });
  });
});
