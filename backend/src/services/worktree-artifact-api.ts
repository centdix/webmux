import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { RegisterWorktreeArtifactRequest } from "@webmux/api-contract";
import {
  MAX_ARTIFACT_CONTENT_BYTES,
  removeArtifact,
  upsertArtifact,
  type WorktreeArtifact,
  type WorktreeArtifactView,
} from "../domain/artifacts";
import { readWorktreeArtifacts, writeWorktreeArtifacts } from "../adapters/fs";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";

/** Artifact routes for a worktree the caller already resolved (`/worktrees/:id/artifacts`). */
export interface WorktreeArtifactApiDeps {
  resolveGitDir: (worktreePath: string) => Promise<string>;
  now?: () => Date;
}

export interface ArtifactWorktree {
  worktreeId: string;
  path: string;
}

type FileStat = { isFile: boolean; mtimeMs: number; size: number } | null;

async function statFile(path: string): Promise<FileStat> {
  try {
    const stats = await stat(path);
    return { isFile: stats.isFile(), mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return null;
  }
}

async function toView(artifact: WorktreeArtifact): Promise<WorktreeArtifactView> {
  const stats = await statFile(artifact.path);
  const exists = stats?.isFile === true;
  return {
    ...artifact,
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
  const path = resolve(request.path);
  const stats = await statFile(path);
  if (!stats) {
    return errorResponse(
      `File not found on the host: ${path}. In a sandboxed worktree, only files inside the worktree are visible to webmux.`,
      404,
    );
  }
  if (!stats.isFile) return errorResponse(`Not a regular file: ${path}`, 400);

  const title = request.title?.trim() || undefined;
  const gitDir = await deps.resolveGitDir(worktree.path);
  const now = (deps.now?.() ?? new Date()).toISOString();
  const artifact = await serialized(gitDir, async () => {
    const result = upsertArtifact(await readWorktreeArtifacts(gitDir), { path, title }, now);
    await writeWorktreeArtifacts(gitDir, result.artifacts);
    return result.artifact;
  });
  log.info(`[worktree:artifact] worktreeId=${worktree.worktreeId} id=${artifact.id} path=${path}`);
  return jsonResponse(await toView(artifact));
}

export async function listWorktreeArtifacts(deps: WorktreeArtifactApiDeps, worktree: ArtifactWorktree): Promise<Response> {
  const artifacts = await readWorktreeArtifacts(await deps.resolveGitDir(worktree.path));
  return jsonResponse({ artifacts: await Promise.all(artifacts.map(toView)) });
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

/** The file's bytes as `text/plain`, whatever its kind: the dashboard renders HTML in a
 *  sandboxed iframe, so the server never serves it as a same-origin page. */
export async function fetchWorktreeArtifactContent(
  deps: WorktreeArtifactApiDeps,
  worktree: ArtifactWorktree,
  artifactId: string,
): Promise<Response> {
  const artifacts = await readWorktreeArtifacts(await deps.resolveGitDir(worktree.path));
  const artifact = artifacts.find((entry) => entry.id === artifactId);
  if (!artifact) return errorResponse(`No artifact "${artifactId}" for ${worktree.worktreeId}`, 404);

  const stats = await statFile(artifact.path);
  if (!stats?.isFile) return errorResponse(`Artifact file is missing: ${artifact.path}`, 404);
  if (stats.size > MAX_ARTIFACT_CONTENT_BYTES) {
    return errorResponse(`Artifact is larger than ${MAX_ARTIFACT_CONTENT_BYTES} bytes: ${artifact.path}`, 413);
  }
  return new Response(await Bun.file(artifact.path).arrayBuffer(), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "no-store",
      "X-Artifact-Mtime": String(stats.mtimeMs),
    },
  });
}
