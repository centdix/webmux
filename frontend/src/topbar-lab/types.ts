import type { Component } from "svelte";
import type { AppNotification, LinkedRepoInfo, WorktreeInfo } from "../lib/types";

export interface VariantProps {
  worktree: WorktreeInfo;
  mobile: boolean;
  linkedRepos: LinkedRepoInfo[];
  notifications: AppNotification[];
  unreadCount: number;
  /** Every button calls this with a short description; the lab shows it as a toast. */
  act: (action: string) => void;
}

export interface Variant {
  id: string;
  name: string;
  concept: string;
  mobile: string;
  pros: string;
  cons: string;
  component: Component<VariantProps>;
}
