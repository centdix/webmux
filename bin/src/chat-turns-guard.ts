import { createHubApi, type ActiveChatTurn } from "@webmux/api-contract";
import { ApiError } from "@webmux/api-contract/errors";
import { ConflictError, isConnectionError } from "./errors";
import { serverOrigin } from "./shared";

/** The chat turns in flight on the server at `port`; none when it is down or does not answer the route. */
export async function fetchActiveChatTurns(port: number): Promise<ActiveChatTurn[]> {
  try {
    return (await createHubApi({ origin: serverOrigin(port) }).fetchActiveChatTurns()).turns;
  } catch (error) {
    if (error instanceof ApiError || (error instanceof Error && isConnectionError(error))) return [];
    throw error;
  }
}

/** The refusal of a restart that would cut `turns` (D4), null when none is in flight. */
export function chatTurnsConflict(turns: ActiveChatTurn[]): ConflictError | null {
  if (turns.length === 0) return null;
  const lines = turns.map(
    ({ project, branch, waiting }) => `  ${project}: ${branch}${waiting ? " (waiting for approval)" : ""}`,
  );
  return new ConflictError(
    [
      `A restart would cut ${turns.length} chat turn(s) in flight:`,
      ...lines,
      "Wait for them to finish, or pass --force to restart anyway.",
    ].join("\n"),
  );
}

/** Throws unless `force` or no chat turn is in flight on the server at `port`. */
export async function refuseRestartDuringChatTurns(port: number, force: boolean): Promise<void> {
  if (force) return;
  const conflict = chatTurnsConflict(await fetchActiveChatTurns(port));
  if (conflict) throw conflict;
}
