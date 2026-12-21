import { projectApi } from "./api";
import type { ProjectCache } from "./project-cache.svelte";
import type { AgentId, AppConfig } from "./types";

export async function saveProjectDefaultAgent(
  configs: ProjectCache<AppConfig>,
  project: string,
  agent: AgentId | null,
): Promise<void> {
  const { defaultAgentId, localDefaultAgentId } = await projectApi(project).updateDefaultAgent({ body: { agent } });
  configs.update(project, (current) => ({ ...current, defaultAgentId, localDefaultAgentId }));
}
