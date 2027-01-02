# CLI

The CLI drives the same server as the dashboard. `webmux help` lists the commands, `webmux help <command>` shows one command's options, and `webmux help --json` describes the whole CLI for scripts and agents.

```bash
webmux add [<branch>] --prompt "…"      # create a worktree (--existing, --base, --profile, --agent (repeatable), --env, --from-linear <id>, --from-jira <key>, --mode chat|terminal; --focus/--no-focus)
webmux list [--search x] [--all-projects]
webmux show <worktree>                  # one worktree with its ports and artifacts
webmux open <worktree> [--no-focus]     # --focus (default) switches tmux to the worktree
webmux close <worktree>
webmux label <worktree> --text "…"      # or --clear
webmux send <worktree> --prompt "…"     # to a running agent
webmux mode <worktree> [chat|terminal]  # show or switch how the agent runs; see agents.md
webmux remove <worktree> [--force] [--keep-branch]
webmux prune [--dry-run] [--yes]        # remove closed worktrees
webmux port get|ls|rm                   # see ports-and-artifacts.md
webmux artifact add|ls|rm               # see ports-and-artifacts.md
webmux pane add <label> -- <cmd>        # run cmd in a pane of the worktree window; then pane ls|read|rm <label>
webmux browser run [<file>] | status    # script your own Chrome; see browser.md
webmux project ls|add|rm|default-agent
webmux serve | service | update | completion
```

- `add` starts the tmux session but stays in your current window by default; `--focus` switches to it.
- `<worktree>` is a branch name or a worktree id. An ambiguous branch is reported as a conflict.
- Free-text options (`--prompt`, `--preamble`, `--text`, `--title`) take `-` to read the value from stdin.
- `remove` refuses a worktree with uncommitted changes or unpushed commits unless you pass `--force`. `prune` skips those and asks for confirmation unless you pass `--yes`.
- Commands talk to the live server for the current project. Pick another server with `--server <port>` or `WEBMUX_PORT` (default 5111).
- Saved sessions are restored automatically when the server starts; there is no `webmux restore`.

## Scripting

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
