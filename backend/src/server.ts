import type { Server, WebSocketHandler } from "bun";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { projectRoot } from "./adapters/config";
import { isGitRepo } from "./adapters/git";
import { createInstanceRegistry } from "./adapters/instance-registry";
import { createProjectsRegistry } from "./adapters/projects-registry";
import { cleanupStaleSessions } from "./adapters/terminal";
import type { ProjectRoutes } from "./api-route";
import { assembleServeRoutes } from "./domain/project-routes";
import { createHubRoutes } from "./hub-routes";
import { startSerializedInterval } from "./lib/async";
import { log } from "./lib/log";
import { createProjectApp } from "./project-app";
import { createWebmuxRuntime } from "./runtime";
import { createServerState, trackSocket, untrackSocket, type ServerState } from "./server-state";
import { buildNoProjectsMessage } from "./services/no-projects-message";
import { ProjectManager, type ProjectLoopController } from "./services/project-manager";
import { serveUnmatchedRequest } from "./services/static-frontend-service";
import type { WsData } from "./sockets/protocol";

const PORT = parseInt(Bun.env.PORT || "5111", 10);
const STATIC_DIR = Bun.env.WEBMUX_STATIC_DIR || "";

function actualPort(server: Server<WsData>, requested: number): number {
  return server.port ?? requested;
}

function createFetchHandler(state: ServerState): (req: Request) => Promise<Response> {
  return async (req) =>
    serveUnmatchedRequest(req.method, new URL(req.url).pathname, STATIC_DIR, (prefix) => state.apps.has(prefix));
}

function createWebsocketHandler(state: ServerState, manager: ProjectManager): WebSocketHandler<WsData> {
  const { apps } = state;
  return {
    // WebSocket-specific timeout; keepalive pings prevent idle tab disconnects.
    idleTimeout: 255,
    sendPings: true,
    perMessageDeflate: { compress: "dedicated" },
    open(ws): void {
      trackSocket(state, manager, ws);
      apps.get(ws.data.prefix)?.wsHandlers.open(ws);
    },
    message(ws, message): void | Promise<void> {
      return apps.get(ws.data.prefix)?.wsHandlers.message(ws, message);
    },
    close(ws, code, reason): void | Promise<void> {
      untrackSocket(state, manager, ws);
      return apps.get(ws.data.prefix)?.wsHandlers.close(ws, code, reason);
    },
  };
}

/** Bind the HTTP server to `PORT`. webmux is one server per machine, so a bind
 *  conflict almost always means another webmux is already running — fail loudly
 *  rather than silently landing on a different port (which would just create a
 *  duplicate server). */
function bindServer(fetch: (req: Request) => Promise<Response>): Server<WsData> {
  try {
    return Bun.serve<WsData>({
      port: PORT,
      idleTimeout: 255, // seconds; worktree removal can take >10s
      fetch,
    });
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "EADDRINUSE") {
      log.error(
        `[serve] port ${PORT} is already in use — another webmux is likely running there. Stop it or pick another --server.`,
      );
    }
    throw err;
  }
}

/** Build the full route map: global hub endpoints plus every project's routes
 *  re-keyed under `/api/projects/${prefix}`. Rebuilt (via `server.reload`) on
 *  every add/remove so newly known projects are served immediately. */
function buildServeRoutes(state: ServerState, manager: ProjectManager, reloadRoutes: () => void): ProjectRoutes {
  return assembleServeRoutes(createHubRoutes({ state, manager, reloadRoutes }), state.apps.values());
}

async function cwdRepoRoot(): Promise<string | null> {
  const cwd = Bun.env.WEBMUX_PROJECT_DIR ?? process.cwd();
  return (await isGitRepo(cwd)) ? projectRoot(cwd) : null;
}

function hasProjectConfig(repoRoot: string): boolean {
  return existsSync(join(repoRoot, ".webmux.yaml")) || existsSync(join(repoRoot, ".webmux.local.yaml"));
}

/** Add the current repo as a project when it is a webmux project (has a config
 *  file). Lets `webmux serve` inside a repo behave like today with zero setup.
 *  The auto-add is in-memory only (not persisted): with one shared
 *  `~/.webmux/projects.json`, persisting it would make every other running
 *  server reload — and double-serve — this repo on its next restart. Only an
 *  explicit `webmux project add` persists. */
async function autoAddCwd(manager: ProjectManager): Promise<void> {
  const repoRoot = await cwdRepoRoot();
  if (!repoRoot || !hasProjectConfig(repoRoot)) return;
  try {
    manager.addEphemeral(repoRoot);
  } catch (err: unknown) {
    log.error(`[serve] failed to auto-add project ${repoRoot}: ${String(err)}`);
  }
}

const state = createServerState();
const fetchHandler = createFetchHandler(state);

// Bind first with no routes, create the project manager on the bound port, then
// publish the hub routes and WebSocket handler via reloadRoutes() in the same
// turn, before any request can be served. Projects are loaded afterwards and
// published by a second reloadRoutes().
const server = bindServer(fetchHandler);
const BOUND_PORT = actualPort(server, PORT);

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
    }),
  createLoops: (project): ProjectLoopController => {
    const app = createProjectApp(project.runtime, project.prefix, {
      port: PORT,
      portRegistrationService: state.portRegistrationService,
      dashboardActivity: state.dashboardActivity,
      linearClaimedIssues: state.linearClaimedIssues,
    });
    state.apps.set(project.prefix, app);
    state.notificationHub.addSource(project.runtime.runtimeNotifications);
    return {
      startLight: (): void => app.startLight(),
      stopLight: (): void => app.stopLight(),
      dispose: (): void => {
        state.apps.delete(project.prefix);
        state.notificationHub.removeSource(project.prefix);
      },
    };
  },
});

const websocketHandler = createWebsocketHandler(state, manager);
function reloadRoutes(): void {
  server.reload({
    routes: buildServeRoutes(state, manager, reloadRoutes),
    fetch: fetchHandler,
    websocket: websocketHandler,
  });
}
reloadRoutes();

// Ensure tmux server is running (needs at least one session to persist)
const tmuxCheck = Bun.spawnSync(["tmux", "list-sessions"], { stdout: "pipe", stderr: "pipe" });
if (tmuxCheck.exitCode !== 0) {
  Bun.spawnSync(["tmux", "new-session", "-d", "-s", "0"]);
  log.info("Started tmux session");
}
await cleanupStaleSessions();

manager.loadPersisted();
await autoAddCwd(manager);
reloadRoutes();

// Ungated by dashboard activity: registrations must expire even when nobody watches.
startSerializedInterval(
  () =>
    state.portRegistrationService.sweep().catch((err: unknown) => {
      log.error(`[port-registry] sweep error: ${err}`);
    }),
  15_000,
);

// Self-register so the CLI (host and sandbox containers) can discover this
// server's port.
const instanceRegistry = createInstanceRegistry();
instanceRegistry.register({ port: BOUND_PORT, pid: process.pid });
log.info(`[serve] registered instance port=${BOUND_PORT} projects=${manager.list().length}`);
function deregisterSelf(): void {
  try {
    instanceRegistry.deregister(BOUND_PORT, process.pid);
  } catch {
    // best effort
  }
}
process.on("SIGINT", () => {
  deregisterSelf();
  process.exit(0);
});
process.on("SIGTERM", () => {
  deregisterSelf();
  process.exit(0);
});
process.on("exit", deregisterSelf);

log.info(`Dev Dashboard API running at http://localhost:${BOUND_PORT}`);
const nets = networkInterfaces();
for (const addrs of Object.values(nets)) {
  for (const a of addrs ?? []) {
    if (a.family === "IPv4" && !a.internal) {
      log.info(`  Network: http://${a.address}:${BOUND_PORT}`);
    }
  }
}

if (manager.list().length === 0) {
  const repoRoot = await cwdRepoRoot();
  const lines = buildNoProjectsMessage({
    url: `http://localhost:${BOUND_PORT}`,
    inUnconfiguredRepo: repoRoot !== null && !hasProjectConfig(repoRoot),
  });
  for (const line of lines) log.info(line);
}
