import { mkdir } from "node:fs/promises";
import type { AgentChatConfigSelectOption } from "@webmux/api-contract";
import {
  type AcpAdapterLauncher,
  type AcpResult,
  acpStartErrorMessage,
  createAcpClientApp,
  initializeAcpAdapter,
} from "../adapters/acp-process";
import { getAgentAdapter } from "../agents";
import type { AgentKind } from "../domain/config";
import { MODEL_CONFIG_ID } from "../domain/model";
import { log } from "../lib/log";
import { convertConfigOptions } from "./acp-chat-projection";

type AgentModels = AcpResult<AgentChatConfigSelectOption[]>;

export interface AgentModelsServiceDependencies {
  launch: AcpAdapterLauncher;
  /** Where the adapters run: outside any project, so the sessions they open belong to none. */
  cwd: string;
  timeoutMs?: number;
}

/** Long enough that opening the create dialog again is instant, short enough to follow a CLI update or a login. */
const CACHE_MS = 10 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Claude's name for "no choice", which callers offer themselves by not naming a model. */
const NO_CHOICE_VALUE = "default";

/** The models each built-in agent offers. Only the agent knows them, and it lists them with a session's settings:
 *  its adapter is started for a session that gets no prompt, then stopped. */
export class AgentModelsService {
  private readonly cache = new Map<AgentKind, { expiresAt: number; models: Promise<AgentModels> }>();

  constructor(private readonly deps: AgentModelsServiceDependencies) {}

  async list(agent: AgentKind): Promise<AgentModels> {
    const cached = this.cache.get(agent);
    if (cached && cached.expiresAt > Date.now()) return await cached.models;
    const entry = { expiresAt: Date.now() + CACHE_MS, models: this.discover(agent) };
    this.cache.set(agent, entry);
    const models = await entry.models;
    if (!models.ok && this.cache.get(agent) === entry) this.cache.delete(agent);
    return models;
  }

  private async discover(agent: AgentKind): Promise<AgentModels> {
    const { acp: spec, binary, label } = getAgentAdapter(agent);
    if (!spec) return { ok: false, error: `${label} has no ACP adapter` };
    const { cwd, launch, timeoutMs = DEFAULT_TIMEOUT_MS } = this.deps;
    await mkdir(cwd, { recursive: true });
    const launched = await launch(
      {
        worktreeId: `models-${agent}`,
        agentBinary: binary,
        // `launchEnv` prepares a worktree's session, from files only a worktree has.
        spec: { ...spec, systemPrompt: "session", launchEnv: undefined },
        cwd,
        gitDir: cwd,
        env: {},
        systemPrompt: "",
        yolo: false,
        configChoices: [],
      },
      createAcpClientApp({
        onSessionUpdate: () => {},
        onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
        onElicitation: async () => ({ action: "cancel" }),
      }),
    );
    if (!launched.ok) return launched;
    const adapter = launched.data;
    let timedOut = false;
    // Stopping the adapter fails the request in flight.
    const timer = setTimeout(() => {
      timedOut = true;
      void adapter.stop();
    }, timeoutMs);
    try {
      await initializeAcpAdapter(adapter);
      const session = await adapter.agent.request("session/new", { cwd, mcpServers: [] });
      const option = convertConfigOptions(session.configOptions ?? []).find((entry) => entry.id === MODEL_CONFIG_ID);
      const models = option?.type === "select" ? option.options : [];
      return { ok: true, data: models.filter((model) => model.value !== NO_CHOICE_VALUE) };
    } catch (error) {
      const message = timedOut ? `${label} did not answer in time` : acpStartErrorMessage(error, binary, "try again");
      log.warn(`[acp] agent=${agent} listing models failed: ${message}`);
      return { ok: false, error: message };
    } finally {
      clearTimeout(timer);
      void adapter.stop();
    }
  }
}
