import { resolve } from "node:path";
import {
  CiLogsParamsSchema,
  CiLogsQuerySchema,
  NotificationIdParamsSchema,
  projectApiPaths,
  PullMainRequestSchema,
  ToggleEnabledRequestSchema,
} from "@webmux/api-contract";
import { persistLocalGitHubConfig, persistLocalLinearConfig } from "../adapters/config";
import { hasValidControlToken } from "../adapters/control-token";
import { paramsRoute, route, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseQuery } from "../api-validation";
import { parseRuntimeEvent } from "../domain/events";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import { resolveWorktreeAcpAgent, runtimeEventPublisher, type ProjectContext } from "../project-context";
import { forcePullMainBranch, pullMainBranch } from "../services/auto-pull-service";
import { fetchJobLog } from "../services/ci-logs-service";
import { readAssignedJiraIssues } from "../services/jira-service";
import { readAssignedIssues } from "../services/linear-service";
import { prRepoSlug } from "../services/pr-service";
import type { ProjectBackgroundService } from "../services/project-background-service";
import { publishRuntimeEvent } from "../services/runtime-event-service";

export function createIntegrationRoutes(
  ctx: ProjectContext,
  background: Pick<ProjectBackgroundService, "setLinearAutoCreateEnabled" | "setAutoRemoveOnMergeEnabled">,
): ProjectRoutes {
  const { projectDir, config, git, runtimeNotifications } = ctx;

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

    // A worktree chatting over ACP takes its status from the ACP stream; its hooks still fire.
    if (resolveWorktreeAcpAgent(ctx, event.worktreeId)) return jsonResponse({ ok: true, ignored: true });

    const published = await publishRuntimeEvent(runtimeEventPublisher(ctx), event);
    if (!published.ok) return published.response;
    const notification = published.data;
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

  async function apiGetJiraIssues(): Promise<Response> {
    const { enabled, statuses } = config.integrations.jira;
    const result = await readAssignedJiraIssues(enabled, ctx.jira, statuses);
    if (!result.ok) return errorResponse(result.error, 502);
    return jsonResponse(result.data);
  }

  async function apiCiLogs({ jobId }: { jobId: number }, req: Request): Promise<Response> {
    const query = parseQuery(req, CiLogsQuerySchema);
    if (!query.ok) return query.response;
    const { repo } = query.data;
    const slug = repo ? prRepoSlug(repo, config.integrations.github.linkedRepos) : undefined;
    if (slug === null) return errorResponse(`Unknown repo: ${repo}`, 404);
    const result = await fetchJobLog(jobId, slug, projectDir);
    if (!result.ok) return errorResponse(`Failed to fetch logs: ${result.error}`, 502);
    return jsonResponse({ logs: result.data });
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

    [projectApiPaths.fetchJiraIssues]: {
      GET: route("GET", projectApiPaths.fetchJiraIssues, apiGetJiraIssues),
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
      GET: paramsRoute("GET", projectApiPaths.fetchCiLogs, CiLogsParamsSchema, apiCiLogs),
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
