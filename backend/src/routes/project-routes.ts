import { resolve } from "node:path";
import { AvailableBranchesQuerySchema, projectApiPaths } from "@webmux/api-contract";
import { getDefaultProfileName, type ProjectConfig } from "../adapters/config";
import { route, type ProjectRoutes } from "../api-route";
import { parseQuery } from "../api-validation";
import { jsonResponse } from "../lib/http";
import { readProjectSnapshot, readProjectWorktrees, type ProjectContext } from "../project-context";
import { listAgentSummaries } from "../services/agent-registry";
import type { ProjectBackgroundService } from "../services/project-background-service";

export function createProjectRoutes(
  ctx: ProjectContext,
  background: Pick<ProjectBackgroundService, "isLinearAutoCreateEnabled" | "isAutoRemoveOnMergeEnabled">,
): ProjectRoutes {
  const { projectDir: PROJECT_DIR, config, customAgents, lifecycleService } = ctx;

  function getFrontendConfig(): {
    name: string;
    profiles: Array<{ name: string; systemPrompt?: string }>;
    agents: ReturnType<typeof listAgentSummaries>;
    defaultProfileName: string;
    defaultAgentId: ProjectConfig["workspace"]["defaultAgent"];
    autoName: boolean;
    startupEnvs: ProjectConfig["startupEnvs"];
    linkedRepos: Array<{ alias: string; dir?: string }>;
    linearAutoCreateWorktrees: boolean;
    autoRemoveOnMerge: boolean;
    projectDir: string;
    mainBranch: string;
    ide: ProjectConfig["workspace"]["ide"];
  } {
    const defaultProfileName = getDefaultProfileName(config);
    const orderedProfileEntries = Object.entries(config.profiles).sort(([left], [right]) => {
      if (left === defaultProfileName) return -1;
      if (right === defaultProfileName) return 1;
      return 0;
    });

    return {
      name: config.name,
      profiles: orderedProfileEntries.map(([name, profile]) => ({
        name,
        ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      })),
      agents: listAgentSummaries(customAgents.list()),
      defaultProfileName,
      defaultAgentId: config.workspace.defaultAgent,
      autoName: config.autoName !== null,
      startupEnvs: config.startupEnvs,
      linkedRepos: config.integrations.github.linkedRepos.map((lr) => ({
        alias: lr.alias,
        ...(lr.dir ? { dir: resolve(PROJECT_DIR, lr.dir) } : {}),
      })),
      linearAutoCreateWorktrees: background.isLinearAutoCreateEnabled(),
      autoRemoveOnMerge: background.isAutoRemoveOnMergeEnabled(),
      projectDir: PROJECT_DIR,
      mainBranch: config.workspace.mainBranch,
      ide: config.workspace.ide,
    };
  }

  // --- API handler functions (thin I/O layer, testable by injecting deps) ---

  async function apiGetProject(): Promise<Response> {
    return jsonResponse(await readProjectSnapshot(ctx));
  }

  async function apiGetWorktrees(): Promise<Response> {
    return jsonResponse({ worktrees: (await readProjectWorktrees(ctx)).worktrees });
  }

  async function apiListBranches(req: Request): Promise<Response> {
    const parsed = parseQuery(req, AvailableBranchesQuerySchema);
    if (!parsed.ok) return parsed.response;

    const includeRemote = parsed.data.includeRemote === true;
    return jsonResponse({
      branches: await lifecycleService.listAvailableBranches({ includeRemote }),
    });
  }

  async function apiListBaseBranches(): Promise<Response> {
    return jsonResponse({
      branches: await lifecycleService.listBaseBranches(),
    });
  }

  return {
    [projectApiPaths.fetchConfig]: {
      GET: () => jsonResponse(getFrontendConfig()),
    },

    [projectApiPaths.fetchAvailableBranches]: {
      GET: route("GET", projectApiPaths.fetchAvailableBranches, (req) => apiListBranches(req)),
    },

    [projectApiPaths.fetchBaseBranches]: {
      GET: route("GET", projectApiPaths.fetchBaseBranches, () => apiListBaseBranches()),
    },

    [projectApiPaths.fetchProject]: {
      GET: route("GET", projectApiPaths.fetchProject, () => apiGetProject()),
    },

    [projectApiPaths.fetchWorktrees]: {
      GET: route("GET", projectApiPaths.fetchWorktrees, () => apiGetWorktrees()),
    },
  };
}
