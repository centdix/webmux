import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { REAL_TMUX, startE2eServer, waitFor, writeExecutable, type E2eServer } from "./e2e-server.ts";

/** End to end: switching worktrees between chat and terminal. A fake `claude` stands in for the TUI (and answers
 *  `--version`, which the chat check reads). */

const BRANCH = "e2e-chat";

let e2e: E2eServer;
let promptPath: string;

/** The labels of the panes of the worktree's window, left to right; null when it has no window. */
function worktreeWindowLabels(): string[] | null {
  const panes = e2e.tmuxPanes().filter((pane) => pane.role === "main");
  return panes.length === 0 ? null : panes.map((pane) => pane.label);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Processes of the isolated server whose command line runs the fake TUI (`fake-<agent>-marker`). */
function fakeTuiRunning(agent = "claude"): boolean {
  return e2e.tmuxPanes().some((pane) => {
    const children = Bun.spawnSync(["pgrep", "-P", String(pane.pid), "-f", `fake-${agent}-marker`], {
      stdout: "pipe",
    });
    return children.stdout.toString().trim() !== "";
  });
}

describe.skipIf(!REAL_TMUX)("agent modes end to end (real server and CLI, isolated tmux)", () => {
  beforeAll(async () => {
    e2e = await startE2eServer("mode", async ({ binDir, dataDir }) => {
      promptPath = join(dataDir, "terminal-prompt");
      await writeExecutable(
        join(binDir, "claude"),
        [
          "#!/usr/bin/env bash",
          '[ "$1" = "--version" ] && { echo "2.1.346 (Claude Code)"; exit 0; }',
          'while [ "$#" -gt 0 ]; do',
          `  if [ "$1" = "--" ]; then printf "%s" "$2" > "${promptPath}.tmp"; mv "${promptPath}.tmp" "${promptPath}"; break; fi`,
          "  shift",
          "done",
          "exec -a fake-claude-marker sleep 600",
        ].join("\n"),
      );
      await writeExecutable(
        join(binDir, "opencode"),
        '#!/usr/bin/env bash\n[ "$1" = "--version" ] && { echo "1.19.6"; exit 0; }\nexec -a fake-opencode-marker sleep 600\n',
      );
    });
  }, 60_000);

  afterAll(() => e2e?.stop(), 30_000);

  it("creates a chat worktree without a window and points open at the chat", async () => {
    const added = await e2e.cliJson(["add", BRANCH, "--mode", "chat", "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch: BRANCH, agentMode: "chat", mux: false }] });

    const shown = await e2e.cliJson(["show", BRANCH]);
    expect(shown).toMatchObject({ agentMode: "chat", mux: false });
    expect(worktreeWindowLabels()).toBeNull();

    const opened = await e2e.cli(["open", BRANCH]);
    expect(opened.code).toBe(0);
    expect(opened.stdout + opened.stderr).toContain(`chat with it at http://localhost:${e2e.port}/#`);
    expect(opened.stdout + opened.stderr).toContain(`webmux mode ${BRANCH} terminal`);
    expect(worktreeWindowLabels()).toBeNull();

    expect((await e2e.cli(["mode", BRANCH])).stdout.trim()).toBe("chat");
  }, 60_000);

  it("creates the window with the first pane and closes it with the last", async () => {
    expect((await e2e.cli(["pane", "add", "web", "-w", BRANCH, "--", "sleep", "600"])).code).toBe(0);
    expect(worktreeWindowLabels()).toEqual(["web"]);
    expect(await e2e.cliJson(["pane", "ls", "-w", BRANCH])).toMatchObject({ panes: [{ label: "web", running: true }] });

    expect((await e2e.cli(["pane", "rm", "web", "-w", BRANCH])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();
    expect(await e2e.cliJson(["pane", "ls", "-w", BRANCH])).toEqual({ panes: [] });
  }, 60_000);

  it("switches to terminal, putting the agent pane left of the other panes, and back to chat", async () => {
    expect((await e2e.cli(["pane", "add", "web", "-w", BRANCH, "--", "sleep", "600"])).code).toBe(0);

    expect(await e2e.cliJson(["mode", BRANCH, "terminal"])).toMatchObject({ mode: "terminal", changed: true });
    expect(worktreeWindowLabels()).toEqual(["agent", "web"]);
    await waitFor(() => fakeTuiRunning(), "the TUI to start");
    expect(await e2e.cliJson(["show", BRANCH])).toMatchObject({ agentMode: "terminal", mux: true });

    const agentPid = e2e.tmuxPanes().find((pane) => pane.label === "agent")?.pid ?? 0;
    expect(await e2e.cliJson(["mode", BRANCH, "chat"])).toMatchObject({ mode: "chat", changed: true });
    expect(worktreeWindowLabels()).toEqual(["web"]);
    expect(processAlive(agentPid)).toBe(false);
    expect(fakeTuiRunning()).toBe(false);
    expect(await e2e.cliJson(["mode", BRANCH, "chat"])).toMatchObject({ mode: "chat", changed: false });
  }, 60_000);

  it("creates the window for the agent pane when a chat worktree has none", async () => {
    expect((await e2e.cli(["pane", "rm", "web", "-w", BRANCH])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();

    expect((await e2e.cli(["mode", BRANCH, "terminal"])).code).toBe(0);
    expect(worktreeWindowLabels()).toEqual(["agent"]);
    await waitFor(() => fakeTuiRunning(), "the TUI to start");

    expect((await e2e.cli(["mode", BRANCH, "chat"])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();
    expect(fakeTuiRunning()).toBe(false);
  }, 60_000);

  it("runs an opencode worktree in chat mode and switches it to its TUI", async () => {
    const branch = "e2e-opencode";
    const added = await e2e.cliJson(["add", branch, "--agent", "opencode", "--mode", "chat", "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch, agentName: "opencode", agentMode: "chat", mux: false }] });

    expect(await e2e.cliJson(["mode", branch, "terminal"])).toMatchObject({ mode: "terminal", changed: true });
    await waitFor(() => fakeTuiRunning("opencode"), "the opencode TUI to start");
    expect(await e2e.cliJson(["mode", branch, "chat"])).toMatchObject({ mode: "chat", changed: true });
    expect(fakeTuiRunning("opencode")).toBe(false);
  }, 60_000);

  it("passes a long initial prompt as the terminal agent's user prompt", async () => {
    const branch = "e2e-long-prompt";
    const prompt =
      "Jira ticket ENG-123\n\n" + "Details: café, 'quotes', and $(literal shell syntax)\n".repeat(400) + "End.";
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(16_000);
    const added = await e2e.cli(["add", branch, "--mode", "terminal", "--prompt", prompt, "--no-focus", "--json"]);
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ worktrees: [{ branch, agentMode: "terminal", mux: true }] });
    const captured = Bun.file(promptPath);
    await waitFor(() => captured.exists(), "the terminal agent to receive its initial user prompt");
    expect(await captured.text()).toBe(prompt);
    const launchFiles = new Bun.Glob(".git/worktrees/*/webmux/agent-launch-*.sh");
    expect([...launchFiles.scanSync({ cwd: e2e.repo, dot: true })]).toEqual([]);
    expect((await e2e.cli(["close", branch])).code).toBe(0);
  }, 60_000);

  it("starts a worktree added without --mode in terminal, and in chat once chat is the global default", async () => {
    expect(await e2e.cliJson(["add", "e2e-default-terminal", "--no-focus"])).toMatchObject({
      worktrees: [{ agentMode: "terminal" }],
    });

    const toggled = await fetch(`http://localhost:${e2e.port}/api/settings`, {
      method: "PUT",
      body: JSON.stringify({ defaultAgentMode: "chat" }),
    });
    expect(toggled.status).toBe(200);

    expect(await e2e.cliJson(["add", "e2e-default-chat", "--no-focus"])).toMatchObject({
      worktrees: [{ agentMode: "chat" }],
    });
  }, 60_000);
});
