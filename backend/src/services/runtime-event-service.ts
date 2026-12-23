import type { LinkedRepoConfig } from "../domain/config";
import type { PrUrlsPrintedEvent, RuntimeEvent } from "../domain/events";
import type { ManagedWorktreeRuntimeState } from "../domain/model";
import type { RouteStep } from "../api-validation";
import { errorResponse } from "../lib/http";
import { log } from "../lib/log";
import type { NotificationService, RuntimeNotification } from "./notification-service";
import { linkOpenedPrs, syncPrStatus, type PrSyncDeps, type PrSyncState } from "./pr-service";
import type { ProjectRuntime } from "./project-runtime";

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

export interface RuntimeEventPublisherDeps {
  projectDir: string;
  projectRuntime: Pick<ProjectRuntime, "getWorktree" | "applyEvent">;
  reconcile: () => Promise<void>;
  resolveWorktreeGitDir: (path: string) => Promise<string>;
  linkedRepos: LinkedRepoConfig[];
  prSyncState: PrSyncState;
  listWorktreeGitDirs: () => Promise<Map<string, string>>;
  runtimeNotifications: Pick<NotificationService, "recordEvent" | "notify">;
}

/** Everything a runtime event does, whoever reports it (agent hooks or the ACP session):
 *  update the worktree, link the PRs it opened, and notify. */
export async function publishRuntimeEvent(
  deps: RuntimeEventPublisherDeps,
  event: RuntimeEvent,
): Promise<RouteStep<RuntimeNotification | null>> {
  const applied = await applyRuntimeEvent(deps, event);
  if (!applied.ok) return applied;
  const worktree = applied.data;

  if (event.type === "pr_urls_printed") {
    // Not awaited: it asks GitHub, and the hooks give up after 2 s.
    void reportOpenedPrs(deps, worktree, event).catch((err: unknown) => {
      log.error(`[pr] linking opened PRs failed: ${err}`);
    });
  }

  return { ok: true, data: deps.runtimeNotifications.recordEvent(event, worktree.branch) };
}

/** Link the PRs a command opened, notify about each once, then sync their status. */
export async function reportOpenedPrs(
  deps: RuntimeEventPublisherDeps,
  { path, worktreeId, branch }: Pick<ManagedWorktreeRuntimeState, "path" | "worktreeId" | "branch">,
  { urls, startedAt }: PrUrlsPrintedEvent,
  prDeps?: PrSyncDeps,
): Promise<void> {
  const { linkedRepos, projectDir, prSyncState: state } = deps;
  const context = { worktreeGitDirs: await deps.listWorktreeGitDirs(), linkedRepos, projectDir, state };
  const gitDir = await deps.resolveWorktreeGitDir(path);
  const opened = await linkOpenedPrs({ gitDir, urls, startedAt }, context, prDeps);
  if (opened.length === 0) return;
  for (const pr of opened) {
    deps.runtimeNotifications.notify({
      worktreeId,
      branch,
      type: "pr_opened",
      message: `PR ${pr.repo}#${pr.number} opened on ${pr.branch}`,
      url: pr.url,
    });
  }
  await syncPrStatus(deps.listWorktreeGitDirs, linkedRepos, projectDir, state, prDeps);
}
