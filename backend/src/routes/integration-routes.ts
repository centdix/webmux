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
import { catching, route, routeLabel, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseParams } from "../api-validation";
import { parseRuntimeEvent } from "../domain/events";
import type { ManagedWorktreeRuntimeState } from "../domain/model";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import { getWorktreeGitDirs, type ProjectContext } from "../project-context";
import { forcePullMainBranch, pullMainBranch } from "../services/auto-pull-service";
import { buildLinearIssuesResponse, fetchAssignedIssues } from "../services/linear-service";
import type { ProjectBackgroundService } from "../services/project-background-service";
import { linkOpenedPr, syncPrStatus } from "../services/pr-service";

export function createIntegrationRoutes(
  ctx: ProjectContext,
  background: Pick<ProjectBackgroundService, "setLinearAutoCreateEnabled" | "setAutoRemoveOnMergeEnabled">,
): ProjectRoutes {
  const { projectDir: PROJECT_DIR, config, git, projectRuntime, runtimeNotifications, reconciliationService } = ctx;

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

    let worktree: ManagedWorktreeRuntimeState;
    try {
      worktree = projectRuntime.applyEvent(event);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Unknown worktree id")) {
        await reconciliationService.reconcile(PROJECT_DIR);
        try {
          worktree = projectRuntime.applyEvent(event);
        } catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
          if (retryMessage.includes("Unknown worktree id")) {
            return errorResponse(retryMessage, 404);
          }
          throw retryError;
        }
      } else {
        throw error;
      }
    }

    if (event.type === "pr_opened" && event.url) {
      const { linkedRepos } = config.integrations.github;
      if (await linkOpenedPr(await git.resolveWorktreeGitDir(worktree.path), event.url, linkedRepos)) {
        void syncPrStatus(() => getWorktreeGitDirs(ctx), linkedRepos, PROJECT_DIR, ctx.prSyncState).catch(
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

  async function apiSetLinearAutoCreate(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    background.setLinearAutoCreateEnabled(body.enabled);
    log.info(`[config] Linear auto-create worktrees ${body.enabled ? "enabled" : "disabled"}`);

    await persistLocalLinearConfig(PROJECT_DIR, { autoCreateWorktrees: body.enabled });

    return jsonResponse({ ok: true, enabled: body.enabled });
  }

  async function apiSetAutoRemoveOnMerge(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    background.setAutoRemoveOnMergeEnabled(body.enabled);
    log.info(`[config] Auto-remove on merge ${body.enabled ? "enabled" : "disabled"}`);

    await persistLocalGitHubConfig(PROJECT_DIR, { autoRemoveOnMerge: body.enabled });

    return jsonResponse({ ok: true, enabled: body.enabled });
  }

  async function apiPullMain(req: Request): Promise<Response> {
    const raw: unknown = await req.json().catch(() => ({}));
    const parsed = PullMainRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse("Invalid request body", 400);
    }
    const force = parsed.data.force === true;
    const repo = parsed.data.repo ?? "";

    let projectRoot = PROJECT_DIR;
    if (repo) {
      const linkedRepo = config.integrations.github.linkedRepos.find((lr) => lr.alias === repo);
      if (!linkedRepo) return errorResponse(`Unknown linked repo: ${repo}`, 404);
      if (!linkedRepo.dir) return errorResponse(`Linked repo "${repo}" has no dir configured`, 400);
      const resolvedDir = resolve(PROJECT_DIR, linkedRepo.dir);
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
    const apiKey = Bun.env.LINEAR_API_KEY;
    const fetchResult = config.integrations.linear.enabled && apiKey?.trim() ? await fetchAssignedIssues() : undefined;
    const result = buildLinearIssuesResponse({
      integrationEnabled: config.integrations.linear.enabled,
      apiKey,
      fetchResult,
    });
    if (!result.ok) return errorResponse(result.error, 502);
    return jsonResponse(result.data);
  }

  async function apiCiLogs(runId: number): Promise<Response> {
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

  function parseRunIdParam(
    params: Record<string, string>,
  ): { ok: true; data: number } | { ok: false; response: Response } {
    const parsed = parseParams(params, RunIdParamsSchema);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      data: parsed.data.runId,
    };
  }

  function parseNotificationIdParam(
    params: Record<string, string>,
  ): { ok: true; data: number } | { ok: false; response: Response } {
    const parsed = parseParams(params, NotificationIdParamsSchema);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      data: parsed.data.id,
    };
  }

  return {
    [projectApiPaths.postRuntimeEvent]: {
      POST: route("POST", projectApiPaths.postRuntimeEvent, (req) => apiRuntimeEvent(req)),
    },

    [projectApiPaths.fetchLinearIssues]: {
      GET: route("GET", projectApiPaths.fetchLinearIssues, () => apiGetLinearIssues()),
    },

    [projectApiPaths.setLinearAutoCreate]: {
      PUT: route("PUT", projectApiPaths.setLinearAutoCreate, (req) => apiSetLinearAutoCreate(req)),
    },

    [projectApiPaths.setAutoRemoveOnMerge]: {
      PUT: route("PUT", projectApiPaths.setAutoRemoveOnMerge, (req) => apiSetAutoRemoveOnMerge(req)),
    },

    [projectApiPaths.pullMain]: {
      POST: route("POST", projectApiPaths.pullMain, (req) => apiPullMain(req)),
    },

    [projectApiPaths.fetchCiLogs]: {
      GET: (req) => {
        const parsed = parseRunIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catching(routeLabel("GET", projectApiPaths.fetchCiLogs, { runId: String(parsed.data) }), () =>
          apiCiLogs(parsed.data),
        );
      },
    },

    [projectApiPaths.dismissNotification]: {
      POST: (req) => {
        const parsed = parseNotificationIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        const id = parsed.data;
        if (!runtimeNotifications.dismiss(id)) return errorResponse("Not found", 404);
        return jsonResponse({ ok: true });
      },
    },
  };
}
