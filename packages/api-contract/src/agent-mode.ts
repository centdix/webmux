import { z } from "zod";

/**
 * How a worktree's root agent runs (server flag `WEBMUX_ACP=1`): `chat` drives it from the web chat
 * over an ACP session, with no agent pane in tmux; `terminal` runs its TUI in the agent pane.
 * Only one of the two writes to the session at a time. Without the flag every worktree is `terminal`.
 */
export const AgentModeSchema = z.enum(["chat", "terminal"]);

export const SetWorktreeAgentModeRequestSchema = z.object({
  mode: AgentModeSchema,
  /** Switch even while the agent works: cancel the chat turn, or stop the TUI. Without it, 409. */
  interrupt: z.boolean().optional(),
});

export const SetWorktreeAgentModeResponseSchema = z.object({
  mode: AgentModeSchema,
  /** False when the worktree already was in `mode`. */
  changed: z.boolean(),
});

/** A chat turn in flight, which a server restart would cut. */
export const ActiveChatTurnSchema = z.object({
  /** Prefix of the worktree's project. */
  project: z.string(),
  worktreeId: z.string(),
  branch: z.string(),
  /** The agent waits for an approval or an answer. */
  waiting: z.boolean(),
});

export const ActiveChatTurnsResponseSchema = z.object({
  turns: z.array(ActiveChatTurnSchema),
});

export type AgentMode = z.infer<typeof AgentModeSchema>;
export type SetWorktreeAgentModeRequest = z.infer<typeof SetWorktreeAgentModeRequestSchema>;
export type SetWorktreeAgentModeResponse = z.infer<typeof SetWorktreeAgentModeResponseSchema>;
export type ActiveChatTurn = z.infer<typeof ActiveChatTurnSchema>;
export type ActiveChatTurnsResponse = z.infer<typeof ActiveChatTurnsResponseSchema>;
