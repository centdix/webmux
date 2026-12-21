import { resolve } from "node:path";
import {
  AvailableBranchesQuerySchema,
  projectApiPaths,
  UpdateDefaultAgentRequestSchema,
  type AppConfig,
} from "@webmux/api-contract";
import { getDefaultProfileName, persistLocalDefaultAgent } from "../adapters/config";
import { route, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseQuery } from "../api-validation";
import { errorResponse, jsonResponse } from "../lib/http";
import { readProjectSnapshot, type ProjectContext } from "../project-context";
import { getAgentDefinition, listAgentSummaries } from "../services/agent-registry";
import type { ProjectBackgroundService } from "../services/project-background-service";

export function createProjectRoutes(
  ctx: ProjectContext,
  background: Pick<ProjectBackgroundService, "isLinearAutoCreateEnabled" | "isAutoRemoveOnMergeEnabled">,
): ProjectRoutes {
  const { projectDir, config, customAgents, lifecycleService } = ctx;

  function getFrontendConfig(): AppConfig {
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
      ...lifecycleService.getDefaultAgentSettings(),
      autoName: config.autoName !== null,
      startupEnvs: config.startupEnvs,
      linkedRepos: config.integrations.github.linkedRepos.map((lr) => ({
        alias: lr.alias,
        ...(lr.dir ? { dir: resolve(projectDir, lr.dir) } : {}),
      })),
      linearAutoCreateWorktrees: background.isLinearAutoCreateEnabled(),
      autoRemoveOnMerge: background.isAutoRemoveOnMergeEnabled(),
      projectDir,
      mainBranch: config.workspace.mainBranch,
      ide: config.workspace.ide,
    };
  }

  async function apiUpdateDefaultAgent(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, UpdateDefaultAgentRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { agent } = parsed.data;
    if (agent !== null && !getAgentDefinition(customAgents.list(), agent)) {
      return errorResponse(`Unknown agent: ${agent}`, 400);
    }
    await persistLocalDefaultAgent(projectDir, agent);
    return jsonResponse(getFrontendConfig());
  }

  async function apiGetProject(): Promise<Response> {
    return jsonResponse(await readProjectSnapshot(ctx));
  }

  async function apiGetWorktrees(): Promise<Response> {
    return jsonResponse({ worktrees: (await readProjectSnapshot(ctx)).worktrees });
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

    [projectApiPaths.updateDefaultAgent]: {
      PUT: route("PUT", projectApiPaths.updateDefaultAgent, apiUpdateDefaultAgent),
    },

    [projectApiPaths.fetchAvailableBranches]: {
      GET: route("GET", projectApiPaths.fetchAvailableBranches, apiListBranches),
    },

    [projectApiPaths.fetchBaseBranches]: {
      GET: route("GET", projectApiPaths.fetchBaseBranches, apiListBaseBranches),
    },

    [projectApiPaths.fetchProject]: {
      GET: route("GET", projectApiPaths.fetchProject, apiGetProject),
    },

    [projectApiPaths.fetchWorktrees]: {
      GET: route("GET", projectApiPaths.fetchWorktrees, apiGetWorktrees),
    },
  };
}
