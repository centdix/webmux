# Agents

## Chat mode

Claude, Codex, OpenCode and Pi worktrees on a host profile can run in chat mode: you talk to the agent from a chat view in the dashboard (messages, tool calls, approvals, questions) instead of its terminal. New worktrees start in terminal mode unless you turn on "Start new worktrees in chat" in the dashboard settings, which applies to every project (saved as `defaultAgentMode: chat` in `~/.config/webmux/config.yaml`). The agent runs through its ACP adapter (`opencode acp` for OpenCode) and shares one session with its TUI, so the Chat/Terminal toggle in the dashboard switches without losing the conversation. Pick the mode for a new worktree with `webmux add --mode chat|terminal`, or `defaultAgentMode` in a profile (over the dashboard setting), and change it later with `webmux mode <worktree> [chat|terminal]`. Existing worktrees stay in terminal mode until you switch them. The model and effort you pick in a chat are remembered per agent: the next new chat worktree starts on them, while the permission mode always starts from its default. Pi has no approvals, in chat as in its TUI: its tools just run. Docker and custom-agent worktrees always use the terminal; a profile without an agent pane uses it unless the request or the profile asks for chat.

A server restart interrupts a chat turn in flight: `webmux update` and `webmux service restart` list the running turns and stop, unless you pass `--force`. If the adapter or the `claude`/`codex`/`opencode`/`pi` CLI is not available (Claude needs 2.1.328 or newer, OpenCode 1.16.0, Pi 0.99.0), new worktrees start in terminal mode, a chat worktree reopens in terminal mode, and a switch to chat is refused with the reason.

## Custom agents

Besides the built-in `claude`, `codex`, `opencode`, and `pi` agents, you can define your own terminal agents. Custom agents are machine-wide: they live in `~/.config/webmux/config.yaml` and every project the server serves can launch them. Manage them from **Settings → Agents** in the dashboard, or edit the file directly (restart the server to pick up manual edits):

```yaml
# ~/.config/webmux/config.yaml
agents:
  gemini-cli:
    label: Gemini CLI
    startCommand: gemini --prompt "${PROMPT}"
    resumeCommand: gemini --resume latest # optional
    sandboxInstall: command -v gemini >/dev/null || npm i -g @google/gemini-cli # optional, Docker sandboxes only
```

`startCommand` and `resumeCommand` can reference `${PROMPT}`, `${SYSTEM_PROMPT}`, `${WORKTREE_PATH}`, `${REPO_PATH}`, `${BRANCH}`, and `${PROFILE}`. Without a `resumeCommand`, reopening a worktree restarts the agent fresh. An `agents:` section in `.webmux.yaml` or `.webmux.local.yaml` is ignored — move it to the global file. Worktrees started on a former project-local custom agent fail to open with `Unknown agent` until you recreate that agent globally under the same id.

`sandboxInstall` runs inside a Docker sandbox right before the agent starts, so an image doesn't have to ship the agent. It runs on every launch, so make it idempotent. `npm i -g` and bun installs land in the `webmux-sandbox-tools` volume, which every sandbox shares, so the first sandbox installs the agent and the rest reuse it. Built-in agents don't need this: webmux installs them automatically.
