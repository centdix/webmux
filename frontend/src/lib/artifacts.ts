/** An artifact path as shown in lists: relative to the worktree when inside it. */
export function artifactDisplayPath(path: string, worktreeDir: string | null | undefined): string {
  if (!worktreeDir) return path;
  const prefix = worktreeDir.endsWith("/") ? worktreeDir : `${worktreeDir}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
