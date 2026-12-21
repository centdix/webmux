import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  formatArtifactLink,
  type RegisterWorktreeArtifactRequest,
  type WorktreeArtifact,
  type WorktreeArtifactRecord,
} from "@webmux/api-contract";
import {
  artifactImageTypeFromPath,
  MAX_ARTIFACT_CONTENT_BYTES,
  removeArtifact,
  upsertArtifact,
} from "../domain/artifacts";
import { readWorktreeArtifacts, writeWorktreeArtifacts } from "../adapters/fs";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import type { NotificationService } from "./notification-service";

/** Artifact routes for a worktree the caller already resolved (`/worktrees/:id/artifacts`). */
export interface WorktreeArtifactApiDeps {
  resolveGitDir: (worktreePath: string) => Promise<string>;
  notifications: Pick<NotificationService, "notify">;
  /** Prefix of the project the worktree belongs to, as the dashboard hash names it. */
  project: string;
  /** Origin the dashboard is opened at, for the artifact's viewer link. */
  dashboardOrigin: () => string;
  now?: () => Date;
}

export interface ArtifactWorktree {
  worktreeId: string;
  branch: string;
  path: string;
}

type FileStat = { ok: true; isFile: boolean; mtimeMs: number; size: number } | { ok: false; code: string };

async function statFile(path: string): Promise<FileStat> {
  try {
    const stats = await stat(path);
    return { ok: true, isFile: stats.isFile(), mtimeMs: stats.mtimeMs, size: stats.size };
  } catch (err) {
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "EUNKNOWN";
    return { ok: false, code };
  }
}

async function toView(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
  artifact: WorktreeArtifactRecord,
): Promise<WorktreeArtifact> {
  const stats = await statFile(artifact.path);
  const exists = stats.ok && stats.isFile;
  return {
    ...artifact,
    url: formatArtifactLink(deps.dashboardOrigin(), deps.project, worktree.branch, artifact.id),
    exists,
    mtimeMs: exists ? stats.mtimeMs : null,
    size: exists ? stats.size : null,
  };
}

/** Read-modify-write of one `artifacts.json` at a time per git dir. Every writer goes
 *  through the server, so an in-process queue is enough. */
const pendingWrites = new Map<string, Promise<unknown>>();

function serialized<T>(gitDir: string, fn: () => Promise<T>): Promise<T> {
  const run = (pendingWrites.get(gitDir) ?? Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => {});
  pendingWrites.set(gitDir, settled);
  void settled.then(() => {
    if (pendingWrites.get(gitDir) === settled) pendingWrites.delete(gitDir);
  });
  return run;
}

export async function registerWorktreeArtifact(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
  request: RegisterWorktreeArtifactRequest,
): Promise<Response> {
  if (!isAbsolute(request.path)) return errorResponse(`Artifact path must be absolute: ${request.path}`, 400);
  const stats = await statFile(request.path);
  if (!stats.ok && stats.code === "ENOENT") {
    return errorResponse(
      `File not found on the host: ${request.path}. In a sandboxed worktree, only files inside the worktree are visible to webmux.`,
      404,
    );
  }
  if (!stats.ok) return errorResponse(`Cannot read ${request.path}: ${stats.code}`, 400);
  if (!stats.isFile) return errorResponse(`Not a regular file: ${request.path}`, 400);
  const path = await realpath(request.path);

  const title = request.title?.trim() || undefined;
  const gitDir = await deps.resolveGitDir(worktree.path);
  const now = (deps.now?.() ?? new Date()).toISOString();
  const { artifact, created } = await serialized(gitDir, async () => {
    const result = upsertArtifact(await readWorktreeArtifacts(gitDir), { path, title }, now);
    await writeWorktreeArtifacts(gitDir, result.artifacts);
    return result;
  });
  log.info(`[worktree:artifact] worktreeId=${worktree.worktreeId} id=${artifact.id} path=${path}`);
  // Only the first registration: agents re-register a file each time they rewrite it.
  if (created) {
    deps.notifications.notify({
      worktreeId: worktree.worktreeId,
      branch: worktree.branch,
      type: "artifact_added",
      message: `New artifact on ${worktree.branch}: ${artifact.title}`,
    });
  }
  return jsonResponse(await toView(deps, worktree, artifact));
}

export async function listWorktreeArtifacts(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
): Promise<Response> {
  const artifacts = await readWorktreeArtifacts(await deps.resolveGitDir(worktree.path));
  return jsonResponse({ artifacts: await Promise.all(artifacts.map((artifact) => toView(deps, worktree, artifact))) });
}

export async function deleteWorktreeArtifact(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
  artifactId: string,
): Promise<Response> {
  const gitDir = await deps.resolveGitDir(worktree.path);
  const removed = await serialized(gitDir, async () => {
    const remaining = removeArtifact(await readWorktreeArtifacts(gitDir), artifactId);
    if (!remaining) return false;
    await writeWorktreeArtifacts(gitDir, remaining);
    return true;
  });
  if (!removed) return errorResponse(`No artifact "${artifactId}" for ${worktree.worktreeId}`, 404);
  return jsonResponse({ ok: true });
}

/** Only allowlisted raster images get a binary media type. HTML and everything else
 *  are served as `text/plain`, never as a same-origin page. */
export async function fetchWorktreeArtifactContent(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
  artifactId: string,
): Promise<Response> {
  const artifacts = await readWorktreeArtifacts(await deps.resolveGitDir(worktree.path));
  const artifact = artifacts.find((entry) => entry.id === artifactId);
  if (!artifact) return errorResponse(`No artifact "${artifactId}" for ${worktree.worktreeId}`, 404);

  const stats = await statFile(artifact.path);
  if (!stats.ok || !stats.isFile) return errorResponse(`Artifact file is missing: ${artifact.path}`, 404);
  const bytes = await Bun.file(artifact.path)
    .slice(0, MAX_ARTIFACT_CONTENT_BYTES + 1)
    .arrayBuffer();
  if (bytes.byteLength > MAX_ARTIFACT_CONTENT_BYTES) {
    return errorResponse(`Artifact is larger than ${MAX_ARTIFACT_CONTENT_BYTES} bytes: ${artifact.path}`, 413);
  }
  return new Response(bytes, {
    headers: {
      "Content-Type": artifactImageTypeFromPath(artifact.path) ?? "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "no-store",
      "X-Artifact-Mtime": String(stats.mtimeMs),
    },
  });
}
