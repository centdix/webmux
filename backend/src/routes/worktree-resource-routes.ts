import {
  CreateWorktreePaneRequestSchema,
  projectApiPaths,
  RegisterWorktreeArtifactRequestSchema,
  RegisterWorktreePortRequestSchema,
  WorktreeArtifactParamsSchema,
  WorktreePaneOutputQuerySchema,
  WorktreePaneParamsSchema,
  WorktreePortParamsSchema,
  type WorktreeBranchDiff,
  type WorktreeDiffResponse,
} from "@webmux/api-contract";
import { findContainer } from "../adapters/docker";
import { getWorktreeStoragePaths } from "../adapters/fs";
import { buildWorktreeTmuxTarget, buildWorktreeWindowName } from "../adapters/tmux";
import { paramsRoute, worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseQuery } from "../api-validation";
import type { ManagedWorktreeRuntimeState } from "../domain/model";
import { jsonResponse, resultResponse } from "../lib/http";
import { terminateProcessGroup } from "../lib/process";
import {
  resolveIdleRouteWorktree,
  resolveRouteWorktree,
  resolveWorktreeAcpAgent,
  type ProjectContext,
} from "../project-context";
import {
  addWorktreePane,
  DEFAULT_PANE_OUTPUT_LINES,
  listWorktreePanes,
  readWorktreePane,
  removeWorktreePane,
  type PaneWorktree,
  type WorktreePaneServiceDeps,
} from "../services/worktree-pane-service";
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

const MAX_DIFF_BYTES = 1024 * 1024;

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

  const worktreePaneDeps: WorktreePaneServiceDeps = {
    tmux: ctx.tmux,
    runtimeEnvPath: async (worktreePath) =>
      getWorktreeStoragePaths(await git.resolveWorktreeGitDir(worktreePath)).runtimeEnvPath,
    findContainer,
    terminateProcessGroup: (pgid) => terminateProcessGroup(pgid),
    sleep: (ms) => Bun.sleep(ms),
  };

  function paneWorktree(state: ManagedWorktreeRuntimeState): PaneWorktree {
    const panes = (state.profile ? ctx.config.profiles[state.profile]?.panes : undefined) ?? [];
    const tmux = buildWorktreeTmuxTarget(projectDir, state.branch);
    const chat = resolveWorktreeAcpAgent(ctx, state.worktreeId) !== null;
    return {
      worktreeId: state.worktreeId,
      branch: state.branch,
      path: state.path,
      sessionName: tmux.session,
      windowName: buildWorktreeWindowName(state.branch),
      windowTarget: tmux.windowTarget,
      runtime: state.agent.runtime,
      profilePaneIds: panes.map((pane) => pane.id),
      agentPaneId: chat ? null : (panes.find((pane) => pane.kind === "agent")?.id ?? "agent"),
    };
  }

  async function apiListWorktreePanes(id: string): Promise<Response> {
    return resultResponse(await listWorktreePanes(worktreePaneDeps, paneWorktree(await resolveRouteWorktree(ctx, id))));
  }

  async function apiAddWorktreePane(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, CreateWorktreePaneRequestSchema);
    if (!parsed.ok) return parsed.response;
    return resultResponse(
      await addWorktreePane(worktreePaneDeps, paneWorktree(await resolveIdleRouteWorktree(ctx, id)), parsed.data),
    );
  }

  async function apiReadWorktreePane({ id, label }: { id: string; label: string }, req: Request): Promise<Response> {
    const query = parseQuery(req, WorktreePaneOutputQuerySchema);
    if (!query.ok) return query.response;
    const lines = query.data.lines ?? DEFAULT_PANE_OUTPUT_LINES;
    return resultResponse(
      await readWorktreePane(worktreePaneDeps, paneWorktree(await resolveRouteWorktree(ctx, id)), label, lines),
    );
  }

  async function apiRemoveWorktreePane({ id, label }: { id: string; label: string }): Promise<Response> {
    return resultResponse(
      await removeWorktreePane(worktreePaneDeps, paneWorktree(await resolveIdleRouteWorktree(ctx, id)), label),
    );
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
    const [uncommitted, branchDiff, gitStatus, unpushedCommits] = await Promise.all([
      git.readDiff(state.path, "HEAD", MAX_DIFF_BYTES),
      readBranchDiff(state),
      git.readStatus(state.path),
      git.listUnpushedCommits(state.path),
    ]);
    return jsonResponse({
      branchDiff,
      uncommitted: uncommitted.diff,
      uncommittedTruncated: uncommitted.truncated,
      gitStatus,
      unpushedCommits,
    } satisfies WorktreeDiffResponse);
  }

  /** Null when the branch has no commits of its own: its diff is then the uncommitted one. */
  async function readBranchDiff(state: ManagedWorktreeRuntimeState): Promise<WorktreeBranchDiff | null> {
    // A recorded base can be gone, e.g. a merged parent branch.
    const forkPoint =
      (state.baseBranch ? await git.findForkPoint(state.path, state.baseBranch) : null) ??
      (await git.findForkPoint(state.path, ctx.config.workspace.mainBranch));
    if (!forkPoint || forkPoint.commitCount === 0) return null;
    const { diff, truncated } = await git.readDiff(state.path, forkPoint.commit, MAX_DIFF_BYTES);
    return { base: forkPoint.base, diff, truncated };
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

    [projectApiPaths.worktreePanes]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreePanes, apiListWorktreePanes),
      POST: worktreeRoute("POST", projectApiPaths.worktreePanes, apiAddWorktreePane),
    },

    [projectApiPaths.deleteWorktreePane]: {
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.deleteWorktreePane,
        WorktreePaneParamsSchema,
        apiRemoveWorktreePane,
      ),
    },

    [projectApiPaths.fetchWorktreePaneOutput]: {
      GET: paramsRoute("GET", projectApiPaths.fetchWorktreePaneOutput, WorktreePaneParamsSchema, apiReadWorktreePane),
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
