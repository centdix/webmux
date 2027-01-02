import { join, resolve } from "node:path";
import { createHubApi, createProjectApi, hubApiPaths, type BrowserStatus } from "@webmux/api-contract";
import { NoBrowserError, runBrowserScript } from "./browser-script";
import { parseCommandArgs, requireSubcommand } from "./commands";
import { reportError } from "./errors";
import { formatCommandHelp } from "./help";
import { formatJson, formatRow } from "./output";
import {
  CommandUsageError,
  ConflictError,
  findWorktree,
  findWorktreeById,
  NotFoundError,
  resolveServedProjectPrefix,
  serverOrigin,
  withServerConnection,
} from "./shared";
import { readProcessStdin, STDIN_VALUE } from "./stdin";
import {
  defaultResolveWorktreeTarget,
  pickWorktreeTarget,
  rejectOptions,
  type WorktreeTarget,
} from "./worktree-commands";

const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;

const CONNECT_HINT =
  "No browser is connected. Ask the user to connect theirs: webmux dashboard, Settings, Browser shows how.";
const UPDATE_HINT =
  "The browser's webmux extension does not match this server. Ask the user to download it again: webmux dashboard, Settings, Browser.";

type ParsedBrowserCommand =
  { action: "status" } | { action: "run"; target: WorktreeTarget; file: string | null; timeoutMs: number };

function parseBrowserArgs(args: string[], resolveDefaultTarget: () => WorktreeTarget | null) {
  // A lone `-` stands for stdin, which is also the default.
  const parsed = parseCommandArgs(
    "browser",
    args.filter((arg) => arg !== STDIN_VALUE),
  );
  if (!parsed) return null;
  const subcommand = requireSubcommand("browser", parsed);
  const [, file, extra] = parsed.positionals;
  const unexpected = subcommand === "status" ? file : extra;
  if (unexpected) throw new CommandUsageError(`Unexpected argument: ${unexpected}`);
  if (subcommand === "status") {
    rejectOptions(parsed, subcommand, ["timeout", "worktree"]);
    return { action: "status" } satisfies ParsedBrowserCommand;
  }

  const rawTimeout = parsed.string("timeout");
  const seconds = rawTimeout === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(rawTimeout);
  if (!(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) throw new CommandUsageError(`Invalid timeout: ${rawTimeout}`);
  return {
    action: "run",
    target: pickWorktreeTarget(parsed.string("worktree"), resolveDefaultTarget()),
    file: file ?? null,
    timeoutMs: seconds * 1000,
  } satisfies ParsedBrowserCommand;
}

async function readScript(file: string | null, cwd: string): Promise<{ source: string; filename: string }> {
  // The name only shows in stack traces; its folder is where the script's imports start.
  if (file === null) return { source: await readProcessStdin(), filename: join(cwd, "[stdin]") };
  const filename = resolve(cwd, file);
  const script = Bun.file(filename);
  if (!(await script.exists())) throw new NotFoundError(`No such file: ${file}`);
  return { source: await script.text(), filename };
}

function formatStatus(status: BrowserStatus): string[] {
  const rows = [["state", status.state]];
  if (status.state !== "disconnected") {
    const { name, extensionVersion, origin } = status.browser;
    rows.push(["browser", name], ["extension", extensionVersion], ["origin", origin]);
  }
  return rows.map(formatRow);
}

interface BrowserCommandOptions {
  json: boolean;
}

export async function runBrowserCommand(
  args: string[],
  port: number,
  { json }: BrowserCommandOptions,
): Promise<number> {
  try {
    const cwd = process.cwd();
    const parsed = parseBrowserArgs(args, () => defaultResolveWorktreeTarget(cwd));
    if (!parsed) {
      console.log(formatCommandHelp("browser", json));
      return 0;
    }

    const origin = serverOrigin(port);
    const fetchStatus = (): Promise<BrowserStatus> =>
      withServerConnection(port, () => createHubApi({ origin }).fetchBrowser());

    if (parsed.action === "status") {
      const status = await fetchStatus();
      if (json) console.log(formatJson(status));
      else for (const line of formatStatus(status)) console.log(line);
      if (status.state === "connected") return 0;
      console.error(status.state === "incompatible" ? UPDATE_HINT : CONNECT_HINT);
      return 1;
    }

    if (json) throw new CommandUsageError("webmux browser run has no JSON output");
    const { target, file, timeoutMs } = parsed;
    const script = await readScript(file, cwd);
    if (!script.source.trim()) throw new CommandUsageError("The script is empty");
    const worktree = await withServerConnection(port, async () => {
      const api = createProjectApi(await resolveServedProjectPrefix(port, cwd), { origin });
      return target.kind === "id" ? findWorktreeById(api, target.id) : findWorktree(api, target.name);
    });
    const query = new URLSearchParams({ worktreeId: worktree.id, label: worktree.branch });
    try {
      await runBrowserScript({
        ...script,
        url: `${origin.replace(/^http/, "ws")}${hubApiPaths.browserClientSocket}?${query}`,
        worktreeId: worktree.id,
        timeoutMs,
        cwd,
        notify: (message) => console.error(message),
      });
    } catch (error) {
      if (!(error instanceof NoBrowserError)) throw error;
      throw new ConflictError((await fetchStatus()).state === "incompatible" ? UPDATE_HINT : CONNECT_HINT);
    }
    return 0;
  } catch (error) {
    return reportError(error, { command: "browser", json });
  }
}
