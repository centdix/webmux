# pi ACP adapter: follow-ups

Points left out of a layer on purpose, to pick up later.

## From layer 1 (`pi-acp-1-core`)

- **Launch contract for layer 3.** The adapter is `packages/pi-acp/src/main.ts`, run by bun. It reads `WEBMUX_PI_CLI` (the `pi` binary, the spec's `cliPathEnv`) and `WEBMUX_PI_EXTENSIONS` (extension files, separated like PATH: the webmux pi extension). The system prompt is the ACP `systemPrompt` of `session/new` and `session/load` (mode `append`), so pi's `AgentAcpSpec` takes `systemPrompt: "session"` and no wrapper.
- **`session_info_update` not carried over.** pi-acp sent the session title and `_meta.piAcp.queueDepth`; webmux reads neither. (Its retry, compaction and extension-error notices are layer 2's.)
- **Project trust without a UI.** The adapter decides trust as `pi --mode rpc` does (remembered decision, else the `defaultProjectTrust` setting, else untrusted) but does not ask extensions' `project_trust` handlers.
- **Steer at the very end of a run.** A steer that lands after pi's last steering check (between the run's last turn and `agent_settled`) stays in pi's queue and goes out with the next prompt.
- **pi version.** The adapter does not check pi's version: the backend's `minCliVersion` (1.10.0, set in layer 3) does before launch.
- **Edit diffs on replay** come from the stored patch, so they show the changed hunks, not the whole file as the live diff does.
- **Prompts are serialized by the adapter**, not queued with pi's `followUp`: an ACP `session/prompt` must answer when its own turn ends.
- **Model restore race in pi.** pi restores a stored session's model only from a provider its background credential check already confirmed; providers registered by extensions (the faux provider, keyless local servers) lose that race. The adapter waits for the check before creating the session; worth reporting upstream.
- **Cost in the adapter's tests is only unit-tested.** pi's faux provider bills nothing, so its integration tests see `usage_update` without `cost`. The backend's `pi-tool-call.jsonl` has one: its recording extension sets a cost on each reply at `message_end`.
- **No batching of text deltas.** pi-acp merged deltas while the client was slow; the adapter sends one notification per delta.

## From layer 2 (`pi-acp-2-commands-ui`)

- **Notice meta.** `agent_message_chunk` with `_meta.webmux.notice = { severity, customType? }` (severity `info` | `warning` | `error`; `customType` for an extension's custom message). The projection turns it into a `notice` item. Custom messages replay on `session/load`; notifications, extension errors (and the user's extensions that failed to load, sent once a new or loaded session is announced, not a resumed one, whose chat already shows them), retries and compaction notices are live only. A failed compaction fails its turn (layer 1) rather than adding a notice. ACP's own `notice` update would need the `session.notices` client capability and is live-only, so it does not fit custom messages.
- **Editor prefill is not shown.** `ctx.ui.editor(title, prefill)` sends the prefill as the field's JSON Schema `default`; webmux's elicitation form ignores `default`, and it has no multi-line field.
- **Usage after `/compact`.** pi does not know the context size right after a compaction, so the composer keeps the old usage until the next reply.
- **Skill commands are always offered**, even when pi's `enableSkillCommands` hides them in the TUI: a prompt expands `/skill:name` either way.
- **Built-in commands.** Only `/compact` is the adapter's own. pi-acp also had `/session`, `/name`, `/export`, `/steering`, `/follow-up`, `/autocompact` and `/changelog`.
- **Commands are sent once**, after `session/new` / `session/load` / `session/resume`: commands an extension registers later (or after a reload) are not advertised.
- **Extension commands cannot change sessions.** `ctx.waitForIdle`, `ctx.navigateTree` and `ctx.reload` work as in `pi --mode rpc`; `ctx.newSession`, `ctx.fork` and `ctx.switchSession` answer `{ cancelled: true }`, since the ACP session is the one webmux opened.
- **Tool calls held by a dialog.** pi-acp showed the running tool calls as `pending` while an extension dialog was open (a `tool_call` hook asking for approval). The adapter does not.
- **A cancel dismisses dialogs until the next turn**, including those an extension opens outside a turn (from a timer or an event) in between.
- **Dialogs before the `session/new` answer.** A dialog an extension opens in `session_start` goes out before the client knows the session.

## From layer 3 (`pi-acp-3-switch`)

- **Docker sandbox.** Chat over ACP only runs for host-runtime worktrees (`resolveAcpChatAgent`), so the adapter never has to find a container's pi; a sandboxed pi worktree stays in the terminal, as with `pi-acp`.

## From layer 4 (`pi-acp-4-subagents`)

- **Contract with `agents.ts`** (pi-config, branch `personal`): `subagent:start { toolCallId, id, name, model? }`, `subagent:event { toolCallId, id, event }` (the child's parsed RPC event), `subagent:end { toolCallId, id, state, report }` on `pi.events`. `test/fixtures/subagents-extension.ts` copies it. Each subagent is an ACP child session (the client's `subagents` capability) with the agent's `name` as its title and its `model` pattern as its description; `agent_start` stays a plain tool call next to it. One that ends `failed` is idle with `stopReason: "error"` and its report as the error, a `stopped` one is `cancelled`; its report is otherwise its last message. `test/record/background-subagent.ts` re-records `pi-background-subagent.jsonl`.
- **No card after a reload** (a resume after an idle stop keeps the chat, card included). A replayed `agent_start` is a plain tool call: its child session is live only. The report stays visible in the "agent-done" notice (layer 5).
- **Only the child's text, thinking and tool calls** are shown; its retries, compactions and custom messages are dropped.
- **Child edit diffs** come from a snapshot the adapter takes when the child's `tool_execution_start` reaches it, which may be after the child wrote the file; the stored patch is the fallback.
- **A subagent stopped by the session's shutdown** sends no `subagent:end` (the session is gone).
- **The adapter stays up while a background subagent works** (Claude's too): webmux's idle stop waits for its report. A server restart or crash ends it as interrupted.
