import type { OneshotOutcome } from "./schemas";

/** One-line wording of how a oneshot run ended, shared by the server log and the CLI. */
export function describeOneshotOutcome(outcome: OneshotOutcome): string {
  switch (outcome.kind) {
    case "agentFinished":
      return `agent ${outcome.agentStatus} ${outcome.prOpened ? "after opening PR" : "without opening a PR"}`;
    case "sessionClosed":
      return "session closed";
    case "userTookOver":
      return "user took over from the browser";
  }
}
