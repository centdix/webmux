import { runWithTimeout } from "../lib/process";
import type { GhRunner } from "./pr-service";

const GH_LOG_TIMEOUT_MS = 30_000;
const MAX_LOG_CHARS = 200_000;

const spawnGh: GhRunner = (args, cwd) =>
  runWithTimeout(["gh", ...args], { timeoutMs: GH_LOG_TIMEOUT_MS, ...(cwd ? { cwd } : {}) });

/** A job's raw log without timestamps and colors, ending at its last error: the cleanup that follows
 *  would bury it. Only the end of a very long log is kept. */
export function cleanJobLog(raw: string): string {
  const lines = raw
    .replace(/^\uFEFF/, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""));
  const lastError = lines.findLastIndex((line) => line.startsWith("##[error]"));
  const log = (lastError === -1 ? lines : lines.slice(0, lastError + 1)).join("\n").trimEnd();
  return log.length > MAX_LOG_CHARS ? `[... truncated]\n${log.slice(-MAX_LOG_CHARS)}` : log;
}

/** Read the log of one GitHub Actions job. Unlike `gh run view --log-failed`, it works while the other
 *  jobs of the run are still going. `repoSlug` is undefined for the repo of `cwd`. */
export async function fetchJobLog(
  jobId: number,
  repoSlug: string | undefined,
  cwd: string,
  runGh: GhRunner = spawnGh,
): Promise<{ ok: true; data: string } | { ok: false; error: string }> {
  const args = ["api", `repos/${repoSlug ?? "{owner}/{repo}"}/actions/jobs/${jobId}/logs`];
  // Recent versions of gh refuse to print a log with colors without this flag, older ones don't know it.
  let result = await runGh([...args, "--allow-escape-sequences"], cwd);
  if (!result.timedOut && result.exitCode !== 0 && result.stderr.includes("unknown flag")) {
    result = await runGh(args, cwd);
  }
  if (result.timedOut) return { ok: false, error: "gh timed out" };
  if (result.exitCode !== 0) return { ok: false, error: result.stderr.trim() || "unknown error" };
  return { ok: true, data: cleanJobLog(result.stdout) };
}
