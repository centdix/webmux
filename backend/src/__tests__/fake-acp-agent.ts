import {
  type AgentContext,
  type ClientApp,
  type SessionConfigOption,
  type SessionInfo,
  type SessionUpdate,
  type StopReason,
  type SystemPrompt,
  agent,
} from "@agentclientprotocol/sdk";
import type { AcpAdapterConnection, AcpAdapterLauncher } from "../adapters/acp-process";
import type { AcpConfigChoice } from "../domain/model";
import { isRecord } from "../lib/type-guards";

export interface FakePromptContext {
  sessionId: string;
  text: string;
  client: AgentContext;
  /** Resolves when the client sends `session/cancel` for this session. */
  cancelled: Promise<void>;
  /** Sends an update of the session, or of the subagent whose session is `sessionId`. */
  update(update: SessionUpdate, sessionId?: string): Promise<void>;
}

/** A session's config, as an adapter holds it: in the process, so a fresh adapter starts from the defaults. */
interface FakeSessionConfig {
  mode: string;
  model: string;
  effort: string;
}

function systemPromptText(systemPrompt: SystemPrompt | null | undefined): string | null {
  return systemPrompt?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? null;
}

function selectOption(
  id: string,
  name: string,
  currentValue: string,
  values: string[],
  category = id,
): SessionConfigOption {
  return {
    id,
    name,
    category,
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

/** An ACP agent built with the SDK's agent side, connected in memory: it records what the
 *  client asked and runs each prompt through `onPrompt`. */
export class FakeAcpAgent {
  readonly newSessions: { cwd: string; systemPrompt: string | null }[] = [];
  readonly loads: string[] = [];
  /** The system prompt each `session/load` carried, in order. */
  readonly loadSystemPrompts: (string | null)[] = [];
  /** The `_meta` each `session/new`, `session/load` and `session/resume` carried, in order. */
  readonly sessionMetas: unknown[] = [];
  /** With the session's config when the prompt arrived. */
  readonly prompts: { sessionId: string; text: string; mode: string | null; model: string | null }[] = [];
  readonly configCalls: { configId: string; value: string | boolean }[] = [];
  readonly launches: string[] = [];
  /** The config choices each launch got, in order. */
  readonly launchChoices: AcpConfigChoice[][] = [];
  stops = 0;
  /** While set, `stop` waits for it after closing the connection, like a process group slow to exit. */
  stopDelay: Promise<void> | null = null;
  /** Replayed by `session/load`, per session id. */
  readonly history = new Map<string, SessionUpdate[]>();
  /** While set, a `session/load` waits for it once its history is sent, before answering. */
  loadGate: Promise<void> | null = null;
  /** Advertise `session/resume` at `initialize`. */
  canResume = false;
  readonly resumes: string[] = [];
  /** Thrown by `session/resume` while set. */
  resumeError: Error | null = null;
  /** What a session starts with, and what the adapter advertises. */
  defaultMode = "default";
  defaultModel = "sonnet";
  modes = ["default", "plan", "bypassPermissions"];
  models = ["sonnet", "haiku"];
  /** Advertised as the `effort` option while set. */
  efforts: string[] = [];
  /** Advertise the `_session/steering` extension at `initialize`. */
  steering = false;
  /** The texts steered into a running prompt, in order. */
  readonly steers: string[] = [];
  /** While set, every steer is answered with it (`promptRequired`: no turn could take it). */
  steerOutcome: string | null = null;
  /** While set, a steer waits for it before answering, so the turn can end in between. */
  steerGate: Promise<void> | null = null;
  /** Thrown by every steer while set. */
  steerError: Error | null = null;
  /** Listed by `session/list`, which is advertised while set. */
  listedSessions: SessionInfo[] | null = null;
  /** `session/list` pages hold this many sessions. */
  listPageSize = 50;
  /** The params of each `session/list`, in order. */
  readonly listCalls: { cwd: string | null; cursor: string | null }[] = [];
  /** Thrown by `session/new` while set, like an adapter whose agent is not logged in. */
  newSessionError: Error | null = null;
  onPrompt: (context: FakePromptContext) => Promise<StopReason> = async (context) => {
    await context.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "pong" },
      messageId: `reply-${this.prompts.length}`,
    });
    return "end_turn";
  };
  private nextSession = 1;
  private closeConnection: () => void = () => {};
  private readonly cancelWaiters = new Map<string, () => void>();
  private readonly activePrompts = new Set<string>();

  readonly launcher: AcpAdapterLauncher = async (input, app) => {
    this.launches.push(input.worktreeId);
    this.launchChoices.push(input.configChoices);
    return { ok: true, data: this.connect(app) };
  };

  /** The adapter process dies on its own. */
  crash(): void {
    this.closeConnection();
  }

  private connect(app: ClientApp): AcpAdapterConnection {
    const connection = app.connect(this.build());
    this.closeConnection = () => connection.close();
    return {
      agent: connection.agent,
      closed: connection.closed,
      signal: connection.signal,
      stop: async () => {
        this.stops += 1;
        connection.close();
        await connection.closed.catch(() => {});
        if (this.stopDelay) await this.stopDelay;
      },
    };
  }

  private configOptions(config: FakeSessionConfig): SessionConfigOption[] {
    return [
      selectOption("mode", "Mode", config.mode, this.modes),
      selectOption("model", "Model", config.model, this.models),
      ...(this.efforts.length > 0
        ? [selectOption("effort", "Effort", config.effort, this.efforts, "thought_level")]
        : []),
    ];
  }

  private build(): ReturnType<typeof agent> {
    const configs = new Map<string, FakeSessionConfig>();
    const openConfig = (sessionId: string): FakeSessionConfig => {
      const config = { mode: this.defaultMode, model: this.defaultModel, effort: this.efforts[0] ?? "" };
      configs.set(sessionId, config);
      return config;
    };
    return agent({ name: "fake" })
      .onRequest("initialize", () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            ...(this.listedSessions ? { list: {} } : {}),
            ...(this.canResume ? { resume: {} } : {}),
          },
        },
        ...(this.steering ? { _meta: { steering: { supported: true } } } : {}),
      }))
      .onRequest<{ sessionId: string; text: string }, { outcome: string }>(
        "_session/steering",
        (params) => {
          if (!isRecord(params) || typeof params.sessionId !== "string" || !Array.isArray(params.prompt)) {
            throw new Error("invalid steering params");
          }
          const text = params.prompt
            .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
            .join("");
          return { sessionId: params.sessionId, text };
        },
        async ({ params }) => {
          if (this.steerGate) await this.steerGate;
          if (this.steerError) throw this.steerError;
          if (this.steerOutcome) return { outcome: this.steerOutcome };
          if (!this.activePrompts.has(params.sessionId)) return { outcome: "promptRequired" };
          this.steers.push(params.text);
          return { outcome: "injected" };
        },
      )
      .onRequest("session/new", ({ params }) => {
        this.sessionMetas.push(params._meta);
        if (this.newSessionError) throw this.newSessionError;
        this.newSessions.push({ cwd: params.cwd, systemPrompt: systemPromptText(params.systemPrompt) });
        const sessionId = `session-${this.nextSession++}`;
        return { sessionId, configOptions: this.configOptions(openConfig(sessionId)) };
      })
      .onRequest("session/list", ({ params }) => {
        this.listCalls.push({ cwd: params.cwd ?? null, cursor: params.cursor ?? null });
        const start = Number(params.cursor ?? "0");
        const all = this.listedSessions ?? [];
        const end = start + this.listPageSize;
        return { sessions: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) };
      })
      .onRequest("session/load", async ({ params, client }) => {
        this.sessionMetas.push(params._meta);
        this.loads.push(params.sessionId);
        this.loadSystemPrompts.push(systemPromptText(params.systemPrompt));
        const history = this.history.get(params.sessionId);
        if (!history) throw new Error(`unknown session ${params.sessionId}`);
        for (const update of history) await client.notify("session/update", { sessionId: params.sessionId, update });
        if (this.loadGate) await this.loadGate;
        return { configOptions: this.configOptions(openConfig(params.sessionId)) };
      })
      .onRequest("session/resume", ({ params }) => {
        this.sessionMetas.push(params._meta);
        this.resumes.push(params.sessionId);
        if (this.resumeError) throw this.resumeError;
        return { configOptions: this.configOptions(openConfig(params.sessionId)) };
      })
      .onRequest("session/set_config_option", ({ params }) => {
        this.configCalls.push({ configId: params.configId, value: params.value });
        const config = configs.get(params.sessionId);
        if (!config) throw new Error(`unknown session ${params.sessionId}`);
        const values: Record<string, string[]> = { mode: this.modes, model: this.models, effort: this.efforts };
        if (typeof params.value !== "string" || !values[params.configId]?.includes(params.value)) {
          throw new Error(`invalid value for ${params.configId}`);
        }
        if (params.configId === "mode") config.mode = params.value;
        else if (params.configId === "model") config.model = params.value;
        else config.effort = params.value;
        return { configOptions: this.configOptions(config) };
      })
      .onRequest("session/prompt", async ({ params, client }) => {
        const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
        const config = configs.get(params.sessionId);
        this.prompts.push({
          sessionId: params.sessionId,
          text,
          mode: config?.mode ?? null,
          model: config?.model ?? null,
        });
        const cancelled = new Promise<void>((resolve) => this.cancelWaiters.set(params.sessionId, resolve));
        this.activePrompts.add(params.sessionId);
        try {
          const stopReason = await this.onPrompt({
            sessionId: params.sessionId,
            text,
            client,
            cancelled,
            update: (update, sessionId = params.sessionId) => client.notify("session/update", { sessionId, update }),
          });
          return { stopReason };
        } finally {
          this.activePrompts.delete(params.sessionId);
        }
      })
      .onNotification("session/cancel", ({ params }) => {
        this.cancelWaiters.get(params.sessionId)?.();
      });
  }
}
