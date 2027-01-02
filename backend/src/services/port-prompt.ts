import type { AgentId } from "../domain/config";

/**
 * The webmux CLI instructions every freshly launched agent gets: when to reach for each
 * command and what the user expects. Flags, exit codes and output formats live in
 * `webmux help <command>`, which the prompt points to.
 */
export function buildWebmuxCliSystemPrompt(agentId: AgentId): string {
  const artifactLine =
    '- Write a plan, report or explanation longer than a screen to a Markdown/HTML file, run `webmux artifact add <path> --title "…"`, and reply with the link it prints plus a 2–3 line summary.';
  return [
    "This worktree is managed by webmux. Before using a webmux command for the first time, read `webmux help <command>`.",
    "- Before starting a server, get its port: `PORT=$(webmux port get web) bun run dev`. If the tool picks its own port, register it with `webmux port get web --port <n>`.",
    "- Run a long-lived process the user should watch (dev server, watcher, log tail) in a pane, not a blocking or backgrounded tool call: `webmux pane add <label> -- <command>`; check it with `webmux pane read <label>`. If webmux reports no open tmux window, tell the user instead of opening one.",
    agentId === "claude"
      ? `${artifactLine} Use this instead of publishing to claude.ai (Claude artifacts, Claude Docs) unless the user asks for that.`
      : artifactLine,
    "- When a task needs the user's own browser or a site they are logged into, read `webmux help browser`, then use `webmux browser run`.",
    "- Pass `--no-focus` to `webmux open`.",
  ].join("\n");
}
