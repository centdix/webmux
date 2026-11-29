# CLI: follow-ups

Open work on the `webmux` CLI, now a thin client over the server's HTTP API. Remove an item once it is done.

- **Declarative arg parsing:** replace the hand-written per-command parsers in `bin/src/worktree-commands.ts` and `bin/src/oneshot.ts` with `util.parseArgs` and one command table that also drives help text and completions (`bin/src/completions.ts` keeps its own command lists today).
- **Oneshot run outcome from the server:** `bin/src/oneshot.ts` re-implements the server's oneshot watcher (same 15 s idle grace, closed-reading debounce, arm/disarm detection, forced PR sync). Expose the watcher's outcome on the snapshot (`oneshot.outcome`) and have the CLI just print it.
- **Drop dual syntaxes:** `label <b> <text>` vs `--label`, `send <b> <text>` vs `--prompt`, `profile <b> <p>` vs `--profile`.
