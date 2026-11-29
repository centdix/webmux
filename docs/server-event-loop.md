# Keeping the server's event loop free

The server is one Bun process. Terminals, WebSockets and every API route share its event loop.
A `Bun.spawnSync` (or any other blocking call) freezes all of them until the child process exits.
How long it blocks depends on what the child does. A network fetch can take seconds, and so can a tmux
command when the tmux server is under load.

Rule: anything the server runs at request time, or on a timer, uses `Bun.spawn` and is awaited.
`spawnSync` is only acceptable at startup, or in code that runs outside the server process.

When you change this picture, update this file.

## Async

| Area | Where | Since |
|---|---|---|
| All of `GitGateway` (status, worktree add/remove, branches, fetch, merge, diff, reset, ...) | `backend/src/adapters/git.ts` | #86, #87, #91 |

`git.ts` has one spawn path (`spawnGit` → `runGit` / `tryRunGit`). Do not add a sync helper back.

Commands that move a repo's main checkout (`mergeBranch`, `fastForwardMerge`, `hardReset`) run one at a time
per repo through `createKeyedSerializer` (`backend/src/lib/async.ts`). While they were sync, nothing could run
in the middle of them. Now that they are async, an auto-pull could otherwise land halfway through a merge.
Any new command that checks out, merges or resets in the main checkout must go through the same queue.

## Still sync: open work

| What | Where | Why it matters |
|---|---|---|
| Every tmux command (`runTmux`), incl. `listWindows` on every reconcile | `backend/src/adapters/tmux.ts` | The hottest remaining path. It is fast when idle, but it freezes the dashboard whenever the tmux server is slow to answer. |
| `direnv allow` before each lifecycle hook | `backend/src/adapters/hooks.ts` | Usually fast, but it can stall with a heavy `.envrc`. The code around it is already async, so this is a small change. |
| `git rev-parse` in `gitRoot` / `projectRoot` / `isGitRepo` | `backend/src/adapters/config.ts`, `backend/src/server.ts` | Runs once per project load or add. Rare and fast, so it is worth changing only for consistency. |

## Sync on purpose

| What | Where | Why it is fine |
|---|---|---|
| `which script` / `which python3`, `locale -a`, stale-session cleanup | `backend/src/adapters/terminal.ts`, `backend/src/adapters/tmux.ts` | Run once at startup, before any client connects. |
| `tmux list-sessions` / `new-session` in `autoAddCwd` | `backend/src/server.ts` | Startup only. |
| `run()` | `backend/src/lib/shell.ts` | Used only by `webmux init` authoring. |
| `spawnSync` inside generated agent plugins | `backend/src/agents/opencode.ts`, `backend/src/agents/pi.ts` | That code is written to disk and runs in the agent's process, not the server's. |
| CLI commands | `bin/src/` | Each command is a short-lived process with no event loop shared with terminals. |

## Testing a conversion

Each conversion PR adds a test that fails if the code blocks the loop. The test schedules a `setTimeout(0)`,
then starts the call and checks the timer fired before the call resolved. A blocking implementation always
finishes first, even when it is wrapped in an `async` function. See "BunGitGateway async contract" in
`backend/src/__tests__/git-adapter.test.ts`. Run one untimed call first: Bun's first spawn in a process
does one-time setup that delays the first timer.

`tsc` does not flag an un-awaited call to a `Promise<void>` method, or a Promise used as an `if` condition.
After a conversion, run `typescript-eslint` once with `no-floating-promises` and `no-misused-promises` over
`backend/src` and `bin/src`, and compare the result with `main`.
