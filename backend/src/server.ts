import type { Server, WebSocketHandler } from "bun";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { BROWSER_MAX_MESSAGE_BYTES } from "@webmux/api-contract";
import { projectRoot } from "./adapters/config";
import { isGitRepo } from "./adapters/git";
import { AcpAdapterRegistry, acpPidFilePath } from "./adapters/acp-process";
import { createInstanceRegistry } from "./adapters/instance-registry";
import { createProjectsRegistry } from "./adapters/projects-registry";
import { cleanupStaleSessions } from "./adapters/terminal";
import { webmuxRuntimeStateDir } from "./adapters/webmux-paths";
import { guardRoutes, rejectUntrustedRequest } from "./api-route";
import { parseAllowedHosts, resolveBindHost } from "./domain/access-policy";
import { assembleServeRoutes } from "./domain/project-routes";
import { createHubRoutes } from "./hub-routes";
import { startSerializedInterval } from "./lib/async";
import { log } from "./lib/log";
import { createProjectApp } from "./project-app";
import { createWebmuxRuntime } from "./runtime";
import { createServerState, trackSocket, untrackSocket, type ServerState } from "./server-state";
import { buildNoProjectsMessage } from "./services/no-projects-message";
import { ProjectManager, type ProjectLoopController } from "./services/project-manager";
import { createAgentConfigChoices } from "./services/acp-worktree-target";
import { startSessionSnapshotLoop } from "./services/session-restore-service";
import { serveUnmatchedRequest } from "./services/static-frontend-service";
import { createBrowserSocketHandlers } from "./sockets/browser-socket";
import type { WsData } from "./sockets/protocol";

const PORT = parseInt(Bun.env.PORT || "5111", 10);
const BIND_HOST = resolveBindHost(Bun.env.WEBMUX_HOST);
const ALLOWED_HOSTS = parseAllowedHosts(Bun.env.WEBMUX_ALLOWED_HOSTS);
const STATIC_DIR = Bun.env.WEBMUX_STATIC_DIR || "";

if (!BIND_HOST.ok) {
  log.error(`[serve] ${BIND_HOST.error}`);
  process.exit(1);
}
const { hostname: HOST, exposed: EXPOSED } = BIND_HOST;

function createFetchHandler(state: ServerState): (req: Request) => Promise<Response> {
  return async (req) =>
    rejectUntrustedRequest(req, ALLOWED_HOSTS) ??
    serveUnmatchedRequest(req.method, new URL(req.url).pathname, STATIC_DIR, (prefix) => state.apps.has(prefix));
}

function createWebsocketHandler(state: ServerState, manager: ProjectManager): WebSocketHandler<WsData> {
  const { apps } = state;
  const browserSockets = createBrowserSocketHandlers(state.browserRelay);
  return {
    // WebSocket-specific timeout; keepalive pings prevent idle tab disconnects.
    idleTimeout: 255,
    sendPings: true,
    maxPayloadLength: BROWSER_MAX_MESSAGE_BYTES,
    // Bun drops what is sent after this much waits for a slow reader, so a large message must fit.
    backpressureLimit: BROWSER_MAX_MESSAGE_BYTES,
    perMessageDeflate: { compress: "dedicated" },
    open(ws): void {
      const { data } = ws;
      if (!("prefix" in data)) return browserSockets.open(ws, data);
      trackSocket(state, manager, ws, data);
      apps.get(data.prefix)?.wsHandlers.open(ws, data);
    },
    message(ws, message): void | Promise<void> {
      const { data } = ws;
      if (!("prefix" in data)) return browserSockets.message(data, message);
      return apps.get(data.prefix)?.wsHandlers.message(ws, data, message);
    },
    close(ws, code, reason): void | Promise<void> {
      const { data } = ws;
      if (!("prefix" in data)) return browserSockets.close(data);
      untrackSocket(state, manager, ws, data);
      return apps.get(data.prefix)?.wsHandlers.close(data, code, reason);
    },
  };
}

/** Bind the HTTP server to `HOST:PORT`. webmux is one server per machine, so a bind
 *  conflict almost always means another webmux is already running — fail loudly
 *  rather than silently landing on a different port (which would just create a
 *  duplicate server). */
function bindServer(fetch: (req: Request) => Promise<Response>): Server<WsData> {
  try {
    return Bun.serve<WsData>({
      hostname: HOST,
      port: PORT,
      idleTimeout: 255, // seconds; worktree removal can take >10s
      fetch,
    });
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "EADDRINUSE") {
      log.error(
        `[serve] port ${PORT} is already in use — another webmux is likely running there. Stop it or pick another --server.`,
      );
    }
    throw err;
  }
}

async function cwdRepoRoot(): Promise<string | null> {
  const cwd = Bun.env.WEBMUX_PROJECT_DIR ?? process.cwd();
  return (await isGitRepo(cwd)) ? projectRoot(cwd) : null;
}

function hasProjectConfig(repoRoot: string): boolean {
  return existsSync(join(repoRoot, ".webmux.yaml")) || existsSync(join(repoRoot, ".webmux.local.yaml"));
}

/** Add the current repo (`null` outside one) as a project when it is a webmux
 *  project (has a config file). Lets `webmux serve` inside a repo behave like
 *  today with zero setup.
 *  The auto-add is in-memory only (not persisted): with one shared
 *  `~/.webmux/projects.json`, persisting it would make every other running
 *  server reload — and double-serve — this repo on its next restart. Only an
 *  explicit `webmux project add` persists. */
function autoAddCwd(manager: ProjectManager, repoRoot: string | null): void {
  if (!repoRoot || !hasProjectConfig(repoRoot)) return;
  try {
    manager.addEphemeral(repoRoot);
  } catch (err: unknown) {
    log.error(`[serve] failed to auto-add project ${repoRoot}: ${String(err)}`);
  }
}

/** tmux only keeps its server alive while a session exists, so make sure one does. */
function ensureTmuxServer(): void {
  const tmuxCheck = Bun.spawnSync(["tmux", "list-sessions"], { stdout: "pipe", stderr: "pipe" });
  if (tmuxCheck.exitCode !== 0) {
    Bun.spawnSync(["tmux", "new-session", "-d", "-s", "0"]);
    log.info("Started tmux session");
  }
}

const state = createServerState();
const fetchHandler = createFetchHandler(state);

// Bind first with no routes, create the project manager on the bound port, then
// publish the hub routes and WebSocket handler via reloadRoutes() in the same
// turn, before any request can be served. Projects are loaded afterwards and
// published by a second reloadRoutes().
const server = bindServer(fetchHandler);
const BOUND_PORT = server.port ?? PORT;
const acpAdapters = new AcpAdapterRegistry(acpPidFilePath(webmuxRuntimeStateDir(), BOUND_PORT));
const agentConfigChoices = createAgentConfigChoices(join(webmuxRuntimeStateDir(), "acp"));

const manager = new ProjectManager({
  registry: createProjectsRegistry(),
  port: BOUND_PORT,
  createRuntime: ({ projectDir, port, prefix }) =>
    createWebmuxRuntime({
      projectDir,
      port,
      prefix,
      portRegistrations: state.portRegistrationService,
      customAgents: state.customAgentsStore,
      globalSettings: state.globalSettingsStore,
    }),
  createLoops: (project): ProjectLoopController => {
    const app = createProjectApp(project.runtime, project.prefix, {
      requestedPort: PORT,
      portRegistrationService: state.portRegistrationService,
      dashboardActivity: state.dashboardActivity,
      linearClaimedIssues: state.linearClaimedIssues,
      jira: state.jira,
      sessionSnapshots: state.sessionSnapshots,
      acpAdapters,
      agentConfigChoices,
    });
    state.apps.set(project.prefix, app);
    state.notificationHub.addSource(project.runtime.runtimeNotifications);
    return {
      startLight: (): void => app.startLight(),
      stopLight: (): void => app.stopLight(),
      dispose: (): void => {
        app.dispose();
        state.apps.delete(project.prefix);
        state.notificationHub.removeSource(project.prefix);
      },
    };
  },
});

const websocketHandler = createWebsocketHandler(state, manager);
const hubRoutes = createHubRoutes({ state, manager, reloadRoutes });
/** Publish the hub routes plus every served project's routes. Called again on
 *  every project add/remove so the change is served immediately. */
function reloadRoutes(): void {
  server.reload({
    routes: guardRoutes(assembleServeRoutes(hubRoutes, state.apps.values()), ALLOWED_HOSTS),
    fetch: fetchHandler,
    websocket: websocketHandler,
  });
}
reloadRoutes();

ensureTmuxServer();
await cleanupStaleSessions();
const killedAdapters = await acpAdapters.cleanupLeftovers();
if (killedAdapters > 0) log.info(`[acp] killed ${killedAdapters} adapter(s) left by a previous server`);

const cwdRoot = await cwdRepoRoot();
manager.loadPersisted();
autoAddCwd(manager, cwdRoot);
reloadRoutes();

// Ungated by dashboard activity: registrations must expire even when nobody watches.
startSerializedInterval(
  () =>
    state.portRegistrationService.sweep().catch((err: unknown) => {
      log.error(`[port-registry] sweep error: ${err}`);
    }),
  15_000,
);
// Projects join once their startup restore settles; never in isolated dev (see project-background-service).
startSessionSnapshotLoop(state.sessionSnapshots);

// Self-register so the CLI (host and sandbox containers) can discover this
// server's port.
const instanceRegistry = createInstanceRegistry();
instanceRegistry.register({ port: BOUND_PORT, pid: process.pid });
log.info(`[serve] registered instance port=${BOUND_PORT} projects=${manager.list().length}`);
// process.exit() fires the `exit` event, so the signals deregister through it.
process.on("exit", () => {
  acpAdapters.killAllSync();
  try {
    instanceRegistry.deregister(BOUND_PORT, process.pid);
  } catch {
    // best effort
  }
});
/** Cancel the chat turns in flight and kill every ACP adapter group before exiting: the service runs
 *  with systemd's `KillMode=process`, so adapters would otherwise survive as orphans. */
async function shutdown(): Promise<never> {
  await Promise.race([acpAdapters.shutdown(), Bun.sleep(5000)]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

log.info(`Dev Dashboard API running at http://localhost:${BOUND_PORT}`);
if (EXPOSED) {
  log.warn("[serve] listening on every interface: anyone who can reach this port has full access to webmux");
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) {
        log.info(`  Network: http://${a.address}:${BOUND_PORT}`);
      }
    }
  }
}

if (manager.list().length === 0) {
  const lines = buildNoProjectsMessage({
    url: `http://localhost:${BOUND_PORT}`,
    inUnconfiguredRepo: cwdRoot !== null && !hasProjectConfig(cwdRoot),
  });
  for (const line of lines) log.info(line);
}
