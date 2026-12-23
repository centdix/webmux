import type { AgentId } from "./types";

/** The branch name for text typed in the branch menu. */
export function toBranchName(text: string): string {
  return text.trim().replace(/\s+/g, "-");
}

/** The branch each agent works on, as the server names them: prefixed once there are several. */
export function agentBranches(agentIds: AgentId[], name: string): string[] {
  return agentIds.length > 1 ? agentIds.map((agentId) => `${agentId}-${name}`) : [name];
}

export function joinNames(names: string[]): string {
  return new Intl.ListFormat("en").format(names);
}

/** What creating will do, in one sentence. `branch` is empty while its name is still to be generated. */
export function creationSummary(plan: {
  existing: boolean;
  branch: string;
  baseBranch: string;
  agentLabels: string[];
}): string {
  const agents = joinNames(plan.agentLabels);
  if (plan.existing) return `Checks out ${plan.branch} with ${agents}`;
  if (plan.agentLabels.length > 1) {
    return `${plan.agentLabels.length} new branches from ${plan.baseBranch}, one each for ${agents}`;
  }
  return `New branch ${plan.branch ? `${plan.branch} ` : ""}from ${plan.baseBranch} with ${agents}`;
}
