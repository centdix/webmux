# Onboarding: drop `init`, `project add` writes the default config

Plan for simplifying how a repo becomes a webmux project. Remove this file once all four steps have shipped.

## Why

- `webmux init` and `webmux project add` both create `.webmux.yaml`. `init` does it locally with an agent picker. `project add` does it on the server, where claude or codex adapts the starter template.
- webmux no longer runs agents on the user's behalf to write config. The starter template is commented on every option, so it is the reference for both people and agents.
- `webmux serve` with no projects prints only "running at …", so a new user doesn't know what to do next.
- The README and the site still describe `webmux init` and "service health monitoring".

## Decisions

1. **`project add` writes the default config.** On a repo without `.webmux.yaml`, `project add` (CLI or dashboard) writes the commented starter template and registers the project in the same request. It runs no agent, has no async setup phases and needs no polling. Its output says that a default config was created and that you can commit it.
2. **No schema doc.** The default config and its inline comments are the reference. Agents start from the default and tailor it. Keep the template up to date with every supported key.
3. **`init` is removed outright.** No deprecated stub is kept.
4. **Dependency checks move to `serve` and `service install`.** Missing git, tmux or python3, or Bun < 1.3.5, is fatal. Missing `gh`, or `gh` not logged in, is a warning.
5. **The default profile has `yolo: true`.**

## Plan

### 1. `project add` writes the default config; delete agent authoring

Backend:
- `apiAddProject`: when no config exists, write `buildStarterTemplate(...)` to `<root>/.webmux.yaml`, register the project and return. The response is `{ project, createdConfig, configPath }`; `initializing` is removed.
- Delete `buildInitPromptSpec`, `buildInitAgentCommand`, `runInitAgentCommand` and the init stream parsing, along with `authoringAgent` and `projectInitDeps` in `server.ts`.
- Delete `services/project-init-service.ts`, its tests and the `projectInits` route.
- Delete the `buildInitCommand` and `parseInitStreamLine` adapter hooks (claude, codex, opencode, pi) and the `Init*` types in `agents/types.ts`. Before removing anything from `agents/shared.ts`, check whether chat mode uses it.
- Rename what remains of `services/init-authoring.ts` to `services/project-config-template.ts`. It keeps project-name, main-branch and package-manager detection plus the template.
- `defaultAgent` in the template is the first installed agent, in registry order.

Template:
- Make `yolo: true` active in the default profile.
- The header says this is webmux's default config, that every option is documented inline, and that you can trim it and commit it.
- Check that every supported key is present (for example `workspace.ide`) and drop any keys that are no longer read.

API contract (`packages/api-contract`):
- Update the `addProject` response schema.
- Remove `projectInits` and the `ProjectInitState` / `ProjectInitPhase` types.

CLI (`bin/src/project-commands.ts`):
- Remove `awaitProjectSetup` and its polling.
- When a config was created, print:
  ```
  Added myrepo (myrepo) — /path/to/myrepo
  Created a default .webmux.yaml at /path/to/myrepo/.webmux.yaml.
  Review it (every option is documented inline) and commit it so your team shares the setup.
  ```
- `--json` includes `createdConfig` and `configPath`.

Frontend:
- Remove the phase and pending-init UI from `AddProjectForm`, `App`, `WorktreeList`, `project-rail`, `api.ts`, `types.ts` and `utils.ts`.
- After adding a project that had no config, show a toast with the same "created a default config, commit it" message.

### 2. Remove `init`; check dependencies in `serve` and `service install`

- Delete `bin/src/init.ts`. Remove `init` from `commands.ts`, `STANDALONE_COMMANDS`, the dispatch in `webmux.ts`, completions and the tests.
- Add `bin/src/deps.ts` with the checks from decision 4, and call it from `serve` and `service install`.
- Remove the `init` vs `project add` item from `cli-followups.md`.

### 3. Onboarding when `serve` has no projects

Server log at startup when no project is loaded. It also shows in `webmux service logs`:

```
No projects yet. Add one:
  webmux project add /path/to/repo
This writes a default .webmux.yaml (if missing) and starts serving it.
Or click "Add project" at http://localhost:5111.

Want your agent to set it up? Paste this:
  <prompt>
```

If `serve` was launched inside a git repo that has no config, the first suggestion is `webmux project add .`.

Agent prompt (one shared constant used by the server log and the dashboard):

> Set up webmux for this repo. Run `webmux project add .` — it writes a default `.webmux.yaml` whose comments document every option. Then tailor that file to this repo: add command panes for the dev servers (use `PORT=$(webmux port get <label>)` for anything that listens on a port), set `lifecycleHooks.postCreate` to install dependencies, and remove sections that don't apply. Run `webmux help --json` if you need the CLI reference. Summarize what you configured.

Dashboard: `EmptyProjects` shows the same prompt with a copy button next to the add form.

### 4. Docs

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
