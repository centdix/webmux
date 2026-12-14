/**
 * The only module that touches pi's SDK. The adapter runs the pi the user installed (the one the TUI runs), so
 * sessions, settings and extensions are the TUI's; the devDependency is only there for its types.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as PiModule from "@earendil-works/pi-coding-agent";
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";

export type { AgentSession, AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
export type AgentMessage = AgentSession["messages"][number];
export type PiModel = NonNullable<AgentSession["model"]>;
export type PiImage = NonNullable<NonNullable<Parameters<AgentSession["prompt"]>[1]>["images"]>[number];
export type ThinkingLevel = AgentSession["thinkingLevel"];

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
/** The SDK surface this adapter uses first shipped in this pi. */
export const MIN_PI_VERSION = "1.10.0";

/** -1, 0 or 1. Only the numeric `major.minor.patch` prefix counts. */
export function compareVersions(left: string, right: string): number {
  const parse = (version: string): number[] => version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

interface PiPackage {
  root: string;
  version: string;
}

async function readPackage(dir: string): Promise<{ name?: unknown; version?: unknown } | null> {
  const file = Bun.file(join(dir, "package.json"));
  return (await file.exists()) ? file.json() : null;
}

/** The pi package the `pi` binary belongs to: the binary's real path, then up to the package root. */
export async function findPiPackage(cliPath: string): Promise<PiPackage> {
  let dir = dirname(realpathSync(cliPath));
  while (true) {
    const pkg = await readPackage(dir);
    if (pkg?.name === PI_PACKAGE_NAME && typeof pkg.version === "string") return { root: dir, version: pkg.version };
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${cliPath} is not part of an ${PI_PACKAGE_NAME} install`);
    dir = parent;
  }
}

export interface PiSessionOptions {
  cwd: string;
  /** Extension files loaded on top of the user's, like `pi -e`. */
  extensionPaths: readonly string[];
  /** Appended to pi's system prompt, like `pi --append-system-prompt`. */
  appendSystemPrompt: string | null;
}

export interface PiSessionSummary {
  id: string;
  cwd: string;
  name: string | undefined;
  firstMessage: string;
  modified: Date;
}

export interface Pi {
  version: string;
  /** A new session, or the stored session `sessionId` of `cwd`; null when there is no such session. */
  openSession(options: PiSessionOptions, sessionId?: string): Promise<AgentSession | null>;
  listSessions(cwd: string | null): Promise<PiSessionSummary[]>;
  /** The entries of the session's active branch, oldest first: what the TUI shows on resume. */
  branchEntries(session: AgentSession): SessionEntry[];
}

/** Loads the pi package `cliPath` belongs to. Throws, with a message for the user, when it is missing or too old. */
export async function loadPi(cliPath: string): Promise<Pi> {
  const pkg = await findPiPackage(cliPath);
  if (compareVersions(pkg.version, MIN_PI_VERSION) < 0) {
    throw new Error(`pi ${pkg.version} is too old for chat: ${MIN_PI_VERSION} or newer is required`);
  }
  // A validated boundary: the package is the pi the version check accepted.
  const sdk = (await import(pathToFileURL(join(pkg.root, "dist", "index.js")).href)) as typeof PiModule;
  return createPi(sdk, pkg.version);
}

function createPi(sdk: typeof PiModule, version: string): Pi {
  const agentDir = sdk.getAgentDir();
  const sessionDir = (cwd: string): string | undefined =>
    Bun.env.PI_CODING_AGENT_SESSION_DIR || sdk.SettingsManager.create(cwd, agentDir).getSessionDir();

  /** Project trust as pi decides it without a UI (`pi --mode rpc`): remembered, else the `defaultProjectTrust` setting. */
  const isProjectTrusted = (cwd: string): boolean => {
    const remembered = new sdk.ProjectTrustStore(agentDir).get(cwd);
    if (remembered !== null) return remembered;
    if (!sdk.hasTrustRequiringProjectResources(cwd)) return true;
    return sdk.SettingsManager.create(cwd, agentDir).getDefaultProjectTrust() === "always";
  };

  return {
    version,
    async openSession(options, sessionId) {
      const { cwd } = options;
      let sessionManager: PiModule.SessionManager;
      if (sessionId === undefined) {
        sessionManager = sdk.SessionManager.create(cwd, sessionDir(cwd));
      } else {
        const path = sdk.SessionManager.findById(cwd, sessionId, sessionDir(cwd));
        if (!path) return null;
        sessionManager = sdk.SessionManager.open(path, sessionDir(cwd), cwd);
      }
      const services = await sdk.createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: isProjectTrusted(cwd) }),
        resourceLoaderOptions: {
          additionalExtensionPaths: [...options.extensionPaths],
          appendSystemPrompt: options.appendSystemPrompt ? [options.appendSystemPrompt] : undefined,
          // The CLI's built-in extensions, which SDK sessions only get when asked for.
          extensionFactories: [
            { name: "codemode", factory: sdk.createCodemodeExtension(), replaceable: true, builtin: true },
            { name: "tool-search", factory: sdk.createToolSearchExtension(), replaceable: true, builtin: true },
            { name: "mcp", factory: sdk.createMcpExtension(), replaceable: true, builtin: true },
          ],
        },
      });
      const extensionErrors = services.resourceLoader.getExtensions().errors;
      if (extensionErrors.length > 0) {
        const details = extensionErrors.map(({ path, error }) => `${path}: ${error}`).join("; ");
        throw new Error(`pi could not load its extensions: ${details}`);
      }
      // pi checks the credentials of providers that extensions register in the background, and restores a stored
      // session's model only from a provider it already knows to be configured: wait for that check.
      await services.modelRuntime.getAvailable();
      const { session } = await sdk.createAgentSessionFromServices({ services, sessionManager });
      await session.bindExtensions({ mode: "rpc" });
      return session;
    },
    async listSessions(cwd) {
      const sessions =
        cwd === null ? await sdk.SessionManager.listAll() : await sdk.SessionManager.list(cwd, sessionDir(cwd));
      return sessions.map(({ id, cwd, name, firstMessage, modified }) => ({ id, cwd, name, firstMessage, modified }));
    },
    branchEntries(session) {
      return session.sessionManager.getBranch();
    },
  };
}
