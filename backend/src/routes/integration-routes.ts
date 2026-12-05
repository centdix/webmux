import { resolve } from "node:path";
import {
  NotificationIdParamsSchema,
  projectApiPaths,
  PullMainRequestSchema,
  RunIdParamsSchema,
  ToggleEnabledRequestSchema,
} from "@webmux/api-contract";
import { persistLocalGitHubConfig, persistLocalLinearConfig } from "../adapters/config";
import { hasValidControlToken } from "../adapters/control-token";
import { paramsRoute, route, type ProjectRoutes } from "../api-route";
import { parseJsonBody, type RouteStep } from "../api-validation";
import { parseRuntimeEvent, type RuntimeEvent } from "../domain/events";
import type { ManagedWorktreeRuntimeState } from "../domain/model";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import { getWorktreeGitDirs, type ProjectContext } from "../project-context";
import { forcePullMainBranch, pullMainBranch } from "../services/auto-pull-service";
import { readAssignedIssues } from "../services/linear-service";
import type { ProjectBackgroundService } from "../services/project-background-service";
import type { ProjectRuntime } from "../services/project-runtime";
import { linkOpenedPr, syncPrStatus } from "../services/pr-service";

/** Apply a runtime event to its worktree. An id missing from the runtime may
 *  belong to a worktree created since the last reconcile, so reconcile once
 *  before answering 404. */
export async function applyRuntimeEvent(
  deps: { projectRuntime: Pick<ProjectRuntime, "getWorktree" | "applyEvent">; reconcile: () => Promise<void> },
  event: RuntimeEvent,
): Promise<RouteStep<ManagedWorktreeRuntimeState>> {
  if (!deps.projectRuntime.getWorktree(event.worktreeId)) {
    await deps.reconcile();
    if (!deps.projectRuntime.getWorktree(event.worktreeId)) {
      return { ok: false, response: errorResponse(`Unknown worktree id: ${event.worktreeId}`, 404) };
    }
  }
  return { ok: true, data: deps.projectRuntime.applyEvent(event) };
}

export function createIntegrationRoutes(
  ctx: ProjectContext,
  background: Pick<ProjectBackgroundService, "setLinearAutoCreateEnabled" | "setAutoRemoveOnMergeEnabled">,
): ProjectRoutes {
  const { projectDir, config, git, projectRuntime, runtimeNotifications, reconciliationService } = ctx;

  async function apiRuntimeEvent(req: Request): Promise<Response> {
    if (!(await hasValidControlToken(req))) {
      return new Response("Unauthorized", { status: 401 });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return errorResponse("Invalid JSON", 400);
    }
    const event = parseRuntimeEvent(raw);
    if (!event) return errorResponse("Invalid runtime event body", 400);

    const applied = await applyRuntimeEvent(
      { projectRuntime, reconcile: () => reconciliationService.reconcile(projectDir) },
      event,
    );
    if (!applied.ok) return applied.response;
    const worktree = applied.data;

    if (event.type === "pr_opened" && event.url) {
      const { linkedRepos } = config.integrations.github;
      if (await linkOpenedPr(await git.resolveWorktreeGitDir(worktree.path), event.url, linkedRepos)) {
        void syncPrStatus(() => getWorktreeGitDirs(ctx), linkedRepos, projectDir, ctx.prSyncState).catch(
          (err: unknown) => {
            log.error(`[pr] sync after pr_opened failed: ${err}`);
          },
        );
      }
    }

    const notification = runtimeNotifications.recordEvent(event, worktree.branch);
    return jsonResponse({
      ok: true,
      ...(notification ? { notification } : {}),
    });
  }

  /** A config toggle: applied to the running project, then persisted to the local config. */
  function toggleHandler(
    name: string,
    apply: (enabled: boolean) => void,
    persist: (enabled: boolean) => Promise<void>,
  ): (req: Request) => Promise<Response> {
    return async (req) => {
      const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
      if (!parsed.ok) return parsed.response;
      const { enabled } = parsed.data;
      apply(enabled);
      log.info(`[config] ${name} ${enabled ? "enabled" : "disabled"}`);
      await persist(enabled);
      return jsonResponse({ ok: true, enabled });
    };
  }

  async function apiPullMain(req: Request): Promise<Response> {
    const raw: unknown = await req.json().catch(() => ({}));
    const parsed = PullMainRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse("Invalid request body", 400);
    }
    const force = parsed.data.force === true;
    const repo = parsed.data.repo ?? "";

    let projectRoot = projectDir;
    if (repo) {
      const linkedRepo = config.integrations.github.linkedRepos.find((lr) => lr.alias === repo);
      if (!linkedRepo) return errorResponse(`Unknown linked repo: ${repo}`, 404);
      if (!linkedRepo.dir) return errorResponse(`Linked repo "${repo}" has no dir configured`, 400);
      const resolvedDir = resolve(projectDir, linkedRepo.dir);
      const repoRoot = await git.resolveRepoRoot(resolvedDir);
      if (!repoRoot) return errorResponse(`Linked repo "${repo}" dir is not a git repository: ${resolvedDir}`, 400);
      projectRoot = repoRoot;
    }

    // NOTE: linked repos inherit the project's mainBranch setting — if a linked
    // repo uses a different default branch this will need a per-repo override.
    const deps = { git, projectRoot, mainBranch: config.workspace.mainBranch };
    const result = force ? await forcePullMainBranch(deps) : await pullMainBranch(deps);

    log.info(`[pull-main] ${repo || "main"} ${force ? "force " : ""}pull: ${result.status}`);
    return jsonResponse(result);
  }

  async function apiGetLinearIssues(): Promise<Response> {
    const result = await readAssignedIssues(config.integrations.linear.enabled);
    if (!result.ok) return errorResponse(result.error, 502);
    return jsonResponse(result.data);
  }

  async function apiCiLogs({ runId }: { runId: number }): Promise<Response> {
    const proc = Bun.spawn(["gh", "run", "view", String(runId), "--log-failed"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    if (exitCode === 0) {
      const logs = await new Response(proc.stdout).text();
      return jsonResponse({ logs });
    }
    const stderr = (await new Response(proc.stderr).text()).trim();
    return errorResponse(`Failed to fetch logs: ${stderr || "unknown error"}`, 502);
  }

  async function apiDismissNotification({ id }: { id: number }): Promise<Response> {
    if (!runtimeNotifications.dismiss(id)) return errorResponse("Not found", 404);
    return jsonResponse({ ok: true });
  }

  return {
    [projectApiPaths.postRuntimeEvent]: {
      POST: route("POST", projectApiPaths.postRuntimeEvent, apiRuntimeEvent),
    },

    [projectApiPaths.fetchLinearIssues]: {
      GET: route("GET", projectApiPaths.fetchLinearIssues, apiGetLinearIssues),
    },

    [projectApiPaths.setLinearAutoCreate]: {
      PUT: route(
        "PUT",
        projectApiPaths.setLinearAutoCreate,
        toggleHandler("Linear auto-create worktrees", background.setLinearAutoCreateEnabled, (enabled) =>
          persistLocalLinearConfig(projectDir, { autoCreateWorktrees: enabled }),
        ),
      ),
    },

    [projectApiPaths.setAutoRemoveOnMerge]: {
      PUT: route(
        "PUT",
        projectApiPaths.setAutoRemoveOnMerge,
        toggleHandler("Auto-remove on merge", background.setAutoRemoveOnMergeEnabled, (enabled) =>
          persistLocalGitHubConfig(projectDir, { autoRemoveOnMerge: enabled }),
        ),
      ),
    },

    [projectApiPaths.pullMain]: {
      POST: route("POST", projectApiPaths.pullMain, apiPullMain),
    },

    [projectApiPaths.fetchCiLogs]: {
      GET: paramsRoute("GET", projectApiPaths.fetchCiLogs, RunIdParamsSchema, apiCiLogs),
    },

    [projectApiPaths.dismissNotification]: {
      POST: paramsRoute(
        "POST",
        projectApiPaths.dismissNotification,
        NotificationIdParamsSchema,
        apiDismissNotification,
      ),
    },
  };
}
