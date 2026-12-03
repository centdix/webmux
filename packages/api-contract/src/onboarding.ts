/** Prompt a user pastes into their coding agent to set webmux up for a repo. Shown by the
 *  server log when `serve` has no projects and by the dashboard's empty state. */
export const AGENT_SETUP_PROMPT =
  "Set up webmux for this repo. If the webmux server isn't running, start it with `webmux serve`. Run `webmux project add .`: it writes a default `.webmux.yaml` whose comments document every option. Read those comments and the repo, then tell me what the config lets me set up here, with a concrete suggestion for each. Ask me what I want, wait for my answer, then edit the config accordingly.";
