export type RuntimeEventType = "agent_stopped" | "agent_status_changed" | "pr_urls_printed" | "runtime_error";

interface RuntimeEventBase {
  worktreeId: string;
  type: RuntimeEventType;
}

export interface AgentStoppedEvent extends RuntimeEventBase {
  type: "agent_stopped";
}

export interface AgentStatusChangedEvent extends RuntimeEventBase {
  type: "agent_status_changed";
  lifecycle: "starting" | "running" | "idle" | "stopped";
}

/** A shell command printed PR URLs. Which of them it opened is for the server to find out. */
export interface PrUrlsPrintedEvent extends RuntimeEventBase {
  type: "pr_urls_printed";
  urls: string[];
  /** When the command started (epoch ms); hooks don't know. */
  startedAt?: number;
}

export interface RuntimeErrorEvent extends RuntimeEventBase {
  type: "runtime_error";
  message: string;
}

export type RuntimeEvent = AgentStoppedEvent | AgentStatusChangedEvent | PrUrlsPrintedEvent | RuntimeErrorEvent;

function hasBaseFields(raw: Record<string, unknown>): raw is Record<string, string> & { type: RuntimeEventType } {
  return (
    typeof raw.worktreeId === "string" &&
    raw.worktreeId.length > 0 &&
    typeof raw.type === "string" &&
    ["agent_stopped", "agent_status_changed", "pr_urls_printed", "runtime_error"].includes(raw.type)
  );
}

export function parseRuntimeEvent(raw: unknown): RuntimeEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // Hook scripts written before `pr_urls_printed` keep running until their worktree is reopened.
  if ("type" in raw && raw.type === "pr_opened") {
    const url = "url" in raw ? raw.url : undefined;
    return parseRuntimeEvent({ ...raw, type: "pr_urls_printed", urls: url === undefined ? [] : [url] });
  }
  if (!hasBaseFields(raw as Record<string, unknown>)) return null;

  const event = raw as Record<string, unknown> & {
    worktreeId: string;
    type: RuntimeEventType;
  };

  switch (event.type) {
    case "agent_stopped":
      return {
        worktreeId: event.worktreeId,
        type: event.type,
      };
    case "agent_status_changed":
      return event.lifecycle === "starting" ||
        event.lifecycle === "running" ||
        event.lifecycle === "idle" ||
        event.lifecycle === "stopped"
        ? {
            worktreeId: event.worktreeId,
            type: event.type,
            lifecycle: event.lifecycle,
          }
        : null;
    case "pr_urls_printed":
      return Array.isArray(event.urls) && event.urls.every((url) => typeof url === "string")
        ? {
            worktreeId: event.worktreeId,
            type: event.type,
            urls: event.urls,
          }
        : null;
    case "runtime_error":
      return typeof event.message === "string" && event.message.length > 0
        ? {
            worktreeId: event.worktreeId,
            type: event.type,
            message: event.message,
          }
        : null;
  }
}
