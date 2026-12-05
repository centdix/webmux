#!/usr/bin/env bun
/**
 * Terminal WebSocket benchmark: starts a throwaway backend on an isolated tmux
 * socket, attaches to a worktree terminal the way the dashboard does, and
 * measures attach time, keystroke echo latency and a few output-heavy workloads.
 *
 *   bun scripts/bench/terminal-ws-bench.ts --out /tmp/main.json
 *   bun scripts/bench/terminal-ws-bench.ts --baseline /tmp/main.json
 *
 * The terminal WebSocket goes through a local TCP proxy that counts bytes on the
 * wire (frames as sent, compressed or not) and can add latency to mimic a remote link.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  countReplacementChars,
  descendants,
  formatTable,
  parseProcStatPpid,
  parseProcStatTicks,
  percentile,
  type BenchResult,
  type Metric,
} from "./bench-stats";

const HELP = `Usage: bun scripts/bench/terminal-ws-bench.ts [options]

Options:
  --runs <n>          Measured runs (default 5)
  --warmup <n>        Discarded runs before measuring (default 1)
  --only <list>       Comma-separated workloads: flood,fullscreen,unicode (default all)
  --label <name>      Name shown in tables (default: git commit)
  --out <file>        Write the raw results as JSON
  --baseline <file>   Compare against a JSON written by --out
  --latency <ms>      One-way latency added by the WebSocket proxy, each direction (default 0)
                      Adds delay only, no bandwidth limit: durations are not slow-link numbers
  --env KEY=VALUE     Extra env for the backend, repeatable (inherited WEBMUX_* vars are dropped)
  --keep              Keep the temp dir (repo, server logs) for inspection
  -h, --help          Show this help`;

const { values: opts } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    warmup: { type: "string", default: "1" },
    only: { type: "string", default: "flood,fullscreen,unicode" },
    label: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    latency: { type: "string", default: "0" },
    env: { type: "string", multiple: true, default: [] },
    keep: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (opts.help) {
  console.log(HELP);
  process.exit(0);
}

const COLS = 120;
const ROWS = 40;
const ECHO_SAMPLES = 50;
const WORKLOAD_TIMEOUT_MS = 120_000;
const repoRoot = resolve(import.meta.dir, "../..");
const tmp = mkdtempSync(join(tmpdir(), "webmux-bench-"));
const projectDir = join(tmp, "project");
const unicodeFile = join(tmp, "unicode.txt");
const socketName = `webmux-bench-${process.pid}`;
const hasProc = existsSync("/proc/self/stat");
const clockTick = hasProc ? Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString().trim()) : 100;

const WORKLOADS: Record<string, string> = {
  flood: "seq 1 200000",
  fullscreen: `for i in $(seq 1 300); do printf '\\033[H\\033[2J'; seq $i $((i+${ROWS - 3})); done`,
  unicode: `cat ${unicodeFile}`,
};

// ── Setup ─────────────────────────────────────────────────────────────────

function sh(cmd: string[], cwd: string): string {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function createProject(): void {
  Bun.spawnSync(["mkdir", "-p", projectDir]);
  sh(["git", "init", "-q", "-b", "main"], projectDir);
  // A bare bash keeps the user's shell config (prompt, plugins) out of the numbers.
  writeFileSync(
    join(projectDir, ".webmux.yaml"),
    `name: Bench
workspace:
  mainBranch: main
  worktreeRoot: ../worktrees
profiles:
  bench:
    runtime: host
    panes:
      - id: shell
        kind: command
        focus: true
        command: HISTFILE=/dev/null PS1='$ ' exec bash --norc --noprofile
`,
  );
  sh(["git", "add", "."], projectDir);
  sh(["git", "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "init"], projectDir);

  const line = "│ ⏺ café ─── 🚀 naïve ✓ 日本語 ▸ Ωmega ─── ✨ │";
  writeFileSync(unicodeFile, Array.from({ length: 15_000 }, (_, i) => `${i} ${line}`).join("\n") + "\n");
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) throw new Error("could not pick a free port");
  return port;
}

function backendEnv(port: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Bun.env)) {
    if (value === undefined || key.startsWith("WEBMUX_") || key === "TMUX" || key === "TMUX_PANE") continue;
    env[key] = value;
  }
  for (const pair of opts.env) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`--env expects KEY=VALUE, got: ${pair}`);
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return {
    ...env,
    PORT: String(port),
    WEBMUX_DEV_ISOLATED: "1",
    WEBMUX_DEV_STATE_SCOPE: tmp,
    WEBMUX_PROJECT_DIR: projectDir,
    WEBMUX_ISOLATED_TMUX_SOCKET_NAME: socketName,
  };
}

async function waitForServer(origin: string, server: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`backend exited with code ${server.exitCode}`);
    try {
      if ((await fetch(`${origin}/api/projects`)).ok) return;
    } catch {
      /* not listening yet */
    }
    await Bun.sleep(200);
  }
  throw new Error("backend did not start within 30s");
}

async function createWorktree(origin: string): Promise<{ prefix: string; worktreeId: string }> {
  const { projects } = (await (await fetch(`${origin}/api/projects`)).json()) as {
    projects: { prefix: string; path: string }[];
  };
  const project = projects.find((p) => resolve(p.path) === resolve(projectDir));
  if (!project) throw new Error(`bench project not loaded; got ${JSON.stringify(projects)}`);
  const res = await fetch(`${origin}/api/projects/${project.prefix}/worktrees`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ branch: "bench", profile: "bench" }),
  });
  if (!res.ok) throw new Error(`create worktree failed: ${res.status} ${await res.text()}`);
  const { worktrees } = (await res.json()) as { worktrees: { worktreeId: string }[] };
  return { prefix: project.prefix, worktreeId: worktrees[0].worktreeId };
}

// ── CPU accounting (Linux /proc) ──────────────────────────────────────────

function readStat(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
}

function processTreeTicks(root: number): Map<number, number> {
  const parents = new Map<number, number>();
  const stats = new Map<number, string>();
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    const stat = readStat(pid);
    if (!stat) continue;
    parents.set(pid, parseProcStatPpid(stat));
    stats.set(pid, stat);
  }
  return new Map(descendants(root, parents).map((pid) => [pid, parseProcStatTicks(stats.get(pid)!)]));
}

/** The pane shells are children of the tmux server, so it is measured alone, not as a tree. */
function processTicks(pid: number): Map<number, number> {
  const stat = readStat(pid);
  return new Map(stat ? [[pid, parseProcStatTicks(stat)]] : []);
}

function cpuMsSince(before: Map<number, number>, after: Map<number, number>): number {
  let ticks = 0;
  for (const [pid, t] of after) ticks += t - (before.get(pid) ?? 0);
  return (ticks * 1000) / clockTick;
}

function tmuxServerPid(): number | null {
  const tmux = Bun.which("tmux");
  if (!tmux) return null;
  const result = Bun.spawnSync([tmux, "-L", socketName, "-f", "/dev/null", "display-message", "-p", "#{pid}"]);
  const pid = Number(result.stdout.toString().trim());
  return result.exitCode === 0 && pid > 0 ? pid : null;
}

// ── Wire proxy ────────────────────────────────────────────────────────────

interface WireCounter {
  serverToClient: number;
  clientToServer: number;
}

/** One direction of a proxied connection: queues chunks until the destination accepts them. */
class Pipe {
  dest: Bun.Socket<unknown> | null = null;
  private queue: Uint8Array[] = [];
  private ending = false;

  push(chunk: Uint8Array): void {
    this.queue.push(chunk);
    this.flush();
  }

  flush(): void {
    if (!this.dest) return;
    while (this.queue.length > 0) {
      const chunk = this.queue[0];
      const written = this.dest.write(chunk);
      if (written < chunk.length) {
        this.queue[0] = chunk.subarray(Math.max(written, 0));
        return;
      }
      this.queue.shift();
    }
    if (this.ending) this.dest.end();
  }

  /** Ends the destination once every queued chunk is written (or as soon as it connects). */
  end(): void {
    this.ending = true;
    this.flush();
  }
}

interface ProxyConn {
  toServer: Pipe;
  toClient: Pipe;
}

/** TCP proxy to `targetPort` that counts bytes each way and delays every chunk by `latencyMs`. */
function startWireProxy(
  targetPort: number,
  latencyMs: number,
): { port: number; counter: WireCounter; stop: () => void } {
  const counter: WireCounter = { serverToClient: 0, clientToServer: 0 };
  const later = (fn: () => void): void => {
    if (latencyMs > 0) setTimeout(fn, latencyMs);
    else fn();
  };
  const listener = Bun.listen<ProxyConn>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client): void {
        const conn: ProxyConn = { toServer: new Pipe(), toClient: new Pipe() };
        conn.toClient.dest = client;
        client.data = conn;
        void Bun.connect({
          hostname: "127.0.0.1",
          port: targetPort,
          socket: {
            open(upstream): void {
              conn.toServer.dest = upstream;
              conn.toServer.flush();
            },
            data(_upstream, chunk): void {
              counter.serverToClient += chunk.length;
              const copy = new Uint8Array(chunk);
              later(() => conn.toClient.push(copy));
            },
            drain(): void {
              conn.toServer.flush();
            },
            close(): void {
              later(() => conn.toClient.end());
            },
            error(): void {
              client.end();
            },
          },
        }).catch(() => client.end());
      },
      data(client, chunk): void {
        counter.clientToServer += chunk.length;
        const copy = new Uint8Array(chunk);
        later(() => client.data.toServer.push(copy));
      },
      drain(client): void {
        client.data.toClient.flush();
      },
      close(client): void {
        later(() => client.data.toServer.end());
      },
    },
  });
  return { port: listener.port, counter, stop: () => listener.stop(true) };
}

// ── Terminal client ───────────────────────────────────────────────────────

let loggedExtensions = false;

class TerminalClient {
  messages = 0;
  bytes = 0;
  replacementChars = 0;
  lastOutputAt = 0;
  private tail = "";
  private waiters: (() => void)[] = [];

  private constructor(private ws: WebSocket) {}

  /** Connects and attaches like the dashboard: the first resize triggers the attach. */
  static async open(url: string): Promise<{ client: TerminalClient; attachedMs: number; firstOutputMs: number }> {
    const start = performance.now();
    const ws = new WebSocket(url);
    const client = new TerminalClient(ws);
    let attachedMs = Number.NaN;
    let firstOutputMs = Number.NaN;
    ws.onmessage = (event: MessageEvent): void => {
      const raw = String(event.data);
      if (raw[0] === "o" || raw[0] === "s") {
        if (Number.isNaN(firstOutputMs)) firstOutputMs = performance.now() - start;
        client.onOutput(raw.slice(1));
      } else if (raw.includes('"attached"')) {
        attachedMs = performance.now() - start;
      } else {
        console.error(`[bench] server message: ${raw}`);
      }
      client.notify();
    };
    await new Promise<void>((res, rej) => {
      ws.onopen = (): void => res();
      ws.onerror = (): void => rej(new Error(`WebSocket error on ${url}`));
    });
    if (!loggedExtensions) {
      console.error(`[bench] WebSocket extensions: ${ws.extensions || "(none)"}`);
      loggedExtensions = true;
    }
    ws.send(JSON.stringify({ type: "resize", cols: COLS, rows: ROWS }));
    await client.waitFor(() => !Number.isNaN(attachedMs) && !Number.isNaN(firstOutputMs), 15_000, "attach");
    return { client, attachedMs, firstOutputMs };
  }

  private onOutput(data: string): void {
    this.messages++;
    this.bytes += Buffer.byteLength(data);
    this.replacementChars += countReplacementChars(data);
    this.lastOutputAt = performance.now();
    this.tail = (this.tail + data).slice(-1024);
  }

  private notify(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  send(data: string): void {
    this.ws.send(JSON.stringify({ type: "input", data }));
  }

  tailIncludes(text: string): boolean {
    return this.tail.includes(text);
  }

  async waitFor(done: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!done()) {
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`timed out waiting for ${what}`);
      await Promise.race([new Promise<void>((wake) => this.waiters.push(wake)), Bun.sleep(Math.min(left, 50))]);
    }
  }

  /** Resolves once no output has arrived for `quietMs`. */
  async waitIdle(quietMs: number): Promise<void> {
    while (performance.now() - this.lastOutputAt < quietMs) await Bun.sleep(quietMs / 4);
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((res) => {
      this.ws.onclose = (): void => res();
    });
    this.ws.close();
    await closed;
  }
}

// ── Measurements ──────────────────────────────────────────────────────────

async function measureEcho(client: TerminalClient): Promise<number[]> {
  await client.waitIdle(300);
  const samples: number[] = [];
  for (let i = 0; i < ECHO_SAMPLES; i++) {
    const before = client.messages;
    const start = performance.now();
    client.send("x");
    await client.waitFor(() => client.messages > before, 5_000, "keystroke echo");
    samples.push(performance.now() - start);
    await client.waitIdle(30);
  }
  client.send("\x15"); // Ctrl-U: clear the typed line
  await client.waitIdle(100);
  return samples;
}

interface WorkloadSample {
  durationMs: number;
  messages: number;
  bytes: number;
  wireBytes: number;
  replacementChars: number;
  backendCpuMs: number | null;
  tmuxCpuMs: number | null;
}

async function runWorkload(
  client: TerminalClient,
  command: string,
  seq: number,
  serverPid: number,
  wire: WireCounter,
): Promise<WorkloadSample> {
  const sentinel = `__WMBENCH_${seq}__`;
  const tmuxPid = hasProc ? tmuxServerPid() : null;
  const cpuBefore = hasProc ? processTreeTicks(serverPid) : null;
  const tmuxBefore = tmuxPid ? processTicks(tmuxPid) : null;
  const before = {
    messages: client.messages,
    bytes: client.bytes,
    wireBytes: wire.serverToClient,
    replacementChars: client.replacementChars,
  };

  const start = performance.now();
  // The quote split keeps the echoed command line from matching the sentinel.
  client.send(`${command}; printf '__WM''BENCH_%s__\\n' ${seq}\r`);
  await client.waitFor(() => client.tailIncludes(sentinel), WORKLOAD_TIMEOUT_MS, `workload "${command}"`);
  const durationMs = performance.now() - start;
  await client.waitIdle(200);

  const sample: WorkloadSample = {
    durationMs,
    messages: client.messages - before.messages,
    bytes: client.bytes - before.bytes,
    wireBytes: wire.serverToClient - before.wireBytes,
    replacementChars: client.replacementChars - before.replacementChars,
    backendCpuMs: cpuBefore ? cpuMsSince(cpuBefore, processTreeTicks(serverPid)) : null,
    tmuxCpuMs: tmuxPid && tmuxBefore ? cpuMsSince(tmuxBefore, processTicks(tmuxPid)) : null,
  };
  client.send("clear\r");
  await client.waitIdle(200);
  return sample;
}

// ── Main ──────────────────────────────────────────────────────────────────

function gitCommit(): string {
  const sha = sh(["git", "rev-parse", "--short", "HEAD"], repoRoot);
  return sh(["git", "status", "--porcelain", "--untracked-files=no"], repoRoot) ? `${sha}-dirty` : sha;
}

async function main(): Promise<BenchResult> {
  const workloads = opts.only.split(",").map((w) => w.trim());
  for (const w of workloads) if (!WORKLOADS[w]) throw new Error(`unknown workload: ${w}`);
  const runs = Number(opts.runs);
  const warmup = Number(opts.warmup);
  const latencyMs = Number(opts.latency);

  createProject();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = Bun.spawn(
    ["bash", join(repoRoot, "scripts/run-with-isolated-tmux.sh"), "bun", join(repoRoot, "backend/src/server.ts")],
    {
      cwd: projectDir,
      env: backendEnv(port),
      stdout: Bun.file(join(tmp, "server.log")),
      stderr: Bun.file(join(tmp, "server.err.log")),
    },
  );
  cleanupTasks.push(async () => {
    server.kill("SIGTERM");
    await server.exited;
  });

  await waitForServer(origin, server);
  const { prefix, worktreeId } = await createWorktree(origin);
  const proxy = startWireProxy(port, latencyMs);
  cleanupTasks.push(async () => proxy.stop());
  const wsUrl = `ws://127.0.0.1:${proxy.port}/api/projects/${prefix}/ws/${worktreeId}`;

  const metrics: Record<string, Metric> = {};
  const record = (name: string, unit: string, value: number | null): void => {
    if (value === null) return;
    (metrics[name] ??= { unit, values: [] }).values.push(value);
  };

  let seq = 0;
  for (let run = 0; run < warmup + runs; run++) {
    const measured = run >= warmup;
    console.error(`[bench] run ${run + 1}/${warmup + runs}${measured ? "" : " (warmup)"}`);
    const { client, attachedMs, firstOutputMs } = await TerminalClient.open(wsUrl);
    const echo = await measureEcho(client);
    if (measured) {
      record("attach.attached", "ms", attachedMs);
      record("attach.first_output", "ms", firstOutputMs);
      record("echo.p50", "ms", percentile(echo, 50));
      record("echo.p95", "ms", percentile(echo, 95));
    }
    for (const name of workloads) {
      const sample = await runWorkload(client, WORKLOADS[name], ++seq, server.pid, proxy.counter);
      if (!measured) continue;
      record(`${name}.duration`, "ms", sample.durationMs);
      record(`${name}.messages`, "count", sample.messages);
      record(`${name}.bytes`, "bytes", sample.bytes);
      record(`${name}.wire_bytes`, "bytes", sample.wireBytes);
      record(`${name}.backend_cpu`, "ms", sample.backendCpuMs);
      record(`${name}.tmux_cpu`, "ms", sample.tmuxCpuMs);
      if (name === "unicode") record("unicode.replacement_chars", "count", sample.replacementChars);
    }
    await client.close();
    await Bun.sleep(300); // let the backend detach before the next attach
  }

  const commit = gitCommit();
  return { label: opts.label ?? commit, date: new Date().toISOString(), commit, runs, metrics };
}

const cleanupTasks: (() => Promise<void>)[] = [];
async function cleanup(): Promise<void> {
  for (const task of cleanupTasks.splice(0)) await task().catch(() => {});
  // tmux leaves its socket file behind after kill-server.
  rmSync(join(Bun.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.() ?? 0}`, socketName), { force: true });
  if (opts.keep) console.error(`[bench] kept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}

process.on("SIGINT", () => {
  void cleanup().then(() => process.exit(130));
});

try {
  const result = await main();
  const baseline = opts.baseline ? (JSON.parse(readFileSync(opts.baseline, "utf8")) as BenchResult) : undefined;
  console.log(formatTable(result, baseline));
  if (opts.out) {
    writeFileSync(opts.out, JSON.stringify(result, null, 2) + "\n");
    console.error(`[bench] wrote ${opts.out}`);
  }
} catch (err) {
  console.error(`[bench] ${err instanceof Error ? err.message : String(err)}`);
  for (const log of ["server.log", "server.err.log"]) {
    const path = join(tmp, log);
    if (existsSync(path))
      console.error(`--- ${log} (tail) ---\n${readFileSync(path, "utf8").split("\n").slice(-20).join("\n")}`);
  }
  process.exitCode = 1;
} finally {
  await cleanup();
}
