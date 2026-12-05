import {
  projectApiPaths,
  RegisterWorktreeArtifactRequestSchema,
  RegisterWorktreePortRequestSchema,
  WorktreeArtifactParamsSchema,
  WorktreePortParamsSchema,
} from "@webmux/api-contract";
import { paramsRoute, worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody } from "../api-validation";
import { jsonResponse } from "../lib/http";
import { resolveIdleRouteWorktree, resolveRouteWorktree, type ProjectContext } from "../project-context";
import {
  deleteWorktreeArtifact,
  fetchWorktreeArtifactContent,
  listWorktreeArtifacts,
  registerWorktreeArtifact,
  type WorktreeArtifactApiDeps,
} from "../services/worktree-artifact-api";
import {
  deleteWorktreePort,
  listWorktreePorts,
  registerWorktreePort,
  type WorktreePortApiDeps,
} from "../services/worktree-port-api";

export function createWorktreeResourceRoutes(ctx: ProjectContext): ProjectRoutes {
  const { projectDir: PROJECT_DIR, git, runtimeNotifications } = ctx;

  const worktreePortApiDeps: WorktreePortApiDeps = {
    projectDir: PROJECT_DIR,
    portRegistrations: ctx.portRegistrationService,
  };

  async function apiListWorktreePorts(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return listWorktreePorts(worktreePortApiDeps, worktreeId);
  }

  async function apiRegisterWorktreePort(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreePortRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return registerWorktreePort(worktreePortApiDeps, worktreeId, parsed.data);
  }

  async function apiDeleteWorktreePort(id: string, label: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return deleteWorktreePort(worktreePortApiDeps, worktreeId, label);
  }

  const worktreeArtifactApiDeps: WorktreeArtifactApiDeps = {
    resolveGitDir: (worktreePath) => git.resolveWorktreeGitDir(worktreePath),
    notifications: runtimeNotifications,
  };

  async function apiListWorktreeArtifacts(id: string): Promise<Response> {
    return listWorktreeArtifacts(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id));
  }

  async function apiRegisterWorktreeArtifact(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreeArtifactRequestSchema);
    if (!parsed.ok) return parsed.response;
    return registerWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), parsed.data);
  }

  async function apiDeleteWorktreeArtifact(id: string, artifactId: string): Promise<Response> {
    return deleteWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), artifactId);
  }

  async function apiFetchWorktreeArtifactContent(id: string, artifactId: string): Promise<Response> {
    return fetchWorktreeArtifactContent(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id), artifactId);
  }

  const MAX_DIFF_BYTES = 200 * 1024;

  async function apiGetWorktreeDiff(id: string): Promise<Response> {
    const state = await resolveIdleRouteWorktree(ctx, id);
    const uncommitted = await git.readDiff(state.path);
    const gitStatus = await git.readStatus(state.path);
    const unpushedCommits = await git.listUnpushedCommits(state.path);

    const truncated = uncommitted.length > MAX_DIFF_BYTES;
    return jsonResponse({
      uncommitted: truncated ? uncommitted.slice(0, MAX_DIFF_BYTES) : uncommitted,
      uncommittedTruncated: truncated,
      gitStatus,
      unpushedCommits,
    });
  }

  return {
    [projectApiPaths.worktreePorts]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreePorts, (id) => apiListWorktreePorts(id)),
      POST: worktreeRoute("POST", projectApiPaths.worktreePorts, (id, req) => apiRegisterWorktreePort(id, req)),
    },

    [projectApiPaths.deleteWorktreePort]: {
      DELETE: paramsRoute("DELETE", projectApiPaths.deleteWorktreePort, WorktreePortParamsSchema, ({ id, label }) =>
        apiDeleteWorktreePort(id, label),
      ),
    },

    [projectApiPaths.worktreeArtifacts]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreeArtifacts, (id) => apiListWorktreeArtifacts(id)),
      POST: worktreeRoute("POST", projectApiPaths.worktreeArtifacts, (id, req) => apiRegisterWorktreeArtifact(id, req)),
    },

    [projectApiPaths.deleteWorktreeArtifact]: {
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.deleteWorktreeArtifact,
        WorktreeArtifactParamsSchema,
        ({ id, artifactId }) => apiDeleteWorktreeArtifact(id, artifactId),
      ),
    },

    [projectApiPaths.fetchWorktreeArtifactContent]: {
      GET: paramsRoute(
        "GET",
        projectApiPaths.fetchWorktreeArtifactContent,
        WorktreeArtifactParamsSchema,
        ({ id, artifactId }) => apiFetchWorktreeArtifactContent(id, artifactId),
      ),
    },

    [projectApiPaths.fetchWorktreeDiff]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchWorktreeDiff, (id) => apiGetWorktreeDiff(id)),
    },
  };
}
