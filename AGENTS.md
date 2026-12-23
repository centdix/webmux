## Implementing a new feature

Follow these steps in order. Do not skip ahead.

### 1. Understand the scope

Read the relevant AGENTS.md before writing any code:

- **Backend work** → [`backend/AGENTS.md`](backend/AGENTS.md) — Bun APIs, REST/WebSocket conventions, module structure.
- **Frontend work** → [`frontend/AGENTS.md`](frontend/AGENTS.md) — Svelte 5 runes, component patterns, styling rules.
- **Full-stack feature** → Read both. Start with the backend.

### 2. Types first, code second

1. Define the data types/interfaces that the feature needs.
   - Backend types go in the relevant module file.
   - Frontend shared types go in `frontend/src/lib/types.ts` (types and interfaces only — no runtime logic).
2. Define the API contract — endpoint path, request body, response shape — in `packages/api-contract` before implementing either side.
3. On the frontend, add the typed fetch call to `frontend/src/lib/api.ts` before building UI.

### 3. Parity across all surfaces

Every feature used to drive worktrees from a shell must work in **both the frontend and the CLI**. Purely visual dashboard features (agent tabs, terminal refresh, archiving, profile switching) stay UI-only. When adding a new option, mode, or capability:

- Add it to the API/backend first.
- Wire it into the frontend UI.
- Wire it into the CLI (`bin/src/worktree-commands.ts`) — update parsing, help text, and the runtime handler.
- Test the logic once, where it lives. Test the UI and CLI only for what they add.

Do not ship a shell-drivable feature that only works from one surface.

### 4. Build incrementally

- **Backend**: implement the handler, delegate logic to pure testable functions, wire it into the route table (`project-app.ts` for per-project routes, `hub-routes.ts` for hub routes).
- **Frontend**: build the component with mock data first, then connect the real API.
- Test each layer independently before integrating.

### 5. DRY — no exceptions

- If a UI pattern already exists in another component, extract it into a shared component immediately. Do not copy-paste.
- If a helper function is needed in more than one file, put it in a shared `lib/` utility. Never duplicate logic across files.
- Check existing components and utilities before creating new ones.

### 6. Keep it minimal

- Only implement what was asked for. No speculative features, no extra configurability, no "while I'm here" refactors.
- Don't add comments, docstrings, or type annotations to code you didn't change.
- Don't add error handling for scenarios that can't happen. Trust internal code and framework guarantees.

## Tooling

Use Bun for everything; `node`, `npm` and `npx` may not be installed. Run scripts with `bun file.ts` and binaries with `bunx`.

- Don't run `bun lint` or `bun fmt` yourself: the pre-commit hook does it on staged files. Never use prettier or eslint
- Type check before committing: `bun run check` in `backend/` or `frontend/`, `bun run check:bin` for the CLI
- Frontend tests use Vitest: `cd frontend && bunx vitest run <file>`. Everywhere else: `bun test <file>`
- Whole backend or CLI suite: always `bash scripts/run-with-isolated-tmux.sh bun test --parallel backend/src bin/src`

## Tests

- Test behavior a user or caller would notice. Before adding a test, name the bug it would catch; if another test already catches it, don't add it.
- Don't test fakes, libraries, types, constants or exact wording, and don't write one test per flag or field: use one test for the whole case.
- When you replace or remove a feature, delete its tests in the same PR. Don't adapt them, and don't add tests that the old behavior is gone.
- Keep tests fast: wait for a condition, never a fixed sleep. Use real tmux, git or a server only when a fake would hide the bug.

## Delivering

When you finish a change the user asked for and the checks pass, commit it, push the branch and open a draft PR with the `pr` skill, without asking first. This is a standing request from the user.

- If the branch already has an open PR, push to it. If that PR is merged, start a new branch from `main`.
- Don't open one for questions, plans or mockups.
- Never merge or mark a PR ready unless the user asks.

## Bug fixing

When investigating and fixing a bug, start by reproducing it with a failing test when practical. Write the test against the current broken behavior, confirm it fails, implement the fix, then rerun that test to confirm it passes.

## Testing against tmux

Never run tests or manual checks against the live tmux server: it hosts the user's sessions. When a command touches a real tmux server, run it through `scripts/run-with-isolated-tmux.sh`, which uses a disposable socket and a `/dev/null` config by default:

- `bash scripts/run-with-isolated-tmux.sh bun test backend/src/__tests__/tmux-adapter.test.ts -t BunTmuxGateway`
- `bash scripts/run-with-isolated-tmux.sh bun bin/webmux.js serve --server 6121`

To test with a specific tmux config, set `WEBMUX_ISOLATED_TMUX_CONFIG` to its path.

## Debugging

When you are uncertain about the root cause of an issue, **add extensive debug logging before guessing at a fix**. This is mandatory, not optional.

### The rule

If you are not 100% sure where a bug comes from, do not propose a speculative fix. Instead:

1. **Add `console.log` / `console.debug` statements** at every relevant point in the code path — function entry/exit, variable values, branch decisions, API request/response payloads, WebSocket message contents.
2. **Log enough context** to pinpoint the problem: timestamps, identifiers (worktree name, session id), the actual values vs. what you expected.
3. **Run the code** with the logging in place and read the output.
4. **Only then** propose a fix based on what the logs reveal.
5. **Remove the debug logging** after the fix is confirmed.
