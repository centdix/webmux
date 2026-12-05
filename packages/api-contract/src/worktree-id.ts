/** Prefix of the id of a worktree created outside webmux (kept when webmux adopts it). */
export const UNMANAGED_WORKTREE_ID_PREFIX = "u-";

export function isUnmanagedWorktreeId(id: string): boolean {
  return id.startsWith(UNMANAGED_WORKTREE_ID_PREFIX);
}
