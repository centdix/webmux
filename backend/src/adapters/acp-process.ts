import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type ClientApp,
  type ClientConnection,
  type ClientContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  client,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import type { AgentAcpSpec } from "../agents/types";
import { log } from "../lib/log";
import { isProcessAlive, terminateProcessGroup } from "../lib/process";
import { isRecord } from "../lib/type-guards";

export type AcpResult<T> = { ok: true; data: T } | { ok: false; error: string };

/** What the server answers when the adapter calls it. */
export interface AcpClientHandlers {
  onSessionUpdate(notification: SessionNotification): void;
  onPermissionRequest(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  onElicitation(request: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse>;
}

/** A connected adapter: requests go through `agent`; `stop` kills its whole process group. */
export interface AcpAdapterConnection {
  agent: ClientContext;
  /** Resolves when the connection closes, whatever the cause (stop, crash, adapter exit). */
  closed: Promise<void>;
  /** Aborted once the connection is closed. */
  signal: AbortSignal;
  stop(): Promise<void>;
}

export interface AcpAdapterLaunchInput {
  worktreeId: string;
  agentBinary: string;
  spec: AgentAcpSpec;
  cwd: string;
  /** Added to the server's env: the webmux worktree env (`WEBMUX_*`, dotenv, profile env). */
  env: Record<string, string>;
}

/** Starts an adapter and connects `app` to it. The service passes a fake in tests. */
export type AcpAdapterLauncher = (
  input: AcpAdapterLaunchInput,
  app: ClientApp,
) => Promise<AcpResult<AcpAdapterConnection>>;

/** The client side the server runs against every adapter. Unknown notifications
 *  (`_auth/status_update`, `quota/status_update`, …) are ignored. */
export function createAcpClientApp(handlers: AcpClientHandlers): ClientApp {
  return client({ name: "webmux" })
    .onNotification("session/update", ({ params }) => {
      handlers.onSessionUpdate(params);
    })
    .onRequest("session/request_permission", ({ params, signal }) => handlers.onPermissionRequest(params, signal))
    .onRequest("elicitation/create", ({ params, signal }) => handlers.onElicitation(params, signal))
    .onNotification("*", () => {});
}

/** -1, 0 or 1. Only the numeric `major.minor.patch` prefix counts. */
export function compareVersions(left: string, right: string): number {
  const parse = (version: string): number[] => version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

export function parseCliVersion(output: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1] ?? null;
}

const CLI_VERSION_TIMEOUT_MS = 10_000;

/** The agent CLI on the PATH, the same binary the TUI runs (D1), checked against the adapter's floor. */
export async function resolveAgentCli(
  binary: string,
  minVersion: string | null,
  timeoutMs = CLI_VERSION_TIMEOUT_MS,
): Promise<AcpResult<string>> {
  const path = Bun.which(binary);
  if (!path) return { ok: false, error: `${binary} is not installed (not found on PATH)` };
  if (minVersion === null) return { ok: true, data: path };
  const proc = Bun.spawn([path, "--version"], { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  const [output, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const version = exitCode === 0 ? parseCliVersion(output) : null;
  if (!version) return { ok: false, error: `Could not read the ${binary} version (${path} --version)` };
  if (compareVersions(version, minVersion) < 0) {
    return { ok: false, error: `${binary} ${version} is too old for chat: ${minVersion} or newer is required` };
  }
  return { ok: true, data: path };
}

/** The adapter's entry script inside the backend's node_modules (no npx at runtime). */
export function resolveAdapterEntry(spec: AgentAcpSpec): AcpResult<string> {
  try {
    const packageJson = Bun.resolveSync(`${spec.adapterPackage}/package.json`, import.meta.dir);
    return { ok: true, data: join(dirname(packageJson), spec.adapterEntry) };
  } catch {
    return { ok: false, error: `ACP adapter ${spec.adapterPackage} is not installed` };
  }
}

/** Why chat cannot start for this agent right now, or null when it can: the adapter package missing (the npm
 *  bundle ships no node_modules), the agent CLI missing or older than the adapter accepts (D1). */
export async function checkAcpAdapterReady(binary: string, spec: AgentAcpSpec): Promise<string | null> {
  const entry = resolveAdapterEntry(spec);
  if (!entry.ok) return entry.error;
  const cli = await resolveAgentCli(binary, spec.minCliVersion);
  return cli.ok ? null : cli.error;
}

interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  args: string;
}

function listProcesses(): ProcessRow[] {
  const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,pgid=,args="], { stdout: "pipe", stderr: "ignore" });
  if (result.exitCode !== 0) return [];
  return result.stdout
    .toString()
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match
        ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), args: match[4] ?? "" }]
        : [];
    });
}

/** Process groups started by descendants of `rootPid` other than its own group (Codex's
 *  `codex-code-mode` helper runs in its own group, which a kill of the adapter's group misses). */
export function findDescendantGroups(rows: readonly ProcessRow[], rootPid: number): number[] {
  const descendants = new Set<number>([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (!descendants.has(row.pid) && descendants.has(row.ppid)) {
        descendants.add(row.pid);
        grew = true;
      }
    }
  }
  const groups = new Set<number>();
  for (const row of rows) {
    if (descendants.has(row.pid) && row.pgid !== rootPid && row.pgid === row.pid) groups.add(row.pgid);
  }
  return [...groups];
}

/** Kill an adapter: its process group, plus any group its descendants started, and wait until all are gone
 *  (D3: nothing may still write to the session when the next `session/load` starts). */
export async function killAdapterProcessTree(pgid: number): Promise<void> {
  const extraGroups = findDescendantGroups(listProcesses(), pgid);
  await Promise.all([pgid, ...extraGroups].map((group) => terminateProcessGroup(group, { graceMs: 2000 })));
}

interface AdapterPidEntry {
  pid: number;
  serverPid: number;
  worktreeId: string;
  startedAt: string;
}

function parsePidEntries(raw: unknown): AdapterPidEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): AdapterPidEntry[] =>
    isRecord(entry) &&
    typeof entry.pid === "number" &&
    typeof entry.serverPid === "number" &&
    typeof entry.worktreeId === "string" &&
    typeof entry.startedAt === "string"
      ? [{ pid: entry.pid, serverPid: entry.serverPid, worktreeId: entry.worktreeId, startedAt: entry.startedAt }]
      : [],
  );
}

/** An adapter group we may kill: some live member is an ACP adapter process. Guards against pid reuse. */
function isAdapterGroup(rows: readonly ProcessRow[], pgid: number): boolean {
  return rows.some((row) => row.pgid === pgid && row.args.includes("@agentclientprotocol"));
}

/**
 * The server's ACP adapter processes, process-wide: the pid file that outlives a crash
 * (`<state>/acp/adapters-<port>.json`), and the shutdown of every project's sessions.
 */
export class AcpAdapterRegistry {
  private writes: Promise<void> = Promise.resolve();
  private readonly live = new Set<number>();
  private readonly shutdownHandlers = new Set<() => Promise<void>>();

  constructor(private readonly pidFilePath: string) {}

  /** Kill adapters left by a server of this port that died without stopping them. */
  async cleanupLeftovers(): Promise<number> {
    let killed = 0;
    await this.update(async (entries) => {
      const rows = listProcesses();
      const kept: AdapterPidEntry[] = [];
      for (const entry of entries) {
        if (entry.serverPid === process.pid || isProcessAlive(entry.serverPid)) {
          kept.push(entry);
          continue;
        }
        if (!isAdapterGroup(rows, entry.pid)) continue;
        log.info(`[acp] killing leftover adapter pid=${entry.pid} worktreeId=${entry.worktreeId}`);
        await killAdapterProcessTree(entry.pid);
        killed += 1;
      }
      return kept;
    });
    return killed;
  }

  async record(pid: number, worktreeId: string): Promise<void> {
    this.live.add(pid);
    await this.update(async (entries) => [
      ...entries.filter((entry) => entry.pid !== pid),
      { pid, serverPid: process.pid, worktreeId, startedAt: new Date().toISOString() },
    ]);
  }

  async forget(pid: number): Promise<void> {
    this.live.delete(pid);
    await this.update(async (entries) => entries.filter((entry) => entry.pid !== pid));
  }

  /** Register a project's shutdown (cancel its turns, kill its adapters). */
  onShutdown(handler: () => Promise<void>): () => void {
    this.shutdownHandlers.add(handler);
    return () => {
      this.shutdownHandlers.delete(handler);
    };
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.shutdownHandlers].map((handler) => handler()));
  }

  /** Last resort on process exit: SIGKILL every adapter group still alive. */
  killAllSync(): void {
    for (const pid of this.live) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }

  private async update(edit: (entries: AdapterPidEntry[]) => Promise<AdapterPidEntry[]>): Promise<void> {
    const run = this.writes.then(async () => {
      const file = Bun.file(this.pidFilePath);
      const entries = (await file.exists()) ? parsePidEntries(await file.json().catch(() => [])) : [];
      const next = await edit(entries);
      await mkdir(dirname(this.pidFilePath), { recursive: true });
      await Bun.write(this.pidFilePath, JSON.stringify(next, null, 2) + "\n");
    });
    this.writes = run.catch((error: unknown) => {
      log.warn(`[acp] pid file update failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await this.writes;
  }
}

export function acpPidFilePath(stateDir: string, port: number): string {
  return join(stateDir, "acp", `adapters-${port}.json`);
}

/** Bun's `FileSink` stdin as the `WritableStream` the SDK's ndjson transport writes to. */
function stdinStream(stdin: Bun.FileSink): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk): void {
      stdin.write(chunk);
      void stdin.flush();
    },
    close(): void {
      void stdin.end();
    },
  });
}

/** The adapter's env: its spec defaults, overridden by the server's env, then the worktree's,
 *  with the agent CLI path always set. */
export function buildAcpAdapterEnv(
  spec: AgentAcpSpec,
  serverEnv: Record<string, string | undefined>,
  worktreeEnv: Record<string, string>,
  cliPath: string,
): Record<string, string | undefined> {
  return { ...spec.env, ...serverEnv, ...worktreeEnv, [spec.cliPathEnv]: cliPath };
}

/** Spawn the adapter detached (its own process group) from node_modules with the agent CLI
 *  on the PATH, record its pid, and connect `app` to it over stdio. */
export function createAcpAdapterLauncher(registry: AcpAdapterRegistry): AcpAdapterLauncher {
  return async (input, app) => {
    const entry = resolveAdapterEntry(input.spec);
    if (!entry.ok) return entry;
    const cli = await resolveAgentCli(input.agentBinary, input.spec.minCliVersion);
    if (!cli.ok) return cli;

    const proc = Bun.spawn([process.execPath, entry.data], {
      cwd: input.cwd,
      env: buildAcpAdapterEnv(input.spec, Bun.env, input.env, cli.data),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    const pid = proc.pid;
    await registry.record(pid, input.worktreeId);
    const tag = `[acp:${basename(input.agentBinary)}] worktreeId=${input.worktreeId} pid=${pid}`;
    log.info(`${tag} adapter started`);
    void (async (): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr) {
        const text = decoder.decode(chunk).trim();
        if (text) log.debug(`${tag} stderr: ${text}`);
      }
    })();

    const connection: ClientConnection = app.connect(ndJsonStream(stdinStream(proc.stdin), proc.stdout));
    let stopping: Promise<void> | null = null;
    const stop = (): Promise<void> => {
      stopping ??= (async (): Promise<void> => {
        connection.close();
        await killAdapterProcessTree(pid);
        await registry.forget(pid);
        log.info(`${tag} adapter stopped`);
      })();
      return stopping;
    };
    void proc.exited.then((code) => {
      log.info(`${tag} adapter exited code=${code}`);
      connection.close();
    });
    return { ok: true, data: { agent: connection.agent, closed: connection.closed, signal: connection.signal, stop } };
  };
}
