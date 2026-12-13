# ACP (Agent Client Protocol): where it stands in December 2026, for Claude, Codex and Pi

_Research notes, 2026-12-12. Package versions and repo stats come from npm and the GitHub API today. Feature lists come from each adapter's README._

## TL;DR

- **ACP has become the de-facto standard between an editor or app and a coding agent.** The Rust and TypeScript SDKs reached 1.0 in June 2026. The official registry has 40+ agents, and GitHub Copilot joined in November. v2 reached **Preview** on 2026-11-20. Thoughtworks Radar (Nov 2026) places it in **Assess**.
- **Claude and Codex still have no native ACP.** Both work through adapters that now live in the official `agentclientprotocol` GitHub org, not Zed's. Both adapters are very active: each published a release today. Anthropic closed the "native ACP" request (#6686, ~440 👍) as _not planned_ without commenting.
- **Claude (`claude-agent-acp`)** is the most mature: it's built on the Claude Agent SDK and has broad feature coverage. **Codex (`codex-acp`)** is built on the Codex app-server and is also rich, with some Codex-specific extensions. **Pi (`pi-acp`)** is a community project that calls itself an MVP, with real gaps.

## The protocol

| When         | What happened                                                                                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Aug 2025     | Zed launches ACP. Gemini CLI is the reference agent; Claude Code works through Zed's SDK adapter.                                                                                                                                       |
| Mar 9 2026   | ACP Registry released (with JetBrains); session list and session info stabilized                                                                                                                                                        |
| Apr 22 2026  | `session/resume` stabilized (no history replay; proxies can build `session/load` on top of it). A Transports Working Group forms to handle remote transports (WebSocket/HTTP).                                                          |
| Jun 25 2026  | Rust and TypeScript SDKs reach **1.0**                                                                                                                                                                                                  |
| Jun 2026     | Request cancellation, message IDs, usage updates and session delete stabilized                                                                                                                                                          |
| Jul 2026     | v2 Draft published; elicitation stabilized                                                                                                                                                                                              |
| Sep–Oct 2026 | Tool call names, session compaction and session notices stabilized                                                                                                                                                                      |
| Nov 20 2026  | **v2 Preview.** Subagent sessions and plan operations become baseline. Adds background-work reporting, item-level cancel, replay and retry rules for reconnects, and a stricter wire format (no JSON-RPC batches, no null request ids). |
| Dec 2026     | Auth status and client-set session titles stabilized                                                                                                                                                                                    |

What ACP covers today: sessions (new, load, resume, list, fork, close), streamed message chunks, tool calls with kind, diffs and locations, permission requests, plans and todos, the agent's slash command list, model, mode and config options, MCP servers passed in by the client, terminals, subagents, and usage.

## Claude: `@agentclientprotocol/claude-agent-acp`

- **v0.117.1, published 2026-12-12.** 2.9k stars, 166 open issues. A `preview` channel publishes every push to main.
- Built on the **Claude Agent SDK** and drives your installed `claude` CLI. Requires Claude Code ≥ 2.1.328, so it tracks upstream closely.
- **Supports:** permission requests (with an extension for editable choices that persist), custom slash commands, `/mcp` and `/plugin`, client MCP servers, subagent transcripts, images, @-mentions, edit review and diffs, interactive and background terminals, session load with replay, and on v2: resume, fork and list.
- **Gaps:** steering only works on v1. v2 needs absolute paths for stdio MCP server commands. Some commands Claude refuses in SDK mode have to be rebuilt through the SDK control API (`/mcp …`). The original Zed launch post admits the adapter can only offer what the SDK exposes, and asks Anthropic to bring the SDK to parity with the TUI.
- The old `@zed-industries/claude-code-acp` package (0.16.2) has been superseded.

## Codex: `@agentclientprotocol/codex-acp`

- **v2.14.1, published 2026-12-12.** 628 stars, 195 open issues. The old `@zed-industries/codex-acp` (0.16.0) is superseded.
- Starts the **Codex app-server** and translates between it and ACP.
- **Supports:** approval and sandbox modes as session options, permission requests, `/status /mcp /skills /goal /review /review-branch /review-commit /compact /logout` plus skills, client MCP servers (stdio, HTTP, or over ACP), images, session load, fork and read-only history, and auth via ChatGPT login, API key, or a custom gateway.
- **Gaps:** a chat can't be resumed with a different model provider. On v1, subagents need an opt-in, otherwise they show up as plain tool calls. Goal, async tasks and rewind are adapter-specific extensions the README calls "AIR", not standard ACP.

## Pi: `pi-acp` (svkozak, community)

- **v0.0.36, published 2026-12-09.** 818 stars, 47 open issues. Calls itself an "MVP, expect minor breaking changes". Several forks exist (`@geohar/pi-acp` adds subagent plans; another embeds the pi SDK directly).
- **Supports:** streaming, tool calls with diffs, session load (reattaches to pi's session files, and the session can be resumed from either pi or the ACP client), prompt templates, skills and extension slash commands, `/compact`, mid-turn steering (through a pre-standard extension), and context usage.
- **Gaps:** **no general permission model.** Only pi extension dialogs show up as prompts. MCP servers are accepted but not passed to pi. No separate thought stream. `/model` and `/clear` are not implemented. No file or terminal delegation to the client.

## Commentary and news

- **Zed, "ACP progress report"** (Oct 2025): Claude Code worked through Zed's SDK adapter, Codex was still in progress, and clients existed for Neovim, Emacs, marimo and others.
- **Thoughtworks Tech Radar vol. 35** (Nov 2026): ACP is in **Assess**. It's framed as "LSP for agents", the client-to-agent counterpart of MCP, which makes the agent harness swappable.
- **AlternativeTo** (Nov 30 2026): coverage of the v2 Preview.
- **Paseo / Antigravity adapter post** (Product Hunt): a practitioner argues that ACP defines the wire protocol but not the product behaviour a multi-agent controller needs. Mode names differ between agents (Antigravity has no plan mode), MCP declarations come in different shapes, and an admission queue was needed when many sessions start at once.
- **anthropics/claude-code#6686** ("Add ACP support"): closed as not planned in Feb 2026 by the stale bot, then locked, with no staff reply.

## What it means for webmux

1. **One ACP client could replace our per-agent chat code**: `claude -p` runs, our direct Codex app-server use, and transcript parsing. It would also add Pi and the other registry agents. The adapters are maintained by others and track upstream within days.
2. **What we'd get with ACP:** structured permissions (Claude and Codex), plans and todos, slash command lists, subagents, and resume, load and fork. That covers most of what the "web chat by default" idea needs.
3. **What still needs the terminal:** anything the SDK or app-server doesn't expose (TUI-only commands and new interactive flows until the adapter catches up), and Pi permissions. The planned "switch to terminal" mode, which resumes the same session in the TUI, covers these.
4. **Risk:** v2 is Preview and still changing. Building on v1 (stable, SDK 1.0) and adding v2 features as they land is the safer path. And because the adapters release daily, we'd want to pin their versions.

## Sources

- https://agentclientprotocol.com/updates
- https://zed.dev/acp
- https://zed.dev/blog/claude-code-via-acp
- https://zed.dev/blog/codex-is-live-in-zed
- https://zed.dev/blog/acp-progress-report
- https://github.com/agentclientprotocol/claude-agent-acp
- https://github.com/agentclientprotocol/codex-acp
- https://github.com/svkozak/pi-acp
- https://zed.dev/acp/agent/pi
- https://github.com/anthropics/claude-code/issues/6686
- https://alternativeto.net/news/2026/11/acp-v2-reaches-preview-with-subagents-and-replay-rules/
- https://www.thoughtworks.com/radar/platforms/agent-client-protocol-acp
- https://www.producthunt.com/p/self-promotion/beyond-json-rpc-what-paseo-needs-from-an-antigravity-acp-adapter
