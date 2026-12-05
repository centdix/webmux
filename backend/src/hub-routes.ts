import type { BunRequest } from "bun";
import {
  AgentIdParamsSchema,
  AllProjectWorktreesQuerySchema,
  hubApiPaths,
  UpsertCustomAgentRequestSchema,
} from "@webmux/api-contract";
import { projectRoot } from "./adapters/config";
import { isGitRepo } from "./adapters/git";
import { catching, route, routeLabel, type ProjectRoutes } from "./api-route";
import { parseJsonBody, parseParams, parseQuery } from "./api-validation";
import { errorResponse, jsonResponse } from "./lib/http";
import { log } from "./lib/log";
import { isRecord } from "./lib/type-guards";
import { closeProjectSockets, type ServerState } from "./server-state";
import { validateCustomAgentInput } from "./services/agent-validation-service";
import { hubReconcileOptions, listAllProjectWorktrees } from "./services/all-projects-worktrees-service";
import type { CustomAgentsResult } from "./services/custom-agents-store";
import { writeDefaultProjectConfig } from "./services/project-config-template";
import type { ManagedProject, ProjectManager } from "./services/project-manager";

/** What the process-wide hub routes need: the shared server state, the project
 *  manager, and a way to republish the route map after a project is added or
 *  removed. */
export interface HubRoutesDeps {
  state: ServerState;
  manager: ProjectManager;
  reloadRoutes: () => void;
}

function parseAgentIdParam(
  params: Record<string, string>,
): { ok: true; data: string } | { ok: false; response: Response } {
  const parsed = parseParams(params, AgentIdParamsSchema);
  if (!parsed.ok) return parsed;
  const agentId = parsed.data.id.trim();
  if (!agentId) {
    return {
      ok: false,
      response: errorResponse("Invalid agent id", 400),
    };
  }
  return {
    ok: true,
    data: agentId,
  };
}

function customAgentsResponse<T>(result: CustomAgentsResult<T>, toBody: (data: T) => unknown): Response {
  return result.ok ? jsonResponse(toBody(result.data)) : errorResponse(result.error, result.status);
}

async function apiValidateAgent(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return jsonResponse(validateCustomAgentInput(parsed.data));
}

async function apiCreateAgent(deps: HubRoutesDeps, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return customAgentsResponse(await deps.state.customAgentsStore.create(parsed.data), (agent) => ({ agent }));
}

async function apiUpdateAgent(deps: HubRoutesDeps, agentId: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return customAgentsResponse(await deps.state.customAgentsStore.update(agentId, parsed.data), (agent) => ({ agent }));
}

async function apiDeleteAgent(deps: HubRoutesDeps, agentId: string): Promise<Response> {
  return customAgentsResponse(await deps.state.customAgentsStore.remove(agentId), () => ({ ok: true }));
}

function toProjectSummary(p: ManagedProject): { prefix: string; name: string; path: string; active: boolean } {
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
  let project = deps.manager.getByPath(root);
  if (!project) {
    project = deps.manager.add(root);
    deps.reloadRoutes();
  }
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
 *  merged notification stream and the custom agents. */
export function createHubRoutes(deps: HubRoutesDeps): ProjectRoutes {
  return {
    [hubApiPaths.fetchProjects]: {
      GET: () => apiListProjects(deps),
      POST: route("POST", hubApiPaths.addProject, (req) => apiAddProject(deps, req)),
    },
    [hubApiPaths.fetchAllProjectWorktrees]: {
      GET: route("GET", hubApiPaths.fetchAllProjectWorktrees, (req) => apiListAllProjectWorktrees(deps, req)),
    },
    [hubApiPaths.removeProject]: {
      DELETE: route("DELETE", hubApiPaths.removeProject, (req) =>
        apiRemoveProject(deps, decodeURIComponent(req.params.prefix)),
      ),
    },
    [hubApiPaths.streamNotifications]: {
      GET: () => deps.state.notificationHub.stream(),
    },
    [hubApiPaths.fetchAgents]: {
      GET: () => jsonResponse({ agents: deps.state.customAgentsStore.details() }),
      POST: route("POST", hubApiPaths.createAgent, (req) => apiCreateAgent(deps, req)),
    },
    [hubApiPaths.validateAgent]: {
      POST: route("POST", hubApiPaths.validateAgent, (req) => apiValidateAgent(req)),
    },
    [hubApiPaths.updateAgent]: {
      PUT: (req) => {
        const parsed = parseAgentIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catching(routeLabel("PUT", hubApiPaths.updateAgent, { id: parsed.data }), () =>
          apiUpdateAgent(deps, parsed.data, req),
        );
      },
      DELETE: (req) => {
        const parsed = parseAgentIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catching(routeLabel("DELETE", hubApiPaths.deleteAgent, { id: parsed.data }), () =>
          apiDeleteAgent(deps, parsed.data),
        );
      },
    },
  };
}
