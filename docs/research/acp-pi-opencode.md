# Chat mode (ACP) for Pi and OpenCode

_Spike, 2026-12-13, against the ACP stack (`acp-1` … `acp-4-default-on`). Probed with opencode-ai 1.19.6, pi-acp 0.0.36 and pi 0.73.1, using a raw ndjson JSON-RPC client._

## TL;DR

- **OpenCode is easy and ready.** `opencode acp` is native: there's no adapter package and nothing to pin. Session ids are the TUI's (`ses_…`, visible in `opencode session list`), so the chat-to-terminal switch keeps working with `opencode --session <id>`. It advertises `loadSession`, `resume`, `fork`, `list` and `close`, plus `model` and `mode` (build/plan) config options. Permission requests work.
- **Pi works, with caveats.** `pi-acp` is a community 0.0.x adapter that we'd pin as a backend dependency. Session ids are pi's own, so `pi --session <id>` resumes them. It has **no permission model**: in chat, Pi just runs its tools, the same as its TUI today. I couldn't test a turn because there's no Pi auth on this box; `session/new` fails with `Authentication required`.
- **Neither one honours ACP `session/new.systemPrompt`**, which is how we hand Claude and Codex the webmux prompt. Each needs the prompt passed the way its TUI launch already does it (details below).
- The ACP stack is already shaped around `AgentAdapter.acp`. The work is mostly **widening the hard-coded `"claude" | "codex"` unions** and making `AgentAcpSpec` describe how to launch the adapter, rather than assuming "npm package + CLI path env var".

## What the probes showed

|                                 | OpenCode (`opencode acp`)                                                                                | Pi (`pi-acp`)                                                                                        |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Launch                          | the agent CLI itself, `opencode acp`                                                                     | `bun node_modules/pi-acp/dist/index.js`, which spawns `pi --mode rpc --no-themes [--session <path>]` |
| CLI path override               | n/a                                                                                                      | `PI_ACP_PI_COMMAND`                                                                                  |
| Auth                            | uses existing login (`authMethods: opencode-login`)                                                      | uses existing pi login; errors on `session/new` when there is none                                   |
| Session id = TUI id             | ✅ `ses_…`, shared DB                                                                                    | ✅ from pi's session-file header                                                                     |
| load / resume / fork            | ✅ / ✅ / ✅                                                                                             | ✅ / – / –                                                                                           |
| Permissions                     | ✅ `session/request_permission` (once/always/reject) when config says `ask`                              | ❌ none, tools just run                                                                              |
| `systemPrompt` on `session/new` | ❌ ignored (tested)                                                                                      | ❌ not in source; spawn args are fixed                                                               |
| System prompt that works        | `OPENCODE_CONFIG_CONTENT={"instructions":[<file>]}` ✅ tested over ACP                                   | `PI_ACP_PI_COMMAND` → generated wrapper adding `--append-system-prompt` and the webmux extension     |
| Yolo                            | no bypass mode advertised; `OPENCODE_CONFIG_CONTENT={"permission":"allow"}` (what `--auto` does)         | n/a (no permissions)                                                                                 |
| Config options                  | `model`, `mode` (build/plan)                                                                             | thinking level and model (from source)                                                               |
| Tool calls                      | kind/title/locations/rawInput/content ✅. `write`/`edit` send **no ACP `diff` content**, only `rawInput` | diffs supported according to its README                                                              |
| Extras                          | `usage_update`, `available_commands_update`                                                              | steering through a `_meta` extension, slash commands                                                 |

## Changes needed (all on top of `acp-4-default-on`)

### Backend

1. **`AgentAcpSpec` → launch strategy** (`agents/types.ts`, `adapters/acp-process.ts`):
   - `{ kind: "package", adapterPackage, adapterEntry, cliPathEnv, minCliVersion }` for claude, codex and pi
   - `{ kind: "cli", args: ["acp"], minCliVersion }` for opencode
   - `yoloMode: string | null`, since opencode and pi have no bypass mode to select
   - a per-agent hook `acpLaunchEnv({ systemPromptPath, yolo, worktreePath }) → env`. For opencode it returns `OPENCODE_CONFIG_CONTENT` (instructions, plus `permission: "allow"` when yolo). For pi it writes the wrapper and returns `PI_ACP_PI_COMMAND`. Reuse the existing builders in `agents/opencode.ts` and `agents/pi.ts` so TUI and chat stay identical (DRY).
   - Skip `systemPrompt` on `session/new` when the agent takes it through env, so it isn't sent twice.
2. **`isAdapterGroup`** only matches `args.includes("@agentclientprotocol")`. It would never kill `opencode acp` or `pi-acp` groups left over from a crash. It needs a per-spec marker.
3. **Widen the chat-agent unions**: `AgentChatAgentSchema` (api-contract), `resolveAcpChatAgent` and `conversationProvider`/`buildAgentConversationMeta` (`acp-worktree-target.ts`), `chatAgentOf` and the refresh-terminal branch (`lifecycle-service.ts`), and `WorktreeConversationMeta` (`domain/model.ts`). Two options for the meta: add `opencode`/`pi` provider variants with a `sessionId`, or collapse everything to a generic `{ provider: agentKind, sessionId }`. **I'd go with the generic one**, because the claude/codex split here only exists for the old non-ACP chat code.
4. **Copy**: `CANNOT_CHAT_MESSAGE` and the `project-context.ts` "Claude or Codex" message. Better still, build the text from the agents that have `acp`.
5. **Dependency**: add `pi-acp` pinned exactly in `backend/package.json`. OpenCode needs nothing.

### Projection

6. OpenCode `edit`/`write` tool calls carry no `diff` block. If we want diffs in chat for OpenCode, add a fallback that builds one from `rawInput` (`filePath` + `content` / `oldString`/`newString`). Without it, they render as a plain tool call with its text output, which is acceptable for v1.
7. Record fixtures (`__tests__/fixtures/acp/opencode-*.jsonl`, `pi-*.jsonl`) like the claude/codex ones: a tool call, a permission (opencode), and a cancel mid-tool.

### Frontend / CLI

8. `frontend/src/lib/agent-capabilities.ts:16` falls back to `agentName === "codex" || "claude"`. It should read capabilities instead. The chat UI itself is agent-agnostic.
9. CLI: `webmux mode` / `--mode` only need the error text and help updated. The parsing is generic. Add e2e coverage that `webmux mode <wt> chat` works for an opencode profile.

### Pi-specific caveat to decide

- **No permissions in chat.** Pi's TUI doesn't ask either, so this isn't a regression. But in chat the user can't see anything coming before a tool runs. I'd ship it and note it in the UI (for example, no permission-mode selector for Pi).
- pi-acp is pre-1.0 and community-maintained, so pin it and expect breakage on bumps.

## Proposed delivery

Stacked on `acp-4-default-on`:

1. `acp-5-launch-spec`: generalize `AgentAcpSpec` (package/cli, per-agent env, nullable yolo, kill marker) and widen the unions to a generic conversation meta. No new agent yet, and claude/codex are unchanged.
2. `acp-6-opencode`: OpenCode chat, with fixtures, a capabilities fix and the CLI text.
3. `acp-7-pi`: Pi chat through pinned `pi-acp` and the wrapper. Needs a pi login (or API key) on the box for a manual test.
4. (optional) diff fallback for OpenCode edits.
