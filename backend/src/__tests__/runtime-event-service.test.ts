import { describe, expect, it } from "bun:test";
import { applyRuntimeEvent } from "../services/runtime-event-service";
import { ProjectRuntime } from "../services/project-runtime";

describe("applyRuntimeEvent", () => {
  it("applies the event to a known worktree without reconciling", async () => {
    const projectRuntime = new ProjectRuntime();
    projectRuntime.upsertWorktree({ worktreeId: "wt-1", managed: true, branch: "feat", path: "/tmp/wt" });
    let reconciles = 0;

    const result = await applyRuntimeEvent(
      { projectRuntime, reconcile: async () => void reconciles++ },
      { type: "agent_stopped", worktreeId: "wt-1" },
    );

    expect(result.ok && result.data.agent.lifecycle).toBe("stopped");
    expect(reconciles).toBe(0);
  });

  it("reconciles once to find a worktree created since the last reconcile", async () => {
    const projectRuntime = new ProjectRuntime();
    let reconciles = 0;

    const result = await applyRuntimeEvent(
      {
        projectRuntime,
        reconcile: async () => {
          reconciles++;
          projectRuntime.upsertWorktree({ worktreeId: "wt-new", managed: true, branch: "feat", path: "/tmp/wt" });
        },
      },
      { type: "agent_stopped", worktreeId: "wt-new" },
    );

    expect(result.ok && result.data.branch).toBe("feat");
    expect(reconciles).toBe(1);
  });

  it("answers 404 when the worktree is still unknown after reconciling", async () => {
    const result = await applyRuntimeEvent(
      { projectRuntime: new ProjectRuntime(), reconcile: async () => {} },
      { type: "agent_stopped", worktreeId: "wt-gone" },
    );

    if (result.ok) throw new Error("expected the event to be rejected");
    expect(result.response.status).toBe(404);
    expect(await result.response.json()).toEqual({ error: "Unknown worktree id: wt-gone" });
  });
});
