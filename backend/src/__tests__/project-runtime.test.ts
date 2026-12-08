import { describe, expect, it } from "bun:test";
import { parseRuntimeEvent, type RuntimeEvent } from "../domain/events";
import { ProjectRuntime } from "../services/project-runtime";

function parsedEvent(raw: unknown): RuntimeEvent {
  const event = parseRuntimeEvent(raw);
  if (!event) throw new Error("expected a valid runtime event");
  return event;
}

describe("ProjectRuntime", () => {
  it("creates a default runtime state when upserting a new worktree", () => {
    const runtime = new ProjectRuntime();
    const state = runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      baseBranch: "main",
      path: "/repo/__worktrees/feature-search",
      profile: "default",
      agentName: "claude",
      runtime: "host",
    });

    expect(state.worktreeId).toBe("wt_search");
    expect(state.branch).toBe("feature/search");
    expect(state.label).toBeNull();
    expect(state.baseBranch).toBe("main");
    expect(state.profile).toBe("default");
    expect(state.agentName).toBe("claude");
    expect(state.agentTerminalStale).toBe(false);
    expect(state.session.windowName).toBe("wm-feature/search");
    expect(state.agent.lifecycle).toBe("closed");
    expect(state.prs).toEqual([]);
  });

  it("resets the agent lifecycle left by a previous agent, ignoring unknown worktrees", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({ worktreeId: "wt_search", branch: "feature/search", path: "/repo/search" });
    runtime.applyEvent({ worktreeId: "wt_search", type: "runtime_error", message: "boom" });

    runtime.resetAgentLifecycle("wt_search");
    runtime.resetAgentLifecycle("wt_unknown");

    expect(runtime.getWorktree("wt_search")?.agent.lifecycle).toBe("closed");
    expect(runtime.getWorktree("wt_search")?.agent.lastError).toBeNull();
  });

  it("applies runtime events to an existing worktree", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });

    runtime.applyEvent(
      { worktreeId: "wt_search", type: "agent_status_changed", lifecycle: "running" },
      () => new Date("2026-03-06T10:01:00.000Z"),
    );
    runtime.applyEvent(
      { worktreeId: "wt_search", type: "agent_status_changed", lifecycle: "idle" },
      () => new Date("2026-03-06T10:02:00.000Z"),
    );
    runtime.applyEvent(
      { worktreeId: "wt_search", type: "agent_status_changed", lifecycle: "running" },
      () => new Date("2026-03-06T10:03:00.000Z"),
    );

    const state = runtime.getWorktree("wt_search");
    expect(state?.agent.lifecycle).toBe("running");
    expect(state?.agent.lastStartedAt).toBe("2026-03-06T10:01:00.000Z");
    expect(state?.agent.lastEventAt).toBe("2026-03-06T10:03:00.000Z");
  });

  it("does not rename a worktree from the stale branch carried by a hook event", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });
    runtime.setGitState("wt_search", { branch: "feature/search-layer-2" });

    runtime.applyEvent(
      parsedEvent({
        worktreeId: "wt_search",
        branch: "feature/search",
        type: "agent_status_changed",
        lifecycle: "running",
      }),
    );

    const state = runtime.getWorktree("wt_search");
    expect(state?.branch).toBe("feature/search-layer-2");
    expect(state?.git.branch).toBe("feature/search-layer-2");
    expect(state?.agent.lifecycle).toBe("running");
    expect(runtime.getWorktreeByBranch("feature/search")).toBeNull();
    expect(runtime.getWorktreeByBranch("feature/search-layer-2")?.worktreeId).toBe("wt_search");
  });

  it("tracks runtime errors and service/session updates", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "docker",
    });

    runtime.setSessionState("wt_search", {
      exists: true,
      sessionName: "wm-project-12345678",
      paneCount: 2,
    });
    runtime.setServices("wt_search", [{ name: "frontend", port: 3010, running: true, url: "http://127.0.0.1:3010" }]);
    runtime.setPrs("wt_search", [
      {
        repo: "org/repo",
        number: 77,
        state: "open",
        isDraft: false,
        reviewDecision: "none",
        url: "https://github.com/org/repo/pull/77",
        updatedAt: "2026-03-06T10:01:30.000Z",
        ciStatus: "success",
        ciChecks: [],
        comments: [],
      },
    ]);
    runtime.applyEvent(
      { worktreeId: "wt_search", type: "runtime_error", message: "agent crashed" },
      () => new Date("2026-03-06T10:02:00.000Z"),
    );

    const state = runtime.getWorktree("wt_search");
    expect(state?.session.exists).toBe(true);
    expect(state?.session.paneCount).toBe(2);
    expect(state?.services[0]?.running).toBe(true);
    expect(state?.prs[0]?.number).toBe(77);
    expect(state?.agent.lifecycle).toBe("error");
    expect(state?.agent.lastError).toBe("agent crashed");
  });

  it("keeps branch lookups as a secondary index", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });

    runtime.setGitState("wt_search", { branch: "feature/search-v2" });

    expect(runtime.getWorktreeByBranch("feature/search")).toBeNull();
    expect(runtime.getWorktreeByBranch("feature/search-v2")?.worktreeId).toBe("wt_search");
  });

  it("preserves a replacement branch index when removing the previous worktree id", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "u-0123456789abcdef",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });

    runtime.removeWorktree("u-0123456789abcdef");

    expect(runtime.getWorktreeByBranch("feature/search")?.worktreeId).toBe("wt_search");
  });

  it("updates label metadata without changing branch lookups", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      label: "Search UI",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });

    const state = runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      label: "Search ranking",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
    });

    expect(state.label).toBe("Search ranking");
    expect(runtime.getWorktreeByBranch("feature/search")?.label).toBe("Search ranking");
  });

  it("keeps the oneshot outcome across upserts that do not carry one", () => {
    const runtime = new ProjectRuntime();
    const base = { worktreeId: "wt_a", branch: "feature/a", path: "/repo/__worktrees/feature-a" };
    expect(runtime.upsertWorktree(base).oneshotOutcome).toBeNull();

    runtime.setOneshot("wt_a", null, { kind: "userTookOver" });
    expect(runtime.upsertWorktree(base).oneshotOutcome).toEqual({ kind: "userTookOver" });

    const rearmed = runtime.setOneshot("wt_a", { autoCloseOnDone: true }, null);
    expect(rearmed.oneshot).toEqual({ autoCloseOnDone: true });
    expect(rearmed.oneshotOutcome).toBeNull();
  });

  it("tracks whether the agent terminal needs a conversation refresh", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      branch: "feature/search",
      path: "/repo/__worktrees/feature-search",
      runtime: "host",
      agentTerminalStale: true,
    });

    expect(runtime.getWorktree("wt_search")?.agentTerminalStale).toBe(true);
    runtime.setAgentTerminalStale("wt_search", false);
    expect(runtime.getWorktree("wt_search")?.agentTerminalStale).toBe(false);
  });
});
