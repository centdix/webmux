import type { BunRequest } from "bun";
import {
  AgentIdParamsSchema,
  AllProjectWorktreesQuerySchema,
  GlobalSettingsSchema,
  hubApiPaths,
  UpsertCustomAgentRequestSchema,
  type ProjectSummary,
} from "@webmux/api-contract";
import { projectRoot } from "./adapters/config";
import { isGitRepo } from "./adapters/git";
import { paramsRoute, route, type ProjectRoutes } from "./api-route";
import { parseJsonBody, parseQuery } from "./api-validation";
import { errorResponse, jsonResponse, requestOrigin, resultResponse } from "./lib/http";
import { log } from "./lib/log";
import { isRecord } from "./lib/type-guards";
import { closeProjectSockets, type ServerState } from "./server-state";
import { validateCustomAgentInput } from "./services/agent-validation-service";
import { hubReconcileOptions, listAllProjectWorktrees } from "./services/all-projects-worktrees-service";
import { writeDefaultProjectConfig } from "./services/project-config-template";
import type { ManagedProject, ProjectManager, RuntimeLike } from "./services/project-manager";
import { upgradeBrowserClient, upgradeBrowserExtension } from "./sockets/browser-socket";

/** What the process-wide hub routes need: the shared server state, the project
 *  manager, and a way to republish the route map after a project is added or
 *  removed. */
export interface HubRoutesDeps {
  state: Pick<
    ServerState,
    | "apps"
    | "openSockets"
    | "dashboardActivity"
    | "notificationHub"
    | "customAgentsStore"
    | "globalSettingsStore"
    | "browserRelay"
  >;
  manager: Pick<ProjectManager<RuntimeLike>, "list" | "getByPath" | "add" | "remove">;
  reloadRoutes: () => void;
}

async function apiValidateAgent(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return jsonResponse(validateCustomAgentInput(parsed.data));
}

async function apiCreateAgent(deps: HubRoutesDeps, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return resultResponse(await deps.state.customAgentsStore.create(parsed.data), (agent) => ({ agent }));
}

async function apiUpdateAgent(deps: HubRoutesDeps, agentId: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return resultResponse(await deps.state.customAgentsStore.update(agentId, parsed.data), (agent) => ({ agent }));
}

async function apiDeleteAgent(deps: HubRoutesDeps, agentId: string): Promise<Response> {
  return resultResponse(await deps.state.customAgentsStore.remove(agentId), () => ({ ok: true }));
}

async function apiUpdateSettings(deps: HubRoutesDeps, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, GlobalSettingsSchema);
  if (!parsed.ok) return parsed.response;
  return jsonResponse(await deps.state.globalSettingsStore.update(parsed.data));
}

/** Chat turns in flight in every served project, for `webmux update` and `webmux service restart`. */
function apiListActiveChatTurns(deps: HubRoutesDeps): Response {
  const turns = deps.manager.list().flatMap((project) =>
    (deps.state.apps.get(project.prefix)?.activeChatTurns() ?? []).map((turn) => ({
      project: project.prefix,
      ...turn,
    })),
  );
  return jsonResponse({ turns });
}

function toProjectSummary(p: ManagedProject<RuntimeLike>): ProjectSummary {
  return { prefix: p.prefix, name: p.entry.name, path: p.entry.path, active: p.active };
}

function apiListProjects(deps: HubRoutesDeps): Response {
  return jsonResponse({ projects: deps.manager.list().map(toProjectSummary) });
}

/** Worktrees of every served project, for the cross-project sidebar. Idle
 *  projects reconcile on a long staleness window so polling stays cheap. */
async function apiListAllProjectWorktrees(deps: HubRoutesDeps, req: Request): Promise<Response> {
  const parsed = parseQuery(req, AllProjectWorktreesQuerySchema);
  if (!parsed.ok) return parsed.response;
  const { apps } = deps.state;
  const sources = deps.manager.list().flatMap((p) => {
    const app = apps.get(p.prefix);
    if (!app) return [];
    const reconcileOptions = hubReconcileOptions(p.active);
    return [
      {
        prefix: p.prefix,
        name: p.entry.name,
        readWorktrees: () => app.readWorktrees(reconcileOptions),
        isServed: () => apps.get(p.prefix) === app,
      },
    ];
  });
  deps.state.dashboardActivity.recordOrigin(requestOrigin(req));
  const projects = await listAllProjectWorktrees(parsed.data.focus, sources, deps.state.dashboardActivity);
  for (const project of projects) {
    if (project.error !== null) {
      log.warn(`[projects-worktrees] ${project.prefix}: ${project.error}`);
    }
  }
  return jsonResponse({ projects });
}

async function apiAddProject(deps: HubRoutesDeps, req: BunRequest): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body) || typeof body.path !== "string" || body.path.trim() === "") {
    return errorResponse("Request body must be { path: string }", 400);
  }
  const inputPath = body.path.trim();
  if (!(await isGitRepo(inputPath))) return errorResponse(`Not a git repository: ${inputPath}`, 400);
  const root = projectRoot(inputPath);

  const { created, configPath } = writeDefaultProjectConfig(root);
  if (created) log.info(`[projects] wrote default config ${configPath}`);
  // add() also persists a project that is only served ephemerally (the server's cwd).
  const isNew = !deps.manager.getByPath(root);
  const project = deps.manager.add(root);
  if (isNew) deps.reloadRoutes();
  return jsonResponse({ project: toProjectSummary(project), createdConfig: created, configPath });
}

async function apiRemoveProject(deps: HubRoutesDeps, prefix: string): Promise<Response> {
  if (!deps.state.apps.has(prefix)) return errorResponse("Project not found", 404);
  // Ordering matters: closeProjectSockets() runs the cleanup synchronously, then
  // manager.remove() → dispose() → apps.delete(prefix) also runs synchronously.
  // Bun fires the real `close` event for the sockets we just closed only after
  // this turn, by which point apps.delete has happened, so the global close
  // handler no-ops instead of double-running the cleanup. Keep these in order.
  closeProjectSockets(deps.state, prefix);
  deps.manager.remove(prefix);
  deps.reloadRoutes();
  return jsonResponse({ ok: true });
}

/** The process-wide hub endpoints: projects, every project's worktrees, the
 *  merged notification stream, the custom agents, the global settings and browser control. */
export function createHubRoutes(deps: HubRoutesDeps): ProjectRoutes {
  return {
    [hubApiPaths.fetchProjects]: {
      GET: () => apiListProjects(deps),
      POST: route("POST", hubApiPaths.addProject, (req) => apiAddProject(deps, req)),
    },
    [hubApiPaths.fetchActiveChatTurns]: {
      GET: route("GET", hubApiPaths.fetchActiveChatTurns, async () => apiListActiveChatTurns(deps)),
    },
    [hubApiPaths.fetchAllProjectWorktrees]: {
      GET: route("GET", hubApiPaths.fetchAllProjectWorktrees, (req) => apiListAllProjectWorktrees(deps, req)),
    },
    [hubApiPaths.removeProject]: {
      // Bun already percent-decodes route params.
      DELETE: route("DELETE", hubApiPaths.removeProject, (req) => apiRemoveProject(deps, req.params.prefix)),
    },
    [hubApiPaths.streamNotifications]: {
      GET: () => deps.state.notificationHub.stream(),
    },
    [hubApiPaths.fetchAgents]: {
      GET: () => jsonResponse({ agents: deps.state.customAgentsStore.details() }),
      POST: route("POST", hubApiPaths.createAgent, (req) => apiCreateAgent(deps, req)),
    },
    [hubApiPaths.fetchSettings]: {
      GET: () => jsonResponse(deps.state.globalSettingsStore.get()),
      PUT: route("PUT", hubApiPaths.updateSettings, (req) => apiUpdateSettings(deps, req)),
    },
    [hubApiPaths.fetchBrowser]: {
      GET: () => jsonResponse(deps.state.browserRelay.status()),
      DELETE: () => {
        deps.state.browserRelay.disconnect();
        return jsonResponse({ ok: true });
      },
    },
    [hubApiPaths.browserExtensionSocket]: upgradeBrowserExtension,
    [hubApiPaths.browserClientSocket]: upgradeBrowserClient,
    [hubApiPaths.validateAgent]: {
      POST: route("POST", hubApiPaths.validateAgent, apiValidateAgent),
    },
    [hubApiPaths.updateAgent]: {
      PUT: paramsRoute("PUT", hubApiPaths.updateAgent, AgentIdParamsSchema, ({ id }, req) =>
        apiUpdateAgent(deps, id, req),
      ),
      DELETE: paramsRoute("DELETE", hubApiPaths.deleteAgent, AgentIdParamsSchema, ({ id }) => apiDeleteAgent(deps, id)),
    },
  };
}
