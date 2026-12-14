# pi ACP adapter: follow-ups

Points left out of a layer on purpose, to pick up later. See `pi-acp-adapter-plan.md`.

## From layer 1 (`pi-acp-1-core`)

- **Launch contract for layer 3.** The adapter is `packages/pi-acp/src/main.ts`, run by bun. It reads `WEBMUX_PI_CLI` (the `pi` binary, the spec's `cliPathEnv`) and `WEBMUX_PI_EXTENSIONS` (extension files, separated like PATH: the webmux pi extension). The system prompt is the ACP `systemPrompt` of `session/new` and `session/load` (mode `append`), so pi's `AgentAcpSpec` takes `systemPrompt: "session"` and no wrapper.
- **pi-acp notices not carried over.** pi-acp wrote auto-retry, auto-compaction and extension-error notices as assistant text, and `session_info_update` (title, `_meta.piAcp.queueDepth`). webmux reads none of them as such; the notices belong with layer 2's `notice` work.
- **Project trust without a UI.** The adapter decides trust as `pi --mode rpc` does (remembered decision, else the `defaultProjectTrust` setting, else untrusted) but does not ask extensions' `project_trust` handlers.
- **Steer at the very end of a run.** A steer that lands after pi's last steering check (between the run's last turn and `agent_settled`) stays in pi's queue and goes out with the next prompt.
- **pi version.** The adapter does not check pi's version: the backend's `minCliVersion` (1.10.0, set in layer 3) does before launch.
- **Custom messages on replay.** Displayed custom messages (`agent-done`, `task-done`, ...) are not replayed by `session/load` yet; layer 2's notices should be, live and on replay.
- **Edit diffs on replay** come from the stored patch, so they show the changed hunks, not the whole file as the live diff does.
- **Extensions that fail to load** (the user's, not webmux's) are only logged to stderr; layer 2 should show them as notices.
- **Prompts are serialized by the adapter**, not queued with pi's `followUp`: an ACP `session/prompt` must answer when its own turn ends.
- **Model restore race in pi.** pi restores a stored session's model only from a provider its background credential check already confirmed; providers registered by extensions (the faux provider, keyless local servers) lose that race. The adapter waits for the check before creating the session; worth reporting upstream.
- **Cost is only unit-tested.** pi's faux provider bills nothing, so the integration tests see `usage_update` without `cost`.
- **No batching of text deltas.** pi-acp merged deltas while the client was slow; the adapter sends one notification per delta.

## From layer 2 (`pi-acp-2-commands-ui`)

- **Notice meta.** `agent_message_chunk` with `_meta.webmux.notice = { severity, customType? }` (severity `info` | `warning` | `error`; `customType` for an extension's custom message). The projection turns it into a `notice` item. Custom messages replay on `session/load`; notifications, extension errors, retries and compaction notices are live only. ACP's own `notice` update would need the `session.notices` client capability and is live-only, so it does not fit custom messages.
- **Editor prefill is not shown.** `ctx.ui.editor(title, prefill)` sends the prefill as the field's JSON Schema `default`; webmux's elicitation form ignores `default`, and it has no multi-line field.
- **Built-in commands.** Only `/compact` is the adapter's own. pi-acp also had `/session`, `/name`, `/export`, `/steering`, `/follow-up`, `/autocompact` and `/changelog`.
- **Commands are sent once**, after `session/new` / `session/load`: commands an extension registers later (or after a reload) are not advertised.
- **No command context actions.** Extension commands get pi's defaults for `ctx.newSession`, `ctx.fork`, `ctx.switchSession`, `ctx.navigateTree`, `ctx.reload` and `ctx.waitForIdle` (they do nothing).
- **Tool calls held by a dialog.** pi-acp showed the running tool calls as `pending` while an extension dialog was open (a `tool_call` hook asking for approval). The adapter does not.
- **Dialogs before the `session/new` answer.** A dialog an extension opens in `session_start` goes out before the client knows the session.
