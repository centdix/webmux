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
| `oneshot` | API | partial (Linear seed, title polish, dedup and issue create were removed, not migrated) |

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
- interactive confirmations (`prune`);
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
| tmux target | `openWorktree` / `createWorktree` / restore responses (or snapshot) include `{ session, window }` so the CLI stops importing tmux naming helpers |
| remove `fromLinear.conversationContext` | only the CLI pre-resolved the seed; the server resolves it |

## Linear scope

Linear features are being narrowed; the dropped ones are removed, not migrated
to the API.

**Keep**
- Linear panel + "Implement" (`fromLinear`, resolved server-side via
  `buildSeedFromLinear`: issue header + branch from the linked PR /
  `issue.branchName`).
- `webmux add --from-linear` (CLI parity).
- The worktree Linear badge.
- The auto-create watcher (both labels). The `webmux_oneshot` variant keeps
  auto-close and the pickup comment, but does NOT post the result back.

**Remove**
- "Create Linear ticket" option at worktree creation (`createLinearTicket`,
  `createTicketOption`, title polish).
- "Post to Linear": `LinearPostDialog`, the `postWorktreeToLinear` endpoint,
  `webmux linear post`, conversation export + webmux attachment seeding.
- `oneshot --linear` and `postToLinearOnDone`.

`oneshot` itself (without Linear) is kept.

## Stack (draft PRs on the fork, `gh stack`)

1. **api endpoints: prune, restore, tmux targets**
   - contract + schemas in `packages/api-contract`, handlers in `server.ts`
     delegating to existing `lifecycleService.pruneWorktrees` and
     `session-restore-service`.
   - backend tests per endpoint.
2. **cli: lifecycle commands via API**
   - `open close refresh archive unarchive remove merge label profile` call
     the API; `findWorktree` helper; delete `worktree-id.ts` (+ test);
     `send`/`tab`/`port` switch to `findWorktree`.
3. **cli: `add` via API**
   - `createWorktree` with a client-chosen `worktreeId`; progress via
     `waitForWorktree`; `--from-linear` sends `fromLinear: { issueId }` only.
   - `oneshot` reuses `waitForWorktree`.
4. **remove dropped Linear features** (backend, frontend, CLI; see Linear scope)
5. **cli: `list`, `list --all-projects`, `prune`, `restore` via API**
   - list renders snapshot rows (no local git/tmux/fs reads, no re-sort).
6. **cleanup**
   - `runtime.ts`: drop CLI-only paths (undefined prefix, `onCreateProgress`
     option, CLI docs on `portRegistrations` / `customAgents`).
   - drop `LifecycleServiceLike`, `WorktreeRuntimeLike`, `createRuntime` /
     `resolveProjectPrefix` / `readOpenSessions` / `readProjects` /
     `pathExists` deps and the production sentinel; leftover deps/imports.
   - remaining `../../backend` imports in `bin/src`: only `lib/shell` `run`,
     git porcelain parsing (completions), ports helpers.

Each layer: `bun test`, typecheck, CLI e2e on an isolated tmux socket (never
the default socket; see `docs/autonomous-mode.md`).

## Actual size

Measured on the finished stack (`main...cli-api/6-cleanup`).

| File | Before | After |
|---|---|---|
| `bin/src/worktree-commands.ts` | 1521 | 1205 |
| `bin/src/worktree-id.ts` + test | 49 + 70 | 0 |
| `bin/src/oneshot.ts` | 1116 | 872 |
| `bin/src/worktree-commands.test.ts` | 1941 | 1593 |
| `runtime.ts` / `server.ts` / `packages/api-contract` | — | +210 / −340 |

Whole stack: 69 files changed, +1967 / −5715 (≈ −3748 net, including the
dropped Linear features of layer 4).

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
