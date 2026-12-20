import { z } from "zod";

/**
 * How a worktree's root agent runs: `chat` drives it from the web chat
 * over an ACP session, with no agent pane in tmux; `terminal` runs its TUI in the agent pane.
 * Only one of the two writes to the session at a time. Worktrees from before modes were stored are `terminal`.
 */
export const AgentModeSchema = z.enum(["chat", "terminal"]);

/** How a chat message sent while a turn runs reaches the agent. `steer`: into the running turn, which the
 *  agent takes in at its next tool boundary (only where the adapter supports it, see `canSteer`). `queue`:
 *  held by the server and sent as the next turn once the running one ends. */
export const AgentChatSendModeSchema = z.enum(["steer", "queue"]);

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

/** Machine-wide settings, kept in the global config file. */
export const GlobalSettingsSchema = z.object({
  /** Mode of new worktrees whose request and profile name none. */
  defaultAgentMode: AgentModeSchema,
});

export type AgentMode = z.infer<typeof AgentModeSchema>;
export type AgentChatSendMode = z.infer<typeof AgentChatSendModeSchema>;
export type SetWorktreeAgentModeRequest = z.infer<typeof SetWorktreeAgentModeRequestSchema>;
export type SetWorktreeAgentModeResponse = z.infer<typeof SetWorktreeAgentModeResponseSchema>;
export type ActiveChatTurn = z.infer<typeof ActiveChatTurnSchema>;
export type ActiveChatTurnsResponse = z.infer<typeof ActiveChatTurnsResponseSchema>;
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;
