import type { AgentsUiConversationMessage, OneshotOutcome, PrEntry } from "@webmux/api-contract";
import { EXIT_CODES, type ExitCode } from "./exit-codes";

export type OneshotEndKind = OneshotOutcome["kind"] | "worktreeRemoved" | "disarmed" | "interrupted" | "error";

/** How a oneshot run ended, and the exit code it ends the CLI with. */
export interface OneshotEnd {
  kind: OneshotEndKind;
  exitCode: ExitCode;
  agentStatus?: Extract<OneshotOutcome, { kind: "agentFinished" }>["agentStatus"];
  prOpened?: boolean;
  message?: string;
}

export interface OneshotPr {
  number: number;
  url: string;
  state: PrEntry["state"];
}

export type OneshotEvent =
  | { type: "started"; worktree: string; branch: string; resumed: boolean }
  | {
      type: "message";
      role: AgentsUiConversationMessage["role"];
      kind: NonNullable<AgentsUiConversationMessage["kind"]>;
      text: string;
    }
  | { type: "pr"; number: number; url: string; state: "opened" | "merged" }
  | {
      type: "outcome";
      kind: OneshotEndKind;
      prOpened: boolean;
      prs: OneshotPr[];
      exitCode: ExitCode;
      agentStatus?: OneshotEnd["agentStatus"];
      message?: string;
    };

/** The end and exit code for the outcome decided by the server-side oneshot watcher. */
export function endFromOutcome(outcome: OneshotOutcome): OneshotEnd {
  switch (outcome.kind) {
    case "agentFinished":
      return {
        kind: outcome.kind,
        agentStatus: outcome.agentStatus,
        prOpened: outcome.prOpened,
        exitCode: outcome.prOpened ? EXIT_CODES.ok : EXIT_CODES.oneshotNoPr,
      };
    case "userTookOver":
      return { kind: outcome.kind, exitCode: EXIT_CODES.oneshotTookOver };
    case "sessionClosed":
      return { kind: outcome.kind, exitCode: EXIT_CODES.oneshotEnded };
  }
}

export function buildOutcomeEvent(
  end: OneshotEnd,
  prs: readonly OneshotPr[],
): Extract<OneshotEvent, { type: "outcome" }> {
  return {
    type: "outcome",
    kind: end.kind,
    prOpened: end.prOpened ?? prs.length > 0,
    prs: [...prs],
    exitCode: end.exitCode,
    ...(end.agentStatus ? { agentStatus: end.agentStatus } : {}),
    ...(end.message ? { message: end.message } : {}),
  };
}

export function buildMessageEvent(message: AgentsUiConversationMessage): Extract<OneshotEvent, { type: "message" }> {
  return { type: "message", role: message.role, kind: message.kind ?? "text", text: message.text };
}

/** One NDJSON line: compact JSON, never containing a raw newline. */
export function formatNdjsonLine(event: OneshotEvent): string {
  return JSON.stringify(event);
}
