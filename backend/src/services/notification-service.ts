import type { NotificationDismissal, WorktreesChanged } from "@webmux/api-contract";
import type { RuntimeEvent } from "../domain/events";

export interface RuntimeNotification {
  id: number;
  project: string;
  worktreeId: string;
  branch: string;
  type: "agent_stopped" | "agent_waiting" | "pr_opened" | "runtime_error" | "worktree_auto_removed" | "artifact_added";
  message: string;
  url?: string;
  timestamp: number;
}

export type NotificationEvent =
  | { event: "notification"; data: RuntimeNotification }
  | { event: "dismiss"; data: NotificationDismissal }
  | { event: "worktrees_changed"; data: WorktreesChanged };

export type NotificationListener = (event: NotificationEvent) => void;

export type NotificationInput = Pick<RuntimeNotification, "worktreeId" | "branch" | "type" | "message" | "url">;

function eventToNotificationInput(event: RuntimeEvent, branch: string): NotificationInput | null {
  const { worktreeId } = event;
  switch (event.type) {
    case "agent_stopped":
      return { worktreeId, branch, type: "agent_stopped", message: `Agent stopped on ${branch}` };
    // Agents only report `idle` when they ask for a permission or an answer.
    case "agent_status_changed":
      return event.lifecycle === "idle"
        ? { worktreeId, branch, type: "agent_waiting", message: `Agent waiting for input on ${branch}` }
        : null;
    case "runtime_error":
      return { worktreeId, branch, type: "runtime_error", message: `Runtime error on ${branch}: ${event.message}` };
    default:
      return null;
  }
}

export class NotificationService {
  private readonly notifications: RuntimeNotification[] = [];
  private readonly listeners = new Set<NotificationListener>();
  private nextId = 1;

  /** `project` is the prefix stamped on every notification so merged streams
   *  can tell projects apart (ids are only unique per project). */
  constructor(
    readonly project: string,
    private readonly maxItems = 50,
  ) {}

  list(): RuntimeNotification[] {
    return [...this.notifications];
  }

  subscribe(listener: NotificationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dismiss(id: number): boolean {
    const index = this.notifications.findIndex((notification) => notification.id === id);
    if (index === -1) return false;
    this.notifications.splice(index, 1);
    this.emit({ event: "dismiss", data: { project: this.project, id } });
    return true;
  }

  notify(input: NotificationInput): RuntimeNotification {
    const notification: RuntimeNotification = {
      id: this.nextId,
      project: this.project,
      worktreeId: input.worktreeId,
      branch: input.branch,
      type: input.type,
      message: input.message,
      ...(input.url ? { url: input.url } : {}),
      timestamp: Date.now(),
    };
    this.nextId += 1;
    this.notifications.push(notification);
    while (this.notifications.length > this.maxItems) {
      this.notifications.shift();
    }
    this.emit({ event: "notification", data: notification });
    return notification;
  }

  recordEvent(event: RuntimeEvent, branch: string): RuntimeNotification | null {
    const input = eventToNotificationInput(event, branch);
    if (!input) return null;
    return this.notify(input);
  }

  /** Tell open dashboards to refetch the worktrees now instead of on their next poll. */
  worktreesChanged(): void {
    this.emit({ event: "worktrees_changed", data: { project: this.project } });
  }

  private emit(event: NotificationEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
