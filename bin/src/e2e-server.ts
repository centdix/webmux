import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

/** A real server on its own tmux socket, driven by the real CLI, on a disposable repository. The server runs through
 *  run-with-isolated-tmux.sh; the CLI runs outside it with TMUX unset and `tmux` shimmed to the same socket, so
 *  nothing reaches the default tmux server. */

const REPO_ROOT = new URL("../..", import.meta.url).pathname;
const ISOLATED_TMUX = join(REPO_ROOT, "scripts/run-with-isolated-tmux.sh");
const SERVER = join(REPO_ROOT, "backend/src/server.ts");
const CLI = join(REPO_ROOT, "bin/src/webmux.ts");
export const REAL_TMUX = Bun.which("tmux");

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

export interface TmuxPane {
  window: string;
  role: string;
  label: string;
  pid: number;
}

export interface E2eServer {
  port: number;
  repo: string;
  /** Runs in the first repository unless `cwd` names another one. */
  cli(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Runs a CLI command with `--json` and fails when the command does. */
  cliJson(args: string[]): Promise<Record<string, unknown>>;
  /** Registers another repository with the same config, in a directory called `name`, and returns its path. */
  addProject(name: string): Promise<string>;
  /** One entry per pane of the isolated tmux server. */
  tmuxPanes(): TmuxPane[];
  stop(): Promise<void>;
}

export async function writeExecutable(path: string, text: string): Promise<void> {
  await Bun.write(path, text);
  await chmod(path, 0o755);
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const free = probe.port ?? 0;
  await probe.stop(true);
  return free;
}

async function createRepo(repo: string, config: string): Promise<void> {
  const git = (args: string[]): void => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  await mkdir(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "e2e"]);
  git(["config", "user.email", "e2e@example.com"]);
  await Bun.write(join(repo, ".webmux.yaml"), config);
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
}

/** Starts the server with one repository registered, in a directory called `repo`. `installTools` fills `binDir`, which
 *  comes first on the server's PATH, with the fake agents and tools; both directories are deleted by `stop`.
 *  `extraConfig` is YAML added to each project's `.webmux.yaml`. */
export async function startE2eServer(
  name: string,
  installTools: (dirs: { binDir: string; dataDir: string }) => Promise<void>,
  extraConfig = "",
): Promise<E2eServer> {
  if (!REAL_TMUX) throw new Error("tmux not found");
  const tmux = REAL_TMUX;
  const socket = `webmux-e2e-${name}-${process.pid}-${Date.now()}`;
  const root = await mkdtemp(join(tmpdir(), `webmux-e2e-${name}-`));
  const repo = join(root, "repo");
  const binDir = join(root, "fakebin");
  const dataDir = join(root, "data");
  let server: Subprocess | null = null;

  // For everything that talks to the isolated tmux: `TMUX_TMPDIR` moves the sockets. In a webmux pane,
  // `WEBMUX_PROJECT_DIR` names a real project, which this server would load and act on.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "TMUX" && key !== "TMUX_PANE" && !key.startsWith("WEBMUX_")) env[key] = value;
  }
  const isolatedTmux = (args: string[]): string =>
    Bun.spawnSync([tmux, "-L", socket, "-f", "/dev/null", ...args], {
      env,
      stdout: "pipe",
      stderr: "ignore",
    }).stdout.toString();

  const stop = async (): Promise<void> => {
    if (server) {
      // The wrapper's exit trap stops the server and kills its own tmux socket.
      server.kill("SIGTERM");
      await server.exited;
    }
    isolatedTmux(["kill-server"]);
    await rm(root, { recursive: true, force: true });
  };

  try {
    await Promise.all([
      createRepo(repo, CONFIG + extraConfig),
      mkdir(join(root, "home")),
      mkdir(binDir),
      mkdir(dataDir),
    ]);
    await installTools({ binDir, dataDir });
    await writeExecutable(
      join(root, "shim", "tmux"),
      `#!/usr/bin/env bash\nexec ${tmux} -L ${socket} -f /dev/null "$@"\n`,
    );

    const port = await freePort();
    const baseEnv = {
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
    const started = Bun.spawn(["bash", ISOLATED_TMUX, "bash", "-c", inner], {
      cwd: repo,
      env: {
        ...baseEnv,
        PORT: String(port),
        WEBMUX_ISOLATED_TMUX_SOCKET_NAME: socket,
        WEBMUX_E2E_FAKEBIN: binDir,
        WEBMUX_E2E_SERVER: SERVER,
      },
      stdout: Bun.env.WEBMUX_E2E_DEBUG ? "inherit" : "ignore",
      stderr: Bun.env.WEBMUX_E2E_DEBUG ? "inherit" : "ignore",
    });
    server = started;
    await waitFor(async () => {
      if (started.exitCode !== null) throw new Error(`server exited with ${started.exitCode}`);
      return await fetch(`http://localhost:${port}/api/projects`).then(
        (res) => res.ok,
        () => false,
      );
    }, "the server");

    const cli: E2eServer["cli"] = async (args, cwd = repo) => {
      const proc = Bun.spawn(["bun", CLI, "--server", String(port), ...args], {
        cwd,
        env: { ...baseEnv, PATH: `${join(root, "shim")}:${env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    };
    const register = async (path: string): Promise<void> => {
      const added = await cli(["project", "add", path]);
      if (added.code !== 0) throw new Error(added.stdout + added.stderr);
    };
    await register(repo);

    return {
      port,
      repo,
      cli,
      cliJson: async (args) => {
        const result = await cli([...args, "--json"]);
        if (result.code !== 0)
          throw new Error(`webmux ${args.join(" ")} exited ${result.code}: ${result.stdout}${result.stderr}`);
        return JSON.parse(result.stdout) as Record<string, unknown>;
      },
      addProject: async (projectName) => {
        const path = join(root, projectName);
        await createRepo(path, CONFIG + extraConfig);
        await register(path);
        return path;
      },
      tmuxPanes: () => {
        const format = "#{window_name}\t#{@wm_window_role}\t#{@wm_pane_id}\t#{pane_pid}";
        return isolatedTmux(["list-panes", "-a", "-F", format])
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [window = "", role = "", label = "", pid = "0"] = line.split("\t");
            return { window, role, label, pid: Number(pid) };
          });
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
