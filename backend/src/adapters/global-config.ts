import { existsSync, readFileSync } from "node:fs";
import type { AgentMode } from "@webmux/api-contract";
import type { AgentId, CustomAgentConfig, CustomAgents } from "../domain/config";
import { writeFileAtomic } from "../lib/file-atomic";
import { isRecord } from "../lib/type-guards";
import { stringifyYaml } from "../lib/yaml";

function parseCustomAgent(raw: unknown): CustomAgentConfig | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.label !== "string" || !raw.label.trim()) return null;
  if (typeof raw.startCommand !== "string" || !raw.startCommand.trim()) return null;

  return {
    label: raw.label.trim(),
    startCommand: raw.startCommand.trim(),
    ...(typeof raw.resumeCommand === "string" && raw.resumeCommand.trim()
      ? { resumeCommand: raw.resumeCommand.trim() }
      : {}),
    ...(typeof raw.sandboxInstall === "string" && raw.sandboxInstall.trim()
      ? { sandboxInstall: raw.sandboxInstall.trim() }
      : {}),
  };
}

function parseCustomAgents(raw: unknown): CustomAgents {
  if (!isRecord(raw)) return {};

  return Object.entries(raw).reduce<CustomAgents>((acc, [id, value]) => {
    if (!id.trim()) return acc;
    const parsed = parseCustomAgent(value);
    if (parsed) {
      acc[id.trim()] = parsed;
    }
    return acc;
  }, {});
}

/** Parse the global config file; a missing or empty file is an empty document.
 *  Throws when the file exists but is not a YAML mapping. */
function readGlobalConfigDocument(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const parsed: unknown = Bun.YAML.parse(readFileSync(path, "utf8"));
  if (parsed === null || parsed === undefined) return {};
  if (!isRecord(parsed)) throw new Error(`Global config is not a YAML mapping: ${path}`);
  return parsed;
}

/** Read the custom agents from the global config file (`agents:`); a missing or
 *  unreadable file means no custom agents. */
export function loadGlobalCustomAgents(path: string): CustomAgents {
  try {
    return readGlobalCustomAgents(path);
  } catch {
    return {};
  }
}

/** Read the custom agents from the global config file, throwing when it exists
 *  but cannot be parsed. */
export function readGlobalCustomAgents(path: string): CustomAgents {
  return parseCustomAgents(readGlobalConfigDocument(path).agents);
}

const pendingUpdates = new Map<string, Promise<unknown>>();

/** Apply `update` to the file's current document and write it back. Updates of
 *  one file run one at a time, so none overwrites another's change. Refuses to
 *  write when the file exists but cannot be parsed. */
function updateGlobalConfigDocument<T>(path: string, update: (document: Record<string, unknown>) => T): Promise<T> {
  const run = async (): Promise<T> => {
    const document = readGlobalConfigDocument(path);
    const result = update(document);
    await writeFileAtomic(path, stringifyYaml(document));
    return result;
  };
  const next = (pendingUpdates.get(path) ?? Promise.resolve()).then(run);
  pendingUpdates.set(
    path,
    next.catch(() => undefined),
  );
  return next;
}

/** Set (or, with `null`, remove) one agent in the file's current `agents:`
 *  section, keeping its other agents and keys, and return the resulting agents. */
export function writeGlobalCustomAgent(
  path: string,
  agentId: AgentId,
  agent: CustomAgentConfig | null,
): Promise<CustomAgents> {
  return updateGlobalConfigDocument(path, (document) => {
    const agents = isRecord(document.agents) ? { ...document.agents } : {};
    if (agent) {
      agents[agentId] = {
        label: agent.label,
        startCommand: agent.startCommand,
        ...(agent.resumeCommand ? { resumeCommand: agent.resumeCommand } : {}),
        ...(agent.sandboxInstall ? { sandboxInstall: agent.sandboxInstall } : {}),
      };
    } else {
      delete agents[agentId];
    }
    if (Object.keys(agents).length === 0) {
      delete document.agents;
    } else {
      document.agents = agents;
    }
    return parseCustomAgents(document.agents);
  });
}

/** The mode new worktrees start in (`defaultAgentMode:`); terminal when the file
 *  is missing, unreadable or does not set it. */
export function loadGlobalDefaultAgentMode(path: string): AgentMode {
  try {
    return readGlobalConfigDocument(path).defaultAgentMode === "chat" ? "chat" : "terminal";
  } catch {
    return "terminal";
  }
}

/** Set `defaultAgentMode:`, keeping the file's other keys. */
export async function writeGlobalDefaultAgentMode(path: string, mode: AgentMode): Promise<void> {
  await updateGlobalConfigDocument(path, (document) => {
    document.defaultAgentMode = mode;
  });
}
