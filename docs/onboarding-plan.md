# Onboarding: drop `init`, `project add` writes the default config

Plan for simplifying how a repo becomes a webmux project. It ships as a stack of 8 small PRs; the last one deletes this file.

## Why

- `webmux init` and `webmux project add` both create `.webmux.yaml`. `init` does it locally with an agent picker. `project add` does it on the server, where claude or codex adapts the starter template.
- webmux no longer runs agents on the user's behalf to write config. The starter template is commented on every option, so it is the reference for both people and agents.
- `webmux serve` with no projects prints only "running at …", so a new user doesn't know what to do next.
- The README and the site still describe `webmux init` and "service health monitoring".

## Decisions

1. **`project add` writes the default config.** On a repo without `.webmux.yaml`, `project add` (CLI or dashboard) writes the commented starter template and registers the project in the same request. It runs no agent, has no async setup phases and needs no polling. It never overwrites an existing file.
2. **No schema doc.** The default config and its inline comments are the reference. A test enforces that every key the config parser reads appears in the template.
3. **`init` is removed outright.** No deprecated stub is kept.
4. **Dependency checks move to `serve` and `service install`.** Missing git, tmux or python3, or Bun < 1.3.5, is fatal. Missing `gh`, or `gh` not logged in, is a warning. Checking at `service install` time is valid because the unit file captures the installing shell's `PATH` (`bin/src/service.ts`).
5. **The default profile has `yolo: true`.** Every place that says a default config was created also says agents run without permission prompts.
6. **No "init" left in the code.** Everything that survives gets a name that says what it does (`project-config-template`, `deps`, `ProjectConfigContext`, …). Nothing named `init`/`Init*` stays for project setup.

## What exists today (inventory)

| Area | Init-specific code | Fate |
| --- | --- | --- |
| CLI | `bin/src/init.ts`, `init` in `commands.ts` / `STANDALONE_COMMANDS` / `webmux.ts` / completions | dep checks → `bin/src/deps.ts`, rest deleted |
| CLI | `awaitProjectSetup`, `ProjectSetupPoller` in `project-commands.ts` | deleted |
| Backend | `services/init-authoring.ts` | template + detection → `services/project-config-template.ts`, agent authoring deleted |
| Backend | `services/project-init-service.ts` (`ProjectInitTracker`, `runProjectInit`) | deleted |
| Backend | `server.ts`: `projectInitTracker`, `projectInitDeps`, `authoringAgent`, `apiListProjectInits`, async branch of `apiAddProject` | deleted / rewritten |
| Backend | `buildInitCommand` + `parseInitStreamLine` in `agents/{claude,codex,opencode,pi}.ts`, `Init*` types in `agents/types.ts` | deleted |
| Backend | stream helpers in `agents/shared.ts` (`closeAssistant`, `streamSnapshot`, `emitStatus`, `emitWarning`, `extractTextBlocks`, `extractCommandText`, `truncateText`, `extractStructuredMessage`) | deleted — only init stream parsing uses them; chat has its own parser in `adapters/claude-cli.ts` |
| Backend | `"init"` in `RESERVED_PROJECT_PREFIXES` (`domain/policies.ts`) | removed with the route |
| Contract | `projectInits` path + endpoint, `ProjectInitState` / `ProjectInitPhase`, `initializing` in the add response | removed |
| Frontend | phase / pending-init UI in `App.svelte`, `AddProjectForm.svelte`, `WorktreeList.svelte`, `project-rail.ts`, `api.ts`, `types.ts`, `utils.ts` (`projectInitPhaseLabel`) | deleted |
| Tests | `init-authoring.test.ts`, `project-init-service.test.ts`, init cases in `commands`/`webmux`/`project-commands`/`completions` tests | moved or deleted with their code |
| Docs | README, `site/src/lib/docs.ts`, `DocsPage.svelte`, `docs/cli-followups.md` | updated |

## PR stack

Each PR builds, passes `bun test` + `bun run check`, and leaves the product working. Order matters: `init.ts` still uses agent authoring until PR 4, so the deletions come after it.

### PR 1 — Extract the config template (pure move)

No behavior change. The diff is a move plus renames.

- Create `backend/src/services/project-config-template.ts` with `buildStarterTemplate`, project-name / main-branch / package-manager detection, and their types.
- Rename on the way: `InitProjectContext` → `ProjectConfigContext`, `detectInitProjectContext` → `detectProjectConfigContext`, `InitPackageManager` → `PackageManager`. `InitAgent` becomes plain `AgentKind`.
- `init-authoring.ts` keeps only agent authoring and imports from the new file. Update callers (`server.ts`, `bin/src/init.ts`, `project-init-service.ts`).
- Move the template/detection cases from `init-authoring.test.ts` to `project-config-template.test.ts`.

### PR 2 — Template content + completeness test

- Header: this is webmux's default config, every option is documented inline, trim what you don't need and commit it.
- `yolo: true` active in the default profile.
- Add missing keys (for example `workspace.ide`) and drop keys the parser no longer reads.
- `defaultAgent` is the first installed agent in registry order (fallback `claude`).
- Test: uncomment the whole template, parse it with `adapters/config.ts`, and assert that it parses and that every key the parser reads appears in it. This is what keeps decision 2 true.

### PR 3 — `bin/src/deps.ts`, called from `serve` and `service install`

Additive.

- Move the dependency, Bun-version and `gh auth` checks out of `init.ts` into `bin/src/deps.ts` (`checkDependencies(): { fatal: string[]; warnings: string[] }`, pure and testable with an injected `which`).
- Call it from `serve` and `service install`: print warnings, exit non-zero on fatal.
- `init.ts` calls `deps.ts` too for now, so nothing is duplicated while it lives.

### PR 4 — Remove `webmux init`

Deletion only.

- Delete `bin/src/init.ts`. Remove `init` from `COMMANDS`, `STANDALONE_COMMANDS`, the dispatch in `webmux.ts`, completions and their tests.
- Remove the `init` vs `project add` item from `docs/cli-followups.md`.

### PR 5 — `project add` writes the default config (all surfaces)

The only behavior PR. After it, `project-init-service.ts` and the agent-authoring half of `init-authoring.ts` are unreferenced.

Backend:
- `apiAddProject`: when no config exists, write the template with an exclusive create (`writeFileSync(path, content, { flag: "wx" })`; `EEXIST` means someone else just wrote it, so load that one), register the project and return `{ project, createdConfig, configPath }`.
- Delete `services/project-init-service.ts` + its test, `projectInitTracker`, `projectInitDeps`, `authoringAgent`, `apiListProjectInits` and the `projectInits` route.
- Remove `"init"` from `RESERVED_PROJECT_PREFIXES`.

Contract (`packages/api-contract`):
- New `addProject` response schema. Remove `projectInits`, `ProjectInitState`, `ProjectInitPhase`.

CLI (`bin/src/project-commands.ts`, `commands.ts`):
- Remove `awaitProjectSetup` and its polling.
- When a config was created:
  ```
  Added myrepo (myrepo) — /path/to/myrepo
  Created a default .webmux.yaml (agents run with yolo: true).
  Every option is documented inline — review it and commit it.
  ```
- `--json` includes `createdConfig` and `configPath`. Update the `project` help `json` line (it still says "setup progress goes to stderr").

Frontend:
- Remove the phase / pending-init UI from `App.svelte`, `AddProjectForm.svelte`, `WorktreeList.svelte`, `project-rail.ts`, `api.ts`, `types.ts`, `utils.ts`.
- After adding a project that had no config, show a toast with the same message.

Tests: backend (config written, existing config untouched, concurrent `EEXIST`), CLI output + `--json`, frontend api/toast.

### PR 6 — Delete agent authoring

Deletion only.

- Delete `services/init-authoring.ts` and `init-authoring.test.ts`.
- Remove `buildInitCommand` / `parseInitStreamLine` and their `build*InitCommand` / `parse*StreamLine` implementations from the four adapters, the `Init*` types from `agents/types.ts`, and the stream helpers from `agents/shared.ts` (listed in the inventory).
- Done when `git grep -niE '\binit[A-Z_]|Init[A-Z][a-z]|projectInit|init-authoring' backend bin frontend packages` returns nothing about project setup.

### PR 7 — Onboarding when `serve` has no projects

- Shared constant in `packages/api-contract/src/onboarding.ts` (next to `oneshot.ts`): the agent prompt.
- Server log at startup when no project is loaded (also visible in `webmux service logs`):
  ```
  No projects yet. Add one:
    webmux project add /path/to/repo
  This writes a default .webmux.yaml (if missing) and starts serving it.
  Or click "Add project" at http://localhost:5111.

  Want your agent to set it up? Paste this:
    <prompt>
  ```
  If `serve` was launched inside a git repo that has no config, the first suggestion is `webmux project add .`.
- Agent prompt:
  > Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve` (or `webmux service install`). Run `webmux project add .` — it writes a default `.webmux.yaml` whose comments document every option. Then tailor that file to this repo: add command panes for the dev servers (use `PORT=$(webmux port get <label>)` for anything that listens on a port), set `lifecycleHooks.postCreate` to install dependencies, and remove sections that don't apply. Run `webmux help --json` if you need the CLI reference. Summarize what you configured.
- Dashboard: `EmptyProjects.svelte` shows the same prompt with a copy button next to the add form.

### PR 8 — Docs, and delete this plan

README:
- Quick Start: install, `webmux serve`, then `webmux project add` (or the dashboard, or the agent prompt), then optionally `webmux service install`.
- "One dashboard" section: `project add` is how a repo gets its `.webmux.yaml`.
- Remove `init` from the CLI list.
- Rename "Service Health Monitoring" to "Dev server ports".
- Note that the default profile has `yolo` on.

Site (`site/src/lib/docs.ts`, `DocsPage.svelte`):
- Replace both "Initialize your repo" steps.
- Remove the `init` command entry.
- Fix the prerequisite hints that mention `init`.
- Add a "Set up with your agent" block.

Delete `docs/onboarding-plan.md`.
