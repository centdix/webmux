import type {
  ConfigGroup,
  DocCommand,
  DocFact,
  DocFeature,
  DocsNavItem,
  DocStep,
  DocTool,
  Shortcut,
} from "./types";

export const docsNav: DocsNavItem[] = [
  { id: "overview", label: "Overview" },
  { id: "install", label: "Install" },
  { id: "quickstart", label: "Quick start" },
  { id: "cli", label: "CLI reference" },
  { id: "configuration", label: "Configuration" },
  { id: "schema", label: "Schema reference" },
  { id: "automation", label: "Automation" },
  { id: "shortcuts", label: "Shortcuts" },
];

export const featureHighlights: DocFeature[] = [
  {
    title: "Managed worktree lifecycle",
    description:
      "Create, open, close, and remove worktrees through one dashboard or the CLI while keeping branch metadata and runtime state in sync.",
  },
  {
    title: "Embedded terminals and agent panes",
    description:
      "Each worktree can launch an agent pane plus shell or command panes so the browser mirrors the tmux layout you actually use for development.",
  },
  {
    title: "Mobile-friendly worktree chat",
    description:
      "On mobile, webmux keeps the main dashboard layout and swaps the embedded terminal for a chat view on open Codex and Claude worktrees.",
  },
  {
    title: "PR, CI, and comment visibility",
    description:
      "GitHub PR state, CI checks, and review comments are surfaced alongside each worktree instead of living in a separate tab.",
  },
  {
    title: "Dev server ports",
    description:
      "Dev servers get a port from webmux port get <label> that no other worktree holds, and the dashboard links each one while it listens.",
  },
  {
    title: "Host and docker runtimes",
    description:
      "Profiles can run directly on the host or inside managed Docker containers with mounts, env passthrough, and per-profile prompts.",
  },
  {
    title: "Linear and linked repository context",
    description:
      "Linear issues and linked repos can be attached to worktrees so branch context, PRs, and external repo status stay visible together.",
  },
];

export const installCommand = "bun install -g webmux";

export const addProjectCommand = "webmux project add /path/to/your/project";

// Copied verbatim from AGENT_SETUP_"Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve` (or `webmux service install`). Run `webmux project add .` — it writes a default `.webmux.yaml` whose comments document every option. Then tailor that file to this repo: add command panes for the dev servers (use `PORT=$(webmux port get <label>)` for anything that listens on a port), set `lifecycleHooks.postCreate` to install dependencies, and remove sections that don't apply. Run `webmux help --json` if you need the CLI reference. Summarize what you configured." in packages/api-contract/src/onboarding.ts:
// the site is a separate npm package outside the Bun workspace, so it can't import it.
export const agentSetupPrompt =
  "Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve` (or `webmux service install`). Run `webmux project add .` — it writes a default `.webmux.yaml` whose comments document every option. Then tailor that file to this repo: add command panes for the dev servers (use `PORT=$(webmux port get <label>)` for anything that listens on a port), set `lifecycleHooks.postCreate` to install dependencies, and remove sections that don't apply. Run `webmux help --json` if you need the CLI reference. Summarize what you configured.";

export const defaultsAtAGlance: DocFact[] = [
  { label: "Dashboard command", value: "webmux serve" },
  { label: "Default port", value: "5111 via --server or WEBMUX_PORT" },
  { label: "Main branch default", value: "main" },
  { label: "Worktree root default", value: "../worktrees" },
  { label: "Default agent", value: "claude" },
  { label: "Auto-pull default", value: "disabled" },
  { label: "Linear integration default", value: "enabled: true" },
];

export const landingQuickStartSteps: DocStep[] = [
  {
    title: "Install prerequisites",
    description: "Install Bun and the required local tools webmux checks during setup.",
    command: "sudo apt install tmux python3\ncurl -fsSL https://bun.sh/install | bash",
    outcome: "On macOS, install tmux and python3 with Homebrew instead.",
  },
  {
    title: "Install the CLI",
    description: "Install the global webmux binary with Bun.",
    command: installCommand,
    outcome: "This places the webmux CLI in your global Bun bin directory.",
  },
  {
    title: "Start the dashboard",
    description: "Launch the dashboard server that serves all your projects.",
    command: "webmux serve",
    outcome:
      "The dashboard runs on http://localhost:5111 by default. serve checks git, bun, python3, and tmux first. On mobile, open Codex and Claude worktrees automatically use the built-in chat surface instead of the embedded terminal. Add --app for Chromium app mode or use --server to override the port.",
  },
  {
    title: "Add your project",
    description: "Register a git repository with the dashboard, or click \"Add project\" in it.",
    command: addProjectCommand,
    outcome:
      "If the repo has no .webmux.yaml, webmux writes its default config, with every option documented inline and yolo: true in the default profile. Review it and commit it.",
  },
];

export const quickStartSteps: DocStep[] = [
  {
    title: "Install the CLI",
    description: "webmux runs on Bun and launches your dashboard locally.",
    command: installCommand,
    outcome: "Installs the webmux binary into your global Bun bin directory.",
  },
  {
    title: "Start the dashboard",
    description: "Launch the local app and open the UI in your browser.",
    command: "webmux serve",
    outcome:
      "Checks git, bun, python3, and tmux, enforces Bun >= 1.3.5, and warns when gh is missing or not logged in or no agent CLI is installed. Then starts the dashboard on http://localhost:5111 unless you override it with --server or WEBMUX_PORT. With no projects yet, it prints how to add one. Run webmux service install instead to keep it running in the background.",
  },
  {
    title: "Add your project",
    description: "Register the repository you want to manage, from the CLI or with \"Add project\" in the dashboard.",
    command: addProjectCommand,
    outcome:
      "If the repo has no .webmux.yaml, webmux writes its default config at the git root and serves the project. Every option is documented inline and the default profile has yolo: true, so agents run without permission prompts. An existing config is never overwritten.",
  },
  {
    title: "Create your first worktree",
    description: "Create a managed worktree from the CLI or from the dashboard UI.",
    command: "webmux add my-change --prompt \"ship the change\"",
    outcome:
      "webmux creates the worktree, allocates ports, runs lifecycle hooks, and starts the tmux session but stays in your current window; pass --focus to switch to it.",
  },
];

export const prerequisites: DocTool[] = [
  {
    name: "bun",
    purpose: "CLI runtime, package manager, and backend runtime.",
    installHint: "webmux serve and webmux service install enforce Bun >= 1.3.5.",
  },
  {
    name: "git",
    purpose: "Worktree creation, branch management, and repository root discovery.",
  },
  {
    name: "tmux",
    purpose: "Session and pane orchestration behind the dashboard and CLI open/add flows.",
  },
  {
    name: "python3",
    purpose: "Helper runtime used by the event bridge for managed agent hooks.",
  },
  {
    name: "gh",
    purpose: "Optional, but enables GitHub PR, CI, and review-comment context in the UI.",
    optional: true,
    installHint: "webmux serve and webmux service install warn when gh is missing or not logged in.",
  },
  {
    name: "docker",
    purpose: "Optional, but required for docker runtime profiles and sandbox mounts.",
    optional: true,
  },
];

export const rootCommands: DocCommand[] = [
  {
    title: "serve",
    usage: "webmux serve [--server <number>] [--app] [--debug]",
    description: "Start the dashboard server for every project you've added.",
    details: [
      "Checks git, bun, python3, and tmux and enforces Bun >= 1.3.5 before starting; warns when gh is missing or not logged in, or no agent CLI is installed.",
      "Also serves the repo it is launched in when that repo has a .webmux.yaml (for that session only).",
      "With no projects, prints how to add one, including a prompt to paste into your coding agent.",
      "Reads .env.local first, then .env, before launching.",
      "Starts the dashboard on --server (default: $WEBMUX_PORT, else 5111).",
      "On mobile, open Codex and Claude worktrees use the built-in chat view instead of the embedded terminal.",
      "Restores saved sessions in the background when the server starts, so there is no separate restore command.",
      "Use --app to open a Chromium-based app window after the backend starts.",
    ],
  },
  {
    title: "service",
    usage:
      "webmux service install [--server <number>] [--env KEY=VALUE]... [--no-auto-env] [--yes]\nwebmux service uninstall [--yes]\nwebmux service restart\nwebmux service status\nwebmux service logs",
    description: "Manage webmux as a user-level service on Linux or macOS.",
    details: [
      "Uses systemctl --user on Linux and launchctl on macOS.",
      "install runs the same dependency checks as serve and stops on a missing required tool.",
      "install writes a service file that runs webmux serve --server ... from the git root.",
      "--env KEY=VALUE bakes an env var into the unit (repeatable). Reserved keys PORT, WEBMUX_PROJECT_DIR, PATH are rejected.",
      "By default, install auto-picks LINEAR_API_KEY from the installing shell's environment. Pass --no-auto-env to disable.",
      "Reinstall preserves env vars already in the existing unit file unless overridden by --env or auto-pickup.",
      "The unit file is chmod'd to 0600 whenever any env var is set.",
      "install and uninstall ask for confirmation; without a TTY they stop unless you pass --yes.",
      "Not supported on other platforms.",
    ],
  },
  {
    title: "update",
    usage: "webmux update",
    description: "Upgrade the globally installed CLI with Bun.",
    details: ["Runs bun install --global webmux@latest under the hood."],
  },
  {
    title: "help",
    usage: "webmux help [<command>] [--json]",
    description: "Show help for webmux or one command; with --json, describe every command for scripts and agents.",
    details: [
      "<worktree> arguments take a branch name or a worktree id. Free-text options such as --prompt, --text, and --title take - to read stdin.",
      "Target another server with --server <port> or WEBMUX_PORT (default 5111).",
      "Add --json to any command to print one JSON object on stdout; errors are {\"error\":{\"code\",\"message\"}}.",
      "Exit codes: 0 success, 1 failed, 2 usage, 3 not found, 4 conflict, 5 server unreachable, 10-12 oneshot outcomes, 130 interrupted.",
    ],
  },
  {
    title: "completion",
    usage: "webmux completion <bash|zsh>",
    description: "Emit shell completion setup for bash or zsh.",
    details: [
      "Completions include worktree branch names for open, close, remove, send, show, label, and the other commands that take a worktree.",
      "Add the output to your shell config with eval \"$(webmux completion zsh)\" or the bash equivalent.",
    ],
  },
];

export const worktreeCommands: DocCommand[] = [
  {
    title: "add",
    usage:
      "webmux add [<branch>] [--existing] [--base <branch>] [--profile <name>] [--agent <id>] [--prompt <text|->] [--env KEY=VALUE] [--from-linear <issue-id>] [--focus | --no-focus]",
    description: "Create a managed worktree through the same lifecycle the dashboard uses.",
    details: [
      "Branch is optional. When omitted, webmux uses auto_name if configured, otherwise it generates a change-<id> branch name.",
      "Use --base to override workspace.mainBranch for a new worktree.",
      "Repeat --env KEY=VALUE to override runtime env values for that worktree.",
      "Pass --existing to use an existing local or remote branch. --agent and --env are repeatable. --from-linear <issue-id> loads a Linear issue (and the branch of any linked PR) as context.",
      "add starts the tmux session but stays in the current window by default; --focus switches to it.",
    ],
  },
  {
    title: "oneshot",
    usage:
      "webmux oneshot [<worktree>] --prompt <text|-> [--agent <id>] [--base <branch>] [--profile <name>] [--env KEY=VALUE]... [--keep-open]",
    description: "Run a worktree start to finish, streaming the agent conversation to stdout.",
    details: [
      "If <worktree> exists it is resumed and the prompt is sent to its agent; otherwise it is created.",
      "Exit codes: 0 the agent opened a PR, 10 it finished without one, 11 the user took over from the browser, 12 the session closed early.",
      "With --json, stdout is NDJSON, one event per line, and the last line is always the outcome.",
    ],
  },
  {
    title: "list",
    usage: "webmux list [--search <text>] [--all-projects]",
    description: "List worktrees (archived ones included) with status, open or closed state, and saved profile / agent metadata.",
  },
  {
    title: "show",
    usage: "webmux show <worktree>",
    description: "Print one worktree with its PRs, ports, and artifacts.",
  },
  {
    title: "open",
    usage: "webmux open <worktree> [--focus | --no-focus]",
    description: "Open an existing worktree session and rebuild its tmux layout.",
    details: ["tmux switches to the worktree window by default. Pass --no-focus to stay in the current window."],
  },
  {
    title: "close",
    usage: "webmux close <worktree>",
    description: "Close the tmux session for a worktree without deleting the worktree directory.",
  },
  {
    title: "label",
    usage: "webmux label <worktree> --text <text|->\nwebmux label <worktree> --clear",
    description: "Set or clear a worktree's workspace label.",
  },
  {
    title: "remove",
    usage: "webmux remove <worktree> [--force] [--keep-branch]",
    description: "Delete a managed worktree and run preRemove if configured.",
    details: [
      "Refuses a worktree with uncommitted changes or unpushed commits unless you pass --force (exit code 4).",
      "The branch is deleted too unless you pass --keep-branch.",
    ],
  },
  {
    title: "send",
    usage: "webmux send <worktree> --prompt <text|-> [--preamble <text|->]",
    description: "Send a prompt to a running worktree agent through the local webmux server.",
    details: [
      "Use --preamble to prepend extra context before the prompt body.",
      "Pass - to read the prompt or preamble from stdin.",
      "This command posts to the webmux server, so webmux serve must be running.",
    ],
  },
  {
    title: "port",
    usage:
      "webmux port get <label> [--port <n>] [--keep] [-w <worktree>]\nwebmux port ls [-w <worktree>]\nwebmux port rm <label> [-w <worktree>]",
    description: "Get a dev server port for a worktree and show it in the dashboard.",
    details: [
      "get prints the lowest free port in 4100-4999 that no other worktree holds. The same label returns the same port, so use it inline: PORT=$(webmux port get web) bun run dev.",
      "--port <n> registers a port the tool picked itself.",
      "A port nothing has listened on for 5 minutes is released. --keep exempts it, for ports that must stay stable such as ones written to .env or used in OAuth callbacks.",
      "ls lists the worktree's ports and which are kept; rm releases one. Removing the worktree releases all of them.",
      "Docker sandboxes use host networking and mount the CLI, so it works the same inside them. On macOS that needs Docker Desktop 4.34+ with Settings > Resources > Network > Enable host networking turned on, or OrbStack.",
    ],
  },
  {
    title: "artifact",
    usage:
      "webmux artifact add <path> [--title <text|->] [-w <worktree>]\nwebmux artifact ls [-w <worktree>]\nwebmux artifact rm <id|path> [-w <worktree>]",
    description: "Register a file (plan, report, document) to show it in the dashboard's artifacts menu.",
    details: [
      "add prints the artifact id. Registering the same path again updates the artifact.",
      "rm unregisters an artifact and never deletes the file.",
    ],
  },
  {
    title: "prune",
    usage: "webmux prune [--dry-run] [--yes]",
    description: "Remove every closed worktree in the current project.",
    details: [
      "Worktrees with uncommitted changes or unpushed commits are skipped.",
      "Prompts before deleting anything unless you pass --yes; --dry-run only lists what would be removed.",
    ],
  },
  {
    title: "project",
    usage: "webmux project ls\nwebmux project add [<path>]\nwebmux project rm <prefix>",
    description: "List, add, or remove the projects the dashboard serves.",
    details: [
      "add persists the project so it is reloaded on the next start.",
      "On a repo without .webmux.yaml, add first writes webmux's default config (every option documented inline, yolo: true in the default profile). It never overwrites an existing config.",
      "With --json, add prints the project plus createdConfig and configPath.",
    ],
  },
];

export const landingConfigPreview = `name: My Project

workspace:
  mainBranch: main
  worktreeRoot: ../worktrees
  defaultAgent: claude
  autoPull:
    enabled: true
    intervalSeconds: 300

profiles:
  default:
    runtime: host
    panes:
      - id: agent
        kind: agent
        focus: true
      - id: web
        kind: command
        split: right
        cwd: repo
        workingDir: frontend
        command: PORT=$(webmux port get web) bun run dev

  sandbox:
    runtime: docker
    image: ghcr.io/your-org/your-image:latest
    yolo: true`;

export const keyboardShortcuts: Shortcut[] = [
  { keys: "Cmd+Up / Cmd+Down", action: "Move between worktrees" },
  { keys: "Cmd+K", action: "Create a new worktree" },
  { keys: "Cmd+D", action: "Remove the selected worktree" },
];

export const configExample = `name: My Project

workspace:
  mainBranch: main
  worktreeRoot: ../worktrees
  defaultAgent: claude
  autoPull:
    enabled: true
    intervalSeconds: 300

profiles:
  default:
    runtime: host
    systemPrompt: >
      You are working in \${WEBMUX_WORKTREE_PATH}
    envPassthrough:
      - GITHUB_TOKEN
    panes:
      - id: agent
        kind: agent
        focus: true
      - id: shell
        kind: shell
        split: right
        sizePct: 25
      - id: frontend
        kind: command
        split: bottom
        cwd: repo
        workingDir: frontend
        command: PORT=$(webmux port get web) bun run dev

  sandbox:
    runtime: docker
    image: webmux-sandbox
    yolo: true
    envPassthrough:
      - AWS_ACCESS_KEY_ID
      - AWS_SECRET_ACCESS_KEY
    mounts:
      - hostPath: ~/.codex
        guestPath: /root/.codex
        writable: true
      - hostPath: ~/.local/share/opencode
        guestPath: /root/.local/share/opencode
        writable: true
      - hostPath: ~/.pi
        guestPath: /root/.pi
        writable: true
    panes:
      - id: agent
        kind: agent
        focus: true

startupEnvs:
  NODE_ENV: development
  FEATURE_FLAG: true

integrations:
  github:
    autoRemoveOnMerge: true
    linkedRepos:
      - repo: myorg/related-service
        alias: related
        dir: ../related-service
  linear:
    enabled: true
    autoCreateWorktrees: true

lifecycleHooks:
  postCreate: scripts/post-create.sh
  preRemove: scripts/pre-remove.sh

auto_name:
  provider: claude
  model: claude-3-5-haiku-latest
  system_prompt: >
    Generate a concise git branch name from the task description.
    Return only the branch name.`;

export const configGroups: ConfigGroup[] = [
  {
    title: "Project and workspace",
    description:
      "Top-level project identity and default workspace behavior. These values are loaded from the git root containing .webmux.yaml.",
    fields: [
      {
        key: "name",
        type: "string",
        required: "no",
        defaultValue: "Webmux",
        description: "Project name shown in the sidebar and browser title.",
      },
      {
        key: "workspace.mainBranch",
        type: "string",
        required: "no",
        defaultValue: "main",
        description: "Base branch used for new worktrees.",
      },
      {
        key: "workspace.worktreeRoot",
        type: "string",
        required: "no",
        defaultValue: "../worktrees",
        description: "Relative or absolute directory where managed worktrees are created.",
      },
      {
        key: "workspace.defaultAgent",
        type: "claude | codex | opencode | pi",
        required: "no",
        defaultValue: "claude",
        description: "Default agent kind used when a worktree does not specify one explicitly.",
      },
      {
        key: "workspace.ide",
        type: "cursor | vscode",
        required: "no",
        defaultValue: "cursor",
        description: "Editor linked by the \"Open in...\" button in the UI.",
      },
      {
        key: "workspace.autoPull.enabled",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "Periodically fetches and fast-forwards workspace.mainBranch when enabled.",
      },
      {
        key: "workspace.autoPull.intervalSeconds",
        type: "number",
        required: "no",
        defaultValue: "300 (minimum 30)",
        description: "Seconds between auto-pull attempts when autoPull is enabled.",
      },
    ],
  },
  {
    title: "Profiles",
    description:
      "Profiles describe how a worktree runs: runtime, env passthrough, pane layout, prompts, and optional docker settings.",
    fields: [
      {
        key: "profiles.<name>.runtime",
        type: "host | docker",
        required: "no",
        defaultValue: "host (or docker for a sandbox profile)",
        description: "Execution runtime for the profile.",
      },
      {
        key: "profiles.<name>.envPassthrough",
        type: "string[]",
        required: "no",
        defaultValue: "[]",
        description: "Host env vars forwarded into the agent or container runtime.",
      },
      {
        key: "profiles.<name>.systemPrompt",
        type: "string",
        required: "no",
        description: "Prompt template applied to the agent for that profile. webmux appends its own instructions, such as how to get server ports from webmux port get; custom agents receive the combined prompt through ${SYSTEM_PROMPT} in their start command.",
      },
      {
        key: "profiles.<name>.yolo",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "Enables permissive execution flags for compatible agent CLIs.",
      },
      {
        key: "profiles.<name>.image",
        type: "string",
        required: "conditional",
        description: "Docker image name. Required when runtime is docker.",
      },
      {
        key: "profiles.<name>.mounts[]",
        type: "MountSpec[]",
        required: "no",
        description: "Host/container mounts for docker profiles.",
      },
      {
        key: "profiles.<name>.panes[]",
        type: "PaneTemplate[]",
        required: "no",
        defaultValue: "[agent, shell]",
        description: "Ordered tmux pane layout for the worktree session.",
      },
    ],
  },
  {
    title: "Pane templates and mounts",
    description:
      "Pane entries control what opens in tmux, while mount specs shape docker filesystem access.",
    fields: [
      {
        key: "panes[].id",
        type: "string",
        required: "no",
        defaultValue: "pane-N",
        description: "Stable pane identifier used by the session layout.",
      },
      {
        key: "panes[].kind",
        type: "agent | shell | command",
        required: "yes",
        description: "Pane behavior. command requires a startup command string.",
      },
      {
        key: "panes[].split",
        type: "right | bottom",
        required: "no",
        defaultValue: "right (after the first pane)",
        description: "Split direction relative to the previously created pane.",
      },
      {
        key: "panes[].sizePct",
        type: "number",
        required: "no",
        description: "Optional pane size percentage for the split.",
      },
      {
        key: "panes[].focus",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "Marks the pane that should receive initial focus.",
      },
      {
        key: "panes[].command",
        type: "string",
        required: "conditional",
        description: "Startup command for command panes.",
      },
      {
        key: "panes[].workingDir",
        type: "string",
        required: "no",
        description: "Directory to cd into before running a command pane startup command.",
      },
      {
        key: "panes[].cwd",
        type: "repo | worktree",
        required: "no",
        defaultValue: "worktree",
        description: "Whether the pane starts in the repository root or the worktree root.",
      },
      {
        key: "mounts[].hostPath",
        type: "string",
        required: "yes",
        description: "Host path to mount into docker.",
      },
      {
        key: "mounts[].guestPath",
        type: "string",
        required: "no",
        defaultValue: "hostPath",
        description: "Container mount path. When omitted, the host path is reused.",
      },
      {
        key: "mounts[].writable",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "When true, the mount is read-write instead of read-only.",
      },
    ],
  },
  {
    title: "Startup envs and integrations",
    description:
      "These sections enrich the runtime environment and hook webmux into related tools and repositories.",
    fields: [
      {
        key: "startupEnvs.<KEY>",
        type: "string | boolean",
        required: "no",
        defaultValue: "{}",
        description: "Additional env vars materialized into the managed worktree runtime.",
      },
      {
        key: "integrations.github.linkedRepos[].repo",
        type: "string",
        required: "yes",
        description: "GitHub repo slug used for linked PR and CI context.",
      },
      {
        key: "integrations.github.linkedRepos[].alias",
        type: "string",
        required: "no",
        description: "Short label shown in the UI. Defaults to the repo basename.",
      },
      {
        key: "integrations.github.linkedRepos[].dir",
        type: "string",
        required: "no",
        description: "Optional repo path used for editor or deep-link integrations.",
      },
      {
        key: "integrations.github.autoRemoveOnMerge",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "Automatically removes managed worktrees when their PRs merge.",
      },
      {
        key: "integrations.linear.enabled",
        type: "boolean",
        required: "no",
        defaultValue: "true",
        description: "Turns Linear issue fetching on or off globally.",
      },
      {
        key: "integrations.linear.autoCreateWorktrees",
        type: "boolean",
        required: "no",
        defaultValue: "false",
        description: "Automatically creates worktrees for eligible assigned Linear issues.",
      },
    ],
  },
  {
    title: "Lifecycle hooks and auto naming",
    description:
      "Automation sections that run scripts or generate branch names for new worktrees.",
    fields: [
      {
        key: "lifecycleHooks.postCreate",
        type: "string",
        required: "no",
        description: "Shell command run after a managed worktree is created but before panes start.",
      },
      {
        key: "lifecycleHooks.preRemove",
        type: "string",
        required: "no",
        description: "Shell command run before a managed worktree is removed.",
      },
      {
        key: "auto_name.provider",
        type: "claude | codex",
        required: "yes (if auto_name is set)",
        description: "CLI backend used for branch-name generation.",
      },
      {
        key: "auto_name.model",
        type: "string",
        required: "no",
        description: "Optional model name passed through to the selected CLI.",
      },
      {
        key: "auto_name.system_prompt",
        type: "string",
        required: "no",
        description: "Overrides the built-in branch naming prompt.",
      },
    ],
  },
];

export const runtimeEnvGroups: ConfigGroup[] = [
  {
    title: "Managed runtime variables",
    description:
      "webmux writes runtime env files for managed worktrees and injects these variables into panes and lifecycle hooks, alongside startupEnvs and worktree-local .env.local values. Dev server ports come from webmux port get instead.",
    fields: [
      {
        key: "WEBMUX_WORKTREE_ID",
        type: "string",
        required: "set by webmux",
        description: "Stable worktree identifier used by the control plane and runtime metadata.",
      },
      {
        key: "WEBMUX_BRANCH",
        type: "string",
        required: "set by webmux",
        description: "Resolved branch or worktree name for the managed worktree.",
      },
      {
        key: "WEBMUX_PROFILE",
        type: "string",
        required: "set by webmux",
        description: "Selected profile name for that worktree.",
      },
      {
        key: "WEBMUX_AGENT",
        type: "string",
        required: "set by webmux",
        description: "Resolved agent kind, such as claude, codex, opencode, or pi.",
      },
      {
        key: "WEBMUX_RUNTIME",
        type: "string",
        required: "set by webmux",
        description: "Resolved runtime kind, such as host or docker.",
      },
      {
        key: "WEBMUX_WORKTREE_PATH",
        type: "string",
        required: "set by webmux",
        description: "Absolute filesystem path to the managed worktree.",
      },
      {
        key: "WEBMUX_CONTROL_URL",
        type: "string",
        required: "managed panes",
        description: "Internal control endpoint used by the agent runtime event bridge.",
      },
      {
        key: "WEBMUX_CONTROL_TOKEN",
        type: "string",
        required: "managed panes",
        description: "Bearer token for authenticated control-plane event posts.",
      },
    ],
  },
];
