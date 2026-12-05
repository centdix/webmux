import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import {
  CreateWorktreeRequestSchema,
  OpenWorktreeRequestSchema,
  projectApiPaths,
  PruneWorktreesRequestSchema,
  RemoveWorktreeRequestSchema,
  SendWorktreePromptRequestSchema,
  SetWorktreeArchivedRequestSchema,
  SetWorktreeLabelRequestSchema,
  SetWorktreeProfileRequestSchema,
  WorktreeTabParamsSchema,
} from "@webmux/api-contract";
import { sendPrompt as sendTerminalPrompt } from "../adapters/terminal";
import { buildWorktreeTmuxTarget } from "../adapters/tmux";
import { paramsRoute, route, worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseOptionalJsonBody } from "../api-validation";
import type { WorktreeSnapshot } from "../domain/model";
import { isValidBranchName } from "../domain/policies";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import {
  ensureCreateTargetNotBusy,
  openGuardedWorktree,
  resolveIdleRouteWorktree,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  type ProjectContext,
} from "../project-context";
import { resolveAgentTerminalSubmitDelayMs } from "../services/agent-chat-service";
import { getAgentDefinition } from "../services/agent-registry";
import { buildCreateWorktreeTargets, resolveSelectedAgentIds } from "../services/lifecycle-service";
import { applyFromLinearSeed, buildSeedFromLinear, defaultSeedFromLinearDeps } from "../services/linear-seed-service";
import { buildNativeTerminalLaunch, buildNativeTerminalTmuxCommand } from "../services/native-terminal-service";
import { disarmOneshotIfArmed, normalizeOneshotConfig } from "../services/oneshot-watcher-service";

export function createWorktreeRoutes(ctx: ProjectContext): ProjectRoutes {
  const {
    projectDir: PROJECT_DIR,
    config,
    customAgents,
    projectRuntime,
    worktreeCreationTracker,
    reconciliationService,
    lifecycleService,
    busyGuards,
  } = ctx;

  async function apiGetNativeTerminalLaunch(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    await reconciliationService.reconcile(PROJECT_DIR);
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
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      await lifecycleService.refreshAgentTerminal(worktreeId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiCreateWorktree(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, CreateWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const envOverrides = body.envOverrides && Object.keys(body.envOverrides).length > 0 ? body.envOverrides : undefined;
    const branch = body.branch?.trim() ? body.branch.trim() : undefined;
    const baseBranch = body.baseBranch?.trim() ? body.baseBranch.trim() : undefined;
    const prompt = body.prompt?.trim() ? body.prompt.trim() : undefined;
    const profile = body.profile;
    const agent = body.agent;
    const agents = body.agents;
    const mode = body.mode;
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

    let resolvedBranch = branch;
    let resolvedPrompt = prompt;
    let resolvedMode = mode;

    if (body.fromLinear) {
      // The issue header becomes the prompt context; a linked PR means the branch already exists,
      // even when the caller named it.
      const seedResult = await buildSeedFromLinear({ issueId: body.fromLinear.issueId }, defaultSeedFromLinearDeps);
      if (!seedResult.ok) {
        return errorResponse(`Linear seed lookup failed: ${seedResult.error}`, seedResult.status);
      }
      ({
        branch: resolvedBranch,
        mode: resolvedMode,
        prompt: resolvedPrompt,
      } = applyFromLinearSeed({ branch: resolvedBranch, mode: resolvedMode, prompt: resolvedPrompt }, seedResult.data));
    }

    if (resolvedBranch) {
      const targetBranches = buildCreateWorktreeTargets(
        resolvedBranch,
        selectedAgents.map((agent) => ({ agent })),
      ).map((target) => target.branch);
      for (const targetBranch of targetBranches) {
        ensureCreateTargetNotBusy(ctx, targetBranch);
      }

      if (baseBranch && targetBranches.some((targetBranch) => targetBranch === baseBranch)) {
        return errorResponse("Base branch must differ from branch name", 400);
      }
    }

    const oneshot = normalizeOneshotConfig(body.oneshot);
    log.info(
      `[worktree:add] mode=${mode ?? "new"}${resolvedBranch ? ` branch=${resolvedBranch}` : ""}${baseBranch ? ` base=${baseBranch}` : ""}${profile ? ` profile=${profile}` : ""} agents=${selectedAgents.join(",")}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
    );
    const startedAt = Date.now();
    const result = await lifecycleService.createWorktrees({
      mode: resolvedMode,
      branch: resolvedBranch,
      baseBranch,
      prompt: resolvedPrompt,
      profile,
      ...(agents && agents.length > 0 ? { agents } : { agent }),
      envOverrides,
      ...(body.source ? { source: body.source } : {}),
      ...(oneshot ? { oneshot } : {}),
      ...(body.worktreeId ? { worktreeId: body.worktreeId } : {}),
    });
    log.info(
      `[worktree:add] done branches=${result.worktrees.map((worktree) => worktree.branch).join(",")} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse(
      {
        worktrees: result.worktrees.map((worktree) => ({
          ...worktree,
          tmux: buildWorktreeTmuxTarget(PROJECT_DIR, worktree.branch),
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
    const prompt = parsed.data.prompt?.trim() ? parsed.data.prompt.trim() : undefined;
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
    const body = parsed.data;

    log.info(`[worktree:archive] branch=${branch} archived=${body.archived}`);
    const startedAt = Date.now();
    await disarmOneshotIfArmed(ctx, worktreeId, "archive-worktree");
    await lifecycleService.setWorktreeArchived(worktreeId, body.archived);
    log.info(`[worktree:archive] done branch=${branch} archived=${body.archived} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true, archived: body.archived });
  }

  async function apiCreateWorktreeTab(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:create] branch=${branch}`);
      const result = await lifecycleService.createWorktreeTab(worktreeId);
      return jsonResponse({ tab: result.tab }, 201);
    });
  }

  async function apiSelectWorktreeTab(id: string, tabId: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:select] branch=${branch} tab=${tabId}`);
      await lifecycleService.selectWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiDeleteWorktreeTab(id: string, tabId: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:delete] branch=${branch} tab=${tabId}`);
      await lifecycleService.deleteWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiSetWorktreeLabel(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeLabelRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    log.info(`[worktree:label] branch=${branch} label=${body.label ? JSON.stringify(body.label) : "null"}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeLabel(worktreeId, body.label);
    log.info(
      `[worktree:label] done branch=${branch} label=${result.label ? JSON.stringify(result.label) : "null"} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, label: result.label });
  }

  async function apiSetWorktreeProfile(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeProfileRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    log.info(`[worktree:profile] branch=${branch} profile=${body.profile}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeProfile(worktreeId, body.profile);
    log.info(
      `[worktree:profile] done branch=${branch} profile=${result.profile} restarted=${result.restarted} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, profile: result.profile, restarted: result.restarted });
  }

  async function apiSendPrompt(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SendWorktreePromptRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const text = body.text;
    const preamble = body.preamble;
    log.info(`[worktree:send] branch=${branch} text="${text.slice(0, 80)}"`);
    await disarmOneshotIfArmed(ctx, worktreeId, "send-prompt");
    const terminalWorktree = await resolveTerminalWorktree(ctx, worktreeId);
    const submitDelayMs = resolveWorktreeTerminalSubmitDelayMs(terminalWorktree.agentName);
    const result = await sendTerminalPrompt(
      terminalWorktree.worktreeId,
      terminalWorktree.attachTarget,
      text,
      0,
      preamble,
      submitDelayMs,
    );
    if (!result.ok) return errorResponse(result.error, 503);
    return jsonResponse({ ok: true });
  }

  const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

  function sanitizeFilename(name: string): string {
    // Strip directory components, replace unsafe chars
    const base = name.split("/").pop()?.split("\\").pop() ?? "upload";
    return base.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload";
  }

  async function apiUploadFiles(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "upload-files");

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return errorResponse("Invalid multipart form data", 400);
    }

    const entries = formData.getAll("files");
    if (entries.length === 0) return errorResponse("No files provided", 400);

    const uploadDir = `/tmp/webmux-uploads/${worktreeId}`;
    mkdirSync(uploadDir, { recursive: true });

    const results: Array<{ path: string }> = [];
    for (const entry of entries) {
      if (!(entry instanceof File)) continue;
      if (!ALLOWED_IMAGE_TYPES.has(entry.type)) {
        return errorResponse(`Unsupported file type: ${entry.type}`, 400);
      }
      if (entry.size > MAX_FILE_SIZE) {
        return errorResponse(`File too large: ${entry.name} (max 10MB)`, 400);
      }
      const safeName = `${Date.now()}_${sanitizeFilename(entry.name)}`;
      const destPath = join(uploadDir, safeName);
      if (!resolve(destPath).startsWith(uploadDir + "/")) {
        return errorResponse("Invalid filename", 400);
      }
      await Bun.write(destPath, entry);
      results.push({ path: destPath });
    }

    log.info(`[upload] branch=${branch} files=${results.length}`);
    return jsonResponse({ files: results });
  }

  return {
    [projectApiPaths.fetchWorktrees]: {
      POST: route("POST", projectApiPaths.createWorktree, (req) => apiCreateWorktree(req)),
    },

    [projectApiPaths.pruneWorktrees]: {
      POST: route("POST", projectApiPaths.pruneWorktrees, (req) => apiPruneWorktrees(req)),
    },

    [projectApiPaths.removeWorktree]: {
      DELETE: worktreeRoute("DELETE", projectApiPaths.removeWorktree, (id, req) => apiDeleteWorktree(id, req)),
    },

    [projectApiPaths.openWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.openWorktree, (id, req) => apiOpenWorktree(id, req)),
    },

    [projectApiPaths.fetchNativeTerminalLaunch]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchNativeTerminalLaunch, (id) => apiGetNativeTerminalLaunch(id)),
    },

    [projectApiPaths.closeWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.closeWorktree, (id) => apiCloseWorktree(id)),
    },

    [projectApiPaths.refreshWorktreeAgentTerminal]: {
      POST: worktreeRoute("POST", projectApiPaths.refreshWorktreeAgentTerminal, (id) =>
        apiRefreshWorktreeAgentTerminal(id),
      ),
    },

    [projectApiPaths.setWorktreeArchived]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeArchived, (id, req) => apiSetWorktreeArchived(id, req)),
    },

    [projectApiPaths.setWorktreeLabel]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeLabel, (id, req) => apiSetWorktreeLabel(id, req)),
    },

    [projectApiPaths.setWorktreeProfile]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeProfile, (id, req) => apiSetWorktreeProfile(id, req)),
    },

    [projectApiPaths.sendWorktreePrompt]: {
      POST: worktreeRoute("POST", projectApiPaths.sendWorktreePrompt, (id, req) => apiSendPrompt(id, req)),
    },

    [projectApiPaths.uploadWorktreeFiles]: {
      POST: worktreeRoute("POST", projectApiPaths.uploadWorktreeFiles, (id, req) => apiUploadFiles(id, req)),
    },

    [projectApiPaths.createWorktreeTab]: {
      POST: worktreeRoute("POST", projectApiPaths.createWorktreeTab, (id) => apiCreateWorktreeTab(id)),
    },

    [projectApiPaths.selectWorktreeTab]: {
      POST: paramsRoute("POST", projectApiPaths.selectWorktreeTab, WorktreeTabParamsSchema, ({ id, tabId }) =>
        apiSelectWorktreeTab(id, tabId),
      ),
    },

    [projectApiPaths.deleteWorktreeTab]: {
      DELETE: paramsRoute("DELETE", projectApiPaths.deleteWorktreeTab, WorktreeTabParamsSchema, ({ id, tabId }) =>
        apiDeleteWorktreeTab(id, tabId),
      ),
    },
  };
}
