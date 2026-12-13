import type { AgentKind } from "../domain/config";

export interface AgentCapabilities {
  terminal: true;
  inAppChat: boolean;
  conversationHistory: boolean;
  interrupt: boolean;
  resume: boolean;
}

export type AgentLaunchMode = "fresh" | "resume" | "fork";

export interface BuiltInLaunchInput {
  yolo?: boolean;
  /** File holding the system prompt, read by the launch command rather than inlined in it. */
  systemPromptPath?: string;
  prompt?: string;
  worktreePath: string;
  runtimeEnvPath: string;
  launchMode?: AgentLaunchMode;
  resumeConversationId?: string;
  /** Session to fork from (launchMode "fork"): claude `--fork-session`, codex `fork`, opencode `--fork`, pi `--fork`. */
  forkFromSessionId?: string;
  /** Claude/pi: pin the forked child to a session id we generated, so we know it without disk discovery. */
  pinSessionId?: string;
}

export interface RuntimeArtifactsContext {
  /** The shared `webmux-agentctl` script every agent's lifecycle bridge shells out to. */
  agentCtlPath: string;
  worktreePath: string;
  /** Storage dir holding `webmux-agentctl` and the other per-worktree webmux files. */
  webmuxDir: string;
}

/** How a docker sandbox provides the agent: installed on demand into the shared
 *  tools volume, with its host config and auth forwarded. */
export interface AgentSandboxSpec {
  /** Shell run in the container when `binary` is not on the PATH. Env provided:
   *  NPM_CONFIG_PREFIX=/opt/webmux/tools, BUN_INSTALL=/opt/webmux/tools/bun. */
  install: string;
  /** Paths relative to $HOME, mounted rw from the host to /home/webmux/<path> when they exist. */
  homeMounts: readonly string[];
  /** Host env vars forwarded when set (agent auth). */
  authEnv: readonly string[];
}

/** How a chat session runs over ACP : the pinned adapter package, launched
 *  from node_modules and pointed at the agent CLI on the PATH, so chat and TUI share one binary. */
export interface AgentAcpSpec {
  /** npm package of the adapter, a pinned backend dependency. */
  adapterPackage: string;
  /** The package's bin entry, relative to the package root. */
  adapterEntry: string;
  /** Env var the adapter reads the agent CLI path from. */
  cliPathEnv: string;
  /** Lowest CLI version the adapter accepts, or null when it has no floor. */
  minCliVersion: string | null;
  /** The advertised `mode` value a yolo profile starts in. */
  yoloMode: string;
  /** Adapter env defaults; the server's and the worktree's env override them. */
  env: Readonly<Record<string, string>>;
}

/** Everything that differs between built-in agents lives behind this interface, one
 *  implementation per file in this directory. Register a new one in `./index.ts`. */
export interface AgentAdapter {
  id: AgentKind;
  label: string;
  /** Executable name, used to detect whether the agent is installed. */
  binary: string;
  sandbox: AgentSandboxSpec;
  capabilities: AgentCapabilities;
  /** Conversation backend the dashboard chat runs on, or null when the agent has none. */
  chatProvider: "claude" | "codex" | null;
  /** Chat over ACP, or null when the agent has no ACP adapter. */
  acp: AgentAcpSpec | null;
  /** Whether a forked child can be launched with a session id we generate (see `pinSessionId`). */
  supportsPinnedSessionId: boolean;
  /** Shell command that launches the agent (without the runtime bootstrap). */
  buildCommand(input: BuiltInLaunchInput): string;
  /** Agent-runtime files written into the worktree; excluded locally so they never show up
   *  as untracked changes in the branch the agent is working on. */
  generatedArtifactExcludes: readonly string[];
  /** Writes the agent's lifecycle bridge (hooks/plugin/extension) that reports to `agentCtlPath`. */
  writeRuntimeArtifacts(ctx: RuntimeArtifactsContext): Promise<void>;
  /** Session ids for `cwd`, newest first. */
  listSessionIds(cwd: string): Promise<string[]>;
}
