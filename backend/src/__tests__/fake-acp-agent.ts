import {
  type AgentContext,
  type ClientApp,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  agent,
} from "@agentclientprotocol/sdk";
import type { AcpAdapterConnection, AcpAdapterLauncher } from "../adapters/acp-process";

export interface FakePromptContext {
  sessionId: string;
  text: string;
  client: AgentContext;
  /** Resolves when the client sends `session/cancel` for this session. */
  cancelled: Promise<void>;
  update(update: SessionUpdate): Promise<void>;
}

const MODE_OPTION_VALUES = ["default", "plan", "bypassPermissions"];

function modeOption(currentValue: string): SessionConfigOption {
  return {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue,
    options: MODE_OPTION_VALUES.map((value) => ({ value, name: value })),
  };
}

/** An ACP agent built with the SDK's agent side, connected in memory: it records what the
 *  client asked and runs each prompt through `onPrompt`. */
export class FakeAcpAgent {
  readonly newSessions: { cwd: string; systemPrompt: string | null }[] = [];
  readonly loads: string[] = [];
  readonly prompts: { sessionId: string; text: string }[] = [];
  readonly configCalls: { configId: string; value: string | boolean }[] = [];
  readonly launches: string[] = [];
  stops = 0;
  /** While set, `stop` waits for it after closing the connection, like a process group slow to exit. */
  stopDelay: Promise<void> | null = null;
  /** Replayed by `session/load`, per session id. */
  readonly history = new Map<string, SessionUpdate[]>();
  mode = "default";
  onPrompt: (context: FakePromptContext) => Promise<StopReason> = async (context) => {
    await context.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "pong" },
      messageId: `reply-${this.prompts.length}`,
    });
    return "end_turn";
  };
  private nextSession = 1;
  private readonly cancelWaiters = new Map<string, () => void>();

  readonly launcher: AcpAdapterLauncher = async (input, app) => {
    this.launches.push(input.worktreeId);
    return { ok: true, data: this.connect(app) };
  };

  private connect(app: ClientApp): AcpAdapterConnection {
    const connection = app.connect(this.build());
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

  private build(): ReturnType<typeof agent> {
    return agent({ name: "fake" })
      .onRequest("initialize", () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
      .onRequest("session/new", ({ params }) => {
        const systemPrompt = params.systemPrompt?.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("");
        this.newSessions.push({ cwd: params.cwd, systemPrompt: systemPrompt ?? null });
        const sessionId = `session-${this.nextSession++}`;
        return { sessionId, configOptions: [modeOption(this.mode)] };
      })
      .onRequest("session/load", async ({ params, client }) => {
        this.loads.push(params.sessionId);
        const history = this.history.get(params.sessionId);
        if (!history) throw new Error(`unknown session ${params.sessionId}`);
        for (const update of history) await client.notify("session/update", { sessionId: params.sessionId, update });
        return { configOptions: [modeOption(this.mode)] };
      })
      .onRequest("session/set_config_option", ({ params }) => {
        this.configCalls.push({ configId: params.configId, value: params.value });
        if (params.configId === "mode" && typeof params.value === "string") this.mode = params.value;
        return { configOptions: [modeOption(this.mode)] };
      })
      .onRequest("session/prompt", async ({ params, client }) => {
        const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
        this.prompts.push({ sessionId: params.sessionId, text });
        const cancelled = new Promise<void>((resolve) => this.cancelWaiters.set(params.sessionId, resolve));
        const stopReason = await this.onPrompt({
          sessionId: params.sessionId,
          text,
          client,
          cancelled,
          update: (update) => client.notify("session/update", { sessionId: params.sessionId, update }),
        });
        return { stopReason };
      })
      .onNotification("session/cancel", ({ params }) => {
        this.cancelWaiters.get(params.sessionId)?.();
      });
  }
}
