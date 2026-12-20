import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_ADAPTERS, AGENT_KINDS } from "../agents";
import type { AgentKind } from "../domain/config";
import { detectProjectName, run, which } from "../lib/shell";

export type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

export interface ProjectConfigContext {
  gitRoot: string;
  projectName: string;
  mainBranch: string;
  defaultAgent: AgentKind;
  packageManager: PackageManager;
}

function detectPackageManager(gitRoot: string): PackageManager {
  if (existsSync(join(gitRoot, "bun.lock")) || existsSync(join(gitRoot, "bun.lockb"))) return "bun";
  if (existsSync(join(gitRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(gitRoot, "yarn.lock"))) return "yarn";
  return "npm";
}

function detectMainBranch(gitRoot: string): string {
  const originHead = run("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: gitRoot });
  if (originHead.success) {
    const branch = originHead.stdout.toString().trim().split("/").pop();
    if (branch) return branch;
  }

  const mainBranch = run("git", ["branch", "--list", "main"], { cwd: gitRoot });
  if (mainBranch.success && mainBranch.stdout.toString().trim()) return "main";

  const masterBranch = run("git", ["branch", "--list", "master"], { cwd: gitRoot });
  if (masterBranch.success && masterBranch.stdout.toString().trim()) return "master";

  const currentBranch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: gitRoot });
  if (currentBranch.success) {
    const branch = currentBranch.stdout.toString().trim();
    if (branch && branch !== "HEAD") return branch;
  }

  return "main";
}

function buildRunScriptCommand(packageManager: PackageManager, scriptName: "dev" | "start"): string {
  if (packageManager === "bun") return `bun run ${scriptName}`;
  if (packageManager === "pnpm") return `pnpm ${scriptName}`;
  if (packageManager === "yarn") return `yarn ${scriptName}`;
  return `npm run ${scriptName}`;
}

/** Agent a new config defaults to: the first installed one in registry order, else Claude. */
export function detectDefaultAgent(isInstalled: (binary: string) => boolean = which): AgentKind {
  return AGENT_KINDS.find((agent) => isInstalled(AGENT_ADAPTERS[agent].binary)) ?? "claude";
}

export interface DefaultProjectConfigResult {
  /** True when this call wrote the file. */
  created: boolean;
  /** The project's config file: the one just written, or the existing one. */
  configPath: string;
}

/** Write the default `.webmux.yaml` into `root` unless the repo already has a
 *  config. Never overwrites: the write is an exclusive create, so if another
 *  writer gets there first its file is kept. */
export function writeDefaultProjectConfig(
  root: string,
  buildContent: () => string = () => buildStarterTemplate(detectProjectConfigContext(root, detectDefaultAgent())),
): DefaultProjectConfigResult {
  const configPath = join(root, ".webmux.yaml");
  const localPath = join(root, ".webmux.local.yaml");
  if (existsSync(configPath)) return { created: false, configPath };
  if (existsSync(localPath)) return { created: false, configPath: localPath };
  try {
    writeFileSync(configPath, buildContent(), { flag: "wx" });
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return { created: false, configPath };
    throw err;
  }
  return { created: true, configPath };
}

export function detectProjectConfigContext(gitRoot: string, defaultAgent: AgentKind): ProjectConfigContext {
  return {
    gitRoot,
    projectName: detectProjectName(gitRoot),
    mainBranch: detectMainBranch(gitRoot),
    defaultAgent,
    packageManager: detectPackageManager(gitRoot),
  };
}

export function buildStarterTemplate(input: {
  projectName: string;
  mainBranch: string;
  defaultAgent?: AgentKind;
  packageManager?: PackageManager;
}): string {
  const defaultAgent = input.defaultAgent ?? "claude";
  const packageManager = input.packageManager ?? "npm";
  const devCommand = buildRunScriptCommand(packageManager, "dev");

  return `# This is webmux's default config. Every option is documented inline:
# the active keys are a minimal working setup and the commented examples show
# the rest. Trim what you don't need, then commit this file.

# Project display name shown in the dashboard and browser title.
name: ${input.projectName}

workspace:
  # Git branch new worktrees start from.
  mainBranch: ${input.mainBranch}
  # Relative or absolute directory where managed worktrees are created.
  worktreeRoot: ../worktrees
  # Agent new worktrees use by default.
  defaultAgent: ${defaultAgent}
  # How Claude, Codex, OpenCode and Pi worktrees start (host runtime) when
  # neither the request nor the profile says: terminal (the agent's TUI in its
  # tmux pane, the default) or chat (driven from the web chat).
  # defaultAgentMode: chat
  # Example background pull settings for keeping the main branch fresh.
  # autoPull:
  #   # Turn automatic pulls on or off.
  #   enabled: false
  #   # Seconds between pull attempts.
  #   intervalSeconds: 300
  # Editor the dashboard opens worktrees in: cursor or vscode.
  # ide: cursor

# Profiles define runtime, permissions, and tmux pane layout.
profiles:
  default:
    # Run panes directly on the host machine.
    runtime: host
    # Forward selected host env vars into the agent process.
    envPassthrough:
      # - ANTHROPIC_API_KEY
      # - OPENAI_API_KEY
    # Extra system instructions for the agent in this profile.
    # systemPrompt: >
    #   You are working in \${WEBMUX_WORKTREE_PATH}
    # Agents in this profile run without permission prompts. Remove this line
    # to get the prompts back.
    yolo: true
    # How this profile's worktrees start, overriding workspace.defaultAgentMode:
    # chat (driven from the web chat) or terminal (the agent's TUI in its tmux
    # pane). Switch one any time with \`webmux mode <worktree>\`.
    # defaultAgentMode: chat
    # Panes define the tmux layout created for each worktree session.
    panes:
      # Main AI coding pane.
      - id: agent
        # Pane type: agent, command, or shell.
        kind: agent
        # Focus this pane when the session opens.
        focus: true
        # Place this pane to the right of the existing layout.
        # split: right
        # Percent of the available space this pane should take.
        # sizePct: 50
        # Start this pane in the repo root or managed worktree.
        # cwd: worktree
      # Example dev server pane.
      # - id: app
      #   # Pane type: agent, command, or shell.
      #   kind: command
      #   # Place this pane to the right of the existing layout.
      #   split: right
      #   # Percent of the available space this pane should take.
      #   sizePct: 50
      #   # Start this pane in the repo root or managed worktree.
      #   cwd: worktree
      #   # Change into a subdirectory before running the command.
      #   workingDir: frontend
      #   # Command run when the pane starts. \`webmux port get <label>\` prints a free
      #   # port for this worktree and shows the server in the dashboard.
      #   command: PORT=$(webmux port get app) ${devCommand}
      # Example shell pane for manual commands.
      # - id: shell
      #   # Pane type: agent, command, or shell.
      #   kind: shell
      #   # Place this pane below the existing layout.
      #   split: bottom
      #   # Percent of the available space this pane should take.
      #   sizePct: 30
      #   # Start this pane in the repo root or managed worktree.
      #   cwd: repo

  # Example sandbox profile that runs panes inside Docker.
  # sandbox:
  #   # Run panes inside a container instead of on the host.
  #   runtime: docker
  #   # Optional Docker image. Omit it to use webmux's default image, built
  #   # locally on first use; agent CLIs are installed automatically either way.
  #   # image: ghcr.io/your-org/your-image:latest
  #   # Forward selected host env vars into the container.
  #   envPassthrough:
  #     - ANTHROPIC_API_KEY
  #     - OPENAI_API_KEY
  #   # Extra system instructions for the agent in this profile.
  #   systemPrompt: >
  #     Extra instructions for the sandbox profile.
  #   # Skip agent permission prompts in this profile.
  #   yolo: true
  #   # Extra host paths to mount into the container.
  #   mounts:
  #     # Host path mounted into the sandbox.
  #     - hostPath: ~/datasets
  #       # Path inside the container.
  #       guestPath: /home/webmux/datasets
  #       # Allow writes through this mount.
  #       writable: true
  #   # Panes define the tmux layout created for sandbox sessions.
  #   panes:
  #     # Main AI coding pane.
  #     - id: agent
  #       # Pane type: agent, command, or shell.
  #       kind: agent
  #       # Focus this pane when the session opens.
  #       focus: true
  #     # Example shell pane for manual commands.
  #     - id: shell
  #       # Pane type: agent, command, or shell.
  #       kind: shell
  #       # Place this pane to the right of the existing layout.
  #       split: right
  #       # Start this pane in the repo root or managed worktree.
  #       cwd: repo

# Integrations connect webmux to external systems.
integrations:
  github:
    # Additional local repos webmux should consider alongside the main repo.
    linkedRepos:
      # GitHub slug for a related repo.
      # - repo: your-org/your-repo
      #   # Short label shown in the UI.
      #   alias: repo
      #   # Relative or absolute path to that local checkout.
      #   dir: ../your-repo
    # Remove managed worktrees automatically when their PR merges.
    # autoRemoveOnMerge: true
  linear:
    # Enable Linear issue lookup and linking in the UI.
    enabled: true
    # Auto-create worktrees for assigned issues labeled "webmux" or "webmux_oneshot".
    # autoCreateWorktrees: true
    # Restrict the auto-create watcher to issues from these teams. Useful when
    # the authenticated Linear user is in multiple teams or when running webmux
    # in several projects on the same machine that share a Linear account.
    # watchTeams: [ENG, OPS]

# startupEnvs become runtime env vars for panes, agents, and hooks.
startupEnvs:
  # Example feature flag available in every worktree session.
  # FEATURE_FLAG: true

# lifecycleHooks run custom shell commands during worktree lifecycle events.
# lifecycleHooks:
#   # Runs after env setup and before panes start.
#   postCreate: bun install
#   # Runs before the worktree directory is removed.
#   preRemove: tmux kill-session -t "$WEBMUX_WORKTREE_ID" || true

# auto_name lets webmux generate a branch name from the prompt when one is not
# provided. If naming fails, the worktree still gets a random branch name.
# Remove this section to always use random names.
auto_name:
  # Provider used for automatic branch naming: claude or codex.
  provider: claude
  # Model used for automatic branch naming.
  # model: claude-haiku-4-5-20251001
  # Prompt that tells the model how to name branches.
  # system_prompt: >
  #   Generate a short kebab-case git branch name.

# oneshot configures worktrees created in oneshot mode, where the agent works
# unattended until it opens a pull request.
# oneshot:
#   # Replaces webmux's built-in oneshot instructions for the agent.
#   systemPrompt: >
#     Finish the task without asking questions, then open a pull request.
`;
}
