import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TmuxPaneGateway } from "../adapters/tmux";
import type { PaneSplit } from "../domain/config";
import { exitedPaneBufferName, type WindowPane } from "../domain/worktree-panes";
import {
  addWorktreePane,
  listWorktreePanes,
  readWorktreePane,
  removeWorktreePane,
  type PaneWorktree,
  type WorktreePaneServiceDeps,
} from "../services/worktree-pane-service";

const WINDOW = "wm-repo-12345678:=wm-feature";

function pane(overrides: Partial<WindowPane> & Pick<WindowPane, "paneId">): WindowPane {
  return {
    index: 0,
    left: 0,
    top: 0,
    width: 140,
    height: 40,
    label: null,
    command: null,
    dead: false,
    exitStatus: null,
    pid: 100,
    ...overrides,
  };
}

/** The saved output buffer of a pane of {@link hostWorktree} that exited. */
function saved(paneId: string, label: string, command = "bun run dev"): string {
  return exitedPaneBufferName("wt-feature", paneId, label, command);
}

/** A window with the default profile layout: agent on the left, shell on the right. */
function defaultLayout(): WindowPane[] {
  return [
    pane({ paneId: "%0", label: "agent" }),
    pane({ paneId: "%1", index: 1, left: 141, width: 60, label: "shell", pid: 101 }),
  ];
}

type StartOptions = Parameters<TmuxPaneGateway["runPaneCommand"]>[1];

class FakePaneTmux implements TmuxPaneGateway {
  calls: string[] = [];
  started: Array<{ paneId: string } & StartOptions> = [];
  /** Saved outputs, oldest first. */
  buffers = new Map<string, string>();
  private nextId = 10;

  constructor(
    public panes: WindowPane[] | null,
    private readonly exitOnStart: { status: number; output: string } | null = null,
  ) {}

  async listPanes(windowTarget: string): Promise<WindowPane[] | null> {
    expect(windowTarget).toBe(WINDOW);
    return this.panes?.map((entry) => ({ ...entry })) ?? null;
  }

  async createIdleWindow(opts: {
    sessionName: string;
    windowName: string;
    worktreeId: string;
    cwd: string;
  }): Promise<string> {
    this.calls.push(`window ${opts.sessionName}:${opts.windowName} ${opts.worktreeId} ${opts.cwd}`);
    const paneId = `%${this.nextId++}`;
    this.panes = [pane({ paneId })];
    return paneId;
  }

  async splitIdlePane(opts: { target: string; split: PaneSplit; sizePct?: number; cwd: string }): Promise<string> {
    this.calls.push(`split ${opts.target} ${opts.split}${opts.sizePct ? ` ${opts.sizePct}%` : ""}`);
    const paneId = `%${this.nextId++}`;
    const target = this.panes?.find((entry) => entry.paneId === opts.target);
    this.panes?.push(
      pane({ paneId, index: this.panes.length, left: opts.split === "right" ? 141 : (target?.left ?? 0) }),
    );
    return paneId;
  }

  async runPaneCommand(paneId: string, opts: StartOptions): Promise<void> {
    this.started.push({ paneId, ...opts });
    const entry = this.panes?.find((candidate) => candidate.paneId === paneId);
    if (!entry) throw new Error(`no pane ${paneId}`);
    entry.label = opts.options["@wm_pane_id"] ?? entry.label;
    entry.command = opts.options["@wm_pane_cmd"] ?? entry.command;
    entry.dead = false;
    entry.exitStatus = null;
    if (this.exitOnStart && this.panes) {
      // What the pane-died hook does: save the output, then close the pane.
      this.buffers.set(opts.exitBuffer, this.exitOnStart.output);
      this.panes = this.panes.filter((candidate) => candidate.paneId !== paneId);
      // Its last pane takes the window with it.
      if (this.panes.length === 0) this.panes = null;
    }
  }

  async cancelExitCapture(paneId: string): Promise<void> {
    this.calls.push(`cancel ${paneId}`);
  }

  async listBufferNames(): Promise<string[]> {
    return [...this.buffers.keys()].reverse();
  }

  async readBuffer(name: string): Promise<string | null> {
    return this.buffers.get(name) ?? null;
  }

  async deleteBuffer(name: string): Promise<void> {
    this.calls.push(`delete-buffer ${name}`);
    this.buffers.delete(name);
  }

  async resizePaneHeight(paneId: string, height: number): Promise<void> {
    this.calls.push(`resize ${paneId} ${height}`);
  }

  async capturePane(paneId: string, historyLines: number): Promise<string> {
    this.calls.push(`capture ${paneId} ${historyLines}`);
    return this.exitOnStart?.output ?? "listening on :4100\n\n";
  }

  async killPane(target: string): Promise<void> {
    this.calls.push(`kill ${target}`);
    if (this.panes) this.panes = this.panes.filter((entry) => entry.paneId !== target);
    // tmux closes a window with its last pane.
    if (this.panes?.length === 0) this.panes = null;
  }
}

function makeDeps(
  tmux: FakePaneTmux,
  overrides: Partial<WorktreePaneServiceDeps> = {},
): WorktreePaneServiceDeps & { terminated: number[] } {
  const terminated: number[] = [];
  return {
    tmux,
    runtimeEnvPath: async (worktreePath) => `${worktreePath}/.git/webmux/runtime.env`,
    findContainer: async () => "wm-feature-1700000000000",
    terminateProcessGroup: async (pgid) => {
      terminated.push(pgid);
      return true;
    },
    sleep: async () => {},
    terminated,
    ...overrides,
  };
}

const hostWorktree: PaneWorktree = {
  worktreeId: "wt-feature",
  branch: "feature",
  path: "/wt/feature",
  sessionName: "wm-repo-12345678",
  windowName: "wm-feature",
  windowTarget: WINDOW,
  runtime: "host",
  profilePaneIds: ["agent", "shell"],
  agentPaneId: "agent",
};

describe("addWorktreePane", () => {
  it("starts the command as the pane's process through the managed shell, under the column's bottom pane", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    const result = await addWorktreePane(makeDeps(tmux), hostWorktree, {
      label: "web",
      command: "PORT=$(webmux port get web) bun run dev",
    });

    expect(result).toEqual({
      ok: true,
      data: {
        label: "web",
        paneId: "%10",
        source: "command",
        running: true,
        exitCode: null,
        command: "PORT=$(webmux port get web) bun run dev",
        lines: ["listening on :4100"],
      },
    });
    expect(tmux.calls[0]).toBe("split %1 bottom");
    expect(tmux.started).toEqual([
      {
        paneId: "%10",
        cwd: "/wt/feature",
        command:
          "bash -lc 'set -a; . '\\''/wt/feature/.git/webmux/runtime.env'\\''; set +a; exec sh -c '\\''PORT=$(webmux port get web) bun run dev'\\'''",
        options: { "@wm_pane_id": "web", "@wm_pane_cmd": "PORT=$(webmux port get web) bun run dev" },
        exitBuffer: saved("%10", "web", "PORT=$(webmux port get web) bun run dev"),
      },
    ]);
    expect(tmux.calls.filter((call) => call.startsWith("resize"))).toEqual(["resize %1 19"]);
  });

  it("opens a 35% column right of the agent when the agent is alone", async () => {
    const tmux = new FakePaneTmux([pane({ paneId: "%0", label: "agent" })]);
    expect((await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).ok).toBe(true);
    expect(tmux.calls[0]).toBe("split %0 right 35%");
    expect(tmux.calls.some((call) => call.startsWith("resize"))).toBe(false);
  });

  it("runs the command inside the sandbox container of a docker worktree", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    const findContainerCalls: string[] = [];
    const deps = makeDeps(tmux, {
      findContainer: async (branch) => {
        findContainerCalls.push(branch);
        return "wm-feature-1700000000000";
      },
    });
    await addWorktreePane(deps, { ...hostWorktree, runtime: "docker" }, { label: "web", command: "bun run dev" });

    expect(findContainerCalls).toEqual(["feature"]);
    const [started] = tmux.started;
    expect(started.command).toStartWith("docker exec -it -u ");
    expect(started.command).toContain("-w '/wt/feature' 'wm-feature-1700000000000' /bin/sh -c ");
    expect(started.command).toContain("/wt/feature/.git/webmux/runtime.env");
    expect(started.command).toEndWith("exec sh -c '\\''bun run dev'\\'''");
  });

  it("refuses a docker worktree whose container is not running, before touching tmux", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    const result = await addWorktreePane(
      makeDeps(tmux, { findContainer: async () => null }),
      { ...hostWorktree, runtime: "docker" },
      { label: "web", command: "x" },
    );
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(tmux.calls).toEqual([]);
  });

  it("reports the exit code and last lines of a command that exits right away", async () => {
    const tmux = new FakePaneTmux(defaultLayout(), {
      status: 127,
      output: "sh: bun: not found\n\nPane is dead (status 127, Fri Dec 18 10:00:00 2026)\n",
    });
    const result = await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "bun run dev" });
    expect(result).toEqual({
      ok: true,
      data: {
        label: "web",
        paneId: "%10",
        source: "command",
        running: false,
        exitCode: 127,
        command: "bun run dev",
        lines: ["sh: bun: not found"],
      },
    });
  });

  it("drops the output of the label's earlier runs, keeping other labels' and other worktrees'", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    const otherWorktree = exitedPaneBufferName("wt-other", "%2", "web", "x");
    tmux.buffers.set(saved("%4", "web"), "old run");
    tmux.buffers.set(saved("%5", "api"), "other label");
    tmux.buffers.set(otherWorktree, "other worktree");
    tmux.buffers.set("unrelated", "a copy");
    expect((await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).ok).toBe(true);
    expect([...tmux.buffers.keys()]).toEqual([saved("%5", "api"), otherWorktree, "unrelated"]);
  });

  it("refuses a running label, a profile pane label and an invalid label", async () => {
    const running = pane({ paneId: "%5", index: 2, left: 141, top: 21, label: "web", command: "x" });
    const tmux = new FakePaneTmux([...defaultLayout(), running]);
    const deps = makeDeps(tmux);

    expect(await addWorktreePane(deps, hostWorktree, { label: "web", command: "y" })).toEqual({
      ok: false,
      error: 'Pane "web" is already running; rm it first: webmux pane rm web',
      status: 409,
    });
    expect(await addWorktreePane(deps, hostWorktree, { label: "shell", command: "y" })).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await addWorktreePane(deps, hostWorktree, { label: "Bad Label", command: "y" })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(tmux.started).toEqual([]);
  });

  it("restarts a pane whose command exited in place", async () => {
    const dead = pane({ paneId: "%5", index: 2, left: 141, label: "web", command: "old", dead: true, exitStatus: 1 });
    const tmux = new FakePaneTmux([...defaultLayout(), dead]);
    const result = await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "new" });

    expect(result).toMatchObject({ ok: true, data: { paneId: "%5", running: true, command: "new" } });
    expect(tmux.calls.some((call) => call.startsWith("split"))).toBe(false);
  });

  it("refuses a pane past the column cap", async () => {
    const commands = [1, 2, 3, 4].map((i) =>
      pane({ paneId: `%${i + 4}`, left: 141, top: i * 8, label: `p${i}`, command: "x" }),
    );
    const tmux = new FakePaneTmux([...defaultLayout(), ...commands]);
    expect(await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).toEqual({
      ok: false,
      error: "The pane column is full (4 panes); rm one first",
      status: 409,
    });
  });

  it("answers 409 when the window has no room left to split", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    tmux.splitIdlePane = async () => {
      throw new Error("split tmux pane at %1 failed: no space for new pane");
    };
    expect(await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).toEqual({
      ok: false,
      error: "Not enough room for a new pane in feature's tmux window; enlarge it or rm a pane",
      status: 409,
    });
    expect(tmux.started).toEqual([]);
  });

  it("closes the pane it split when starting the command fails", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    tmux.runPaneCommand = async () => {
      throw new Error("respawn-pane failed");
    };
    await expect(addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).rejects.toThrow(
      "respawn-pane failed",
    );
    expect(tmux.calls).toEqual(["split %1 bottom", "kill %10"]);
    expect(tmux.panes?.map((entry) => entry.paneId)).toEqual(["%0", "%1"]);
  });

  it("keeps a dead pane it was restarting in place when starting the command fails", async () => {
    const dead = pane({ paneId: "%5", index: 2, left: 141, label: "web", command: "old", dead: true, exitStatus: 1 });
    const tmux = new FakePaneTmux([...defaultLayout(), dead]);
    tmux.runPaneCommand = async () => {
      throw new Error("respawn-pane failed");
    };
    await expect(addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).rejects.toThrow(
      "respawn-pane failed",
    );
    expect(tmux.calls).toEqual([]);
  });

  it("refuses a worktree without an open tmux window, pointing at webmux open", async () => {
    const tmux = new FakePaneTmux(null);
    expect(await addWorktreePane(makeDeps(tmux), hostWorktree, { label: "web", command: "x" })).toEqual({
      ok: false,
      error: "Worktree feature has no open tmux window; open it with: webmux open --no-focus feature",
      status: 409,
    });
  });
});

describe("listWorktreePanes", () => {
  it("lists the labelled panes, profile panes included", async () => {
    const web = pane({ paneId: "%5", left: 141, label: "web", command: "bun run dev", dead: true, exitStatus: 0 });
    const tmux = new FakePaneTmux([...defaultLayout(), web, pane({ paneId: "%6", left: 141 })]);
    expect(await listWorktreePanes(makeDeps(tmux), hostWorktree)).toEqual({
      ok: true,
      data: {
        panes: [
          { label: "agent", paneId: "%0", source: "profile", running: true, exitCode: null, command: null },
          { label: "shell", paneId: "%1", source: "profile", running: true, exitCode: null, command: null },
          { label: "web", paneId: "%5", source: "command", running: false, exitCode: 0, command: "bun run dev" },
        ],
      },
    });
  });

  it("lists panes that closed once their command exited after the window's panes, a pane of the label winning", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    tmux.buffers.set(saved("%7", "api", "bun run api"), "crash\n\nPane is dead (signal 9, Fri Dec 18 10:00:00 2026)\n");
    tmux.buffers.set(saved("%8", "web"), "bye\n\nPane is dead (status 1, Fri Dec 18 10:00:00 2026)\n");
    tmux.buffers.set(saved("%9", "shell"), "shadowed by the profile pane");
    tmux.buffers.set(exitedPaneBufferName("wt-other", "%3", "db", "x"), "another worktree");
    expect(await listWorktreePanes(makeDeps(tmux), hostWorktree)).toEqual({
      ok: true,
      data: {
        panes: [
          { label: "agent", paneId: "%0", source: "profile", running: true, exitCode: null, command: null },
          { label: "shell", paneId: "%1", source: "profile", running: true, exitCode: null, command: null },
          { label: "web", paneId: "%8", source: "command", running: false, exitCode: 1, command: "bun run dev" },
          { label: "api", paneId: "%7", source: "command", running: false, exitCode: null, command: "bun run api" },
        ],
      },
    });
  });
});

describe("readWorktreePane", () => {
  it("reads the last lines of any labelled pane and 404s an unknown label", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    expect(await readWorktreePane(makeDeps(tmux), hostWorktree, "shell", 20)).toMatchObject({
      ok: true,
      data: { label: "shell", source: "profile", lines: ["listening on :4100"] },
    });
    expect(tmux.calls).toEqual(["capture %1 20"]);
    expect(await readWorktreePane(makeDeps(tmux), hostWorktree, "web", 20)).toMatchObject({ ok: false, status: 404 });
  });

  it("reads the saved output of a pane that closed once its command exited", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    tmux.buffers.set(saved("%8", "web"), "one\ntwo\nthree\n\nPane is dead (status 2, Fri Dec 18 10:00:00 2026)\n");
    expect(await readWorktreePane(makeDeps(tmux), hostWorktree, "web", 2)).toEqual({
      ok: true,
      data: {
        label: "web",
        paneId: "%8",
        source: "command",
        running: false,
        exitCode: 2,
        command: "bun run dev",
        lines: ["two", "three"],
      },
    });
  });
});

describe("removeWorktreePane", () => {
  it("terminates the pane's process group, then closes the pane", async () => {
    const web = pane({ paneId: "%5", left: 141, label: "web", command: "x", pid: 4321 });
    const tmux = new FakePaneTmux([...defaultLayout(), web]);
    const deps = makeDeps(tmux);
    expect(await removeWorktreePane(deps, hostWorktree, "web")).toEqual({
      ok: true,
      data: { removed: "web", processesLeft: false },
    });
    expect(deps.terminated).toEqual([4321]);
    expect(tmux.calls).toEqual(["cancel %5", "kill %5"]);
  });

  it("closes a pane whose command exited without signalling its stale process group", async () => {
    const web = pane({ paneId: "%5", left: 141, label: "web", command: "x", pid: 4321, dead: true, exitStatus: 0 });
    const tmux = new FakePaneTmux([...defaultLayout(), web]);
    const deps = makeDeps(tmux);
    expect(await removeWorktreePane(deps, hostWorktree, "web")).toEqual({
      ok: true,
      data: { removed: "web", processesLeft: false },
    });
    expect(deps.terminated).toEqual([]);
    expect(tmux.calls).toEqual(["cancel %5", "kill %5"]);
  });

  it("drops the saved output of a pane that closed once its command exited", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    tmux.buffers.set(saved("%5", "web"), "boom");
    const deps = makeDeps(tmux);
    expect(await removeWorktreePane(deps, hostWorktree, "web")).toEqual({
      ok: true,
      data: { removed: "web", processesLeft: false },
    });
    expect(deps.terminated).toEqual([]);
    expect(tmux.calls).toEqual([`delete-buffer ${saved("%5", "web")}`]);
  });

  it("reports processes that survived SIGKILL", async () => {
    const web = pane({ paneId: "%5", left: 141, label: "web", command: "x", pid: 4321 });
    const tmux = new FakePaneTmux([...defaultLayout(), web]);
    const deps = makeDeps(tmux, { terminateProcessGroup: async () => false });
    expect(await removeWorktreePane(deps, hostWorktree, "web")).toEqual({
      ok: true,
      data: { removed: "web", processesLeft: true },
    });
  });

  it("refuses a profile pane and 404s an unknown label", async () => {
    const tmux = new FakePaneTmux(defaultLayout());
    const deps = makeDeps(tmux);
    expect(await removeWorktreePane(deps, hostWorktree, "agent")).toMatchObject({ ok: false, status: 409 });
    expect(await removeWorktreePane(deps, hostWorktree, "web")).toMatchObject({ ok: false, status: 404 });
    expect(deps.terminated).toEqual([]);
    expect(tmux.calls).toEqual([]);
  });
});

describe("panes of a chat-mode worktree", () => {
  const chatWorktree: PaneWorktree = { ...hostWorktree, profilePaneIds: ["agent"], agentPaneId: null };

  it("lists no pane while the worktree has no window", async () => {
    expect(await listWorktreePanes(makeDeps(new FakePaneTmux(null)), chatWorktree)).toEqual({
      ok: true,
      data: { panes: [] },
    });
  });

  it("creates the window with the first pane, then opens the next one right of it", async () => {
    const tmux = new FakePaneTmux(null);
    const deps = makeDeps(tmux);

    const first = await addWorktreePane(deps, chatWorktree, { label: "web", command: "bun run dev" });
    const second = await addWorktreePane(deps, chatWorktree, { label: "api", command: "bun run api" });

    expect(first).toMatchObject({ ok: true, data: { label: "web", paneId: "%10", running: true } });
    expect(second).toMatchObject({ ok: true, data: { label: "api", paneId: "%11" } });
    expect(tmux.calls.filter((call) => !call.startsWith("capture"))).toEqual([
      "window wm-repo-12345678:wm-feature wt-feature /wt/feature",
      "split %10 right 35%",
    ]);
  });

  it("anchors new panes on the profile's other panes, which stay without the agent", async () => {
    const tmux = new FakePaneTmux([pane({ paneId: "%1", label: "shell" })]);
    await addWorktreePane(
      makeDeps(tmux),
      { ...chatWorktree, profilePaneIds: ["agent", "shell"] },
      {
        label: "web",
        command: "x",
      },
    );
    expect(tmux.calls[0]).toBe("split %1 right 35%");
  });

  it("reads the output of a lone pane whose exit closed the window", async () => {
    const tmux = new FakePaneTmux(null, {
      status: 1,
      output: "boom\n\nPane is dead (status 1, Fri Dec 18 10:00:00 2026)\n",
    });
    const deps = makeDeps(tmux);
    const added = await addWorktreePane(deps, chatWorktree, { label: "web", command: "bun run dev" });

    expect(tmux.panes).toBeNull();
    expect(added).toMatchObject({ ok: true, data: { label: "web", running: false, exitCode: 1, lines: ["boom"] } });
    expect(await listWorktreePanes(deps, chatWorktree)).toMatchObject({
      ok: true,
      data: { panes: [{ label: "web", running: false, exitCode: 1, command: "bun run dev" }] },
    });
  });

  it("closes the window with its last pane", async () => {
    const tmux = new FakePaneTmux(null);
    const deps = makeDeps(tmux);
    await addWorktreePane(deps, chatWorktree, { label: "web", command: "x" });

    expect(await removeWorktreePane(deps, chatWorktree, "web")).toMatchObject({ ok: true });
    expect(tmux.panes).toBeNull();
    expect(await listWorktreePanes(deps, chatWorktree)).toEqual({ ok: true, data: { panes: [] } });
  });
});

const isolatedTmuxScriptPath = new URL("../../../scripts/run-with-isolated-tmux.sh", import.meta.url).pathname;

describe("worktree panes on a real tmux server", () => {
  it("stacks panes in one right-hand column of even height, caps it, and removes a pane with its children", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-pane-service-"));
    const worktreePath = join(testRoot, "wt");
    const runnerPath = join(testRoot, "runner.ts");
    await mkdir(worktreePath, { recursive: true });
    await Bun.write(join(worktreePath, "runtime.env"), "WEBMUX_TEST_VALUE=from-runtime-env\n");
    const moduleUrl = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${moduleUrl("../adapters/tmux.ts")};`,
        `import { terminateProcessGroup } from ${moduleUrl("../lib/process.ts")};`,
        `import * as panes from ${moduleUrl("../services/worktree-pane-service.ts")};`,
        "const worktreePath = process.argv[2];",
        "const gateway = new BunTmuxGateway();",
        'await gateway.ensureSession("svc", worktreePath);',
        'await gateway.createWindow({ sessionName: "svc", windowName: "wm-feature", cwd: worktreePath });',
        'await gateway.setPaneOption("svc:wm-feature.0", "@wm_pane_id", "agent");',
        "const deps = {",
        "  tmux: gateway,",
        "  runtimeEnvPath: async (path: string) => `${path}/runtime.env`,",
        "  findContainer: async () => null,",
        "  terminateProcessGroup: (pgid: number) => terminateProcessGroup(pgid, { graceMs: 1000 }),",
        "  sleep: (ms: number) => Bun.sleep(ms),",
        "};",
        'const worktree = { worktreeId: "wt-feature", branch: "feature", path: worktreePath, sessionName: "svc", windowName: "wm-feature", windowTarget: "svc:=wm-feature", runtime: "host" as const, profilePaneIds: ["agent"], agentPaneId: "agent" };',
        "const added = [];",
        'for (const label of ["a", "b", "c", "d", "e"]) {',
        "  added.push(await panes.addWorktreePane(deps, worktree, { label, command: 'echo \"$WEBMUX_TEST_VALUE\"; sleep 1000 & sleep 1000' }));",
        "}",
        'const layout = (await gateway.listPanes("svc:=wm-feature")) ?? [];',
        'const read = await panes.readWorktreePane(deps, worktree, "a", 10);',
        'const pgid = layout.find((pane) => pane.label === "a")?.pid ?? 0;',
        'const removed = await panes.removeWorktreePane(deps, worktree, "a");',
        'const groupLeft = Bun.spawnSync(["pgrep", "-g", String(pgid)]).stdout.toString().trim();',
        'const crashed = await panes.addWorktreePane(deps, worktree, { label: "e", command: "echo oops; exit 7" });',
        'const after = ((await gateway.listPanes("svc:=wm-feature")) ?? []).map((pane) => pane.label);',
        'const exitedRead = await panes.readWorktreePane(deps, worktree, "e", 10);',
        "const listed = await panes.listWorktreePanes(deps, worktree);",
        'const exitedRemoved = await panes.removeWorktreePane(deps, worktree, "e");',
        'const exitedReadAfterRm = await panes.readWorktreePane(deps, worktree, "e", 10);',
        "console.log(JSON.stringify({ added, layout, read, crashed, removed, groupLeft, after, exitedRead, listed, exitedRemoved, exitedReadAfterRm }));",
      ].join("\n"),
    );

    try {
      const proc = Bun.spawnSync(["bash", isolatedTmuxScriptPath, "bun", runnerPath, worktreePath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
      // The service logs to stdout before the result line.
      const result = JSON.parse(proc.stdout.toString().trim().split("\n").at(-1) ?? "") as {
        added: Array<{ ok: boolean; error?: string }>;
        layout: WindowPane[];
        read: { ok: boolean; data: { running: boolean; lines: string[] } };
        crashed: { ok: boolean; data: { running: boolean; exitCode: number | null; lines: string[] } };
        removed: { ok: boolean; data: { removed: string; processesLeft: boolean } };
        groupLeft: string;
        after: Array<string | null>;
        exitedRead: {
          ok: boolean;
          data: { running: boolean; exitCode: number | null; command: string; lines: string[] };
        };
        listed: { ok: boolean; data: { panes: Array<{ label: string; running: boolean; exitCode: number | null }> } };
        exitedRemoved: { ok: boolean; data: { removed: string; processesLeft: boolean } };
        exitedReadAfterRm: { ok: boolean; status: number };
      };

      expect(result.added.map((entry) => entry.ok)).toEqual([true, true, true, true, false]);
      expect(result.added[4].error).toBe("The pane column is full (4 panes); rm one first");
      const column = result.layout.filter((pane) => pane.command !== null).sort((a, b) => a.top - b.top);
      expect(column.map((pane) => pane.label)).toEqual(["a", "b", "c", "d"]);
      expect(new Set(column.map((pane) => pane.left)).size).toBe(1);
      const heights = column.map((pane) => pane.height);
      expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
      expect(result.read.data).toMatchObject({ running: true, lines: ["from-runtime-env"] });
      expect(result.removed).toEqual({ ok: true, data: { removed: "a", processesLeft: false } });
      expect(result.groupLeft).toBe("");
      expect(result.crashed).toMatchObject({ ok: true, data: { running: false, exitCode: 7, lines: ["oops"] } });
      // The exited pane closed itself; its output stays readable until rm.
      expect(result.after).toEqual(["agent", "b", "c", "d"]);
      expect(result.exitedRead).toMatchObject({
        ok: true,
        data: { running: false, exitCode: 7, command: "echo oops; exit 7", lines: ["oops"] },
      });
      expect(result.listed.data.panes.map(({ label, running, exitCode }) => ({ label, running, exitCode }))).toEqual([
        { label: "agent", running: true, exitCode: null },
        { label: "b", running: true, exitCode: null },
        { label: "c", running: true, exitCode: null },
        { label: "d", running: true, exitCode: null },
        { label: "e", running: false, exitCode: 7 },
      ]);
      expect(result.exitedRemoved).toEqual({ ok: true, data: { removed: "e", processesLeft: false } });
      expect(result.exitedReadAfterRm).toMatchObject({ ok: false, status: 404 });
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("chat-mode worktree panes on a real tmux server", () => {
  it("creates the worktree's window with its first pane and closes it with its last", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-pane-chat-"));
    const worktreePath = join(testRoot, "wt");
    const runnerPath = join(testRoot, "runner.ts");
    await mkdir(worktreePath, { recursive: true });
    await Bun.write(join(worktreePath, "runtime.env"), "");
    const moduleUrl = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${moduleUrl("../adapters/tmux.ts")};`,
        `import { terminateProcessGroup } from ${moduleUrl("../lib/process.ts")};`,
        `import * as panes from ${moduleUrl("../services/worktree-pane-service.ts")};`,
        "const worktreePath = process.argv[2];",
        "const gateway = new BunTmuxGateway();",
        "const deps = {",
        "  tmux: gateway,",
        "  runtimeEnvPath: async (path: string) => `${path}/runtime.env`,",
        "  findContainer: async () => null,",
        "  terminateProcessGroup: (pgid: number) => terminateProcessGroup(pgid, { graceMs: 1000 }),",
        "  sleep: (ms: number) => Bun.sleep(ms),",
        "};",
        'const worktree = { worktreeId: "wt-feature", branch: "feature", path: worktreePath, sessionName: "svc", windowName: "wm-feature", windowTarget: "svc:=wm-feature", runtime: "host" as const, profilePaneIds: ["agent"], agentPaneId: null };',
        "const before = await panes.listWorktreePanes(deps, worktree);",
        'const a = await panes.addWorktreePane(deps, worktree, { label: "a", command: "sleep 1000" });',
        'const b = await panes.addWorktreePane(deps, worktree, { label: "b", command: "sleep 1000" });',
        'const during = ((await gateway.listPanes("svc:=wm-feature")) ?? []).map((pane) => pane.label);',
        'const show = (option: string) => Bun.spawnSync(["tmux", "show-options", "-wqv", "-t", "svc:=wm-feature", option]).stdout.toString().trim();',
        'const options = { worktreeId: show("@wm_worktree_id"), role: show("@wm_window_role") };',
        'await panes.removeWorktreePane(deps, worktree, "a");',
        'await panes.removeWorktreePane(deps, worktree, "b");',
        'const after = await gateway.listPanes("svc:=wm-feature");',
        'const sessionLeft = Bun.spawnSync(["tmux", "has-session", "-t", "svc"]).exitCode === 0;',
        'const crashed = await panes.addWorktreePane(deps, worktree, { label: "c", command: "echo bye; exit 4" });',
        'const afterCrash = await gateway.listPanes("svc:=wm-feature");',
        'const crashedRead = await panes.readWorktreePane(deps, worktree, "c", 10);',
        'const crashedRemoved = await panes.removeWorktreePane(deps, worktree, "c");',
        "const listedAfterRm = await panes.listWorktreePanes(deps, worktree);",
        "console.log(JSON.stringify({ before, a: a.ok, b: b.ok, during, options, after, sessionLeft, crashed, afterCrash, crashedRead, crashedRemoved, listedAfterRm }));",
      ].join("\n"),
    );

    try {
      const proc = Bun.spawnSync(["bash", isolatedTmuxScriptPath, "bun", runnerPath, worktreePath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
      const result = JSON.parse(proc.stdout.toString().trim().split("\n").at(-1) ?? "") as Record<string, unknown>;

      expect(result).toEqual({
        before: { ok: true, data: { panes: [] } },
        a: true,
        b: true,
        during: ["a", "b"],
        options: { worktreeId: "wt-feature", role: "main" },
        after: null,
        sessionLeft: true,
        // A lone pane whose command exits takes the window with it, its output staying readable.
        crashed: {
          ok: true,
          data: {
            label: "c",
            paneId: expect.any(String),
            source: "command",
            running: false,
            exitCode: 4,
            command: "echo bye; exit 4",
            lines: ["bye"],
          },
        },
        afterCrash: null,
        crashedRead: { ok: true, data: expect.objectContaining({ running: false, exitCode: 4, lines: ["bye"] }) },
        crashedRemoved: { ok: true, data: { removed: "c", processesLeft: false } },
        listedAfterRm: { ok: true, data: { panes: [] } },
      });
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
