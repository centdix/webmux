import { ARTIFACT_LINK_PARAM, formatLocationHash } from "@webmux/api-contract";
import type { PendingSelection, WorktreeRef } from "./types";

/** A parsed `#<project>/<branch>` location hash (see `formatLocationHash`). */
export interface LocationHash {
  project: string;
  branch: string | null;
}

export function parseLocationHash(hash: string): LocationHash | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const slash = raw.indexOf("/");
  const rawProject = slash === -1 ? raw : raw.slice(0, slash);
  const rawBranch = slash === -1 ? "" : raw.slice(slash + 1);
  if (!rawProject) return null;
  try {
    return { project: decodeURIComponent(rawProject), branch: decodeURIComponent(rawBranch) || null };
  } catch {
    return null;
  }
}

/** A dashboard link to one artifact (see `formatArtifactLink`): the worktree
 *  its hash names and the artifact to open there. */
export interface ArtifactLink {
  project: string;
  branch: string;
  artifactId: string;
}

/** The artifact `href` links to when it is an artifact link of the dashboard
 *  served at `origin`; `null` for any other URL. */
export function parseArtifactLink(href: string, origin: string): ArtifactLink | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const artifactId = url.searchParams.get(ARTIFACT_LINK_PARAM);
  const hash = parseLocationHash(url.hash);
  if (url.origin !== origin || !artifactId || !hash?.branch) return null;
  return { project: hash.project, branch: hash.branch, artifactId };
}

/** The artifact link the page was opened with, removed from the URL so a
 *  reload doesn't open the viewer again. */
export function takeArtifactLinkFromLocation(): ArtifactLink | null {
  const link = parseArtifactLink(window.location.href, window.location.origin);
  if (!link) return null;
  const url = new URL(window.location.href);
  url.searchParams.delete(ARTIFACT_LINK_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return link;
}

/** Project to open at boot: a valid hash project, else the last opened one,
 *  else the first registered; `null` when none is registered. */
export function pickInitialProject(
  projects: string[],
  hashProject: string | null,
  savedProject: string | null,
): string | null {
  if (hashProject && projects.includes(hashProject)) return hashProject;
  if (savedProject && projects.includes(savedProject)) return savedProject;
  return projects[0] ?? null;
}

/** Worktree to select when `project` mounts: the hash branch when the hash
 *  targets this project, else the selection saved for it. */
export function pickInitialSelection(
  hash: LocationHash | null,
  project: string,
  saved: string | null,
): PendingSelection | null {
  if (hash?.project === project && hash.branch) return { project, branch: hash.branch };
  return saved ? { project, id: saved } : null;
}

/** What a hash edited by hand or set by a same-tab link opens. */
export type HashTarget = { kind: "worktree"; ref: WorktreeRef } | { kind: "project"; project: string };

/** The worktree, or project, `hash` names when it exists; `null` otherwise.
 *  The hash names a branch, resolved here to the worktree on it. */
export function resolveHashTarget(
  hash: LocationHash | null,
  hasProject: (project: string) => boolean,
  findWorktree: (project: string, branch: string) => WorktreeRef | undefined,
): HashTarget | null {
  if (!hash || !hasProject(hash.project)) return null;
  if (!hash.branch) return { kind: "project", project: hash.project };
  const worktree = findWorktree(hash.project, hash.branch);
  return worktree ? { kind: "worktree", ref: { project: worktree.project, id: worktree.id } } : null;
}

export function readLocationHash(): LocationHash | null {
  return parseLocationHash(window.location.hash);
}

/** Mirror the current project/worktree into the hash without adding a history
 *  entry; `null` project clears it. */
export function writeLocationHash(project: string | null, branch: string | null): void {
  const hash = project ? formatLocationHash(project, branch) : "";
  if (window.location.hash === hash) return;
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${hash}`);
}
