import { randomUUID } from "node:crypto";
import type { AgentChatQueuedMessage, AgentChatSendMode, AgentChatStopReason } from "@webmux/api-contract";
import { isRecord } from "../lib/type-guards";

/** The ACP steering extension (`_session/steering`): a prompt sent into the running turn, which the agent
 *  takes in at its next tool boundary. Claude, Codex and pi adapters implement it and advertise it as
 *  `InitializeResponse._meta.steering.supported`. */
export const ACP_STEER_METHOD = "_session/steering";

/** Whether an `initialize` response's `_meta` advertises the steering extension. */
export function readSteeringSupport(meta: unknown): boolean {
  return isRecord(meta) && isRecord(meta.steering) && meta.steering.supported === true;
}

/** `injected` when the steer joined the running turn. Anything else (`promptRequired`: the turn ended first;
 *  `failed`) leaves the message to the client. */
export function isSteerInjected(response: unknown): boolean {
  return isRecord(response) && response.outcome === "injected";
}

export type SendModeResult = { ok: true; mode: AgentChatSendMode } | { ok: false; error: string };

/** How a message sent while a turn runs is delivered: as asked, else steer when the adapter can. */
export function resolveSendMode(requested: AgentChatSendMode | undefined, canSteer: boolean): SendModeResult {
  const mode = requested ?? (canSteer ? "steer" : "queue");
  if (mode === "steer" && !canSteer) {
    return { ok: false, error: "This agent cannot take a message mid-turn: queue it instead" };
  }
  return { ok: true, mode };
}

/** Whether a turn that ended this way holds the queue instead of sending the next queued message: a failed
 *  turn does. A turn the user stopped holds it from `cancel` already, whatever stop reason it ends with. */
export function holdsQueue(stopReason: AgentChatStopReason): boolean {
  // `refusal` and `max_tokens` drain like `end_turn`: the queued messages were written for whatever came next.
  return stopReason === "error";
}

/** How many messages a chat queues at most: a send that would queue one more is refused. */
export const MAX_QUEUED_MESSAGES = 50;

/**
 * The messages a worktree's chat sends as its next turns, oldest first. After a turn the user stopped or
 * that failed the queue is held: nothing drains until the user sends a message (or sends a queued one now).
 */
export class AcpMessageQueue {
  private messages: AgentChatQueuedMessage[] = [];
  private held = false;

  get list(): AgentChatQueuedMessage[] {
    return this.messages;
  }

  get paused(): boolean {
    return this.held && this.messages.length > 0;
  }

  get full(): boolean {
    return this.messages.length >= MAX_QUEUED_MESSAGES;
  }

  /** Append, or with `front` put first (a steer that came too late keeps its place ahead of later ones). */
  add(text: string, front = false): AgentChatQueuedMessage {
    const message = { id: randomUUID(), text };
    this.messages = front ? [message, ...this.messages] : [...this.messages, message];
    return message;
  }

  /** Keep a message that could not be sent, with the reason. */
  addUnsent(text: string, sendError: string): void {
    this.messages = [...this.messages, { id: randomUUID(), text, sendError }];
  }

  edit(id: string, text: string): boolean {
    if (!this.messages.some((message) => message.id === id)) return false;
    this.messages = this.messages.map((message) => (message.id === id ? { ...message, text } : message));
    return true;
  }

  remove(id: string): AgentChatQueuedMessage | null {
    const message = this.messages.find((entry) => entry.id === id) ?? null;
    if (message) this.messages = this.messages.filter((entry) => entry.id !== id);
    return message;
  }

  /** Put a message taken out of the queue back at `index` (or last, if the queue got shorter). */
  restore(message: AgentChatQueuedMessage, index: number): void {
    this.messages = [...this.messages.slice(0, index), message, ...this.messages.slice(index)];
  }

  hold(): void {
    this.held = true;
  }

  resume(): void {
    this.held = false;
  }

  /** The message to send as the next turn, unless the queue is held or empty. */
  next(): AgentChatQueuedMessage | null {
    if (this.held) return null;
    const [first, ...rest] = this.messages;
    if (!first) return null;
    this.messages = rest;
    return first;
  }
}
