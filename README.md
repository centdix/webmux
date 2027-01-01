# webmux

A web dashboard for running coding agents in parallel, each in its own git worktree.

https://github.com/user-attachments/assets/eeaefbde-9956-4ca7-8c66-3e32247e0416

## Features

- **Worktrees in one click:** pick a profile, type a prompt, and the agent starts in a fresh worktree.
- **Any agent:** Claude, Codex, OpenCode and Pi are built in, and you can [add your own](docs/agents.md#custom-agents).
- **Terminal or chat:** use each agent through its live terminal or a [chat view](docs/agents.md#chat-mode), from your computer or your phone.
- **PRs and CI:** see pull request status, CI checks and review comments next to each worktree.
- **Dev servers:** every worktree gets its [own ports](docs/ports-and-artifacts.md), with live links in the dashboard.
- **Docker sandbox:** run agents in [containers](docs/docker-sandbox.md) to keep their mistakes off your machine.
- **Linear and Jira:** start a worktree [from a ticket](docs/integrations.md).
- **Full CLI:** drive worktrees [from a shell or a script](docs/cli.md).

## Quick start

You need [bun](https://bun.sh), git, tmux and python3, plus at least one agent CLI. Log in to [`gh`](https://cli.github.com) to see PR and CI status.

```bash
# Build from source (this fork is not published to npm)
git clone https://github.com/centdix/webmux.git
cd webmux
bun install && bun run build
mkdir -p ~/.bun/bin && ln -sf "$PWD/bin/webmux.js" ~/.bun/bin/webmux

# Start the dashboard on http://localhost:5111
webmux serve

# From another shell, add your project
webmux project add /path/to/your/project
```

`project add` writes a commented `.webmux.yaml` if the repo has none. Its default profile has `yolo: true`, so agents run without permission prompts; set it to `false` to keep them.

To keep webmux running in the background, use `webmux service install`. To update, run `webmux update`.

> [!WARNING]
> webmux has no login, so it only listens on localhost. To open it from another device, see [Remote access](docs/remote-access.md).

## Documentation

- [Installation and projects](docs/installation.md): prerequisites, updates, background service, several projects
- [Configuration](docs/configuration.md): `.webmux.yaml` example and full schema, hooks, branch names
- [Agents](docs/agents.md): chat mode and custom agents
- [Docker sandbox](docs/docker-sandbox.md)
- [Dev server ports and artifacts](docs/ports-and-artifacts.md)
- [Browser control](docs/browser.md): let agents use your Chrome
- [Integrations](docs/integrations.md): GitHub, Linear, Jira
- [Remote access](docs/remote-access.md): Tailscale, SSH, allowed hosts
- [CLI](docs/cli.md): commands, JSON output, exit codes

## Keyboard shortcuts

| Shortcut                 | Action                     |
| ------------------------ | -------------------------- |
| `Cmd/Ctrl+Shift+Up/Down` | Navigate between worktrees |
| `Cmd+K`                  | Create new worktree        |
