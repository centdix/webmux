# Configuration

webmux uses a project config file in the project root, plus an optional local overlay:

- **`.webmux.yaml`** — Worktree root, pane layout, profiles, linked repos, and Docker sandbox settings. `webmux project add` writes the default one, with every option documented inline and `yolo: true` in the `default` profile.
- **`.webmux.local.yaml`** — Optional local-only overlay for additional `profiles` and `lifecycleHooks`, and the recommended place to override per-developer settings like `workspace.ide`. Profiles are additive, conflicting profile names are replaced by the local definition, and local lifecycle hook commands run after the project-level command for the same hook.

The dashboard's project settings and `webmux project default-agent <prefix> <agent>` write `workspace.defaultAgent` to `.webmux.local.yaml` for that checkout. Use **Reset to project default** or `webmux project default-agent <prefix> --reset` to remove the override. The effective default applies to both the dashboard and CLI; it does not change the agent on existing managed worktrees.

## Example

```yaml
name: My Project

workspace:
  mainBranch: main
  worktreeRoot: __worktrees
  defaultAgent: claude
  autoPull:
    enabled: true
    intervalSeconds: 300

profiles:
  default:
    runtime: host
    yolo: false
    envPassthrough: []
    panes:
      - id: agent
        kind: agent
        focus: true
      - id: frontend
        kind: command
        split: right
        workingDir: frontend
        command: PORT=$(webmux port get web) npm run dev

  sandbox:
    runtime: docker
    yolo: true
    # image: my-sandbox   # optional
    envPassthrough:
      - AWS_ACCESS_KEY_ID
      - AWS_SECRET_ACCESS_KEY
    mounts:
      - hostPath: ~/datasets
        guestPath: /home/webmux/datasets
    systemPrompt: >
      You are running inside a sandboxed container.

integrations:
  github:
    autoRemoveOnMerge: true
    linkedRepos:
      - repo: myorg/related-service
        alias: svc

startupEnvs:
  NODE_ENV: development

auto_name:
  provider: claude
  model: claude-haiku-4-5-20251001
  system_prompt: >
    Generate a concise git branch name from the task description.
    Return only the branch name in lowercase kebab-case.

lifecycleHooks:
  postCreate: scripts/post-create.sh
  preRemove: scripts/pre-remove.sh
```

Sandbox agents don't need to be in the image: webmux installs them into the shared tools volume on first launch. An agent already on the image's `PATH` is used as-is.

## Full schema

| Parameter                                 | Type              | Required            | Description                                                                                                                                                       |
| ----------------------------------------- | ----------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                    | string            | no                  | Project name shown in sidebar and browser tab                                                                                                                     |
| `workspace.mainBranch`                    | string            | no                  | Base branch used for new worktrees                                                                                                                                |
| `workspace.worktreeRoot`                  | string            | no                  | Relative or absolute directory for managed worktrees                                                                                                              |
| `workspace.defaultAgent`                  | string            | no                  | Default agent for new worktrees and first open of unmanaged worktrees; accepts built-in or registered custom agent IDs                                            |
| `workspace.ide`                           | string            | no                  | Editor used by the "Open in..." button: `cursor` or `vscode` (default: `cursor`)                                                                                  |
| `workspace.autoPull.enabled`              | boolean           | no                  | Periodically fetch and fast-forward merge the main branch (default: `false`)                                                                                      |
| `workspace.autoPull.intervalSeconds`      | number            | no                  | Seconds between auto-pull attempts (default: `300`, minimum: `30`)                                                                                                |
| `profiles.<name>.runtime`                 | string            | yes                 | `host` or `docker`                                                                                                                                                |
| `profiles.<name>.yolo`                    | boolean           | no                  | Enables `--dangerously-skip-permissions` for Claude, `--yolo` for Codex, `--auto` for opencode (pi has no permission prompts, so it ignores it)                   |
| `profiles.<name>.defaultAgentMode`        | string            | no                  | `chat` or `terminal`: how new Claude, Codex, OpenCode and Pi worktrees of a host profile start (default: the dashboard setting, `terminal` without an agent pane) |
| `profiles.<name>.panes[]`                 | array             | no                  | Pane layout for that profile (default: the agent pane only)                                                                                                       |
| `profiles.<name>.panes[].kind`            | string            | yes                 | `agent`, `shell`, or `command`                                                                                                                                    |
| `profiles.<name>.panes[].command`         | string            | yes (for `command`) | Startup command run inside the pane                                                                                                                               |
| `profiles.<name>.panes[].workingDir`      | string            | no                  | Directory to `cd` into before running a command pane startup command                                                                                              |
| `profiles.default.systemPrompt`           | string            | no                  | Agent system prompt; `${VAR}` placeholders expanded at runtime                                                                                                    |
| `profiles.default.envPassthrough`         | string[]          | no                  | Env vars passed to the agent process                                                                                                                              |
| `profiles.sandbox.image`                  | string            | no                  | Docker image for containers (default: webmux's image, built locally)                                                                                              |
| `profiles.sandbox.systemPrompt`           | string            | no                  | Agent system prompt for sandbox                                                                                                                                   |
| `profiles.sandbox.envPassthrough`         | string[]          | no                  | Host env vars forwarded into the container                                                                                                                        |
| `profiles.sandbox.mounts[].hostPath`      | string            | yes                 | Host path to mount (`~` expands to `$HOME`)                                                                                                                       |
| `profiles.sandbox.mounts[].guestPath`     | string            | no                  | Container mount path (defaults to `hostPath`)                                                                                                                     |
| `profiles.sandbox.mounts[].writable`      | boolean           | no                  | `true` for read-write; omit or `false` for read-only                                                                                                              |
| `integrations.github.autoRemoveOnMerge`   | boolean           | no                  | Automatically remove worktrees when their PR is merged (default: `false`)                                                                                         |
| `integrations.github.linkedRepos[].repo`  | string            | yes                 | GitHub repo slug (e.g. `org/repo`)                                                                                                                                |
| `integrations.github.linkedRepos[].alias` | string            | no                  | Short label for the UI                                                                                                                                            |
| `integrations.jira.enabled`               | boolean           | no                  | Show your Jira Cloud tickets and create worktrees from them; needs `acli` (default: `false`)                                                                      |
| `integrations.jira.statuses`              | list of strings   | no                  | Jira status names to show in the picker; omit or use `[]` for all non-Done assignments                                                                            |
| `startupEnvs.<KEY>`                       | string or boolean | no                  | Extra env vars materialized into worktree runtime env                                                                                                             |
| `auto_name.provider`                      | string            | yes                 | CLI used to name branches when the branch field is left empty: `claude` or `codex`. Without it, auto-naming is off                                                |
| `auto_name.model`                         | string            | no                  | Model passed to the provider CLI (default: `claude-haiku-4-5-20251001` for `claude`, the CLI's default for `codex`)                                               |
| `auto_name.system_prompt`                 | string            | no                  | System prompt sent to the auto-name model                                                                                                                         |
| `lifecycleHooks.postCreate`               | string            | no                  | Shell command run after a managed worktree is created and its runtime env is materialized, but before the tmux session/panes are started                          |
| `lifecycleHooks.preRemove`                | string            | no                  | Shell command run before a managed worktree is removed                                                                                                            |

## Profiles

Switch a worktree's profile from its menu in the dashboard: the session restarts with the new pane layout and commands, and resumes the agent conversation.

## Agent system prompt

For fresh agents using a host profile, webmux automatically includes capture commands for configured command and shell panes in the agent system prompt. Every agent launch — fresh, resumed on reopen, or forked into a tab; host or Docker; plus chat-mode Claude in the dashboard — is also told to get server ports from `webmux port get <label>` and to register documents it writes with `webmux artifact add <path>`, linking them in its reply. Claude agents are also told to use this instead of publishing to claude.ai, unless the user asks for that. Custom agents receive this combined system prompt through `${SYSTEM_PROMPT}` in their start command, so reference that placeholder to pass it on. Profile `systemPrompt` values only need to contain project-specific guidance.

## Lifecycle hooks

Lifecycle hooks run with the worktree as `cwd` and receive the same computed runtime env that the managed panes will use, including `startupEnvs` and `WEBMUX_*` metadata.

## Automatic branch names

When `auto_name` is enabled, `webmux` runs the provider's CLI (`claude -p` or `codex exec`) with the task prompt, so it uses that CLI's own login. The default `.webmux.yaml` enables it with `claude`. If the CLI is missing, fails, returns an invalid name, or takes longer than 15 seconds, the worktree is still created with a random branch name like `change-1a2b3c4d`.
