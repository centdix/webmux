import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

/** End to end: a real server on its own tmux socket, driven by the real CLI. The server runs
 *  through run-with-isolated-tmux.sh; the CLI runs outside it with TMUX unset and `tmux` shimmed to the same
 *  socket, so nothing reaches the default tmux server. A fake `claude` stands in for the TUI (and answers `--version`, which the chat check reads). */

const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const ISOLATED_TMUX = join(REPO_ROOT, "scripts/run-with-isolated-tmux.sh");
const SERVER = join(REPO_ROOT, "backend/src/server.ts");
const CLI = join(REPO_ROOT, "bin/src/webmux.ts");
const REAL_TMUX = Bun.which("tmux");
const SOCKET = `webmux-e2e-mode-${process.pid}-${Date.now()}`;
const BRANCH = "e2e-chat";

const CONFIG = `name: e2e
workspace:
  mainBranch: main
  defaultAgent: claude
profiles:
  default:
    runtime: host
    panes:
      - id: agent
        kind: agent
        focus: true
`;

let root = "";
let repo = "";
let port = 0;
let server: Subprocess | null = null;
let baseEnv: Record<string, string> = {};

function git(args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

async function writeExecutable(path: string, text: string): Promise<void> {
  await Bun.write(path, text);
  await chmod(path, 0o755);
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const free = probe.port ?? 0;
  await probe.stop(true);
  return free;
}

/** One line per pane of the isolated tmux server: window, window role, pane label, pid. */
function tmuxPanes(): Array<{ window: string; role: string; label: string; pid: number }> {
  if (!REAL_TMUX) throw new Error("tmux not found");
  const result = Bun.spawnSync(
    [
      REAL_TMUX,
      "-L",
      SOCKET,
      "-f",
      "/dev/null",
      "list-panes",
      "-a",
      "-F",
      "#{window_name}\t#{@wm_window_role}\t#{@wm_pane_id}\t#{pane_pid}",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return result.stdout
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [window = "", role = "", label = "", pid = "0"] = line.split("\t");
      return { window, role, label, pid: Number(pid) };
    });
}

/** The labels of the panes of the worktree's window, left to right; null when it has no window. */
function worktreeWindowLabels(): string[] | null {
  const panes = tmuxPanes().filter((pane) => pane.role === "main");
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
  return tmuxPanes().some((pane) => {
    const children = Bun.spawnSync(["pgrep", "-P", String(pane.pid), "-f", `fake-${agent}-marker`], {
      stdout: "pipe",
    });
    return children.stdout.toString().trim() !== "";
  });
}

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI, "--server", String(port), ...args], {
    cwd: repo,
    env: { ...baseEnv, PATH: `${join(root, "shim")}:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function cliJson(args: string[]): Promise<Record<string, unknown>> {
  const result = await cli([...args, "--json"]);
  if (result.code !== 0)
    throw new Error(`webmux ${args.join(" ")} exited ${result.code}: ${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(!REAL_TMUX)("agent modes end to end (real server and CLI, isolated tmux)", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "webmux-e2e-mode-"));
    repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    await mkdir(join(root, "home"), { recursive: true });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "e2e"]);
    git(["config", "user.email", "e2e@example.com"]);
    await Bun.write(join(repo, ".webmux.yaml"), CONFIG);
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);

    // Capture the positional user prompt, then keep the fake TUI running.
    await writeExecutable(
      join(root, "fakebin", "claude"),
      [
        "#!/usr/bin/env bash",
        '[ "$1" = "--version" ] && { echo "2.1.346 (Claude Code)"; exit 0; }',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--" ]; then printf "%s" "$2" > "$HOME/terminal-prompt"; break; fi',
        "  shift",
        "done",
        "exec -a fake-claude-marker sleep 600",
      ].join("\n"),
    );
    await writeExecutable(
      join(root, "fakebin", "opencode"),
      '#!/usr/bin/env bash\n[ "$1" = "--version" ] && { echo "1.19.6"; exit 0; }\nexec -a fake-opencode-marker sleep 600\n',
    );
    await writeExecutable(
      join(root, "shim", "tmux"),
      `#!/usr/bin/env bash\nexec ${REAL_TMUX} -L ${SOCKET} -f /dev/null "$@"\n`,
    );

    port = await freePort();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "TMUX" && key !== "TMUX_PANE") env[key] = value;
    }
    baseEnv = {
      ...env,
      HOME: join(root, "home"),
      SHELL: "/bin/bash",
      WEBMUX_DEV_ISOLATED: "1",
      WEBMUX_DEV_STATE_SCOPE: repo,
    };
    // PATH is extended inside the isolated env, after the wrapper put its tmux shim first, and the server
    // refuses to start unless `tmux` resolves to that shim.
    const inner = [
      'PATH="$WEBMUX_E2E_FAKEBIN:$PATH"',
      'case "$(command -v tmux)" in */webmux-isolated-tmux.*/bin/tmux) ;; *) echo "tmux is not isolated" >&2; exit 97;; esac',
      'exec bun "$WEBMUX_E2E_SERVER"',
    ].join("\n");
    server = Bun.spawn(["bash", ISOLATED_TMUX, "bash", "-c", inner], {
      cwd: repo,
      env: {
        ...baseEnv,
        PORT: String(port),
        WEBMUX_ISOLATED_TMUX_SOCKET_NAME: SOCKET,
        WEBMUX_E2E_FAKEBIN: join(root, "fakebin"),
        WEBMUX_E2E_SERVER: SERVER,
      },
      stdout: Bun.env.WEBMUX_E2E_DEBUG ? "inherit" : "ignore",
      stderr: Bun.env.WEBMUX_E2E_DEBUG ? "inherit" : "ignore",
    });
    await waitFor(async () => {
      if (server?.exitCode !== null) throw new Error(`server exited with ${server?.exitCode}`);
      return await fetch(`http://localhost:${port}/api/projects`).then(
        (res) => res.ok,
        () => false,
      );
    }, "the server");
    const added = await cli(["project", "add", repo]);
    if (added.code !== 0) throw new Error(added.stdout + added.stderr);
  }, 60_000);

  afterAll(async () => {
    if (server) {
      // The wrapper's exit trap stops the server and kills its own tmux socket.
      server.kill("SIGTERM");
      await server.exited;
    }
    if (REAL_TMUX) Bun.spawnSync([REAL_TMUX, "-L", SOCKET, "-f", "/dev/null", "kill-server"], { stderr: "ignore" });
    if (root) await rm(root, { recursive: true, force: true });
  }, 30_000);

  it("creates a chat worktree without a window and points open at the chat", async () => {
    const added = await cliJson(["add", BRANCH, "--mode", "chat", "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch: BRANCH, agentMode: "chat", mux: false }] });

    const shown = await cliJson(["show", BRANCH]);
    expect(shown).toMatchObject({ agentMode: "chat", mux: false });
    expect(worktreeWindowLabels()).toBeNull();

    const opened = await cli(["open", BRANCH]);
    expect(opened.code).toBe(0);
    expect(opened.stdout + opened.stderr).toContain(`chat with it at http://localhost:${port}/#`);
    expect(opened.stdout + opened.stderr).toContain(`webmux mode ${BRANCH} terminal`);
    expect(worktreeWindowLabels()).toBeNull();

    expect((await cli(["mode", BRANCH])).stdout.trim()).toBe("chat");
  }, 60_000);

  it("creates the window with the first pane and closes it with the last", async () => {
    expect((await cli(["pane", "add", "web", "-w", BRANCH, "--", "sleep", "600"])).code).toBe(0);
    expect(worktreeWindowLabels()).toEqual(["web"]);
    expect(await cliJson(["pane", "ls", "-w", BRANCH])).toMatchObject({ panes: [{ label: "web", running: true }] });

    expect((await cli(["pane", "rm", "web", "-w", BRANCH])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();
    expect(await cliJson(["pane", "ls", "-w", BRANCH])).toEqual({ panes: [] });
  }, 60_000);

  it("switches to terminal, putting the agent pane left of the other panes, and back to chat", async () => {
    expect((await cli(["pane", "add", "web", "-w", BRANCH, "--", "sleep", "600"])).code).toBe(0);

    expect(await cliJson(["mode", BRANCH, "terminal"])).toMatchObject({ mode: "terminal", changed: true });
    expect(worktreeWindowLabels()).toEqual(["agent", "web"]);
    await waitFor(() => fakeTuiRunning(), "the TUI to start");
    expect(await cliJson(["show", BRANCH])).toMatchObject({ agentMode: "terminal", mux: true });

    const agentPid = tmuxPanes().find((pane) => pane.label === "agent")?.pid ?? 0;
    expect(await cliJson(["mode", BRANCH, "chat"])).toMatchObject({ mode: "chat", changed: true });
    expect(worktreeWindowLabels()).toEqual(["web"]);
    expect(processAlive(agentPid)).toBe(false);
    expect(fakeTuiRunning()).toBe(false);
    expect(await cliJson(["mode", BRANCH, "chat"])).toMatchObject({ mode: "chat", changed: false });
  }, 60_000);

  it("creates the window for the agent pane when a chat worktree has none", async () => {
    expect((await cli(["pane", "rm", "web", "-w", BRANCH])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();

    expect((await cli(["mode", BRANCH, "terminal"])).code).toBe(0);
    expect(worktreeWindowLabels()).toEqual(["agent"]);
    await waitFor(() => fakeTuiRunning(), "the TUI to start");

    expect((await cli(["mode", BRANCH, "chat"])).code).toBe(0);
    expect(worktreeWindowLabels()).toBeNull();
    expect(fakeTuiRunning()).toBe(false);
  }, 60_000);

  it("runs an opencode worktree in chat mode and switches it to its TUI", async () => {
    const branch = "e2e-opencode";
    const added = await cliJson(["add", branch, "--agent", "opencode", "--mode", "chat", "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch, agentName: "opencode", agentMode: "chat", mux: false }] });

    expect(await cliJson(["mode", branch, "terminal"])).toMatchObject({ mode: "terminal", changed: true });
    await waitFor(() => fakeTuiRunning("opencode"), "the opencode TUI to start");
    expect(await cliJson(["mode", branch, "chat"])).toMatchObject({ mode: "chat", changed: true });
    expect(fakeTuiRunning("opencode")).toBe(false);
  }, 60_000);

  it("passes a long initial prompt as the terminal agent's user prompt", async () => {
    const branch = "e2e-long-prompt";
    const prompt =
      "Jira ticket ENG-123\n\n" + "Details: café, 'quotes', and $(literal shell syntax)\n".repeat(400) + "End.";
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(16_000);
    const added = await cli(["add", branch, "--mode", "terminal", "--prompt", prompt, "--no-focus", "--json"]);
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ worktrees: [{ branch, agentMode: "terminal", mux: true }] });
    const captured = Bun.file(join(root, "home", "terminal-prompt"));
    await waitFor(() => captured.exists(), "the terminal agent to receive its initial user prompt");
    expect(await captured.text()).toBe(prompt);
    const launchFiles = new Bun.Glob(".git/worktrees/*/webmux/agent-launch-*.sh");
    expect([...launchFiles.scanSync({ cwd: repo, dot: true })]).toEqual([]);
    expect((await cli(["close", branch])).code).toBe(0);
  }, 60_000);

  it("starts a worktree added without --mode in terminal, and in chat once chat is the global default", async () => {
    expect(await cliJson(["add", "e2e-default-terminal", "--no-focus"])).toMatchObject({
      worktrees: [{ agentMode: "terminal" }],
    });

    const toggled = await fetch(`http://localhost:${port}/api/settings`, {
      method: "PUT",
      body: JSON.stringify({ defaultAgentMode: "chat" }),
    });
    expect(toggled.status).toBe(200);

    expect(await cliJson(["add", "e2e-default-chat", "--no-focus"])).toMatchObject({
      worktrees: [{ agentMode: "chat" }],
    });
  }, 60_000);
});
