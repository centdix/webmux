/**
 * The only module that touches pi's SDK. The adapter runs the pi the user installed (the one the TUI runs), so
 * sessions, settings and extensions are the TUI's; the devDependency is only there for its types.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as PiModule from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  AgentSessionRuntime,
  ExtensionCommandContextActions,
  ExtensionError,
  ExtensionUIContext,
  InlineExtension,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type {
  AgentSession,
  AgentSessionEvent,
  ExtensionError,
  ExtensionUIDialogOptions,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
export type AgentMessage = AgentSession["messages"][number];
export type PiModel = NonNullable<AgentSession["model"]>;
export type PiImage = NonNullable<NonNullable<Parameters<AgentSession["prompt"]>[1]>["images"]>[number];
export type ThinkingLevel = AgentSession["thinkingLevel"];

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

async function readPackageName(dir: string): Promise<unknown> {
  const file = Bun.file(join(dir, "package.json"));
  return (await file.exists()) ? ((await file.json()) as { name?: unknown }).name : null;
}

/** The root of the pi package the `pi` binary belongs to: the binary's real path, then up to the package root. */
export async function findPiPackageRoot(cliPath: string): Promise<string> {
  let dir = dirname(realpathSync(cliPath));
  while (true) {
    if ((await readPackageName(dir)) === PI_PACKAGE_NAME) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${cliPath} is not part of an ${PI_PACKAGE_NAME} install`);
    dir = parent;
  }
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

/** What a user's extension (`agents.ts`) emits on pi's event bus of its subagents, each keyed by the id of the tool
 *  call that started it. */
export const SUBAGENT_CHANNELS = ["subagent:start", "subagent:event", "subagent:end"] as const;
export type SubagentChannel = (typeof SUBAGENT_CHANNELS)[number];

/** Where a user's extension (`tasks.ts`) emits `{ running }`, how many background tasks it runs, each time that
 *  changes. */
const TASKS_CHANNEL = "tasks:running";

export interface PiSessionOptions {
  cwd: string;
  /** Extension files loaded on top of the user's, like `pi -e`. */
  extensionPaths: readonly string[];
  /** Appended to pi's system prompt, like `pi --append-system-prompt`. */
  appendSystemPrompt: string | null;
  /** Gets what the user's extensions tell of their subagents on pi's event bus. */
  onSubagent(channel: SubagentChannel, data: unknown): void;
  /** Gets what they tell of their background tasks there. */
  onTasks(data: unknown): void;
}

/** Listens on pi's event bus, which extensions share, for what they tell of their subagents and background tasks. */
function backgroundListener({ onSubagent, onTasks }: PiSessionOptions): InlineExtension {
  return {
    name: "webmux-background",
    factory: (pi) => {
      for (const channel of SUBAGENT_CHANNELS) pi.events.on(channel, (data) => onSubagent(channel, data));
      pi.events.on(TASKS_CHANNEL, onTasks);
    },
  };
}

export interface PiSessionSummary {
  id: string;
  cwd: string;
  name: string | undefined;
  firstMessage: string;
  modified: Date;
}

export type { AgentSessionRuntime };

export interface Pi {
  /** A new session, or the stored session `sessionId` of `cwd`; null when there is no such session. The runtime's
   *  `dispose` shuts the session down as pi does on quit (`session_shutdown`, then pending credential writes). Its
   *  extensions are not bound yet: see `bindExtensions`. */
  openSession(options: PiSessionOptions, sessionId?: string): Promise<AgentSessionRuntime | null>;
  listSessions(cwd: string | null): Promise<PiSessionSummary[]>;
  /** The entries of the session's active branch, oldest first: what the TUI shows on resume. */
  branchEntries(session: AgentSession): SessionEntry[];
}

/** Loads the pi package `cliPath` belongs to. Its version is checked before launch (the agent's `minCliVersion`). */
export async function loadPi(cliPath: string): Promise<Pi> {
  const root = await findPiPackageRoot(cliPath);
  const load = (path: string): Promise<unknown> => import(pathToFileURL(join(root, "dist", path)).href);
  // A validated boundary: the package is the pi `findPiPackageRoot` found.
  const sdk = (await load("index.js")) as typeof PiModule;
  // The CLI's built-in extensions (codemode, tool search, MCP, ...), which SDK sessions only get when asked for.
  const builtins = ((await load("extensions/index.js")) as { builtInExtensions: InlineExtension[] }).builtInExtensions;
  return createPi(sdk, builtins);
}

function createPi(sdk: typeof PiModule, builtInExtensions: readonly InlineExtension[]): Pi {
  const agentDir = sdk.getAgentDir();
  const sessionDir = (cwd: string): string | undefined => {
    const fromEnv = Bun.env.PI_CODING_AGENT_SESSION_DIR;
    return fromEnv ? expandHome(fromEnv) : sdk.SettingsManager.create(cwd, agentDir).getSessionDir();
  };

  /** Project trust as pi decides it without a UI (`pi --mode rpc`): remembered, else the `defaultProjectTrust` setting. */
  const isProjectTrusted = (cwd: string): boolean => {
    const remembered = new sdk.ProjectTrustStore(agentDir).get(cwd);
    if (remembered !== null) return remembered;
    if (!sdk.hasTrustRequiringProjectResources(cwd)) return true;
    return sdk.SettingsManager.create(cwd, agentDir).getDefaultProjectTrust() === "always";
  };

  return {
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
      const ownExtensions = new Set(options.extensionPaths.map((path) => resolve(path)));
      const runtime = await sdk.createAgentSessionRuntime(
        async (target) => {
          const services = await sdk.createAgentSessionServices({
            cwd: target.cwd,
            agentDir: target.agentDir,
            settingsManager: sdk.SettingsManager.create(target.cwd, target.agentDir, {
              projectTrusted: isProjectTrusted(target.cwd),
            }),
            resourceLoaderOptions: {
              additionalExtensionPaths: [...options.extensionPaths],
              appendSystemPrompt: options.appendSystemPrompt ? [options.appendSystemPrompt] : undefined,
              extensionFactories: [...builtInExtensions, backgroundListener(options)],
            },
          });
          // webmux's own extensions must load; the user's are theirs to fix, and the session runs without them.
          for (const { path, error } of services.resourceLoader.getExtensions().errors) {
            if (ownExtensions.has(resolve(path))) throw new Error(`pi could not load ${path}: ${error}`);
            console.error(`pi could not load the extension ${path}: ${error}`);
          }
          // pi checks the credentials of providers that extensions register in the background, and restores a
          // stored session's model only from a provider it already knows to be configured: wait for that check.
          await services.modelRuntime.getAvailable();
          const created = await sdk.createAgentSessionFromServices({
            services,
            sessionManager: target.sessionManager,
            sessionStartEvent: target.sessionStartEvent,
          });
          return { ...created, services, diagnostics: services.diagnostics };
        },
        { cwd, agentDir, sessionManager },
      );
      return runtime;
    },
    async listSessions(cwd) {
      const sessions =
        cwd === null
          ? await sdk.SessionManager.listAll(sessionDir(process.cwd()))
          : await sdk.SessionManager.list(cwd, sessionDir(cwd));
      return sessions.map(({ id, cwd, name, firstMessage, modified }) => ({ id, cwd, name, firstMessage, modified }));
    },
    branchEntries(session) {
      return session.sessionManager.getBranch();
    },
  };
}

/** The dialogs extensions open (`ctx.ui`) that the adapter shows to the ACP client. */
export type PiDialogs = Pick<ExtensionUIContext, "select" | "confirm" | "input" | "editor" | "notify">;

export interface PiExtensionHost {
  dialogs: PiDialogs;
  onError(error: ExtensionError): void;
}

/** What an extension command can do to the session (`ctx.waitForIdle`, ...), as `pi --mode rpc` does. Moving to
 *  another session (new, fork, switch) is refused: the ACP session is this one. */
function commandContextActions(session: AgentSession): ExtensionCommandContextActions {
  const refused = async (): Promise<{ cancelled: boolean }> => ({ cancelled: true });
  return {
    waitForIdle: () => session.waitForIdle(),
    newSession: refused,
    fork: refused,
    switchSession: refused,
    navigateTree: async (targetId, options) => {
      const result = await session.navigateTree(targetId, {
        summarize: options?.summarize,
        customInstructions: options?.customInstructions,
        replaceInstructions: options?.replaceInstructions,
        label: options?.label,
      });
      return { cancelled: result.cancelled };
    },
    reload: () => session.reload(),
  };
}

/** Starts the session's extensions (`session_start`) with the host's dialogs; the rest of `ctx.ui` does nothing. */
export function bindExtensions(session: AgentSession, host: PiExtensionHost): Promise<void> {
  // Before binding, the runner's context is pi's no-op one: the base for what the adapter does not show.
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), ...host.dialogs };
  return session.bindExtensions({
    mode: "rpc",
    uiContext,
    commandContextActions: commandContextActions(session),
    onError: host.onError,
  });
}

/** The extension files of the session that failed to load (the session runs without them). */
export function extensionLoadErrors(runtime: AgentSessionRuntime): { path: string; error: string }[] {
  return runtime.services.resourceLoader.getExtensions().errors;
}

export interface PiCommand {
  name: string;
  description: string | undefined;
  source: "extension" | "prompt" | "skill";
  argumentHint: string | undefined;
}

/** The `/` commands a prompt can run, as `pi.getCommands()` lists them. Skills are offered even when the TUI's
 *  `enableSkillCommands` hides them: a prompt expands `/skill:name` either way. */
export function sessionCommands(session: AgentSession): PiCommand[] {
  const extensions = session.extensionRunner.getRegisteredCommands().map((command): PiCommand => ({
    name: command.invocationName,
    description: command.description,
    source: "extension",
    argumentHint: undefined,
  }));
  const templates = session.promptTemplates.map((template): PiCommand => ({
    name: template.name,
    description: template.description,
    source: "prompt",
    argumentHint: template.argumentHint,
  }));
  const skills = session.resourceLoader.getSkills().skills.map((skill): PiCommand => ({
    name: `skill:${skill.name}`,
    description: skill.description,
    source: "skill",
    argumentHint: undefined,
  }));
  return [...extensions, ...templates, ...skills];
}
