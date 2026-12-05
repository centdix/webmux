/** How a failed command failed; each kind has one exit code. */
export type ErrorKind = "usage" | "not_found" | "conflict" | "unreachable" | "failed";

export const EXIT_CODES = {
  ok: 0,
  failed: 1,
  usage: 2,
  notFound: 3,
  conflict: 4,
  unreachable: 5,
  oneshotNoPr: 10,
  oneshotTookOver: 11,
  oneshotEnded: 12,
  interrupted: 130,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export const KIND_EXIT_CODES: Record<ErrorKind, ExitCode> = {
  failed: EXIT_CODES.failed,
  usage: EXIT_CODES.usage,
  not_found: EXIT_CODES.notFound,
  conflict: EXIT_CODES.conflict,
  unreachable: EXIT_CODES.unreachable,
};

export interface ExitCodeEntry {
  code: number;
  meaning: string;
}

export interface GlobalExitCodeEntry extends ExitCodeEntry {
  /** The error kind reported with this code, absent for success and interruption. */
  kind?: ErrorKind;
}

/** Exit codes shared by every command, shown in `webmux --help` and `webmux help --json`. */
export const EXIT_CODE_TABLE: readonly GlobalExitCodeEntry[] = [
  { code: EXIT_CODES.ok, meaning: "success" },
  { code: EXIT_CODES.failed, kind: "failed", meaning: "command failed (git, tmux, server error)" },
  { code: EXIT_CODES.usage, kind: "usage", meaning: "usage error (missing or unknown argument, HTTP 400)" },
  {
    code: EXIT_CODES.notFound,
    kind: "not_found",
    meaning: "not found (HTTP 404, unknown worktree, port, artifact or project)",
  },
  { code: EXIT_CODES.conflict, kind: "conflict", meaning: "conflict or refusal (HTTP 409)" },
  { code: EXIT_CODES.unreachable, kind: "unreachable", meaning: "webmux server unreachable" },
  { code: EXIT_CODES.oneshotNoPr, meaning: "oneshot: the agent finished without opening a PR" },
  { code: EXIT_CODES.oneshotTookOver, meaning: "oneshot: the user took over from the browser" },
  { code: EXIT_CODES.oneshotEnded, meaning: "oneshot: the session closed or the worktree was removed before the end" },
  { code: EXIT_CODES.interrupted, meaning: "interrupted" },
];
