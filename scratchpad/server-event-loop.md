# Keeping the server's event loop free

The server is one Bun process. Terminals, WebSockets and every API route share its event loop.
A `Bun.spawnSync` (or any other blocking call) freezes all of them until the child process exits.
How long it blocks depends on what the child does. A network fetch can take seconds, and so can a tmux
command when the tmux server is under load.

Rule: anything the server runs at request time, or on a timer, uses `Bun.spawn` and is awaited.
`spawnSync` is only acceptable at startup, or in code that runs outside the server process.

When you change this picture, update this file.

## Async

| Area                                                                                        | Where                           | Since         |
| ------------------------------------------------------------------------------------------- | ------------------------------- | ------------- |
| All of `GitGateway` (status, worktree add/remove, branches, fetch, merge, diff, reset, ...) | `backend/src/adapters/git.ts`   | #86, #87, #91 |
| All of `TmuxGateway`, incl. `batch()` and `listWindows` on every reconcile                  | `backend/src/adapters/tmux.ts`  | #92           |
| `direnv version` probe (cached) and `direnv allow` before each lifecycle hook               | `backend/src/adapters/hooks.ts` | #115          |

`git.ts` has one spawn path (`spawnGit` → `runGit` / `tryRunGit`). Do not add a sync helper back.

Commands that move a repo's main checkout (`fastForwardMerge`, `hardReset`) run one at a time
per repo through `createKeyedSerializer` (`backend/src/lib/async.ts`). While they were sync, nothing could run
in the middle of them. Now that they are async, an auto-pull could otherwise land halfway through a merge.
Any new command that checks out, merges or resets in the main checkout must go through the same queue.

`tmux.ts` has one spawn path too (`runTmux` → `assertTmuxOk`). Check-then-create sequences on one tmux
target used to be atomic because they were sync. Each now runs one at a time per target through
`createKeyedSerializer`:

- `ensureSession` (has-session → new-session), per session. Otherwise two worktrees created at once on a
  fresh server both run new-session, and the second fails with a duplicate session.
- `createParkedPane` (has-window → new-window → stamp options), per parking window. Otherwise two tabs
  forked at once create two parking windows.
- `ensureSessionLayout` in `session-service.ts` (has-window → kill → create), per worktree window.
  Otherwise two opens of the same worktree create the window twice.

Any new tmux code that checks whether something exists and then creates it must use the same pattern.

## Still sync: open work

| What                                                       | Where                                                           | Why it matters                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `git rev-parse` in `gitRoot` / `projectRoot` / `isGitRepo` | `backend/src/adapters/config.ts`, `backend/src/adapters/git.ts` | Runs once per project load or add. Rare and fast, so it is worth changing only for consistency. |
| `ps` in `listProcesses`                                    | `backend/src/adapters/acp-process.ts`                           | Runs each time a chat adapter stops, and once at startup to kill leftovers.                     |
| `ps` in `foregroundProcessGroup`                           | `backend/src/lib/process.ts`                                    | Runs when a pane's agent TUI is stopped, such as on a switch to chat.                           |

## Sync on purpose

| What                                                       | Where                                                                         | Why it is fine                                                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `locale -a` (`detectUtf8Locale`), stale-session cleanup    | `backend/src/adapters/terminal.ts`, `backend/src/adapters/tmux.ts`            | Run once at startup, before any client connects. `locale -a` runs on the first tmux call and is cached.                               |
| `tmux list-sessions` / `new-session` in `ensureTmuxServer` | `backend/src/server.ts`                                                       | Startup only.                                                                                                                         |
| `run()` / `which()` in default-config detection            | `backend/src/lib/shell.ts`, `backend/src/services/project-config-template.ts` | Only when `project add` writes the default config for a repo without one. A few fast `git` and `which` calls, once per added project. |
| `spawnSync` inside generated agent plugins                 | `backend/src/agents/opencode.ts`, `backend/src/agents/pi.ts`                  | That code is written to disk and runs in the agent's process, not the server's.                                                       |
| CLI commands                                               | `bin/src/`                                                                    | Each command is a short-lived process with no event loop shared with terminals.                                                       |

## Testing a conversion

Each conversion PR adds a test that fails if the code blocks the loop. The test schedules a `setTimeout(0)`,
then starts the call and checks the timer fired before the call resolved. A blocking implementation always
finishes first, even when it is wrapped in an `async` function. See "BunGitGateway async contract" in
`backend/src/__tests__/git-adapter.test.ts` and "BunTmuxGateway async contract" in
`backend/src/__tests__/tmux-adapter.test.ts`. Run one untimed call first: Bun's first spawn in a process
does one-time setup that delays the first timer.

`tsc` does not flag an un-awaited call to a `Promise<void>` method, or a Promise used as an `if` condition.
After a conversion, run `typescript-eslint` once with `no-floating-promises` and `no-misused-promises` over
`backend/src` and `bin/src`, and compare the result with `main`.
