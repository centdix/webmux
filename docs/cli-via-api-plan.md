# CLI via API Plan

Route every `webmux` CLI command through the server's HTTP API, so the CLI is a
thin client: parse args → call the API → print. One code path per action,
shared by the dashboard and the CLI.

## Decisions

- The server is **required** for all worktree commands (already true for
  `oneshot`, `send`, `tab`, `port`, `linear`, `project`).
- **Shell completions stay local** (direct git read: instant, works offline).
  This is the only exception.
- No backward compatibility for CLI-only API fields.

## Current state

| CLI command | Today | API |
|---|---|---|
| `open` `close` `refresh` `archive` `unarchive` `remove` `merge` `label` `profile` | in-process `createWebmuxRuntime` | endpoints exist |
| `add` (multi-agent, `--env`, `--from-linear`) | in-process runtime + local Linear calls | `createWorktree` exists (`agents[]`, `envOverrides`, client-chosen `worktreeId`, `fromLinear`) |
| `list` | re-reads git, tmux, archive/meta/PR files, re-sorts | `fetchWorktrees` (already sorted) |
| `list --all-projects` | reads `projects.json`, one runtime per project | `fetchAllProjectWorktrees` |
| `prune` | in-process runtime + local closed-window detection | **missing** |
| `restore` | reads `openSessions` + tmux, opens in-process | **missing** (server already snapshots open sessions every 30s) |
| `send` `tab` `port` `linear` `project` | API | done |
| `oneshot` | API + local Linear (seed, title polish, dedup, issue create) | partial |

### Problems caused by the in-process runtime

1. `~/.webmux/ports.json` read-modify-write is serialized only within one
   process: CLI `add`/`remove` race the server.
2. Server in-memory guards (`ensureCreateTargetNotBusy`, `busyGuards`,
   `worktreeCreationTracker`) are bypassed; the dashboard never sees the
   creation progress of a CLI `add`.
3. When the server is unreachable, no control URL is written to `control.env`,
   so agent hooks no-op and status never updates.
4. `LINEAR_API_KEY` must be present both in the CLI shell and on the server.
5. "Open" is computed differently (CLI: window name/id anchor; server:
   `session.exists`).
6. The CLI loads its own copy of the custom agents store at startup.

## Target

### Client keeps only

- arg parsing, help text, output formatting;
- tmux `switch-client` / `attach-session` after `add`, `open`, `restore`;
- interactive confirmations (`prune`, Linear duplicate choice);
- default `port` target (`$WEBMUX_WORKTREE_ID`, else current branch);
- completions.

### Shared CLI helpers (one place, `bin/src/shared.ts` or a new `bin/src/api-client.ts`)

- `connectProjectApi(port, projectDir)` — resolve served prefix + client.
- `findWorktree(api, branch)` — `fetchWorktrees` + match on `branch`
  (same branch labeling as the server). Replaces `bin/src/worktree-id.ts`.
- `waitForWorktree(api, worktreeId, onPhase)` — polls the snapshot
  (`creation.phase`, `mux`, `status`); used by `add` progress and by `oneshot`
  (replaces `ensureWorktreeReady`).

### New / changed API

| Endpoint | Shape |
|---|---|
| `POST /worktrees/prune` | body `{ dryRun?: boolean, branches?: string[] }` → `{ branches: string[], skipped: Array<{ branch, reason }>, failed: Array<{ branch, error }> }` (dry run: would-be-removed; otherwise removed). `branches` in the body is the set confirmed from the dry run: only those still closed are removed |
| `POST /sessions/restore` | → `{ restored: string[], skipped: Array<{ branch, reason }>, failed: Array<{ branch, error }> }` |
| `POST /linear/duplicate-check` | body `{ prompt, teamKey }` → `{ title, duplicate: LinearIssue \| null }` |
| `POST /linear/issues` | body `{ teamKey, title }` → `{ identifier, url }` (empty description) |
| tmux target | `openWorktree` / `createWorktree` / restore responses (or snapshot) include `{ session, window }` so the CLI stops importing tmux naming helpers |
| remove `fromLinear.conversationContext` | only the CLI pre-resolved the seed; the server resolves it |

## Stack (draft PRs on the fork, `gh stack`)

1. **api: prune, restore, linear duplicate-check, tmux target**
   - contract + schemas in `packages/api-contract`, handlers in `server.ts`
     delegating to existing `lifecycleService.pruneWorktrees`,
     `session-restore-service`, `linear-title-service`.
   - backend tests per endpoint.
2. **cli: lifecycle commands via API**
   - `open close refresh archive unarchive remove merge label profile` call
     the API; `findWorktree` helper; delete `worktree-id.ts` (+ test);
     `send`/`tab`/`port` switch to `findWorktree`.
3. **cli: `add` via API**
   - `createWorktree` with a client-chosen `worktreeId`; progress via
     `waitForWorktree`; `--from-linear` sends `fromLinear: { issueId }` only.
   - `oneshot` reuses `waitForWorktree`.
4. **cli: `list`, `list --all-projects`, `prune`, `restore` via API**
   - list renders snapshot rows (no local git/tmux/fs reads, no re-sort).
5. **cleanup**
   - `oneshot` Linear flow: `duplicate-check` → user choice → (`POST /linear/issues`
     | existing issue) → `createWorktree` with `fromLinear: { issueId }`; drop
     `conversationContext`.
   - `runtime.ts`: drop CLI-only paths (undefined prefix, `onCreateProgress`
     option, CLI docs on `portRegistrations` / `customAgents`).
   - drop `LifecycleServiceLike`, `WorktreeRuntimeLike`, `createRuntime` /
     `resolveProjectPrefix` / `readOpenSessions` / `readProjects` /
     `pathExists` deps and the production sentinel.
   - remaining `../../backend` imports in `bin/src`: only `lib/shell` `run`,
     git porcelain parsing (completions), ports helpers.

Each layer: `bun test`, typecheck, CLI e2e on an isolated tmux socket (never
the default socket; see `docs/autonomous-mode.md`).

## Expected size (estimate)

| File | Before | After |
|---|---|---|
| `bin/src/worktree-commands.ts` | 1521 | ~1050 |
| `bin/src/worktree-id.ts` + test | 49 + 70 | 0 |
| `bin/src/oneshot.ts` | 1116 | ~1000 |
| `runtime.ts` / `server.ts` / schemas | — | ~−40 |
| `bin/src/worktree-commands.test.ts` | 1941 | ~−600 to −900 |

Roughly −1300 to −1600 lines net.

## Candidate follow-ups (not in this stack unless approved)

- **Declarative arg parsing**: replace the hand-written per-command parsers
  (and the duplicated `readOptionValue` in `oneshot.ts` /
  `worktree-commands.ts`) with `util.parseArgs` + one command table that also
  drives help text and completions.
- **Oneshot run outcome from the server**: the CLI re-implements the server's
  oneshot watcher (same 15s idle grace, closed-reading debounce, arm/disarm
  detection, forced PR sync). Expose the watcher's outcome on the snapshot
  (`oneshot.outcome`) and have the CLI just print it.
- **Drop dual syntaxes** (`label <b> <text>` vs `--label`, `send <b> <text>`
  vs `--prompt`, `profile <b> <p>` vs `--profile`).
