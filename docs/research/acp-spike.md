# ACP spike: Claude and Codex through ACP adapters (layer 0 of the chat-first plan)

_2026-12-13. Throwaway spike, no PR. Covers the 11 points of "Couche 0 : spike" in [`chat-first-acp-plan.md`](../chat-first-acp-plan.md). Every result below comes from a run on this machine unless marked "not run" or "from source"._

## Setup and versions

| Piece                            | Version                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ACP client SDK used by the spike | `@agentclientprotocol/sdk` **1.9.0** (stable entry point, protocol v1)                                                                                       |
| Claude adapter                   | `@agentclientprotocol/claude-agent-acp` **0.117.1**: bundles SDK 2.14.0, `@anthropic-ai/claude-agent-sdk` 0.3.341 and its own **Claude Code 2.1.341** binary |
| Codex adapter                    | `@agentclientprotocol/codex-acp` **2.14.1**: bundles SDK 2.14.0 and its own **`@openai/codex` 0.177.4**                                                      |
| Installed CLIs                   | `claude --version` → 2.1.346 (Claude Max login); `codex --version` → **0.145.0** (ChatGPT Plus login)                                                        |
| Runtime                          | bun 1.4.5 (client script), node 24.18.0 (adapters), tmux 3.6 on a private socket (`-L acp-spike`)                                                            |

Both adapters negotiated protocol v1. The ACP SDK is at **2.15.0** on npm; SDK 2.x still serves v1 from its stable entry point, and both adapters are built on it, so "SDK 1.0" in the plan is out of date (SDK major ≠ protocol version).

The scripts (`lib.ts`, `p1.ts` … `p11.ts`, `acpctl.ts`) spawn the adapter with `node dist/index.js` over stdio in its own process group, use `ClientSideConnection`, and log every JSON-RPC message in both directions. The throwaway repo is a `git init` with `math.ts`, `README.md` and a `slow.sh` helper. No API key was set; both adapters used the existing logins.

**Which Codex binary.** Unless noted, the Codex adapter ran with `CODEX_PATH` set to the installed codex 0.145. Running the bundled 0.177 against the real `~/.codex` would have applied newer migrations to the user's shared state DB (see point 3, "version skew"). The bundled 0.177 was tested in an isolated `CODEX_HOME`.

Recorded streams are in [`acp-spike-fixtures/`](acp-spike-fixtures/). They are scrubbed: paths became `/workspace/...` and `/home/user`, and emails became `user@example.com`.

---

## 1. Simple turn, tool call, diff: **works**

Ran `initialize` → `session/new` → `session/prompt("Reply with exactly: PONG")`, then a prompt asking the agent to add `sub()` to `math.ts`.

|                      | Claude                                                                                                     | Codex                                                                                                             |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| spawn + `initialize` | ~850 ms                                                                                                    | ~730–1460 ms                                                                                                      |
| `session/new`        | ~1.7 s (SDK init 1.56 s)                                                                                   | ~0.3 s                                                                                                            |
| Turn 1               | `end_turn`, "PONG", first chunk 934 ms                                                                     | `end_turn`, "PONG", first chunk 2.1 s                                                                             |
| Edit turn            | `Bash` (cat) then `Edit`, `kind: "edit"`, `content: [{type:"diff", path, oldText, newText}]` + `locations` | `exec_command` (sed + git diff), then "Editing files" `kind: "edit"` with a `diff` content block, then `git diff` |

Observations:

- Both advertise `loadSession`, `image`, `embeddedContext`, `sessionCapabilities.{resume,list,close,delete,fork,options,title,additionalDirectories,systemPrompt}`, `_meta.steering` and `_meta.sessionRead`.
- `session/new` returns `configOptions`. Claude: `model`, `effort`, `fast`, `ultracode`, `mode` (default/acceptEdits/plan/**auto**/bypassPermissions, current `auto`), `agent`. Codex: `model`, `mode` (read-only/workspace-write/**agent**/agent-full-access, current `agent`), `collaboration_mode` (default/plan). Codex also returns the legacy `models`/`modes`.
- Claude sends the diff in several `tool_call_update`s. The first has the `old_string` snippet only, then the full-file diff. The client must take the latest `content`.
- **Codex sends shell tool calls as `content: [{type:"terminal", terminalId}]` with the output in `_meta.terminal_output_delta` / `_meta.terminal_exit`, even though the client declared `terminal: false`.** The converter has to read those `_meta` fields, or shell output is lost.
- Every `agent_message_chunk` carries a `messageId` (both adapters), so message boundaries can be rebuilt. Codex often sends a commentary message and the final answer in the same turn.
- Prompt responses carry `usage` and `_meta.quota` (per-model token counts). `usage_update` gives context `used`/`size`.

Fixtures: `{claude,codex}-simple-turn.jsonl`, `{claude,codex}-tool-call-diff.jsonl`.

## 2. Permission request, then `session/cancel`: **works**

Mode set through `session/set_config_option` (`mode=default` for Claude, `mode=read-only` for Codex).

- **2a, approve.** Asked to `touch perm-a.txt`, one `session/request_permission` arrived. Claude's options were `allow-once` / `reject`, plus `allow_always` on edits. Codex offered `allow_once` / `accept_execpolicy_amendment` (allow_always) / `cancel` (reject_once). Approving ran the command and the turn ended `end_turn`.
- **2b, cancel while a permission is pending.** Sent `session/cancel`, then answered the pending request with `{outcome:"cancelled"}`, as the spec requires. The prompt resolved `stopReason: "cancelled"` in **24 ms (Claude) / 44 ms (Codex)**. The tool call went to `failed`, the file was not created, and the next prompt worked.
- **2c, cancel while a 25 s command runs.** Result `cancelled` in **18 ms / 26 ms**, and the command's process was killed (its file never appeared).
- Then `Reply AFTER-CANCEL-OK` worked on the same session for both.

Surprises:

- Claude Code refuses `sleep 25 && …` in the foreground ("use Monitor") and moved it to the **background**. The turn then ended `end_turn`. About 24 s later the adapter sent **`agent_message_chunk`s with no `session/prompt` in flight** (the "background command finished" follow-up). The server's projection must accept updates outside a turn.
- In Codex `read-only` mode, `sh slow.sh` ran without a permission prompt, because the sandbox allows it to run and blocks the write.

Fixtures: `*-permission-request.jsonl`, `*-cancel-pending-permission.jsonl`, `*-cancel-running-tool.jsonl`.

## 3. GATE D2, same session id in ACP and TUI: **works (both directions, both agents)**

**Claude.** The ACP `session/new` id `4c655b18-…` _is_ the transcript file `~/.claude/projects/<cwd>/4c655b18-….jsonl` (entries have `entrypoint: "sdk-cli"`).

- In tmux, `claude --resume 4c655b18-…` showed the ACP turn ("ALPHA-ACP" / "OK-ALPHA"). Sent "BETA-TUI" in the TUI, then `/exit`. No new transcript file was created.
- A fresh adapter ran `session/load(4c655b18-…)` in 711 ms. It replayed 4 updates: user ALPHA, agent OK-ALPHA, user BETA-TUI, agent OK-BETA.
- A follow-up ACP prompt, "list every codeword", answered **"ALPHA-ACP, BETA-TUI"**.
- Reverse: a session started with `claude '<prompt>'` in tmux (id taken from the new transcript file) loaded over ACP in 726 ms and replayed. The follow-up answered "GAMMA-TUI".

**Codex.** The ACP session id `01a26d16-…` is the Codex thread id (`rollout-…-01a26d16-….jsonl`, `session_meta.id`; `originator: "webmux-acp-spike"`, `source: "vscode"`).

- `codex resume 01a26d16-…` (installed 0.145) showed the ACP turn. Sent "BETA-TUI", then `/quit`.
- `session/load` took 813 ms and replayed both turns. The follow-up answered "ALPHA-ACP, BETA-TUI".
- Reverse: a TUI-started session loaded in 414 ms, and the follow-up answered "GAMMA-TUI".

**Version skew (Codex).** A session was created by the bundled codex 0.177 adapter in an isolated `CODEX_HOME`, resumed and extended by the installed 0.145 TUI, then loaded again by the 0.177 adapter. All three steps worked ("ALPHA-177, BETA-145"). However, 0.177 migrates `state_5.sqlite` to migration 64, while the user's `~/.codex` is at 42 (0.145). It also creates new DBs (`thread_history_1`, `queue_1`, `turn_metadata_1`) and `thread-writer-locks/`. 0.145 still started on the migrated DB in this test, but that was a single run.

Things the TUI does that ACP does not:

- Both TUIs ask for folder trust on first use. The adapters do not.
- Codex 0.145 shows an "update now" prompt on start. Webmux's terminal mode already lives with these.

Only text turns were round-tripped in the TUI. Tool-call history across the switch is covered by points 4 and 5, which have one caveat for Codex.

## 4. GATE, kill the adapter mid-turn with a permission pending: **works with caveats**

Flow: codeword turn ("KILO"), then a prompt that triggers a permission. The client never answers. SIGKILL the adapter's **process group**, start a fresh adapter, `session/load`, then a new prompt.

|                                                  | Claude                                                                                              | Codex                                                                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| In-flight `session/prompt` on the old connection | rejected "ACP connection closed"                                                                    | same                                                                                                                            |
| Leftover processes after group kill              | none                                                                                                | none                                                                                                                            |
| `session/load`                                   | 757 ms, healthy                                                                                     | 713 ms, healthy                                                                                                                 |
| What the cut turn looks like in replay           | user message, then a `tool_call` "touch killed.txt" with **status `pending` and no further update** | user message, then the commentary message ("I'll create the requested file…"). **The pending tool call is not replayed at all** |
| New prompt after load                            | `end_turn`: "The codeword is KILO; the touch command did not take effect"                           | `end_turn`: "KILO; no, the touch command failed"                                                                                |
| Side effect                                      | `killed.txt` not created                                                                            | not created                                                                                                                     |

**Variant: SIGKILL of the adapter pid only (not its group).**

- Claude: the `claude` child **survived as an orphan** (reparented) for about a second and kept going. It retried the tool, logged two `failed` tool calls ("Tool permission stream closed") into the transcript, then exited. That second writer raced the new adapter's `session/load`; the replay showed those extra failed calls.
- Codex: no orphan was seen. Its `codex-code-mode` helper runs in **its own process group**, so a group kill doesn't reach it directly. It exited on its own here.

Consequences for layer 1:

- (a) D3's "kill the process group" is required, and the server should also wait for the agent child to exit before `session/load`.
- (b) The projection must mark tool calls left `pending`/`in_progress` at the end of a replay as interrupted (Claude). For Codex it can't, because the call is missing. The `turn_interrupted` marker has to come from webmux's own record that a turn was in flight, not from the replay.

Fixtures: `*-kill-mid-permission-run.jsonl`, `*-kill-mid-permission-load.jsonl`.

## 5. `session/load` duration on a long session: **works (Claude); works with a fidelity caveat (Codex)**

Real long transcripts were **copied** (new id, cwd rewritten to the throwaway repo) so the originals were never opened by an agent. No prompt was sent.

| Session                                                                             | Load time (3 runs)                                                | Replayed                                                                                                                                   |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude, 8.5 MB transcript: 7 user prompts, 132 unique tool uses, written by the TUI | 966 / 936 / 850 ms (plus ~0.7–0.85 s spawn and `initialize`)      | **304 updates, 4.4 MiB** of JSON (132 `tool_call` + 132 `tool_call_update`, 27 message chunks, 10 user chunks). All 132 tool uses present. |
| Codex, 6.8 MB rollout: 20 user turns, 274 tool calls, written by an older codex     | 927 / 824 / 1072 ms with bundled 0.177; 1168 / 1132 ms with 0.145 | 132 updates, 256 KiB: 20 user chunks, 76 agent messages, **34 tool calls** (edits, web searches, compactions)                              |

**Codex replay fidelity.**

- In the replay of sessions written by codex 0.145 (or older), **shell commands are missing**. Those rollouts store shell runs as `custom_tool_call "exec"`, and none of the 233 in the long session were replayed. The p1 session written by 0.145 replayed its edit but not its two shell calls.
- A session **written** by the bundled 0.177 replays its shell call ("List files [completed]"), even when 0.145 reads it.
- So history fidelity depends on the codex version that wrote the session.

The wake-up cost of D3 is about **1.5–2 s** (spawn, initialize, load) for these sizes. The Claude replay is large (4.4 MiB for 132 tool calls), so the projection should not push the whole replay to the browser at once.

## 6. Custom system prompt and env vars: **works**

The system prompt was sent as `session/new` `systemPrompt: {mode:"append", content:[{type:"text", text}]}` (in the v1 schema of SDK 1.9). Claude announces append+override; Codex announces append only (sent to Codex as `developerInstructions`).

| Check                                                                                                           | Claude           | Codex                                                    |
| --------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------------------------------- |
| Marker rule followed ("ping" → MARKER-7731)                                                                     | yes              | yes                                                      |
| Env var from the adapter **process env**, seen by the agent's shell (`echo $WEBMUX_SPIKE_PROC`)                 | `proc-env-42`    | `proc-env-42`                                            |
| Per-session env (`_meta.claudeCode.options.env`)                                                                | `session-env-99` | n/a (no per-session env; `CODEX_CONFIG` is process-wide) |
| Rule still applied after `session/load` **without** resending `systemPrompt`, using an unseen trigger ("zebra") | yes              | yes                                                      |
| Rule still applied after **TUI resume** (`claude --resume`, `codex resume`, unseen trigger "quokka")            | **yes**          | **yes**                                                  |

Claude persists the system prompt in the transcript as a `prompt_snapshot` attachment, and Codex in the rollout. So the webmux prompt survives both mode switches without being reinjected. Since there is one adapter per worktree, the webmux env (`WEBMUX_WORKTREE_ID`, `WEBMUX_BRANCH`, …) can simply be the adapter's process env.

## 7. Do hooks fire through the adapter? **Claude: yes. Codex: only once the hooks are trusted.**

Logging hooks were installed in the throwaway repo's `.claude/settings.local.json` (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, Notification) and `.codex/hooks.json` (UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, Stop). Then one turn ran with a permission.

**Claude.**

- These fired: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop. The adapter uses `settingSources: ["user","project","local"]`.
- **Notification did not fire** for the permission. It goes through the SDK `canUseTool`, not a `permission_prompt` notification.
- User-level plugin hooks also run: the user's Stripe plugin `SessionStart` context shows up in the transcript.

**Codex.**

- First run: **nothing fired**. Hooks are a stable feature that is on by default in both 0.145 and 0.177, but project hooks must be _trusted_. The TUI prompts "5 hooks are new or changed… Trust all". Through the app-server, untrusted hooks are skipped **silently**.
- After trusting them once in the TUI (which writes `hooks.state.<path>.trusted_hash` to `~/.codex/config.toml`), a second ACP run fired UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse and Stop.
- Webmux does not write those trust hashes today.

D10 (ignore hook events in chat mode) is therefore needed for Claude, and harmless for Codex. Repo-level hooks _will_ fire in chat mode.

## 8. Parity with today's chat: **works**

| Feature          | Claude                                                                                                                                                                                                                                                                                                                                                                                  | Codex                                                                                                                                                                                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question tool    | `AskUserQuestion` becomes **`elicitation/create`** (form mode: `oneOf` options plus a free-text `_custom` field), _only if_ the client declares `clientCapabilities.elicitation.form`. Otherwise the adapter adds `AskUserQuestion` to `disallowedTools` (from source). Answering `Blue` gave "CHOSEN=Blue".                                                                            | `request_user_input` becomes `elicitation/create` (form, with a "None of the above" option and a note field). **Only available in `collaboration_mode=plan`**: in default mode the model said "The structured input tool is unavailable in Default mode." In plan mode the answer came back as "CHOSEN=blue". |
| Plan mode / exit | `mode=plan`. ExitPlanMode arrives as `session/request_permission` with `toolCall.kind: "switch_mode"`, title "Approve Plan", `rawInput.plan` (markdown) and `planFilePath` under `~/.claude/plans/`. Options: exit-plan-default / -auto / -bypass / reject. Approving sent `current_mode_update` + `config_option_update` (`mode=default`), and the edit then asked its own permission. | `collaboration_mode=plan`. Exit arrives as `request_permission` `kind: "switch_mode"`, "Implement this plan?", `rawInput.plan`, options implement_plan / revise_plan. Then `config_option_update` (`collaboration_mode=default`) and the edits ran. No ACP `plan` update was emitted.                         |
| Image attachment | A 16×16 red PNG as an `image` content block gave "Red"                                                                                                                                                                                                                                                                                                                                  | "Red"                                                                                                                                                                                                                                                                                                         |
| Slash commands   | `available_commands_update` lists **74**: the user's skills and plugins, plus `/compact /context /model /effort /mcp /plugin /usage /init /review…`. `*` marks commands that take input. TUI-only built-ins such as `/clear` and `/resume` are absent.                                                                                                                                  | **20**: `/plan /mcp /skills /status /review /review-branch /review-commit /compact /goal /rename /logout` plus skills as `/$name`                                                                                                                                                                             |

Fixtures: `claude-ask-user-question.jsonl`, `codex-request-user-input.jsonl`, `*-exit-plan-mode.jsonl`, `*-image-prompt.jsonl`.

## 9. `webmux pane add` from an ACP session: **not run (analysis only)**

From `bin/src/worktree-commands.ts` and `backend/src/services/worktree-pane-service.ts`:

- **Server:** the CLI picks the live webmux port from the instance registry (or `WEBMUX_PORT`). This works from any process.
- **Worktree:** `$WEBMUX_WORKTREE_ID` wins. Otherwise the CLI uses the current git branch of `process.cwd()`. An adapter-spawned agent runs with cwd set to the worktree, so the branch fallback already works. Point 6 showed the adapter's env reaches the agent's shell, so the server can also pass `WEBMUX_WORKTREE_ID` explicitly. This is safer after a branch checkout or a detached HEAD.
- **Placement is what fails.** `readWindowPanes` needs the worktree's tmux window and an agent slot. `findAgentSlot` falls back to pane index 0, so any pane will do. With no window, which is chat mode without profile panes, the request gets **409 "has no open tmux window"**.

So identification works as is, and the gap is exactly the one layer 2 / D7 plans (create the window on the first `pane add`). It was not run against an isolated webmux server.

## 10. Claude subscription accounting via the Agent SDK: **established from docs**

- [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) (last updated 2026-10-30) says: "when you're signed in with your Claude plan, the Claude Agent SDK and `claude -p` still draw from your subscription limits."
- The same article's 2026-06-15 update says Anthropic "paused the previously-announced changes to Claude Agent SDK usage". The announced change was a separate monthly Agent SDK credit; for now SDK, `claude -p` and third-party app usage count against the plan like interactive use.
- 2026-10-07: Max, Ultra and Team plans include monthly API credits. They apply only with an API key from a linked Console org, not with plan sign-in.
- [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance): advertised Pro/Max/Ultra limits "assume ordinary, individual usage of Claude Code and the Agent SDK". OAuth is for "ordinary use of Claude Code and other native Anthropic applications". Third parties may not "offer Claude.ai login into their own applications, or … route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users". The same page allows "an end user … signing in to the unmodified Claude Code binary with their own Claude subscription".
- Observed: the adapter's transcript entries record `api-request-route: {credential: "login"}`, and its auth status reported "Claude Max". The adapter runs the unmodified bundled Claude Code binary under the user's own login.

Conclusion:

- Today, usage through the adapter counts against the subscription the same way as interactive use. The docs don't describe any separate meter for it.
- Webmux driving the user's own login on the user's own machine matches the "own subscription, unmodified binary" case. Offering it to _other_ users on their behalf would not.
- The paused SDK-credit change could come back, so this should be re-checked before layer 4.

## 11. Latency, streaming, 3 in parallel: **works**

Prompt: "integers 1..120 separated by spaces", 371 chars, no tools.

|                                                | Claude                                                                       | Codex (gpt-5.6-sol, xhigh, from user config)                            |
| ---------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Cold adapter: spawn + initialize + session/new | 1.87 s                                                                       | 0.85 s                                                                  |
| Time to first chunk                            | 557 ms                                                                       | 2.16 s (includes reasoning)                                             |
| Total turn                                     | 2.26 s                                                                       | 6.49 s                                                                  |
| Streaming                                      | 30 chunks, ~231 chars/s                                                      | 239 chunks (token-sized), ~87 chars/s                                   |
| 3 adapters started and prompted in parallel    | startup 2.1 s each; first chunk 0.70–0.97 s; 231–243 chars/s; all `end_turn` | startup 1.4–1.5 s; first chunk 1.8–1.9 s; 88–90 chars/s; all `end_turn` |
| 3 sessions in **one** adapter in parallel      | first chunk 0.55–0.61 s, no crosstalk                                        | first chunk 2.4 / 3.3 / 3.5 s (some serialization), no crosstalk        |
| RSS per adapter process tree                   | ~305 MB; **~635 MB with 3 sessions** (one `claude` process per session)      | ~305 MB; ~393 MB with 3 sessions (one app-server)                       |

In parallel, each run's streaming rate matched its single-session rate, and no updates crossed between sessions. Memory, about 300 MB per idle-able adapter, is the main cost, which supports D3's idle shutdown.

---

## Go / no-go

**Gate point 3 (D2, same session id): GO.**

- For both agents the ACP session id is the TUI's session id.
- ACP → TUI → ACP and TUI → ACP both kept the full conversation; the follow-up prompts recalled codewords from both sides.
- This held across codex 0.177 (adapter) and 0.145 (TUI).

**Gate point 4 (kill mid-turn with a pending permission): GO with caveats.**

- After a process-group kill, both sessions loaded in under 1 s, stayed healthy and took a new prompt. The cut action did not run.
- The cut turn looks different per adapter: Claude replays a tool call stuck at `pending`, Codex drops it.
- Killing only the adapter pid left a Claude orphan that wrote to the transcript.

Other points: 1, 2, 6, 8, 11 work. 5 works, with Codex shell-call history missing for sessions written by codex ≤ 0.145. 7: Claude hooks fire, Codex hooks fire only once trusted. 9: not run (analysis). 10: established from docs.

## What should change in the plan

1. **D1, bundled agent binaries.**
   - Both adapters ship their own CLI: Claude Code 2.1.341 and codex 0.177.4. Installed are claude 2.1.346 and **codex 0.145**.
   - "Pinned adapter from `node_modules`" therefore also pins the _agent_ version for chat mode. The TUI in terminal mode uses whatever is on PATH.
   - For Codex this is a real skew: 0.177 migrates the shared `~/.codex/state_5.sqlite` (42 → 64 migrations) and adds new DBs. Pick one:
     - (a) run the adapter with `CODEX_PATH` / `CLAUDE_CODE_EXECUTABLE` set to the installed CLIs (Claude requires ≥ 2.1.328), or
     - (b) launch the terminal-mode TUI from the same bundled binary.
   - Option (b) also fixes the Codex shell-history gap of point 5. The plan should name the choice and check the CLI version at startup.
2. **"SDK TS 1.0" → SDK 2.x, protocol v1.** Current adapters build on SDK 2.14. Use SDK ≥ 2.x on its stable (v1) entry point.
3. **D3, cleanup.** Spawn the adapter `detached` and kill the process group. Wait for the agent child to exit before `session/load`. Codex's `codex-code-mode` helper runs in its own process group: verify it dies with the app-server, or track it.
4. **D4 / `turn_interrupted`.** Don't infer the interruption from the replay (Codex drops the pending call). Keep "turn in flight" in webmux's own state, and on load turn any leftover `pending`/`in_progress` tool call (Claude) into an interrupted block.
5. **Layer 1 converter.**
   - Handle Codex's `terminal` content plus `_meta.terminal_output_delta`/`terminal_exit`.
   - Take Claude's latest diff `content`.
   - Group chunks by `messageId`.
   - Accept `session/update` outside a turn (Claude background tasks).
   - Declare `elicitation: {form: {}}`, and add `elicitation/create` to the contract next to `permission_request`. Without it Claude's `AskUserQuestion` is disabled.
   - Treat `request_permission` with `kind: "switch_mode"` as the plan-approval card.
6. **D9, modes.** Defaults come from user config: Claude starts in `auto`, Codex in `agent`. Exposing `configOptions.mode` is enough. Bypass is `bypassPermissions` (Claude) / `agent-full-access` (Codex). Codex's question tool needs `collaboration_mode=plan`, so expose that option too.
7. **D10, hooks.** Claude repo hooks fire in chat mode, so D10 stays required. Claude's `Notification` (permission) hook does not fire; the permission comes over ACP. Codex hooks need a trusted hash in `~/.codex/config.toml`, and both TUI and ACP need it.
8. **Session loads are heavy.** Claude's replay was 4.4 MiB for 132 tool calls. Page the projection to the browser, or use `_session/read`, which both adapters advertise as a read-only history read that doesn't take the writer lock. That could also serve the "show the disk transcript first" fallback.
9. **Memory.** Claude costs ~300 MB per _session_ (one CLI process each). D3's idle shutdown matters, and "one adapter per worktree" costs about the same as one multi-session adapter for Claude.

## Not verified

- Point 9 was not run.
- Concurrent writers (TUI and adapter on the same session at once) were not tested, because the plan forbids it.
- Claude's `AskUserQuestion` without the `elicitation` capability was read from source, not run.
- Codex 0.145 starting on a DB migrated by 0.177 was seen once; there was no broader compatibility test.
- Behaviour on an untrusted folder for Codex project config beyond hooks.
- Subagents, MCP servers passed by the client, `/compact` over ACP, steering.
- Streaming numbers are single samples on one machine.
- Throwaway sessions from the spike remain in `~/.claude/projects/-tmp-…-acp-spike-repo/` and `~/.codex/sessions/2026/12/13/`. They are harmless and can be deleted.
