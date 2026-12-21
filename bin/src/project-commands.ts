import { resolve } from "node:path";
import {
  createHubApi,
  createProjectApi,
  DEFAULT_CONFIG_CREATED_NOTICE,
  type ProjectSummary,
} from "@webmux/api-contract";
import { parseCommandArgs, requireSubcommand } from "./commands";
import { reportError } from "./errors";
import { formatCommandHelp } from "./help";
import { formatJson, formatTable } from "./output";
import { CommandUsageError, serverOrigin, withServerConnection } from "./shared";

export type ParsedProjectCommand =
  | { subcommand: "ls" }
  | { subcommand: "add"; path: string }
  | { subcommand: "rm"; prefix: string }
  | { subcommand: "default-agent"; prefix: string; agent?: string | null };

export function parseProjectArgs(args: string[]): ParsedProjectCommand | null {
  const parsed = parseCommandArgs("project", args);
  if (!parsed) return null;
  const subcommand = requireSubcommand("project", parsed);
  const [, arg, extra, unexpected] = parsed.positionals;
  const reset = parsed.flag("reset");

  if (subcommand === "default-agent") {
    if (!arg) throw new CommandUsageError("Missing required argument: <prefix>");
    if (unexpected) throw new CommandUsageError(`Unexpected argument: ${unexpected}`);
    if (reset && extra) throw new CommandUsageError("Cannot pass both <agent> and --reset");
    return { subcommand, prefix: arg, ...(reset || extra ? { agent: reset ? null : extra } : {}) };
  }
  if (reset) throw new CommandUsageError("--reset is only valid with project default-agent");
  if (subcommand === "ls") {
    if (arg) throw new CommandUsageError(`Unexpected argument: ${arg}`);
    return { subcommand: "ls" };
  }
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  if (subcommand === "add") return { subcommand: "add", path: arg ?? "." };
  if (!arg) throw new CommandUsageError("Missing required argument: <prefix>");
  return { subcommand: "rm", prefix: arg };
}

export const PROJECT_COLUMNS = ["prefix", "name", "path", "active"] as const;

export function formatProjectTable(projects: ProjectSummary[]): string[] {
  return formatTable(
    PROJECT_COLUMNS,
    projects.map((project) => [project.prefix, project.name, project.path, project.active]),
  );
}

interface ProjectOutput {
  json: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

async function runParsedProjectCommand(
  parsed: ParsedProjectCommand,
  port: number,
  { json, stdout, stderr }: ProjectOutput,
): Promise<number> {
  const api = createHubApi({ origin: serverOrigin(port) });
  if (parsed.subcommand === "ls") {
    const { projects } = await withServerConnection(port, () => api.fetchProjects());
    if (json) {
      stdout(formatJson({ projects }));
      return 0;
    }
    for (const line of formatProjectTable(projects)) stdout(line);
    if (projects.length === 0) stderr("No projects. Add one with: webmux project add [path]");
    return 0;
  }

  if (parsed.subcommand === "add") {
    const absolute = resolve(process.cwd(), parsed.path);
    const { project, createdConfig, configPath } = await withServerConnection(port, () =>
      api.addProject({ body: { path: absolute } }),
    );
    if (json) {
      stdout(formatJson({ ...project, createdConfig, configPath }));
      return 0;
    }
    stdout(`Added ${project.name} (${project.prefix}) — ${project.path}`);
    if (createdConfig) for (const line of DEFAULT_CONFIG_CREATED_NOTICE) stdout(line);
    return 0;
  }

  if (parsed.subcommand === "default-agent") {
    const project = createProjectApi(parsed.prefix, { origin: serverOrigin(port) });
    const { agent } = parsed;
    const { defaultAgentId, localDefaultAgentId } = await withServerConnection(port, () =>
      agent === undefined ? project.fetchConfig() : project.updateDefaultAgent({ body: { agent } }),
    );
    stdout(json ? formatJson({ defaultAgentId, localDefaultAgentId }) : defaultAgentId);
    return 0;
  }

  await withServerConnection(port, () => api.removeProject({ params: { prefix: parsed.prefix } }));
  stdout(json ? formatJson({ removed: parsed.prefix }) : `Removed project: ${parsed.prefix}`);
  return 0;
}

export async function runProjectCommand(
  args: string[],
  port: number,
  output: Partial<ProjectOutput> = {},
): Promise<number> {
  const { json = false, stdout = console.log, stderr = console.error } = output;
  try {
    const parsed = parseProjectArgs(args);
    if (!parsed) {
      stdout(formatCommandHelp("project", json));
      return 0;
    }
    return await runParsedProjectCommand(parsed, port, { json, stdout, stderr });
  } catch (error) {
    return reportError(error, { command: "project", json, stdout, stderr });
  }
}
