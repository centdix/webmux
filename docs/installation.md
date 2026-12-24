# Installation and projects

The [Quick start](../README.md#quick-start) covers the install itself.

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

`webmux serve` and `webmux service install` check your toolchain first. They stop if git, bun, python3 or tmux is missing, or if Bun is older than the `engines.bun` version in `package.json` (currently 1.5.0). They warn, and keep going, when `gh` is missing or not logged in (PR and CI status are then unavailable) or when no agent CLI (`claude`, `codex`, `opencode`, `pi`) is installed.

## Update

`webmux update` pulls the clone (fast-forward only), runs `bun install` and `bun run build`, then restarts any installed webmux service. If the pulled code needs a newer Bun, it runs `bun upgrade` first. It refuses to run if the clone has uncommitted changes.

## Run as a service

Run webmux as a single service per machine with `webmux service install`.

The service reads `PATH` from your shell's startup files each time it starts, so agents find the same tools as your terminal. After changing `PATH`, run `webmux service restart`.

## Add a project

With no projects yet, `webmux serve` prints how to add one, and the dashboard opens on an "Add project" form. You can add one three ways:

- **CLI:** `webmux project add <path>` (or `webmux project add .` inside the repo).
- **Dashboard:** "Add project" on the empty dashboard, or at the bottom of the sidebar.
- **Your agent:** paste this prompt into your coding agent (the dashboard and `webmux serve` show it too, with a copy button in the dashboard):

  > Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve`. Run `webmux project add .`: it writes a default `.webmux.yaml` whose comments document every option. Read those comments and the repo, then tell me what the config lets me set up here, with a concrete suggestion for each. Ask me what I want, wait for my answer, then edit the config accordingly.

When the repo has no `.webmux.yaml`, adding it writes webmux's default config. Every option is documented inline in that file, so it is the configuration reference for you and your agent: review it, trim what you don't need, and commit it. The default profile has `yolo: true`, so agents run without permission prompts; set `yolo: false` to keep them. An existing `.webmux.yaml` is never overwritten.

## One dashboard, many projects

You don't run a separate webmux per project. A single `webmux serve` serves **every project you've added, on one dashboard and one port** — each addressed by its own prefix (`/#<prefix>` in the dashboard, `/api/projects/<prefix>/...` in the API). The only per-project requirement is a `.webmux.yaml` in the repo, and `webmux project add` (or "Add project" in the dashboard) is how a repo gets one: it writes the default config when the file is missing, then serves the project.

- The repo you launch `webmux serve` in is served automatically — but only for that session. It isn't written to `~/.webmux/projects.json`, so it isn't remembered across restarts unless you `webmux project add` it.
- Add a project with "Add project" at the bottom of the sidebar, which lists every project's worktrees grouped by project. Click a project's name to collapse it. The `+` next to the name creates a worktree in it; its actions menu pulls its linked repos, opens it in your IDE, or removes it.
- Or manage them from the CLI:

```bash
webmux project ls                 # list projects the dashboard is serving
webmux project add ~/code/other   # add another project (persists; writes a default .webmux.yaml if missing)
webmux project rm other           # remove by prefix
```

Projects added with `webmux project add` are remembered in `~/.webmux/projects.json` and reloaded on the next start.
