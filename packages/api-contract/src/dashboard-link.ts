/** Query parameter of a dashboard link that opens one artifact in the viewer. */
export const ARTIFACT_LINK_PARAM = "artifact";

/** The `#<project>/<branch>` location hash that reopens a precise worktree.
 *  Project prefixes are slugs (no `/`), so the first `/` splits project from
 *  branch; branch segments are URI-encoded but keep their `/` for readability. */
export function formatLocationHash(project: string, branch: string | null): string {
  const encodedProject = encodeURIComponent(project);
  if (!branch) return `#${encodedProject}`;
  return `#${encodedProject}/${branch.split("/").map(encodeURIComponent).join("/")}`;
}

/** Dashboard URL that selects the worktree on `branch` and opens artifact `artifactId`. */
export function formatArtifactLink(origin: string, project: string, branch: string, artifactId: string): string {
  return `${origin}/?${ARTIFACT_LINK_PARAM}=${encodeURIComponent(artifactId)}${formatLocationHash(project, branch)}`;
}

/** Dashboard URL that selects the worktree on `branch`. */
export function formatWorktreeLink(origin: string, project: string, branch: string): string {
  return `${origin}/${formatLocationHash(project, branch)}`;
}
