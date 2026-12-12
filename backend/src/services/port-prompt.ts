export function buildPortRegistrationSystemPrompt(): string {
  return [
    "Before starting a server that listens on a port, get the port from webmux so it can't collide with another worktree's servers and shows up in the dashboard: `webmux port get <label>` prints a free port for a short label of your choice (`web`, `api`, ...), e.g. `PORT=$(webmux port get web) bun run dev`. Asking again with the same label returns the same port.",
    "- If the tool picks its own port and can't be told one, register it once it's listening: `webmux port get web --port 5173`.",
    "- `webmux port ls` lists this worktree's ports; `webmux port rm <label>` releases one. A port nothing has listened on for 5 minutes is released automatically.",
    "- If the port must stay stable (baked into `.env`, an OAuth callback), add `--keep`: `webmux port get web --keep` is never released for being idle, only by `rm` or when the worktree is removed.",
  ].join("\n");
}

export function buildPaneSystemPrompt(): string {
  return [
    "For a long-lived process the user should watch (dev server, log tail, watcher), run it in a pane instead of blocking a tool call or backgrounding it invisibly: `webmux pane add <label> -- <command>`, e.g. `webmux pane add web -- 'PORT=$(webmux port get web) bun run dev'`.",
    "- `add` on a label that is still running fails (exit 4; `webmux pane rm <label>` first). On a label whose command exited, it restarts the command in the same pane: that is how to rerun after a crash. If the command exits within a second, `add` exits 1 and prints its status and last lines.",
    "- `webmux pane read <label> [--lines <n>]` prints `[running]` or `[exited (<code>)]`, then the last lines (crash output included). `webmux pane ls` lists the panes, including the profile's (agent, shell, …): `read` works on those, but their labels can't be used with `add` or `rm`.",
    "- `webmux pane rm <label>` stops the pane's process group and closes the pane.",
    "- If `webmux pane` reports that the worktree has no open tmux window, tell the user instead of opening one.",
  ].join("\n");
}

export function buildArtifactSystemPrompt(): string {
  return [
    'For a plan, a report, a long explanation (more than a screen) or anything a diagram or table makes clearer, write it to a file (Markdown or HTML) and register it with `webmux artifact add <path> [--title "…"]`: it prints the artifact id, then a link that opens it in the webmux dashboard viewer.',
    "- Put that link in your reply with a 2–3 line summary, so the user can open the document from your answer. Registering the same path again after editing the file keeps the same link.",
    "- Short answers stay in your reply; don't make a file for them.",
  ].join("\n");
}

export function buildCliConventionsSystemPrompt(): string {
  return [
    'webmux CLI conventions: `webmux help --json` describes every command. Add `--json` to any command for one JSON object on stdout (errors: `{"error":{"code","message"}}`).',
    "- Exit codes: 0 ok, 1 other failure, 2 usage, 3 not found, 4 conflict, 5 server unreachable, 10–12 oneshot outcomes (see `webmux help oneshot`).",
    "- `<worktree>` accepts a branch or an id. Pass `--no-focus` to `webmux open` so it doesn't switch the user's tmux window (`webmux add` doesn't by default). Free-text options (`--prompt`, `--text`, `--title`) take `-` to read stdin.",
  ].join("\n");
}

/** The webmux CLI instructions every freshly launched agent gets. */
export function buildWebmuxCliSystemPrompt(): string {
  return [
    buildPortRegistrationSystemPrompt(),
    buildPaneSystemPrompt(),
    buildArtifactSystemPrompt(),
    buildCliConventionsSystemPrompt(),
  ].join("\n\n");
}
