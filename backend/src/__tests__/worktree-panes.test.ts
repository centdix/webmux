import { describe, expect, it } from "bun:test";
import {
  deadPaneExitStatus,
  decideAddPane,
  exitedPaneBufferName,
  exitedPaneBuffers,
  exitedPanesOf,
  findAgentSlot,
  findPaneAnchor,
  findRootAgentPane,
  lastOutputLines,
  MAX_COLUMN_PANES,
  paneCommandLabel,
  planEvenColumnHeights,
  planPanePlacement,
  reservedPaneLabels,
  type WindowPane,
} from "../domain/worktree-panes";

function pane(overrides: Partial<WindowPane> & Pick<WindowPane, "paneId">): WindowPane {
  return {
    index: 0,
    left: 0,
    top: 0,
    width: 120,
    height: 40,
    label: null,
    command: null,
    dead: false,
    exitStatus: null,
    pid: 100,
    ...overrides,
  };
}

const agent = pane({ paneId: "%0", label: "agent", width: 140 });

/** A right-hand column at x=141 with `count` command panes, stacked evenly over 40 rows. */
function column(count: number): WindowPane[] {
  const height = Math.floor((40 - (count - 1)) / count);
  return Array.from({ length: count }, (_, i) =>
    pane({
      paneId: `%${i + 1}`,
      index: i + 1,
      left: 141,
      top: i * (height + 1),
      width: 60,
      height,
      label: `p${i}`,
      command: "run",
    }),
  );
}

describe("findAgentSlot", () => {
  it("finds the pane labelled with the profile's agent pane id", () => {
    const shell = pane({ paneId: "%5", index: 0, label: "shell" });
    expect(findAgentSlot([shell, { ...agent, index: 1, label: "claude" }], "claude")?.paneId).toBe("%0");
  });

  it("falls back to the pane at index 0 while another agent tab fills the slot", () => {
    const fork = pane({ paneId: "%9", index: 0 });
    const shell = pane({ paneId: "%2", index: 1, left: 141, label: "shell" });
    expect(findAgentSlot([shell, fork], "agent")?.paneId).toBe("%9");
  });
});

describe("findRootAgentPane", () => {
  it("finds only the pane labelled as the agent, never another pane once the agent pane is gone", () => {
    const shell = pane({ paneId: "%5", index: 0, label: "shell" });
    const web = pane({ paneId: "%6", index: 1, left: 141, label: "web", command: "bun run dev" });
    expect(findRootAgentPane([shell, { ...agent, index: 1 }], "agent", 0)?.paneId).toBe("%0");
    expect(findRootAgentPane([shell, web], "agent", 0)).toBeUndefined();
  });

  it("finds the agent of a window built before pane labels at its template index", () => {
    const unlabelled = [pane({ paneId: "%1", index: 0 }), pane({ paneId: "%2", index: 1, left: 141 })];
    expect(findRootAgentPane(unlabelled, "agent", 1)?.paneId).toBe("%2");
    expect(findRootAgentPane(unlabelled, "agent", null)).toBeUndefined();
  });
});

describe("findPaneAnchor", () => {
  it("anchors on the agent slot in terminal mode", () => {
    const shell = pane({ paneId: "%5", index: 1, left: 141, label: "shell" });
    expect(findPaneAnchor([shell, agent], "agent")?.paneId).toBe("%0");
  });

  it("anchors a chat window, which has no agent slot, on its first profile pane, else its first pane", () => {
    const web = pane({ paneId: "%3", index: 0, label: "web", command: "bun run dev" });
    const shell = pane({ paneId: "%5", index: 1, left: 141, label: "shell" });
    expect(findPaneAnchor([shell, web], null)?.paneId).toBe("%5");
    expect(
      findPaneAnchor([pane({ ...web, index: 1 }), pane({ paneId: "%4", label: "api", command: "x" })], null)?.paneId,
    ).toBe("%4");
    expect(findPaneAnchor([], null)).toBeUndefined();
  });
});

describe("planPanePlacement", () => {
  it("opens a 35% column right of the agent when the agent is the rightmost pane", () => {
    const below = pane({ paneId: "%1", index: 1, top: 30, label: "shell" });
    expect(planPanePlacement([agent, below], agent)).toEqual({
      ok: true,
      data: { target: "%0", split: "right", sizePct: 35 },
    });
  });

  it("stacks under the bottom pane of the existing right-hand column", () => {
    const panes = [agent, ...column(2)];
    expect(planPanePlacement(panes, agent)).toEqual({ ok: true, data: { target: "%2", split: "bottom" } });
  });

  it("stacks under a profile pane that already forms the column, without counting it toward the cap", () => {
    const shell = pane({ paneId: "%1", index: 1, left: 141, width: 60, label: "shell" });
    const panes = [agent, shell, ...column(MAX_COLUMN_PANES).map((entry, i) => ({ ...entry, paneId: `%${i + 2}` }))];
    expect(planPanePlacement(panes.slice(0, -1), agent)).toMatchObject({ ok: true, data: { split: "bottom" } });
    expect(planPanePlacement(panes, agent)).toMatchObject({ ok: false });
  });

  it("refuses a pane past the column cap", () => {
    expect(planPanePlacement([agent, ...column(MAX_COLUMN_PANES)], agent)).toEqual({
      ok: false,
      error: "The pane column is full (4 panes); rm one first",
    });
  });
});

describe("planEvenColumnHeights", () => {
  it("shares the column's height evenly, the bottom pane taking the rest", () => {
    const panes = [
      agent,
      pane({ paneId: "%1", left: 141, top: 0, height: 19 }),
      pane({ paneId: "%2", left: 141, top: 20, height: 9 }),
      pane({ paneId: "%3", left: 141, top: 30, height: 10 }),
    ];
    expect(planEvenColumnHeights(panes)).toEqual([
      { paneId: "%1", height: 12 },
      { paneId: "%2", height: 12 },
    ]);
  });

  it("leaves a single-pane column alone", () => {
    expect(planEvenColumnHeights([agent, ...column(1)])).toEqual([]);
  });
});

describe("decideAddPane", () => {
  const reserved = new Set(["agent", "shell"]);

  it("creates an unknown label", () => {
    expect(decideAddPane([agent], "web", reserved)).toEqual({ kind: "create" });
  });

  it("refuses a profile pane label", () => {
    expect(decideAddPane([agent], "shell", reserved)).toEqual({ kind: "reserved" });
  });

  it("refuses a label whose command still runs and replaces one whose command exited", () => {
    const running = pane({ paneId: "%4", label: "web", command: "bun run dev" });
    expect(decideAddPane([agent, running], "web", reserved)).toEqual({ kind: "running", pane: running });
    const dead = { ...running, dead: true, exitStatus: 1 };
    expect(decideAddPane([agent, dead], "web", reserved)).toEqual({ kind: "replace", pane: dead });
  });
});

describe("reservedPaneLabels", () => {
  it("reserves the profile's pane ids and any labelled pane webmux pane add did not start", () => {
    const panes = [agent, pane({ paneId: "%1", label: "logs" }), pane({ paneId: "%2", label: "web", command: "x" })];
    expect([...reservedPaneLabels(panes, ["agent", "shell"])].sort()).toEqual(["agent", "logs", "shell"]);
  });
});

describe("lastOutputLines", () => {
  it("drops trailing blank lines and keeps the last lines", () => {
    expect(lastOutputLines("a\nb  \nc\n\n\n", false, 2)).toEqual(["b", "c"]);
  });

  it("drops tmux's dead pane message under a dead pane's output", () => {
    expect(lastOutputLines("boom\n\nPane is dead (status 1, Sat Dec 12 10:00:00 2026)\n\n", true, 50)).toEqual([
      "boom",
    ]);
    expect(lastOutputLines("Pane is dead", false, 50)).toEqual(["Pane is dead"]);
  });
});

describe("deadPaneExitStatus", () => {
  it("reads the status of tmux's closing line, null for a signal or a capture without it", () => {
    expect(deadPaneExitStatus("boom\n\nPane is dead (status 3, Fri Dec 18 10:00:00 2026)\n\n")).toBe(3);
    expect(deadPaneExitStatus("Pane is dead (signal 9, Fri Dec 18 10:00:00 2026)")).toBeNull();
    expect(deadPaneExitStatus("status 3")).toBeNull();
  });
});

describe("exited pane buffers", () => {
  const web = exitedPaneBufferName("wt-1", "%5", "web", "bun run dev");
  const olderWeb = exitedPaneBufferName("wt-1", "%4", "web", "bun run dev");
  const api = exitedPaneBufferName("wt-1", "%6", "api", "PORT=$(webmux port get api) bun run api; echo 'done'");
  const otherWorktree = exitedPaneBufferName("wt-2", "%2", "web", "x");

  it("names a buffer by worktree, pane and label, with the command base64url encoded for tmux quoting", () => {
    expect(web).toBe("wm-exited:wt-1:%5:web:YnVuIHJ1biBkZXY");
    expect(api).toMatch(/^wm-exited:wt-1:%6:api:[A-Za-z0-9_-]+$/);
  });

  it("lists one exited pane per label of the worktree, newest first, skipping labels a pane holds", () => {
    const panes = [pane({ paneId: "%0", label: "agent" }), pane({ paneId: "%8", label: "db", command: "x" })];
    const db = exitedPaneBufferName("wt-1", "%3", "db", "x");
    const names = [web, olderWeb, api, db, otherWorktree, "buffer0", "wm-exited:wt-1:%9:x"];
    expect(exitedPanesOf(names, "wt-1", panes)).toEqual([
      { worktreeId: "wt-1", paneId: "%5", label: "web", command: "bun run dev", buffer: web },
      {
        worktreeId: "wt-1",
        paneId: "%6",
        label: "api",
        command: "PORT=$(webmux port get api) bun run api; echo 'done'",
        buffer: api,
      },
    ]);
  });

  it("selects the worktree's buffers, or only a label's", () => {
    const names = [web, olderWeb, api, otherWorktree, "buffer0"];
    expect(exitedPaneBuffers(names, "wt-1", "web")).toEqual([web, olderWeb]);
    expect(exitedPaneBuffers(names, "wt-1")).toEqual([web, olderWeb, api]);
  });
});

describe("paneCommandLabel", () => {
  it("folds tabs and newlines so the command fits on one listing line", () => {
    expect(paneCommandLabel("a\tb\nc")).toBe("a b c");
  });
});
