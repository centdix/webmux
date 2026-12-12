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

const MAX_DIFF_BYTES = 200 * 1024;

export function createWorktreeResourceRoutes(ctx: ProjectContext): ProjectRoutes {
  const { projectDir, git, runtimeNotifications, portRegistrationService, dashboardActivity, port, prefix } = ctx;

  const worktreePortApiDeps: WorktreePortApiDeps = {
    projectDir,
    portRegistrations: portRegistrationService,
  };

  /** Ports are keyed by id alone, so a worktree still being created (its postCreate hook) can use them. */
  async function portWorktreeId(id: string): Promise<string> {
    if (ctx.busyGuards.isCreating(id)) return id;
    return (await resolveRouteWorktree(ctx, id)).worktreeId;
  }

  async function apiListWorktreePorts(id: string): Promise<Response> {
    const worktreeId = await portWorktreeId(id);
    return listWorktreePorts(worktreePortApiDeps, worktreeId);
  }

  async function apiRegisterWorktreePort(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreePortRequestSchema);
    if (!parsed.ok) return parsed.response;
    const worktreeId = await portWorktreeId(id);
    return registerWorktreePort(worktreePortApiDeps, worktreeId, parsed.data);
  }

  async function apiDeleteWorktreePort({ id, label }: { id: string; label: string }): Promise<Response> {
    const worktreeId = await portWorktreeId(id);
    return deleteWorktreePort(worktreePortApiDeps, worktreeId, label);
  }

  const worktreeArtifactApiDeps: WorktreeArtifactApiDeps = {
    resolveGitDir: (worktreePath) => git.resolveWorktreeGitDir(worktreePath),
    notifications: runtimeNotifications,
    project: prefix,
    // Before any dashboard has polled, the server's own address is the best guess.
    dashboardOrigin: () => dashboardActivity.origin() ?? `http://localhost:${port}`,
  };

  async function apiListWorktreeArtifacts(id: string): Promise<Response> {
    return listWorktreeArtifacts(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id));
  }

  async function apiRegisterWorktreeArtifact(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreeArtifactRequestSchema);
    if (!parsed.ok) return parsed.response;
    return registerWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), parsed.data);
  }

  async function apiDeleteWorktreeArtifact({ id, artifactId }: { id: string; artifactId: string }): Promise<Response> {
    return deleteWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), artifactId);
  }

  async function apiFetchWorktreeArtifactContent({
    id,
    artifactId,
  }: {
    id: string;
    artifactId: string;
  }): Promise<Response> {
    return fetchWorktreeArtifactContent(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id), artifactId);
  }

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
      GET: worktreeRoute("GET", projectApiPaths.worktreePorts, apiListWorktreePorts),
      POST: worktreeRoute("POST", projectApiPaths.worktreePorts, apiRegisterWorktreePort),
    },

    [projectApiPaths.deleteWorktreePort]: {
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.deleteWorktreePort,
        WorktreePortParamsSchema,
        apiDeleteWorktreePort,
      ),
    },

    [projectApiPaths.worktreeArtifacts]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreeArtifacts, apiListWorktreeArtifacts),
      POST: worktreeRoute("POST", projectApiPaths.worktreeArtifacts, apiRegisterWorktreeArtifact),
    },

    [projectApiPaths.deleteWorktreeArtifact]: {
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.deleteWorktreeArtifact,
        WorktreeArtifactParamsSchema,
        apiDeleteWorktreeArtifact,
      ),
    },

    [projectApiPaths.fetchWorktreeArtifactContent]: {
      GET: paramsRoute(
        "GET",
        projectApiPaths.fetchWorktreeArtifactContent,
        WorktreeArtifactParamsSchema,
        apiFetchWorktreeArtifactContent,
      ),
    },

    [projectApiPaths.fetchWorktreeDiff]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchWorktreeDiff, apiGetWorktreeDiff),
    },
  };
}
