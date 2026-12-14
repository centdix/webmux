# pi ACP adapter: follow-ups

Points left out of a layer on purpose, to pick up later. See `pi-acp-adapter-plan.md`.

## From layer 1 (`pi-acp-1-core`)

- **Launch contract for layer 3.** The adapter is `packages/pi-acp/src/main.ts`, run by bun. It reads `WEBMUX_PI_CLI` (the `pi` binary, the spec's `cliPathEnv`) and `WEBMUX_PI_EXTENSIONS` (extension files, separated like PATH: the webmux pi extension). The system prompt is the ACP `systemPrompt` of `session/new` and `session/load` (mode `append`), so pi's `AgentAcpSpec` takes `systemPrompt: "session"` and no wrapper.
- **Packaging.** The npm bundle ships no `node_modules`; layer 3 has to make `packages/pi-acp` launchable from the published package (bundle it like the server, or ship it).
- **pi-acp notices not carried over.** pi-acp wrote auto-retry, auto-compaction and extension-error notices as assistant text, and `session_info_update` (title, `_meta.piAcp.queueDepth`). webmux reads none of them as such; the notices belong with layer 2's `notice` work.
- **No `llama.cpp` built-in extension.** The CLI loads `llama.cpp`, `codemode`, `tool-search` and `mcp` as built-ins; the SDK exports only the last three, so chat has no `llama.cpp` provider.
- **Project trust without a UI.** The adapter decides trust as `pi --mode rpc` does (remembered decision, else the `defaultProjectTrust` setting, else untrusted) but does not ask extensions' `project_trust` handlers.
- **Steer at the very end of a run.** A steer that lands after pi's last steering check (between the run's last turn and `agent_settled`) stays in pi's queue and goes out with the next prompt.
- **Prompts are serialized by the adapter**, not queued with pi's `followUp`: an ACP `session/prompt` must answer when its own turn ends.
- **Model restore race in pi.** pi restores a stored session's model only from a provider its background credential check already confirmed; providers registered by extensions (the faux provider, keyless local servers) lose that race. The adapter waits for the check before creating the session; worth reporting upstream.
- **Cost is only unit-tested.** pi's faux provider bills nothing, so the integration tests see `usage_update` without `cost`.
- **No batching of text deltas.** pi-acp merged deltas while the client was slow; the adapter sends one notification per delta.
