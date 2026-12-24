/** The ACP agent: each ACP session is a pi session run in this process through pi's SDK. */
import {
  type AgentApp,
  type AgentContext,
  type ContentBlock,
  RequestError,
  type SessionConfigOption,
  type SystemPrompt,
  agent,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import packageJson from "../package.json";
import { type AgentSessionRuntime, type Pi, loadPi } from "./pi-sdk";
import { PiAcpSession, errorMessage } from "./session";
import { isRecord } from "./translate";

export interface PiAcpOptions {
  /** The `pi` binary whose install the adapter runs. */
  cliPath: string;
  /** Extension files every session loads on top of the user's (webmux's own extension). */
  extensionPaths: readonly string[];
}

const PROTOCOL_VERSION = 1;
const LIST_PAGE_SIZE = 50;

const steeringParams = z.object({
  sessionId: z.string(),
  prompt: z.array(z.custom<ContentBlock>((value) => isRecord(value) && typeof value.type === "string")),
  _meta: z.object({ steering: z.object({ idleBehavior: z.string().optional() }).optional() }).nullish(),
});

function toRequestError(error: unknown): RequestError {
  return error instanceof RequestError ? error : RequestError.internalError(undefined, errorMessage(error));
}

/** The text webmux appends to pi's system prompt. Only `append` is advertised, so it is the only mode taken. */
function appendedSystemPrompt(systemPrompt: SystemPrompt | null | undefined): string | null {
  if (!systemPrompt) return null;
  if (systemPrompt.mode !== "append") {
    throw RequestError.invalidParams(undefined, `Unsupported system prompt mode: ${systemPrompt.mode}`);
  }
  return systemPrompt.content.map((block) => (block.type === "text" ? block.text : "")).join("") || null;
}

export interface PiAcpAgent {
  app: AgentApp;
  /** Shuts every open session down. */
  dispose(): Promise<void>;
}

export function createPiAcpAgent(options: PiAcpOptions): PiAcpAgent {
  let loaded: Promise<Pi> | null = null;
  // A failed load is retried by the next request: pi may have been installed meanwhile.
  const loadedPi = (): Promise<Pi> =>
    (loaded ??= loadPi(options.cliPath).catch((error: unknown) => {
      loaded = null;
      throw toRequestError(error);
    }));
  const sessions = new Map<string, PiAcpSession>();
  /** Whether the client answers form elicitations, as it said in `initialize`. */
  let canElicit = false;

  const session = (sessionId: string): PiAcpSession => {
    const found = sessions.get(sessionId);
    if (!found) throw RequestError.sessionNotFound(sessionId);
    return found;
  };
  const close = async (sessionId: string): Promise<void> => {
    const closing = sessions.get(sessionId);
    sessions.delete(sessionId);
    await closing?.dispose();
  };
  /** Runs `step` on a session the client does not have yet, which is shut down if it fails. */
  const disposeOnFailure = async (opened: PiAcpSession, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      await opened.dispose();
      throw error;
    }
  };
  /** A new session, or the stored session `sessionId`; null when there is no such session. */
  const openSession = async (
    client: AgentContext,
    params: { cwd: string; systemPrompt?: SystemPrompt | null },
    sessionId?: string,
  ): Promise<{ session: PiAcpSession; runtime: AgentSessionRuntime } | null> => {
    const pi = await loadedPi();
    // pi's extensions start with the runtime, before the ACP session exists; no subagent runs before a prompt.
    let opened: PiAcpSession | null = null;
    const runtime = await pi.openSession(
      {
        cwd: params.cwd,
        extensionPaths: options.extensionPaths,
        appendSystemPrompt: appendedSystemPrompt(params.systemPrompt),
        onSubagent: (channel, data) => opened?.subagent(channel, data),
      },
      sessionId,
    );
    if (!runtime) return null;
    opened = new PiAcpSession(sessionId ?? runtime.session.sessionId, runtime, client, params.cwd, canElicit);
    return { session: opened, runtime };
  };

  /** Opens the stored session `sessionId` for the client, its history shown again when `replay` is set. */
  const openStored = async (
    client: AgentContext,
    params: { sessionId: string; cwd: string; systemPrompt?: SystemPrompt | null },
    replay: boolean,
  ): Promise<{ configOptions: SessionConfigOption[] }> => {
    try {
      await close(params.sessionId);
      const opened = await openSession(client, params, params.sessionId);
      if (!opened) throw RequestError.sessionNotFound(params.sessionId);
      const { session: stored, runtime } = opened;
      const pi = await loadedPi();
      // The history first, then what the extensions show as they start.
      await disposeOnFailure(stored, async () => {
        if (replay) await stored.replay(pi.branchEntries(runtime.session));
        await stored.start();
      });
      sessions.set(stored.id, stored);
      const configOptions = await stored.configOptions();
      // A client that resumes kept the chat, where the extensions that failed to load already show.
      setTimeout(() => stored.announce({ loadErrors: replay }), 0);
      return { configOptions };
    } catch (error) {
      throw toRequestError(error);
    }
  };

  const app = agent({ name: packageJson.name })
    .onRequest("initialize", ({ params }) => {
      canElicit = params.clientCapabilities?.elicitation?.form != null;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: packageJson.name, title: "pi", version: packageJson.version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { list: {}, resume: {}, close: {}, systemPrompt: {} },
        },
        _meta: { steering: { supported: true } },
      };
    })
    .onRequest("session/new", async ({ params, client }) => {
      try {
        const opened = await openSession(client, params);
        if (!opened) throw new Error("pi did not create a session");
        const { session: created, runtime } = opened;
        await disposeOnFailure(created, () => created.start());
        // Not `session.model`: without a model to use, pi fills in a placeholder (`unknown/unknown`).
        if ((await runtime.session.modelRuntime.getAvailable()).length === 0) {
          await created.dispose();
          throw RequestError.authRequired(undefined, "pi has no model it can use.");
        }
        sessions.set(created.id, created);
        const configOptions = await created.configOptions();
        // After the response: until then the client does not know the session.
        setTimeout(() => created.announce({ loadErrors: true }), 0);
        return { sessionId: created.id, configOptions };
      } catch (error) {
        throw toRequestError(error);
      }
    })
    .onRequest("session/load", ({ params, client }) => openStored(client, params, true))
    .onRequest("session/resume", ({ params, client }) => openStored(client, params, false))
    .onRequest("session/list", async ({ params }) => {
      const all = await (await loadedPi()).listSessions(params.cwd ?? null);
      const start = Math.max(0, Number.parseInt(params.cursor ?? "0", 10) || 0);
      const page = all.slice(start, start + LIST_PAGE_SIZE);
      return {
        sessions: page.map((info) => ({
          sessionId: info.id,
          cwd: info.cwd,
          title: info.name ?? (info.firstMessage || null),
          updatedAt: info.modified.toISOString(),
        })),
        nextCursor: start + LIST_PAGE_SIZE < all.length ? String(start + LIST_PAGE_SIZE) : null,
      };
    })
    .onRequest("session/close", async ({ params }) => {
      await close(params.sessionId);
      return {};
    })
    .onRequest("session/prompt", async ({ params }) => ({
      stopReason: await session(params.sessionId).prompt(params.prompt),
    }))
    .onNotification("session/cancel", async ({ params }) => {
      await sessions.get(params.sessionId)?.cancel();
    })
    .onRequest("session/set_config_option", async ({ params }) => ({
      configOptions: await session(params.sessionId).setConfigOption(params.configId, params.value),
    }))
    .onRequest("_session/steering", steeringParams, ({ params }) =>
      session(params.sessionId).steer(params.prompt, params._meta?.steering?.idleBehavior),
    );
  return {
    app,
    async dispose() {
      await Promise.all([...sessions.keys()].map(close));
    },
  };
}
