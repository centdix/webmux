import { ApiError } from "@webmux/api-contract/errors";
import { CommandUsageError, getCommandSynopsis, type CommandName } from "./commands";
import { KIND_EXIT_CODES, type ErrorKind, type ExitCode } from "./exit-codes";
import { formatJson } from "./output";

/** The target of a command (worktree, artifact, project, service…) does not exist. */
export class NotFoundError extends Error {}

/** A target matches several things and cannot be chosen without more input. */
export class ConflictError extends Error {}

/** The webmux server could not be reached. */
export class ServerUnreachableError extends Error {}

/** True for a failed connection to the server (fetch rejected before any HTTP response). Bun throws a
 *  `TypeError`/`Error` with `code: "ConnectionRefused"` (or `ConnectionClosed`/`FailedToOpenSocket`); Node-style
 *  runtimes throw `TypeError: fetch failed`, whose `cause.code` is an errno such as `ECONNREFUSED`. */
export function isConnectionError(error: Error): boolean {
  const codeOf = (value: unknown): unknown =>
    typeof value === "object" && value !== null && "code" in value ? value.code : undefined;
  const code = codeOf(error) ?? codeOf(error.cause);
  if (typeof code === "string") {
    return (
      code === "ConnectionRefused" ||
      code === "ConnectionClosed" ||
      code === "FailedToOpenSocket" ||
      code.startsWith("ECONN")
    );
  }
  return error instanceof TypeError && error.message === "fetch failed";
}

export interface CliError {
  code: ExitCode;
  kind: ErrorKind;
  message: string;
}

function kindOfHttpStatus(status: number): ErrorKind {
  if (status === 400) return "usage";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  return "failed";
}

function kindOf(error: Error): ErrorKind {
  if (error instanceof CommandUsageError) return "usage";
  if (error instanceof NotFoundError) return "not_found";
  if (error instanceof ConflictError) return "conflict";
  if (error instanceof ServerUnreachableError || isConnectionError(error)) return "unreachable";
  if (error instanceof ApiError) return kindOfHttpStatus(error.status);
  return "failed";
}

/** The exit code, kind and message a thrown value is reported with. */
export function toCliError(error: unknown): CliError {
  if (!(error instanceof Error)) return { code: KIND_EXIT_CODES.failed, kind: "failed", message: String(error) };
  const kind = kindOf(error);
  const message =
    kind === "unreachable" && !(error instanceof ServerUnreachableError)
      ? "Could not connect to the webmux server. Is it running?"
      : error.message;
  return { code: KIND_EXIT_CODES[kind], kind, message };
}

/** Text lines for a failure: `error: <message>`, plus `usage: <synopsis>` for a usage error. */
export function formatErrorLines(error: CliError, synopsis: string): string[] {
  return error.kind === "usage" ? [`error: ${error.message}`, `usage: ${synopsis}`] : [`error: ${error.message}`];
}

/** The `--json` form of a failure: `{"error":{"code":"<kind>","message":"..."}}`. */
export function formatErrorJson(error: CliError): string {
  return formatJson({ error: { code: error.kind, message: error.message } });
}

export interface ErrorReportOptions {
  /** Command whose synopsis follows a usage error; null for the root parser. */
  command: CommandName | null;
  /** Print the failure as one JSON object on stdout instead of text on stderr. */
  json?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/** The single place every command reports a failure. Returns the exit code to exit with. */
export function reportError(
  error: unknown,
  { command, json = false, stdout = console.log, stderr = console.error }: ErrorReportOptions,
): ExitCode {
  const cliError = toCliError(error);
  if (json) {
    stdout(formatErrorJson(cliError));
  } else {
    for (const line of formatErrorLines(cliError, getCommandSynopsis(command))) stderr(line);
  }
  return cliError.code;
}
