import type { LinkedRepoConfig } from "../domain/config";
import type { RuntimeEvent } from "../domain/events";
import type { ManagedWorktreeRuntimeState } from "../domain/model";
import type { RouteStep } from "../api-validation";
import { errorResponse } from "../lib/http";
import { log } from "../lib/log";
import type { NotificationService, RuntimeNotification } from "./notification-service";
import { linkOpenedPr, syncPrStatus, type PrSyncState } from "./pr-service";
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
  runtimeNotifications: Pick<NotificationService, "recordEvent">;
}

/** Everything a runtime event does, whoever reports it (agent hooks or the ACP session):
 *  update the worktree, link an opened PR, and notify. */
export async function publishRuntimeEvent(
  deps: RuntimeEventPublisherDeps,
  event: RuntimeEvent,
): Promise<RouteStep<RuntimeNotification | null>> {
  const applied = await applyRuntimeEvent(deps, event);
  if (!applied.ok) return applied;
  const worktree = applied.data;

  if (event.type === "pr_opened" && event.url) {
    const gitDir = await deps.resolveWorktreeGitDir(worktree.path);
    if (await linkOpenedPr(gitDir, event.url, deps.linkedRepos, deps.prSyncState.repoRefs.get(""))) {
      void syncPrStatus(deps.listWorktreeGitDirs, deps.linkedRepos, deps.projectDir, deps.prSyncState).catch(
        (err: unknown) => {
          log.error(`[pr] sync after pr_opened failed: ${err}`);
        },
      );
    }
  }

  return { ok: true, data: deps.runtimeNotifications.recordEvent(event, worktree.branch) };
}
