# webmux

A web dashboard for managing parallel AI coding agents. webmux owns git worktree lifecycle, tmux layout, agent runtime events, dev server ports, and sandbox containers directly.

![webmux demo](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/demo.gif)

## Features

### Create & Manage Worktrees

![create worktree](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/create.gif)

Spin up new worktrees with one click. Pick a profile, type a prompt, and webmux creates the worktree, starts the agent, and begins streaming output. Changed your mind about the profile? Switch it later from the worktree menu — the session restarts with the new pane layout and commands, resuming the agent conversation. Remove worktrees when you're done.

### Embedded Terminals

View and interact with your agents directly in the browser. Each worktree gets its own terminal session, streamed live via WebSocket. You can watch agents work, send prompts, and switch between worktrees instantly — no need to juggle tmux windows manually.

### Chat Mode

Claude, Codex, OpenCode and Pi worktrees on a host profile can run in chat mode: you talk to the agent from a chat view in the dashboard (messages, tool calls, approvals, questions) instead of its terminal. New worktrees start in terminal mode unless you turn on "Start new worktrees in chat" in the dashboard settings, which applies to every project (saved as `defaultAgentMode: chat` in `~/.config/webmux/config.yaml`). The agent runs through its ACP adapter (`opencode acp` for OpenCode) and shares one session with its TUI, so the Chat/Terminal toggle in the dashboard switches without losing the conversation. Pick the mode for a new worktree with `webmux add --mode chat|terminal`, or `defaultAgentMode` in a profile (over the dashboard setting), and change it later with `webmux mode <worktree> [chat|terminal]`. Existing worktrees stay in terminal mode until you switch them. The model and effort you pick in a chat are remembered per agent: the next new chat worktree starts on them, while the permission mode always starts from its default. To pick the model up front, in either mode, use the Model button of the create dialog or `webmux add --model opus` (`--model claude=opus --model codex=<model>` with several agents); the worktree's agent is launched on it again each time it is reopened. Pi has no approvals, in chat as in its TUI: its tools just run. Docker and custom-agent worktrees always use the terminal; a profile without an agent pane uses it unless the request or the profile asks for chat.

A server restart interrupts a chat turn in flight: `webmux update` and `webmux service restart` list the running turns and stop, unless you pass `--force`. If the adapter or the `claude`/`codex`/`opencode`/`pi` CLI is not available (Claude needs 2.1.328 or newer, OpenCode 1.16.0, Pi 0.99.0), new worktrees start in terminal mode, a chat worktree reopens in terminal mode, and a switch to chat is refused with the reason.

### Mobile

The same dashboard works on a phone: the worktree list opens over the page, chat-mode worktrees show their chat, and terminal-mode worktrees show one tmux pane at a time.

### PR, CI & Comments

![PR and CI](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/ci.gif)

See pull request status, CI check results, and review comments right next to each worktree. No more switching to GitHub to check if your agent's PR passed CI.

### Dev Server Ports

![dev server ports](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/health.gif)

Track dev server ports across worktrees. Servers started with `PORT=$(webmux port get <label>) <cmd>` get a port no other worktree holds, and the dashboard shows a live link for each one while it listens. See [Dev server ports](#dev-server-ports-1) under Configuration for the details.

### Docker Sandbox Mode

Run agents in Docker containers, so an agent's mistakes stay away from your machine. A profile needs only `runtime: docker`:

```yaml
profiles:
  sandbox:
    runtime: docker
```

webmux does the rest:

- **Image:** without an `image`, webmux builds a slim default image (debian, git, gh, Node 24, sudo) the first time it is needed and tags it `webmux-sandbox:<hash>`. That first worktree waits a minute or two for the build, and the build output goes to the server log.
- **Agents:** the worktree's agent (claude, codex, opencode, pi, or a custom agent with `sandboxInstall`) is installed on first launch into the `webmux-sandbox-tools` volume, which every sandbox shares. Your host config for each built-in agent (`~/.claude`, `~/.codex`, …) is mounted when it exists, along with auth env vars such as `ANTHROPIC_API_KEY`. To refresh the installed agents, run `docker volume rm webmux-sandbox-tools`.
- **User:** the agent runs as a `webmux` user with your UID/GID and passwordless `sudo`. Files it writes in the worktree belong to you, and it can install anything.
- **Git and GitHub:** webmux forwards your GitHub token (`GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`) and your git identity. `git push`, cloning private repos and `gh pr create` work, and SSH GitHub remotes are routed through the token. Your SSH agent is forwarded for other remotes. `~/.ssh` and `~/.gitconfig` are not mounted.
- **Host protection:** the sandbox protects your machine from accidents; it is not meant to contain a hostile agent. Each container gets its own git config and its own copy of the repo's `.git/hooks`, made when it starts. Commits, branches and objects are shared with the host repo. In the sandbox, `git config`, `git push -u` and hook installers (husky, `lefthook install` in an npm `prepare` script) work, and the host never reads or runs what they write. The sandbox still reads the host's current `.git/config`. The host's `.git/config`, `.git/hooks` and the worktree's git link files are read-only inside the container. `push.default` is set to `current`, so a plain `git push` pushes the branch to the same name on `origin`.

A custom `image` only needs `sh`, `awk`/`find`/`stat` (busybox is fine), `useradd` (or busybox `adduser`), git, and Node/npm. Node/npm is used to install agents and the `bun` that runs the in-container `webmux` CLI.

Containers use host networking (`--network host`): a dev server in the container listens directly on the host, and the `webmux` CLI is mounted into the container so agents can run `webmux port get <label>` there too. On macOS this needs Docker Desktop 4.34 or later with _Settings → Resources → Network → Enable host networking_ turned on (signed in; not compatible with Enhanced Container Isolation), or OrbStack, which supports it natively. webmux can't detect the setting, so it logs a reminder when it launches a container on macOS.

### Linear Integration

![linear integration](https://github.com/windmill-labs/webmux/raw/main/site/static/videos/linear.gif)

See your assigned Linear issues alongside your worktrees. Webmux matches branches to issues automatically, so you can browse your backlog, pick an issue, and spin up a worktree for it in one click.

**Auto-create from labels.** When the server polls your assigned Linear issues, it auto-creates a worktree for each issue labeled **`webmux`**, seeded with the issue title + description as the agent prompt.

Each issue is processed once while it stays in Todo + labeled. Remove the label and re-add it to retrigger.

The watcher polls every 60 seconds by default. Override with `LINEAR_AUTO_CREATE_POLL_INTERVAL_MS` (milliseconds) in `~/.config/webmux/.env`.

**Setup — `LINEAR_API_KEY`.** Everything above needs a [Linear API key](https://linear.app/settings/account/security) in the server's environment. webmux runs as a single machine-wide service started from your home directory, so put the key in `~/.config/webmux/.env` — a `KEY=value` file the server loads at startup regardless of which directory it runs from, so it survives `webmux update`:

```bash
mkdir -p ~/.config/webmux
echo 'LINEAR_API_KEY=lin_api_...' >> ~/.config/webmux/.env
chmod 600 ~/.config/webmux/.env
webmux service restart
```

Your assigned issues appear in the dashboard once the service restarts.

### Jira Cloud Integration

See the open Jira tickets assigned to you, from every Jira project your account can access, and start an agent on one of them. webmux only reads from Jira: it never edits, moves or comments on a ticket.

**From the dashboard.** The Jira section under the worktree list finds tickets by key or title. Click a ticket to read it, or **Implement** to start work. The dialog names the webmux project the work starts in: the one you had open, whatever Jira project the ticket is from. Leave the branch empty to get one like `ENG-123-fix-login`, or choose your own branch, agent and profile. The agent gets the ticket's key, link, title and description, followed by any instructions you add.

**From the CLI.** Run this inside the repository to work in. It takes any ticket your account can see, assigned to you or not:

```bash
webmux add --from-jira ENG-123
webmux add my-login-work --from-jira ENG-123 --prompt "Start with a failing test."
```

**Linked worktrees.** The top bar links a worktree to its ticket and shows the ticket's status, and the worktree search and `webmux list --search ENG-123` find it by ticket key. A worktree created from a ticket stays linked whatever its branch is called. Any other worktree is linked when its branch contains the key of an open ticket assigned to you, such as `feature/eng-123-fix`.

**Setup.** webmux reads Jira through Atlassian's CLI, with the login of the user that runs webmux:

1. Install [`acli`](https://developer.atlassian.com/cloud/acli/) on the machine that runs webmux, in a directory on the server's `PATH`.
2. Sign in as the user that runs webmux: `acli jira auth login --web`.
3. Enable Jira in each project's `.webmux.yaml`, or in `.webmux.local.yaml` to enable it only for you. It is off by default:

   ```yaml
   integrations:
     jira:
       enabled: true
       statuses: [Backlog, To Do, In Progress] # Optional ticket picker filter
   ```

   Use Jira status names, not board column names. Omit `statuses` or set it to `[]` to show all non-Done assignments. The filter does not affect worktree links or `webmux add --from-jira`.

4. Restart webmux: `webmux service restart`.

If `acli` is missing or asks you to sign in, the Jira section says what to run. If a ticket lookup fails, check the key and that the server's Jira account can open the ticket, then try again. `acli` doesn't provide a status code that distinguishes a missing or inaccessible ticket from other lookup failures.

## Quick Start

```bash
# 1. Install prerequisites
sudo apt install tmux           # or: brew install tmux
sudo apt install python3        # or: brew install python
curl -fsSL https://bun.sh/install | bash

# 2. Build webmux from source (this fork is not published to npm)
git clone https://github.com/centdix/webmux.git
cd webmux
bun install
bun run build
mkdir -p ~/.bun/bin
ln -sf "$PWD/bin/webmux.js" ~/.bun/bin/webmux   # puts `webmux` on your PATH

# 3. Start the dashboard
webmux serve                    # dashboard on http://localhost:5111

# 4. Add your project (from another shell)
webmux project add /path/to/your/project   # writes a default .webmux.yaml if the repo has none

# 5. Optional: run webmux as a background service instead of `webmux serve`
webmux service install
```

To update, run `webmux update`. It pulls the clone (fast-forward only), runs `bun install` and `bun run build`, then restarts any installed webmux service. If the pulled code needs a newer Bun, it runs `bun upgrade` first. It refuses to run if the clone has uncommitted changes.

`webmux serve` and `webmux service install` check your toolchain first. They stop if git, bun, python3 or tmux is missing, or if Bun is older than the `engines.bun` version in `package.json` (currently 1.5.0). They warn, and keep going, when `gh` is missing or not logged in (PR and CI status are then unavailable) or when no agent CLI (`claude`, `codex`, `opencode`, `pi`) is installed.

The service reads `PATH` from your shell's startup files each time it starts, so agents find the same tools as your terminal. After changing `PATH`, run `webmux service restart`.

With no projects yet, `webmux serve` prints how to add one, and the dashboard opens on an "Add project" form. Step 4 works three ways:

- **CLI:** `webmux project add <path>` (or `webmux project add .` inside the repo).
- **Dashboard:** "Add project" on the empty dashboard, or at the bottom of the sidebar.
- **Your agent:** paste this prompt into your coding agent (the dashboard and `webmux serve` show it too, with a copy button in the dashboard):

  > Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve`. Run `webmux project add .`: it writes a default `.webmux.yaml` whose comments document every option. Read those comments and the repo, then tell me what the config lets me set up here, with a concrete suggestion for each. Ask me what I want, wait for my answer, then edit the config accordingly.

When the repo has no `.webmux.yaml`, adding it writes webmux's default config. Every option is documented inline in that file, so it is the configuration reference for you and your agent: review it, trim what you don't need, and commit it. The default profile has `yolo: true`, so agents run without permission prompts; set `yolo: false` to keep them. An existing `.webmux.yaml` is never overwritten.

### One dashboard, many projects

You don't run a separate webmux per project. A single `webmux serve` serves **every project you've added, on one dashboard and one port** — each addressed by its own prefix (`/#<prefix>` in the dashboard, `/api/projects/<prefix>/...` in the API). The only per-project requirement is a `.webmux.yaml` in the repo, and `webmux project add` (or "Add project" in the dashboard) is how a repo gets one: it writes the default config when the file is missing, then serves the project.

- The repo you launch `webmux serve` in is served automatically — but only for that session. It isn't written to `~/.webmux/projects.json`, so it isn't remembered across restarts unless you `webmux project add` it.
- Add a project with "Add project" at the bottom of the sidebar, which lists every project's worktrees grouped by project. Click a project's name to collapse it. The `+` next to the name creates a worktree in it; its actions menu pulls its linked repos, opens it in your IDE, or removes it.
- Or manage them from the CLI:

```bash
webmux project ls                 # list projects the dashboard is serving
webmux project add ~/code/other   # add another project (persists; writes a default .webmux.yaml if missing)
webmux project rm other           # remove by prefix
```

Projects added with `webmux project add` are remembered in `~/.webmux/projects.json` and reloaded on the next start. Run webmux as a single service per machine with `webmux service install`.

## Remote access

webmux has no login: anyone who can reach its port gets full access, terminals included. It therefore listens on `127.0.0.1` only. To open the dashboard from another device, put a private tunnel in front of it.

- **Tailscale:** run `tailscale serve --bg 5111` on the machine that runs webmux, then open the `https://<machine>.<tailnet>.ts.net` URL it prints. `.ts.net` names work without further setup. Never use `tailscale funnel`, which is public, and restrict who can reach the machine if you share your tailnet.
- **SSH:** run `ssh -L 5111:localhost:5111 <machine>`, then open `http://localhost:5111`.

Both cover the dashboard only: [dev server ports](#dev-server-ports-1) need their own `tailscale serve` or `-L` entry.

Two environment variables change the defaults. Set them in `~/.config/webmux/.env`, then run `webmux service restart`:

| Variable               | Purpose                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WEBMUX_ALLOWED_HOSTS` | Comma-separated hostnames the dashboard may be opened at, for a custom domain or a short machine name, such as `webmux.example.com,devbox`. `localhost`, IP addresses and `*.ts.net` always work |
| `WEBMUX_HOST`          | `127.0.0.1` (default), or `0.0.0.0` to listen on every interface: only use it behind a firewall. Other addresses are refused                                                                     |

webmux refuses requests for any other hostname, and requests sent by other websites, with a `403`.

## Prerequisites

| Tool                      | Purpose                                |
| ------------------------- | -------------------------------------- |
| [**bun**](https://bun.sh) | Runtime                                |
| **python3**               | Per-worktree hook/event helper runtime |
| **tmux**                  | Terminal multiplexer                   |
| **git**                   | Worktree management                    |
| **gh**                    | PR and CI status (optional)            |
| **docker**                | Sandbox profile only (optional)        |
| **acli**                  | Jira Cloud tickets (optional)          |

`webmux serve` and `webmux service install` check these at startup; see [Quick Start](#quick-start).

## Configuration

webmux uses a project config file in the project root, plus an optional local overlay:

- **`.webmux.yaml`** — Worktree root, pane layout, profiles, linked repos, and Docker sandbox settings. `webmux project add` writes the default one, with every option documented inline and `yolo: true` in the `default` profile.
- **`.webmux.local.yaml`** — Optional local-only overlay for additional `profiles` and `lifecycleHooks`, and the recommended place to override per-developer settings like `workspace.ide`. Profiles are additive, conflicting profile names are replaced by the local definition, and local lifecycle hook commands run after the project-level command for the same hook.

The dashboard's project settings and `webmux project default-agent <prefix> <agent>` write `workspace.defaultAgent` to `.webmux.local.yaml` for that checkout. Use **Reset to project default** or `webmux project default-agent <prefix> --reset` to remove the override. The effective default applies to both the dashboard and CLI; it does not change the agent on existing managed worktrees.

<details>
<summary><strong>.webmux.yaml example</strong></summary>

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

</details>

For fresh agents using a host profile, webmux automatically includes capture commands for configured command and shell panes in the agent system prompt. Every agent launch — fresh, resumed on reopen, or forked into a tab; host or Docker; plus chat-mode Claude in the dashboard — is also told to get server ports from `webmux port get <label>` and to register documents it writes with `webmux artifact add <path>`, linking them in its reply. Claude agents are also told to use this instead of publishing to claude.ai, unless the user asks for that. Custom agents receive this combined system prompt through `${SYSTEM_PROMPT}` in their start command, so reference that placeholder to pass it on. Profile `systemPrompt` values only need to contain project-specific guidance.

<details>
<summary><strong>.webmux.yaml full schema</strong></summary>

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

</details>

Lifecycle hooks run with the worktree as `cwd` and receive the same computed runtime env that the managed panes will use, including `startupEnvs` and `WEBMUX_*` metadata.

### Custom agents

Besides the built-in `claude`, `codex`, `opencode`, and `pi` agents, you can define your own terminal agents. Custom agents are machine-wide: they live in `~/.config/webmux/config.yaml` and every project the server serves can launch them. Manage them from **Settings → Agents** in the dashboard, or edit the file directly (restart the server to pick up manual edits):

```yaml
# ~/.config/webmux/config.yaml
agents:
  gemini-cli:
    label: Gemini CLI
    startCommand: gemini --prompt "${PROMPT}"
    resumeCommand: gemini --resume latest # optional
    sandboxInstall: command -v gemini >/dev/null || npm i -g @google/gemini-cli # optional, Docker sandboxes only
```

`startCommand` and `resumeCommand` can reference `${PROMPT}`, `${SYSTEM_PROMPT}`, `${WORKTREE_PATH}`, `${REPO_PATH}`, `${BRANCH}`, and `${PROFILE}`. Without a `resumeCommand`, reopening a worktree restarts the agent fresh. An `agents:` section in `.webmux.yaml` or `.webmux.local.yaml` is ignored — move it to the global file. Worktrees started on a former project-local custom agent fail to open with `Unknown agent` until you recreate that agent globally under the same id.

`sandboxInstall` runs inside a Docker sandbox right before the agent starts, so an image doesn't have to ship the agent. It runs on every launch, so make it idempotent. `npm i -g` and bun installs land in the `webmux-sandbox-tools` volume, which every sandbox shares, so the first sandbox installs the agent and the rest reuse it. Built-in agents don't need this: webmux installs them automatically.

### Dev server ports

webmux hands out dev server ports on demand instead of from config. Run a server as `PORT=$(webmux port get <label>) <cmd>` in a command pane, a hook or an agent shell:

```bash
webmux port get web              # print a free port for "web" in this worktree
webmux port get web --keep       # same, but never release it for being idle
webmux port get web --port 5173  # register a port the tool picked itself
webmux port ls                   # list this worktree's ports (and which are kept)
webmux port rm web               # release it
```

- Ports come from 4100–4999 and are never held by two worktrees at once. The same label returns the same port.
- The dashboard links each port while something listens on it.
- A port nothing has listened on for 5 minutes is released, unless it was registered with `--keep`. Use `--keep` for ports that must stay stable, such as ones written to `.env` or used in OAuth callbacks.
- Removing a worktree releases all its ports.
- Docker sandboxes use host networking, so `webmux port get` works the same inside them. On macOS this needs Docker Desktop with host networking enabled, or OrbStack (see [Docker Sandbox Mode](#docker-sandbox-mode)).

### Artifacts

Register a file (a plan, report, screenshot, or other generated file) to show it in the dashboard's artifacts menu:

```bash
webmux artifact add plan.md                 # register a file, print its id and viewer link
webmux artifact add plan.md --title "Plan"  # same, with a custom title
webmux artifact add screenshot.png          # preview PNG, JPEG, WebP, or GIF (up to 5 MiB)
webmux artifact ls                          # list this worktree's artifacts
webmux artifact rm <id|path>                # unregister it (never deletes the file)
```

`add` prints the artifact id, then a dashboard link that selects the worktree and opens the artifact in the viewer. The link uses the address your browser last reached the dashboard at (a tunnel or another host included), or `http://localhost:<port>` before any dashboard has loaded. Agents are told to put that link in their reply.

Registering a new file sends a dashboard notification. Registering the same path again updates the artifact without notifying.

When `auto_name` is enabled, `webmux` runs the provider's CLI (`claude -p` or `codex exec`) with the task prompt, so it uses that CLI's own login. The default `.webmux.yaml` enables it with `claude`. If the CLI is missing, fails, returns an invalid name, or takes longer than 15 seconds, the worktree is still created with a random branch name like `change-1a2b3c4d`.

## CLI

The CLI drives the same server as the dashboard. `webmux help` lists the commands, `webmux help <command>` shows one command's options, and `webmux help --json` describes the whole CLI for scripts and agents.

```bash
webmux add [<branch>] --prompt "…"      # create a worktree (--existing, --base, --profile, --agent (repeatable), --model, --env, --from-linear <id>, --from-jira <key>, --mode chat|terminal; --focus/--no-focus)
webmux list [--search x] [--all-projects]
webmux show <worktree>                  # one worktree with its ports and artifacts
webmux open <worktree> [--no-focus]     # --focus (default) switches tmux to the worktree
webmux close <worktree>
webmux label <worktree> --text "…"      # or --clear
webmux send <worktree> --prompt "…"     # to a running agent
webmux mode <worktree> [chat|terminal]  # show or switch how the agent runs; see "Chat Mode"
webmux remove <worktree> [--force] [--keep-branch]
webmux prune [--dry-run] [--yes]        # remove closed worktrees
webmux port get|ls|rm                   # see "Dev server ports"
webmux artifact add|ls|rm               # see "Artifacts"
webmux pane add <label> -- <cmd>        # run cmd in a pane of the worktree window; then pane ls|read|rm <label>
webmux project ls|add|rm|default-agent
webmux serve | service | update | completion
```

- `add` starts the tmux session but stays in your current window by default; `--focus` switches to it.
- `<worktree>` is a branch name or a worktree id. An ambiguous branch is reported as a conflict.
- Free-text options (`--prompt`, `--preamble`, `--text`, `--title`) take `-` to read the value from stdin.
- `remove` refuses a worktree with uncommitted changes or unpushed commits unless you pass `--force`. `prune` skips those and asks for confirmation unless you pass `--yes`.
- Commands talk to the live server for the current project. Pick another server with `--server <port>` or `WEBMUX_PORT` (default 5111).
- Saved sessions are restored automatically when the server starts; there is no `webmux restore`.

### Scripting

Add `--json` to any command to get one JSON object on stdout; errors are `{"error":{"code","message"}}`.

| Exit code | Meaning                                                     |
| --------- | ----------------------------------------------------------- |
| `0`       | success                                                     |
| `1`       | command failed                                              |
| `2`       | usage error                                                 |
| `3`       | not found                                                   |
| `4`       | conflict or refusal (e.g. dirty worktree without `--force`) |
| `5`       | webmux server unreachable                                   |
| `130`     | interrupted                                                 |

## Keyboard Shortcuts

| Shortcut            | Action                     |
| ------------------- | -------------------------- |
| `Cmd+Shift+Up/Down` | Navigate between worktrees |
| `Cmd+K`             | Create new worktree        |
