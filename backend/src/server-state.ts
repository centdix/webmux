import { AcliJiraClient } from "./adapters/acli";
import { BunTmuxGateway } from "./adapters/tmux";
import type { ProjectApp } from "./project-app";
import { createPortRegistrationService } from "./runtime";
import { BrowserRelay } from "./services/browser-relay-service";
import { DashboardActivityTracker } from "./services/dashboard-activity";
import { JiraService } from "./services/jira-service";
import { NotificationHub } from "./services/notification-hub-service";
import { loadCustomAgentsStore, type CustomAgentsStore } from "./services/custom-agents-store";
import { loadGlobalSettingsStore, type GlobalSettingsStore } from "./services/global-settings-store";
import type { PortRegistrationService } from "./services/port-registration-service";
import type { ProjectManager } from "./services/project-manager";
import { createSessionSnapshotLoop, type SessionSnapshotLoop } from "./services/session-restore-service";
import type { ProjectWsData, WsClient } from "./sockets/protocol";

// ── Global multi-project server ─────────────────────────────────────────────
// One process, one port. Every known project gets its own runtime + app; the
// shared HTTP server mounts each project's routes under `/api/projects/${prefix}` and the
// shared WebSocket handler dispatches project sockets by `ws.data.prefix`. Every project is
// served in this one process; an unknown prefix just falls through to the SPA.
export interface ServerState {
  apps: Map<string, ProjectApp>;
  // Fed by dashboard polls of the hub listing; sets each project's PR sync cadence.
  dashboardActivity: DashboardActivityTracker;
  // Open WebSockets per project, so we can run their cleanup when a project is
  // removed and track whether a project is currently being viewed (`active`).
  openSockets: Map<string, Map<WsClient, ProjectWsData>>;
  // Merged notification stream of every served project (`GET /api/notifications/stream`).
  notificationHub: NotificationHub;
  /** Process-wide: one registry across every served project, so a port handed to
   *  one worktree is never handed to another. */
  portRegistrationService: PortRegistrationService;
  /** Process-wide: the machine-wide custom agents, shared by every served project. */
  customAgentsStore: CustomAgentsStore;
  /** Process-wide: the machine-wide settings, shared by every served project. */
  globalSettingsStore: GlobalSettingsStore;
  /** Process-wide: Linear issue ID → projectRoot of the project whose
   *  auto-create claimed it, so an issue matching several projects gets one
   *  worktree. */
  linearClaimedIssues: Map<string, string>;
  /** Process-wide: the tickets of the server's Jira account, looked up once for every served project. */
  jira: JiraService;
  /** Process-wide: one tmux listing per tick saves the open sessions of every project. */
  sessionSnapshots: SessionSnapshotLoop;
  /** Process-wide: the one connected browser and the scripts that drive it. */
  browserRelay: BrowserRelay;
}

export function createServerState(): ServerState {
  const portRegistrationService = createPortRegistrationService();
  portRegistrationService.restartTtls();
  return {
    apps: new Map(),
    dashboardActivity: new DashboardActivityTracker(),
    openSockets: new Map(),
    notificationHub: new NotificationHub(),
    portRegistrationService,
    customAgentsStore: loadCustomAgentsStore(),
    globalSettingsStore: loadGlobalSettingsStore(),
    linearClaimedIssues: new Map(),
    jira: new JiraService(new AcliJiraClient()),
    sessionSnapshots: createSessionSnapshotLoop({ tmux: new BunTmuxGateway() }),
    browserRelay: new BrowserRelay(),
  };
}

export function trackSocket(state: ServerState, manager: ProjectManager, ws: WsClient, data: ProjectWsData): void {
  const { prefix } = data;
  let sockets = state.openSockets.get(prefix);
  if (!sockets) {
    sockets = new Map();
    state.openSockets.set(prefix, sockets);
  }
  sockets.set(ws, data);
  // First socket for this project → it's being viewed.
  if (sockets.size === 1) manager.setActive(prefix, true);
}

export function untrackSocket(state: ServerState, manager: ProjectManager, ws: WsClient, data: ProjectWsData): void {
  const { prefix } = data;
  const sockets = state.openSockets.get(prefix);
  if (!sockets) return;
  sockets.delete(ws);
  if (sockets.size === 0) {
    state.openSockets.delete(prefix);
    manager.setActive(prefix, false);
  }
}

/** Run each open socket's per-project cleanup (tmux detach, agents unsubscribe)
 *  and close it. Must run BEFORE the app is removed — once `apps.delete` has
 *  happened the global close handler can no longer find the project's cleanup. */
export function closeProjectSockets(state: Pick<ServerState, "apps" | "openSockets">, prefix: string): void {
  const sockets = state.openSockets.get(prefix);
  if (!sockets) return;
  const app = state.apps.get(prefix);
  for (const [ws, data] of sockets) {
    void app?.wsHandlers.close(data, 1001, "project removed");
    try {
      ws.close(1001, "project removed");
    } catch {
      // already closing — cleanup above already ran
    }
  }
  state.openSockets.delete(prefix);
}
