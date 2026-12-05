export function buildPortRegistrationSystemPrompt(): string {
  return [
    "Before starting a server that listens on a port, get the port from webmux so it can't collide with another worktree's servers and shows up in the dashboard: `webmux port get <label>` prints a free port for a short label of your choice (`web`, `api`, ...), e.g. `PORT=$(webmux port get web) bun run dev`. Asking again with the same label returns the same port.",
    "- If the tool picks its own port and can't be told one, register it once it's listening: `webmux port get web --port 5173`.",
    "- `webmux port ls` lists this worktree's ports; `webmux port rm <label>` releases one. A port nothing has listened on for 5 minutes is released automatically.",
    "- If the port must stay stable (baked into `.env`, an OAuth callback), add `--keep`: `webmux port get web --keep` is never released for being idle, only by `rm` or when the worktree is removed.",
  ].join("\n");
}

export function buildArtifactSystemPrompt(): string {
  return 'When you write a document meant for the user to read (plan, report, notes, HTML mockup), register it with `webmux artifact add <path> [--title "…"]` so it shows up in the webmux dashboard.';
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
  return [buildPortRegistrationSystemPrompt(), buildArtifactSystemPrompt(), buildCliConventionsSystemPrompt()].join(
    "\n\n",
  );
}
