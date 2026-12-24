import { userInfo } from "node:os";

const MARKER = "__WEBMUX_PATH__";

/** The PATH a new terminal would have, read by running the user's shell with its startup files. Version managers
 *  such as fnm put short-lived directories on PATH, so a saved copy stops working. Null when the shell fails. */
export function readShellPath(
  opts: { shell?: string | null; env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): string | null {
  const shell = opts.shell ?? userInfo().shell;
  if (!shell) return null;
  try {
    // printenv rather than $PATH, which is a list in fish. Markers separate it from what startup files print.
    const result = Bun.spawnSync([shell, "-lic", `echo ${MARKER}; printenv PATH; echo ${MARKER}`], {
      env: opts.env ?? process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: opts.timeoutMs ?? 10_000,
      killSignal: "SIGKILL",
    });
    return result.stdout.toString().split(`${MARKER}\n`)[1]?.trim() || null;
  } catch {
    return null;
  }
}
