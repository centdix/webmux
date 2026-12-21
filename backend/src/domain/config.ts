import type { AgentMode } from "@webmux/api-contract";

export type AgentKind = "claude" | "codex" | "opencode" | "pi";
export type AgentId = string;
export type RuntimeKind = "host" | "docker";
export type IdeKind = "cursor" | "vscode";

export interface CustomAgentConfig {
  label: string;
  startCommand: string;
  resumeCommand?: string;
  /** Shell run in a docker sandbox before the agent starts (e.g. an npm install
   *  into the shared tools volume). Runs on every launch, so keep it idempotent. */
  sandboxInstall?: string;
}

/** Custom agents by id, from the machine-wide `~/.config/webmux/config.yaml`. */
export type CustomAgents = Record<AgentId, CustomAgentConfig>;
export type PaneKind = "agent" | "shell" | "command";
export type PaneSplit = "right" | "bottom";

export interface AutoPullConfig {
  enabled: boolean;
  intervalSeconds: number;
}

export interface ProjectDefaultAgents {
  sharedDefaultAgentId: AgentId;
  localDefaultAgentId: AgentId | null;
}

export interface WorkspaceConfig {
  mainBranch: string;
  worktreeRoot: string;
  defaultAgent: AgentId;
  autoPull: AutoPullConfig;
  ide: IdeKind;
}

export interface PaneTemplate {
  id: string;
  kind: PaneKind;
  split?: PaneSplit;
  sizePct?: number;
  focus?: boolean;
  command?: string;
  cwd?: "worktree" | "repo";
  workingDir?: string;
}

export interface MountSpec {
  hostPath: string;
  guestPath?: string;
  writable?: boolean;
}

export interface ProfileConfig {
  runtime: RuntimeKind;
  systemPrompt?: string;
  envPassthrough: string[];
  yolo?: boolean;
  /** Mode of the worktrees created with this profile when the request names none. */
  defaultAgentMode?: AgentMode;
  panes: PaneTemplate[];
  image?: string;
  mounts?: MountSpec[];
}

export interface LinkedRepoConfig {
  repo: string;
  alias: string;
  dir?: string;
}

export interface GitHubIntegrationConfig {
  linkedRepos: LinkedRepoConfig[];
  autoRemoveOnMerge: boolean;
}

export interface LinearIntegrationConfig {
  enabled: boolean;
  autoCreateWorktrees: boolean;
  /** Restrict the auto-create watcher to issues from these team keys (e.g. ["ENG", "OPS"]).
   *  When unset, all teams the authenticated user is assigned in are watched. */
  watchTeams?: string[];
}

export interface JiraIntegrationConfig {
  enabled: boolean;
  statuses?: string[];
}

export interface IntegrationConfig {
  github: GitHubIntegrationConfig;
  linear: LinearIntegrationConfig;
  jira: JiraIntegrationConfig;
}

export interface LifecycleHooksConfig {
  postCreate?: string;
  preRemove?: string;
}

export interface AutoNameConfig {
  provider: "claude" | "codex";
  model?: string;
  systemPrompt?: string;
}

export interface ProjectConfig {
  name: string;
  workspace: WorkspaceConfig;
  profiles: Record<string, ProfileConfig>;
  startupEnvs: Record<string, string | boolean>;
  integrations: IntegrationConfig;
  lifecycleHooks: LifecycleHooksConfig;
  autoName: AutoNameConfig | null;
}
