import {
  CreateWorktreeRequestSchema,
  OpenWorktreeRequestSchema,
  projectApiPaths,
  PruneWorktreesRequestSchema,
  RemoveWorktreeRequestSchema,
  SendWorktreePromptRequestSchema,
  SetWorktreeArchivedRequestSchema,
  SetWorktreeLabelRequestSchema,
  SetWorktreeAgentModeRequestSchema,
  SetWorktreeProfileRequestSchema,
  WorktreeTabParamsSchema,
} from "@webmux/api-contract";
import { sendPrompt as sendTerminalPrompt } from "../adapters/terminal";
import { buildWorktreeTmuxTarget } from "../adapters/tmux";
import { paramsRoute, route, worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseOptionalJsonBody } from "../api-validation";
import type { WorktreeSnapshot } from "../domain/model";
import { isValidBranchName } from "../domain/policies";
import { errorResponse, jsonResponse, resultResponse } from "../lib/http";
import { log } from "../lib/log";
import {
  ensureCreateTargetNotBusy,
  openGuardedWorktree,
  resolveIdleRouteWorktree,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  resolveWorktreeAcpAgent,
  type ProjectContext,
} from "../project-context";
import { resolveAgentTerminalSubmitDelayMs } from "../services/agent-chat-service";
import { getAgentDefinition } from "../services/agent-registry";
import { buildCreateWorktreeTargets, resolveSelectedAgentIds } from "../services/lifecycle-service";
import { applyFromLinearSeed, buildSeedFromLinear, defaultSeedFromLinearDeps } from "../services/linear-seed-service";
import { buildNativeTerminalLaunch, buildNativeTerminalTmuxCommand } from "../services/native-terminal-service";
import { disarmOneshotIfArmed, normalizeOneshotConfig } from "../services/oneshot-watcher-service";

function trimmedOrUndefined(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

export function createWorktreeRoutes(ctx: ProjectContext): ProjectRoutes {
  const {
    projectDir,
    config,
    customAgents,
    projectRuntime,
    worktreeCreationTracker,
    reconciliationService,
    lifecycleService,
    busyGuards,
  } = ctx;

  /** Run `fn` on the route's worktree while holding its tab-mutation guard (409 while busy). */
  async function withRouteTabGuard(
    id: string,
    fn: (worktree: { worktreeId: string; branch: string }) => Promise<Response>,
  ): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, () => fn({ worktreeId, branch }));
  }

  async function apiGetNativeTerminalLaunch(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    await reconciliationService.reconcile(projectDir);
    const launch = buildNativeTerminalLaunch({
      branch,
      state: projectRuntime.getWorktree(worktreeId),
      tmuxCommand: buildNativeTerminalTmuxCommand(Bun.env),
      sessionPrefix: `wm-native-${ctx.requestedPort}-`,
    });
    if (!launch.ok) {
      return errorResponse(launch.message, launch.reason === "not_found" ? 404 : 409);
    }
    return jsonResponse(launch.data);
  }

  function resolveWorktreeTerminalSubmitDelayMs(agentName: WorktreeSnapshot["agentName"]): number {
    return resolveAgentTerminalSubmitDelayMs({
      agentId: agentName,
      agent: agentName ? getAgentDefinition(customAgents.list(), agentName) : null,
    });
  }

  async function apiRefreshWorktreeAgentTerminal(id: string): Promise<Response> {
    return withRouteTabGuard(id, async ({ worktreeId }) => {
      await lifecycleService.refreshAgentTerminal(worktreeId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiSetWorktreeAgentMode(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, SetWorktreeAgentModeRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { mode, interrupt = false } = parsed.data;
    return withRouteTabGuard(id, async ({ worktreeId, branch }) => {
      log.info(`[worktree:mode] branch=${branch} mode=${mode} interrupt=${interrupt}`);
      const result = await lifecycleService.setAgentMode(worktreeId, mode, { interrupt });
      if (result.changed) await disarmOneshotIfArmed(ctx, worktreeId, "agent-mode-switch");
      return jsonResponse(result);
    });
  }

  async function apiCreateWorktree(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, CreateWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const { profile, agent, agents, mode } = body;
    const envOverrides = body.envOverrides && Object.keys(body.envOverrides).length > 0 ? body.envOverrides : undefined;
    const baseBranch = trimmedOrUndefined(body.baseBranch);
    const prompt = trimmedOrUndefined(body.prompt);
    const selectedAgents = resolveSelectedAgentIds({ agent, agents }, config.workspace.defaultAgent);

    if (baseBranch && !isValidBranchName(baseBranch)) {
      return errorResponse("Invalid base branch name", 400);
    }

    if (
      body.worktreeId &&
      (projectRuntime.getWorktree(body.worktreeId) || worktreeCreationTracker.has(body.worktreeId))
    ) {
      return errorResponse(`Worktree already exists: ${body.worktreeId}`, 409);
    }

    if (baseBranch && mode === "existing") {
      return errorResponse("Base branch is only supported for new branches", 400);
    }

    let target: { branch: string | undefined; mode: typeof mode; prompt: string | undefined } = {
      branch: trimmedOrUndefined(body.branch),
      mode,
      prompt,
    };
    if (body.fromLinear) {
      // The issue header becomes the prompt context; a linked PR means the branch already exists,
      // even when the caller named it.
      const seedResult = await buildSeedFromLinear({ issueId: body.fromLinear.issueId }, defaultSeedFromLinearDeps);
      if (!seedResult.ok) {
        return errorResponse(`Linear seed lookup failed: ${seedResult.error}`, seedResult.status);
      }
      target = applyFromLinearSeed(target, seedResult.data);
    }

    if (target.branch) {
      const targetBranches = buildCreateWorktreeTargets(
        target.branch,
        selectedAgents.map((agent) => ({ agent })),
      ).map((createTarget) => createTarget.branch);
      for (const targetBranch of targetBranches) {
        ensureCreateTargetNotBusy(ctx, targetBranch);
      }

      if (baseBranch && targetBranches.some((targetBranch) => targetBranch === baseBranch)) {
        return errorResponse("Base branch must differ from branch name", 400);
      }
    }

    const oneshot = normalizeOneshotConfig(body.oneshot);
    log.info(
      `[worktree:add] mode=${mode ?? "new"}${target.branch ? ` branch=${target.branch}` : ""}${baseBranch ? ` base=${baseBranch}` : ""}${profile ? ` profile=${profile}` : ""} agents=${selectedAgents.join(",")}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
    );
    const startedAt = Date.now();
    const result = await lifecycleService.createWorktrees({
      mode: target.mode,
      branch: target.branch,
      baseBranch,
      prompt: target.prompt,
      profile,
      ...(agents && agents.length > 0 ? { agents } : { agent }),
      envOverrides,
      ...(body.source ? { source: body.source } : {}),
      ...(oneshot ? { oneshot } : {}),
      ...(body.worktreeId ? { worktreeId: body.worktreeId } : {}),
      ...(body.agentMode ? { agentMode: body.agentMode } : {}),
    });
    log.info(
      `[worktree:add] done branches=${result.worktrees.map((worktree) => worktree.branch).join(",")} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse(
      {
        worktrees: result.worktrees.map((worktree) => ({
          ...worktree,
          tmux: buildWorktreeTmuxTarget(projectDir, worktree.branch),
        })),
      },
      201,
    );
  }

  async function apiDeleteWorktree(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseOptionalJsonBody(req, RemoveWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { force = false, keepBranch = false } = parsed.data;
    return busyGuards.withRemoving(worktreeId, branch, async () => {
      log.info(`[worktree:rm] branch=${branch} worktreeId=${worktreeId} force=${force} keepBranch=${keepBranch}`);
      const startedAt = Date.now();
      const { branchDeleted } = await lifecycleService.removeWorktree(worktreeId, { force, keepBranch });
      log.info(`[worktree:rm] done branch=${branch} ms=${Date.now() - startedAt}`);
      return jsonResponse({ ok: true, branchDeleted });
    });
  }

  async function apiOpenWorktree(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, OpenWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;
    const prompt = trimmedOrUndefined(parsed.data.prompt);
    const oneshot = normalizeOneshotConfig(parsed.data.oneshot);
    log.info(
      `[worktree:open] branch=${branch}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
    );
    // Intentionally NOT disarming here: opening a closed session is "let me peek
    // at the agent's progress", not "I'm taking over". The actual interaction
    // (terminal input, chat send, upload, etc.) is what fires disarm.
    const tmuxTarget = await openGuardedWorktree(ctx, worktreeId, branch, { prompt, ...(oneshot ? { oneshot } : {}) });
    // Drop the previous run's outcome before answering, so a resumed run is not
    // reported as already finished by a snapshot read before the next reconcile.
    if (oneshot && projectRuntime.getWorktree(worktreeId)) projectRuntime.setOneshot(worktreeId, oneshot, null);
    return jsonResponse({ ok: true, tmux: tmuxTarget });
  }

  async function apiPruneWorktrees(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, PruneWorktreesRequestSchema);
    if (!parsed.ok) return parsed.response;
    const dryRun = parsed.data.dryRun === true;
    log.info(
      `[worktree:prune]${dryRun ? " dryRun=true" : ""}${parsed.data.branches ? ` confirmed=${parsed.data.branches.join(",")}` : ""}`,
    );
    const startedAt = Date.now();
    const result = await lifecycleService.pruneWorktrees({
      dryRun,
      ...(parsed.data.branches ? { branches: parsed.data.branches } : {}),
      skip: (worktreeId) => busyGuards.isBusy(worktreeId),
      guardRemoval: (worktreeId, branch, remove) => busyGuards.withRemoving(worktreeId, branch, remove),
    });
    log.info(
      `[worktree:prune] done branches=${result.removedBranches.join(",")} skipped=${result.skipped.length} failed=${result.failed.length} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ branches: result.removedBranches, skipped: result.skipped, failed: result.failed });
  }

  async function apiCloseWorktree(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    log.info(`[worktree:close] branch=${branch}`);
    const startedAt = Date.now();
    await disarmOneshotIfArmed(ctx, worktreeId, "close-worktree");
    await lifecycleService.closeWorktree(worktreeId);
    log.info(`[worktree:close] done branch=${branch} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true });
  }

  async function apiSetWorktreeArchived(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeArchivedRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { archived } = parsed.data;

    log.info(`[worktree:archive] branch=${branch} archived=${archived}`);
    const startedAt = Date.now();
    await disarmOneshotIfArmed(ctx, worktreeId, "archive-worktree");
    await lifecycleService.setWorktreeArchived(worktreeId, archived);
    log.info(`[worktree:archive] done branch=${branch} archived=${archived} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true, archived });
  }

  async function apiCreateWorktreeTab(id: string): Promise<Response> {
    return withRouteTabGuard(id, async ({ worktreeId, branch }) => {
      log.info(`[worktree:tab:create] branch=${branch}`);
      const result = await lifecycleService.createWorktreeTab(worktreeId);
      return jsonResponse({ tab: result.tab }, 201);
    });
  }

  async function apiSelectWorktreeTab({ id, tabId }: { id: string; tabId: string }): Promise<Response> {
    return withRouteTabGuard(id, async ({ worktreeId, branch }) => {
      log.info(`[worktree:tab:select] branch=${branch} tab=${tabId}`);
      await lifecycleService.selectWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiDeleteWorktreeTab({ id, tabId }: { id: string; tabId: string }): Promise<Response> {
    return withRouteTabGuard(id, async ({ worktreeId, branch }) => {
      log.info(`[worktree:tab:delete] branch=${branch} tab=${tabId}`);
      await lifecycleService.deleteWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiSetWorktreeLabel(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeLabelRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { label } = parsed.data;

    log.info(`[worktree:label] branch=${branch} label=${label ? JSON.stringify(label) : "null"}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeLabel(worktreeId, label);
    log.info(
      `[worktree:label] done branch=${branch} label=${result.label ? JSON.stringify(result.label) : "null"} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, label: result.label });
  }

  async function apiSetWorktreeProfile(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeProfileRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { profile } = parsed.data;

    log.info(`[worktree:profile] branch=${branch} profile=${profile}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeProfile(worktreeId, profile);
    log.info(
      `[worktree:profile] done branch=${branch} profile=${result.profile} restarted=${result.restarted} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, profile: result.profile, restarted: result.restarted });
  }

  async function apiSendPrompt(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SendWorktreePromptRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { text, preamble, mode } = parsed.data;
    log.info(`[worktree:send] branch=${branch} text="${text.slice(0, 80)}"`);
    await disarmOneshotIfArmed(ctx, worktreeId, "send-prompt");
    // Chat mode has no agent pane to type into: the prompt is a turn of the ACP session (D8).
    if (resolveWorktreeAcpAgent(ctx, worktreeId)) {
      const sent = await ctx.acpSessions.send(worktreeId, preamble ? `${preamble}\n\n${text}` : text, mode);
      return resultResponse(sent, (data) => ({ ok: true, delivery: data.delivery }));
    }
    const terminalWorktree = await resolveTerminalWorktree(ctx, worktreeId);
    const result = await sendTerminalPrompt(
      terminalWorktree.worktreeId,
      terminalWorktree.attachTarget,
      text,
      0,
      preamble,
      resolveWorktreeTerminalSubmitDelayMs(terminalWorktree.agentName),
    );
    if (!result.ok) return errorResponse(result.error, 503);
    return jsonResponse({ ok: true, delivery: "typed" });
  }

  return {
    [projectApiPaths.fetchWorktrees]: {
      POST: route("POST", projectApiPaths.createWorktree, apiCreateWorktree),
    },

    [projectApiPaths.pruneWorktrees]: {
      POST: route("POST", projectApiPaths.pruneWorktrees, apiPruneWorktrees),
    },

    [projectApiPaths.removeWorktree]: {
      DELETE: worktreeRoute("DELETE", projectApiPaths.removeWorktree, apiDeleteWorktree),
    },

    [projectApiPaths.openWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.openWorktree, apiOpenWorktree),
    },

    [projectApiPaths.fetchNativeTerminalLaunch]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchNativeTerminalLaunch, apiGetNativeTerminalLaunch),
    },

    [projectApiPaths.closeWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.closeWorktree, apiCloseWorktree),
    },

    [projectApiPaths.refreshWorktreeAgentTerminal]: {
      POST: worktreeRoute("POST", projectApiPaths.refreshWorktreeAgentTerminal, apiRefreshWorktreeAgentTerminal),
    },

    [projectApiPaths.setWorktreeArchived]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeArchived, apiSetWorktreeArchived),
    },

    [projectApiPaths.setWorktreeLabel]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeLabel, apiSetWorktreeLabel),
    },

    [projectApiPaths.setWorktreeProfile]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeProfile, apiSetWorktreeProfile),
    },

    [projectApiPaths.setWorktreeAgentMode]: {
      POST: worktreeRoute("POST", projectApiPaths.setWorktreeAgentMode, apiSetWorktreeAgentMode),
    },

    [projectApiPaths.sendWorktreePrompt]: {
      POST: worktreeRoute("POST", projectApiPaths.sendWorktreePrompt, apiSendPrompt),
    },

    [projectApiPaths.createWorktreeTab]: {
      POST: worktreeRoute("POST", projectApiPaths.createWorktreeTab, apiCreateWorktreeTab),
    },

    [projectApiPaths.selectWorktreeTab]: {
      POST: paramsRoute("POST", projectApiPaths.selectWorktreeTab, WorktreeTabParamsSchema, apiSelectWorktreeTab),
    },

    [projectApiPaths.deleteWorktreeTab]: {
      DELETE: paramsRoute("DELETE", projectApiPaths.deleteWorktreeTab, WorktreeTabParamsSchema, apiDeleteWorktreeTab),
    },
  };
}
