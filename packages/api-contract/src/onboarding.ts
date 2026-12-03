/** Prompt a user pastes into their coding agent to set webmux up for a repo. Shown by the
 *  server log when `serve` has no projects and by the dashboard's empty state. */
export const AGENT_SETUP_PROMPT =
  "Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve` (or `webmux service install`). Run `webmux project add .` — it writes a default `.webmux.yaml` whose comments document every option. Then tailor that file to this repo: add command panes for the dev servers (use `PORT=$(webmux port get <label>)` for anything that listens on a port), set `lifecycleHooks.postCreate` to install dependencies, and remove sections that don't apply. Run `webmux help --json` if you need the CLI reference. Summarize what you configured.";
