import { describe, expect, it } from "bun:test";
import {
  WM_PANE_ID_OPTION,
  WM_WINDOW_ROLE_OPTION,
  WM_WORKTREE_ID_OPTION,
  type TmuxBatch,
  type TmuxGateway,
} from "../adapters/tmux";
import {
  buildTmuxPaneSystemPrompt,
  ensureSessionLayout,
  isWorktreeOpen,
  planSessionLayout,
} from "../services/session-service";
import {
  buildArtifactSystemPrompt,
  buildCliConventionsSystemPrompt,
  buildPortRegistrationSystemPrompt,
  buildWebmuxCliSystemPrompt,
} from "../services/port-prompt";
import { runFakeBatch } from "./fake-tmux-batch";

class FakeTmuxGateway implements TmuxGateway {
  calls: string[] = [];
  existingWindows = new Set<string>();

  async getPaneId(_target: string): Promise<string> {
    return "%0";
  }

  async createParkedPane(_opts: {
    sessionName: string;
    parkingWindow: string;
    cwd: string;
    command: string;
    worktreeId: string;
  }): Promise<string> {
    return "%99";
  }

  async swapPanes(_source: string, _destination: string): Promise<void> {}

  async killPane(_target: string): Promise<void> {}

  async batch(build: (tmux: TmuxBatch) => void): Promise<void> {
    this.calls.push("batch:start");
    await runFakeBatch(this, build);
    this.calls.push("batch:end");
  }

  async ensureServer(): Promise<void> {
    this.calls.push("ensureServer");
  }

  async ensureSession(sessionName: string, cwd: string): Promise<void> {
    this.calls.push(`ensureSession:${sessionName}:${cwd}`);
  }

  async hasWindow(sessionName: string, windowName: string): Promise<boolean> {
    this.calls.push(`hasWindow:${sessionName}:${windowName}`);
    return this.existingWindows.has(`${sessionName}:${windowName}`);
  }

  async killWindow(sessionName: string, windowName: string): Promise<void> {
    this.calls.push(`killWindow:${sessionName}:${windowName}`);
  }

  async renameWindow(sessionName: string, windowName: string, newName: string): Promise<void> {
    this.calls.push(`renameWindow:${sessionName}:${windowName}:${newName}`);
  }

  async createWindow(opts: { sessionName: string; windowName: string; cwd: string; command?: string }): Promise<void> {
    this.calls.push(`createWindow:${opts.sessionName}:${opts.windowName}:${opts.cwd}:${opts.command ?? ""}`);
  }

  async splitWindow(opts: {
    target: string;
    split: "right" | "bottom";
    sizePct?: number;
    cwd: string;
    command?: string;
  }): Promise<void> {
    this.calls.push(`splitWindow:${opts.target}:${opts.split}:${opts.sizePct ?? ""}:${opts.cwd}:${opts.command ?? ""}`);
  }

  async setWindowOption(sessionName: string, windowName: string, option: string, value: string): Promise<void> {
    this.calls.push(`setWindowOption:${sessionName}:${windowName}:${option}:${value}`);
  }

  async setPaneOption(target: string, option: string, value: string): Promise<void> {
    this.calls.push(`setPaneOption:${target}:${option}:${value}`);
  }

  async runCommand(target: string, command: string): Promise<void> {
    this.calls.push(`runCommand:${target}:${command}`);
  }

  async selectPane(target: string): Promise<void> {
    this.calls.push(`selectPane:${target}`);
  }

  async listWindows() {
    return [];
  }
}

describe("buildTmuxPaneSystemPrompt", () => {
  it("addresses each non-agent pane by label lookup rather than by index", () => {
    const prompt = buildTmuxPaneSystemPrompt([
      { id: "agent", kind: "agent", focus: true },
      { id: "backend", kind: "command", command: "bun run dev" },
      { id: "frontend", kind: "shell" },
    ]);

    expect(prompt).toContain(
      '- `backend` (command): `pane=$(tmux list-panes -t "$TMUX_PANE" ' +
        `-f '#{==:#{${WM_PANE_ID_OPTION}},backend}' -F '#{pane_id}') ` +
        '&& tmux capture-pane -p -S -50 -t "${pane:?backend pane not found}"`',
    );
    expect(prompt).toContain(
      '- `frontend` (shell): `pane=$(tmux list-panes -t "$TMUX_PANE" ' +
        `-f '#{==:#{${WM_PANE_ID_OPTION}},frontend}' -F '#{pane_id}') ` +
        '&& tmux capture-pane -p -S -50 -t "${pane:?frontend pane not found}"`',
    );
    // The agent's own pane is not something it should be capturing from.
    expect(prompt).not.toContain("`agent` (agent)");
    // Index-based targeting is the bug this replaces: a split renumbers every pane after it.
    expect(prompt).not.toContain("#{window_name}').1");
  });

  it("never targets a capture at an unguarded label lookup", () => {
    const prompt = buildTmuxPaneSystemPrompt([
      { id: "agent", kind: "agent", focus: true },
      { id: "backend", kind: "command", command: "bun run dev" },
    ]);

    // A label resolving to nothing collapses `-t "$(lookup)"` to `-t ""`, which tmux resolves to the
    // calling pane: the agent silently captures its own output, exit code 0.
    expect(prompt).not.toContain('-t "$(tmux list-panes');
  });

  it("documents pane creation even when the profile has no other panes", () => {
    const prompt = buildTmuxPaneSystemPrompt([{ id: "agent", kind: "agent", focus: true }]);

    // No right-hand column yet: open one horizontally off the agent's own pane.
    expect(prompt).toContain('tmux split-window -d -h -l 35% -c "$PWD" -t "$TMUX_PANE" -P -F \'#{pane_id}\'');
    // A column already exists: stack under its rightmost pane, leaving the agent's pane alone.
    expect(prompt).toContain('tmux split-window -d -v -l 50% -c "$PWD" -t "$right" -P -F \'#{pane_id}\'');
    expect(prompt).toContain(
      'right=$(tmux list-panes -t "$TMUX_PANE" -F \'#{pane_left} #{pane_id}\' | sort -rn | head -1 | cut -d" " -f2)',
    );
    expect(prompt).not.toContain("can be inspected");
  });

  it("never launches a created pane's command as the pane process", () => {
    const prompt = buildTmuxPaneSystemPrompt([{ id: "agent", kind: "agent", focus: true }]);

    // A command passed to split-window becomes the pane's process, so tmux destroys the pane — and
    // its scrollback — as soon as that process exits or takes a Ctrl-C. send-keys into a shell pane
    // survives both.
    expect(prompt).toContain("tmux send-keys -t %7 -l -- 'your-command'; tmux send-keys -t %7 C-m");
    expect(prompt).not.toContain("-F '#{pane_id}' 'your-command'");
    // The agent's own pane must never be the thing that gets split vertically.
    expect(prompt).not.toContain('-v -l 25% -c "$PWD" -t "$TMUX_PANE"');
  });
});

describe("buildPortRegistrationSystemPrompt", () => {
  it("tells the agent to get server ports from webmux", () => {
    const prompt = buildPortRegistrationSystemPrompt();

    expect(prompt).toContain("`PORT=$(webmux port get web) bun run dev`");
    expect(prompt).toContain("`webmux port get web --port 5173`");
    expect(prompt).toContain("`webmux port rm <label>`");
    expect(prompt).toContain("`webmux port get web --keep`");
  });

  it("is kept out of the tmux pane instructions", () => {
    const prompt = buildTmuxPaneSystemPrompt([{ id: "agent", kind: "agent", focus: true }]);

    expect(prompt).not.toContain("webmux port");
  });
});

describe("buildArtifactSystemPrompt", () => {
  it("tells the agent to register documents and put their viewer link in its reply", () => {
    expect(buildArtifactSystemPrompt()).toContain('`webmux artifact add <path> [--title "…"]`');
    expect(buildArtifactSystemPrompt()).toContain("Put that link in your reply");
  });

  it("is part of the webmux CLI prompt, after the port instructions", () => {
    expect(buildWebmuxCliSystemPrompt()).toBe(
      `${buildPortRegistrationSystemPrompt()}\n\n${buildArtifactSystemPrompt()}\n\n${buildCliConventionsSystemPrompt()}`,
    );
    expect(buildCliConventionsSystemPrompt()).toContain("`webmux help --json`");
    expect(buildCliConventionsSystemPrompt()).toContain("--no-focus");
  });
});

describe("planSessionLayout", () => {
  it("materializes pane cwd and command with a deterministic session/window name", () => {
    const plan = planSessionLayout(
      "/repo/project",
      "feature/search",
      "wt_test",
      [
        { id: "agent", kind: "agent", focus: true },
        { id: "shell", kind: "shell", split: "right", sizePct: 25 },
        {
          id: "dev",
          kind: "command",
          command: "npm run dev",
          split: "bottom",
          cwd: "repo",
          workingDir: "apps/web",
        },
      ],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: {
          agent: "webmux-agent --start",
          shell: "webmux-shell --shell",
        },
      },
    );

    expect(plan.windowName).toBe("wm-feature/search");
    expect(plan.shellCommand).toBe("webmux-shell --shell");
    expect(plan.panes).toEqual([
      {
        id: "agent",
        index: 0,
        kind: "agent",
        cwd: "/repo/project/__worktrees/feature-search",
        startupCommand: "webmux-agent --start",
        focus: true,
      },
      {
        id: "shell",
        index: 1,
        kind: "shell",
        cwd: "/repo/project/__worktrees/feature-search",
        focus: false,
        split: "right",
        sizePct: 25,
      },
      {
        id: "dev",
        index: 2,
        kind: "command",
        cwd: "/repo/project",
        startupCommand: "cd -- '/repo/project/apps/web' && npm run dev",
        focus: false,
        split: "bottom",
      },
    ]);
    expect(plan.focusPaneIndex).toBe(0);
  });

  it("keeps absolute command workingDir values intact", () => {
    const plan = planSessionLayout(
      "/repo/project",
      "feature/search",
      "wt_test",
      [
        {
          id: "dev",
          kind: "command",
          command: "bun run dev",
          workingDir: "/repo/shared/frontend",
        },
      ],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: {
          agent: "agent",
          shell: "shell",
        },
      },
    );

    expect(plan.panes[0]?.startupCommand).toBe("cd -- '/repo/shared/frontend' && bun run dev");
  });

  it("throws when a command pane has no command", () => {
    expect(() =>
      planSessionLayout("/repo/project", "feature/search", "wt_test", [{ id: "dev", kind: "command" }], {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: {
          agent: "agent",
          shell: "shell",
        },
      }),
    ).toThrow('Pane "dev" is kind=command but has no command');
  });
});

describe("ensureSessionLayout", () => {
  it("builds the whole window in one tmux batch instead of a process per command", async () => {
    const tmux = new FakeTmuxGateway();
    const plan = planSessionLayout(
      "/repo/project",
      "feature/search",
      "wt_test",
      [
        { id: "agent", kind: "agent", focus: true },
        { id: "shell", kind: "shell", split: "right", sizePct: 25 },
      ],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: { agent: "agent-start", shell: "shell-cmd" },
      },
    );

    await ensureSessionLayout(tmux, plan);

    const start = tmux.calls.indexOf("batch:start");
    const end = tmux.calls.indexOf("batch:end");
    expect(tmux.calls.filter((call) => call === "batch:start")).toHaveLength(1);
    const outside = [...tmux.calls.slice(0, start), ...tmux.calls.slice(end + 1)];
    expect(outside.map((call) => call.split(":")[0])).toEqual(["ensureServer", "ensureSession", "hasWindow"]);
    expect(tmux.calls[start + 1]).toStartWith("createWindow:");
    expect(tmux.calls[end - 1]).toBe(`selectPane:${plan.sessionName}:${plan.windowName}.0`);
  });

  it("creates a fresh window and realizes all panes in order", async () => {
    const tmux = new FakeTmuxGateway();
    const plan = planSessionLayout(
      "/repo/project",
      "feature/search",
      "wt_test",
      [
        { id: "agent", kind: "agent", focus: true },
        { id: "shell", kind: "shell", split: "right", sizePct: 25 },
      ],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: {
          agent: "agent-start",
          shell: "shell-cmd",
        },
      },
    );

    await ensureSessionLayout(tmux, plan);

    expect(tmux.calls).toContain("ensureServer");
    expect(
      tmux.calls.some((call) =>
        call.startsWith(
          `createWindow:${plan.sessionName}:${plan.windowName}:/repo/project/__worktrees/feature-search:shell-cmd`,
        ),
      ),
    ).toBe(true);
    expect(tmux.calls).toContain(`setWindowOption:${plan.sessionName}:${plan.windowName}:pane-base-index:0`);
    // The stable identity anchor: survives a branch rename, unlike the window name.
    expect(tmux.calls).toContain(
      `setWindowOption:${plan.sessionName}:${plan.windowName}:${WM_WORKTREE_ID_OPTION}:wt_test`,
    );
    expect(tmux.calls).toContain(
      `setWindowOption:${plan.sessionName}:${plan.windowName}:${WM_WINDOW_ROLE_OPTION}:main`,
    );
    expect(
      tmux.calls.some((call) =>
        call.startsWith(
          `splitWindow:${plan.sessionName}:${plan.windowName}.0:right:25:/repo/project/__worktrees/feature-search:shell-cmd`,
        ),
      ),
    ).toBe(true);
    expect(tmux.calls).toContain(`runCommand:${plan.sessionName}:${plan.windowName}.0:agent-start`);
    expect(tmux.calls.at(-2)).toBe(`selectPane:${plan.sessionName}:${plan.windowName}.0`);
    // Every pane carries its template id, so later lookups never rely on an index.
    expect(tmux.calls).toContain(`setPaneOption:${plan.sessionName}:${plan.windowName}.0:${WM_PANE_ID_OPTION}:agent`);
    expect(tmux.calls).toContain(`setPaneOption:${plan.sessionName}:${plan.windowName}.1:${WM_PANE_ID_OPTION}:shell`);
    // Labelling must happen while the planned indexes still hold — before any startup command runs
    // and can split the window itself.
    const lastLabel = tmux.calls.findLastIndex((call) => call.startsWith("setPaneOption:"));
    const firstStartup = tmux.calls.findIndex((call) => call.startsWith("runCommand:"));
    expect(lastLabel).toBeLessThan(firstStartup);
  });

  it("replaces an existing window before recreating it", async () => {
    const tmux = new FakeTmuxGateway();
    const plan = planSessionLayout(
      "/repo/project",
      "feature/search",
      "wt_test",
      [{ id: "agent", kind: "agent", focus: true }],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-search",
        paneCommands: {
          agent: "agent-start",
          shell: "shell-cmd",
        },
      },
    );
    tmux.existingWindows.add(`${plan.sessionName}:${plan.windowName}`);

    await ensureSessionLayout(tmux, plan);

    expect(tmux.calls).toContain(`killWindow:${plan.sessionName}:${plan.windowName}`);
  });

  it("leaves one window when the same layout is ensured twice at once", async () => {
    // Every check yields, so without the per-window queue both calls see the window missing and create it.
    class WindowCountingTmux extends FakeTmuxGateway {
      readonly windowCounts = new Map<string, number>();

      override async hasWindow(sessionName: string, windowName: string): Promise<boolean> {
        // Like a tmux reply: reflects the state when the command ran, delivered a moment later.
        const exists = (this.windowCounts.get(`${sessionName}:${windowName}`) ?? 0) > 0;
        await Bun.sleep(1);
        return exists;
      }

      override async killWindow(sessionName: string, windowName: string): Promise<void> {
        await Bun.sleep(1);
        const key = `${sessionName}:${windowName}`;
        this.windowCounts.set(key, Math.max(0, (this.windowCounts.get(key) ?? 0) - 1));
      }

      override async createWindow(opts: {
        sessionName: string;
        windowName: string;
        cwd: string;
        command?: string;
      }): Promise<void> {
        const key = `${opts.sessionName}:${opts.windowName}`;
        this.windowCounts.set(key, (this.windowCounts.get(key) ?? 0) + 1);
      }
    }
    const tmux = new WindowCountingTmux();
    const plan = planSessionLayout(
      "/repo/project",
      "feature/race",
      "wt_race",
      [{ id: "agent", kind: "agent", focus: true }],
      {
        repoRoot: "/repo/project",
        worktreePath: "/repo/project/__worktrees/feature-race",
        paneCommands: { agent: "agent-cmd", shell: "shell-cmd" },
      },
    );

    await Promise.all([ensureSessionLayout(tmux, plan), ensureSessionLayout(tmux, plan)]);

    expect(tmux.windowCounts.get(`${plan.sessionName}:${plan.windowName}`)).toBe(1);
  });
});

describe("isWorktreeOpen", () => {
  it("checks the expected project session and window names", async () => {
    const tmux = new FakeTmuxGateway();
    const open = await isWorktreeOpen(tmux, "/repo/project", "feature/search");

    expect(open).toBe(false);
    expect(tmux.calls.some((call) => call.includes(":wm-feature/search"))).toBe(true);
  });
});
