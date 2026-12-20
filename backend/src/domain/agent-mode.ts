import type { AgentMode } from "@webmux/api-contract";
import type { PaneTemplate } from "./config";
import type { AgentLifecycle } from "./model";

export type AgentModeResult = { ok: true; mode: AgentMode } | { ok: false; error: string };

/** The mode a new worktree starts in (D5, D6): the request's, else the profile's `defaultAgentMode`, else
 *  the project's when the profile has an agent pane (without one, terminal runs no agent).
 *  A oneshot run and an agent that cannot chat always run in terminal. */
export function resolveCreateAgentMode(input: {
  requested: AgentMode | undefined;
  profileDefault: AgentMode | undefined;
  projectDefault: AgentMode;
  oneshot: boolean;
  canChat: boolean;
  agentPane: boolean;
}): AgentModeResult {
  if (input.requested === "chat") {
    if (input.oneshot) return { ok: false, error: "A oneshot run always runs in terminal mode" };
    if (!input.canChat) return { ok: false, error: CANNOT_CHAT_MESSAGE };
  }
  if (input.oneshot || !input.canChat) return { ok: true, mode: "terminal" };
  return {
    ok: true,
    mode: input.requested ?? input.profileDefault ?? (input.agentPane ? input.projectDefault : "terminal"),
  };
}

export const CANNOT_CHAT_MESSAGE = "Chat mode needs a host profile and an agent with chat support";

/** The mode a worktree runs in: the stored one, as long as the agent can still chat (the profile may
 *  have changed). Worktrees from before modes have none stored: they run their TUI. */
export function effectiveAgentMode(stored: AgentMode | undefined, canChat: boolean): AgentMode {
  return canChat && stored === "chat" ? "chat" : "terminal";
}

export type AgentModeSwitchPlan =
  | { kind: "unchanged" }
  | { kind: "refused"; error: string }
  | { kind: "switch"; from: AgentMode; to: AgentMode; stopBusyAgent: boolean };

/** What a mode switch does. A busy agent (a chat turn in flight, a TUI at work) is only stopped when the
 *  caller asked to interrupt it; otherwise the switch is refused (409). */
export function planAgentModeSwitch(input: {
  current: AgentMode;
  target: AgentMode;
  canChat: boolean;
  agentBusy: boolean;
  interrupt: boolean;
}): AgentModeSwitchPlan {
  if (input.target === input.current) return { kind: "unchanged" };
  if (input.target === "chat" && !input.canChat) return { kind: "refused", error: CANNOT_CHAT_MESSAGE };
  if (input.agentBusy && !input.interrupt) {
    return {
      kind: "refused",
      error:
        input.current === "chat"
          ? "A chat turn is in flight; interrupt it to switch to terminal mode (webmux mode --interrupt)"
          : "The agent is working in its terminal; interrupt it to switch to chat mode (webmux mode --interrupt)",
    };
  }
  return { kind: "switch", from: input.current, to: input.target, stopBusyAgent: input.agentBusy };
}

/** The status a worktree's agent shows. A chat-mode agent is never closed: it has no window to close, and its
 *  chat starts on demand; until its first turn it is idle. */
export function agentStatusOf(lifecycle: AgentLifecycle, agentMode: AgentMode | null): AgentLifecycle {
  return agentMode === "chat" && lifecycle === "closed" ? "idle" : lifecycle;
}

/** The profile's panes a worktree's window holds in `mode`: chat mode has no agent pane (D7). */
export function windowPaneTemplates(templates: PaneTemplate[], mode: AgentMode): PaneTemplate[] {
  return mode === "chat" ? templates.filter((template) => template.kind !== "agent") : templates;
}

/** Width of the agent pane put back at the left of a chat window: what the profile leaves it next to the
 *  pane split right of it, else half the window. */
export function agentSlotSizePct(templates: PaneTemplate[]): number {
  const index = templates.findIndex((template) => template.kind === "agent");
  const next = index === -1 ? undefined : templates[index + 1];
  return next?.split !== "bottom" && next?.sizePct !== undefined ? 100 - next.sizePct : 50;
}
