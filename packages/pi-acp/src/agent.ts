/** The ACP agent: each ACP session is a pi session run in this process through pi's SDK. */
import { type AgentApp, type ContentBlock, RequestError, type SystemPrompt, agent } from "@agentclientprotocol/sdk";
import { z } from "zod";
import packageJson from "../package.json";
import { type Pi, type PiSessionOptions, loadPi } from "./pi-sdk";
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
  const sessionOptions = (cwd: string, systemPrompt: SystemPrompt | null | undefined): PiSessionOptions => ({
    cwd,
    extensionPaths: options.extensionPaths,
    appendSystemPrompt: appendedSystemPrompt(systemPrompt),
  });

  const app = agent({ name: packageJson.name })
    .onRequest("initialize", ({ params }) => {
      canElicit = params.clientCapabilities?.elicitation?.form != null;
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: packageJson.name, title: "pi", version: packageJson.version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { list: {}, close: {}, systemPrompt: {} },
        },
        _meta: { steering: { supported: true } },
      };
    })
    .onRequest("session/new", async ({ params, client }) => {
      try {
        const pi = await loadedPi();
        const runtime = await pi.openSession(sessionOptions(params.cwd, params.systemPrompt));
        if (!runtime) throw new Error("pi did not create a session");
        const created = new PiAcpSession(runtime.session.sessionId, runtime, client, params.cwd, canElicit);
        await disposeOnFailure(created, () => created.start());
        if (!runtime.session.model) {
          await created.dispose();
          throw RequestError.authRequired(undefined, "pi has no model it can use.");
        }
        sessions.set(created.id, created);
        const configOptions = await created.configOptions();
        // After the response: until then the client does not know the session.
        setTimeout(() => created.announce(), 0);
        return { sessionId: created.id, configOptions };
      } catch (error) {
        throw toRequestError(error);
      }
    })
    .onRequest("session/load", async ({ params, client }) => {
      try {
        await close(params.sessionId);
        const pi = await loadedPi();
        const runtime = await pi.openSession(sessionOptions(params.cwd, params.systemPrompt), params.sessionId);
        if (!runtime) throw RequestError.sessionNotFound(params.sessionId);
        const loaded = new PiAcpSession(params.sessionId, runtime, client, params.cwd, canElicit);
        // The history first, then what the extensions show as they start.
        await disposeOnFailure(loaded, async () => {
          await loaded.replay(pi.branchEntries(runtime.session));
          await loaded.start();
        });
        sessions.set(loaded.id, loaded);
        const configOptions = await loaded.configOptions();
        setTimeout(() => loaded.announce(), 0);
        return { configOptions };
      } catch (error) {
        throw toRequestError(error);
      }
    })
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
