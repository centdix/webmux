/** Prefix of the id of a worktree created outside webmux (kept when webmux adopts it). */
export const UNMANAGED_WORKTREE_ID_PREFIX = "u-";

/** Checks if the id was path-derived, not whether the worktree is currently managed. */
export function isUnmanagedWorktreeId(id: string): boolean {
  return id.startsWith(UNMANAGED_WORKTREE_ID_PREFIX);
}
