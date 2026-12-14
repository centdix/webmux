/**
 * Drives the adapter as an ACP client, in process, against the pi of the devDependency with the faux provider
 * (`fixtures/faux-provider.ts`, loaded like webmux's extension) and the dialogs of `fixtures/ui-extension.ts`. pi's
 * agent dir is a temp dir set before pi loads, so the user's settings, sessions and logins are never read; it holds
 * a prompt template (`/greet`) and a skill (`/skill:demo`).
 */
import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SessionUpdate,
  client,
} from "@agentclientprotocol/sdk";
import type { FauxProviderHandle } from "@earendil-works/pi-ai";
import { createPiAcpAgent } from "../src/agent";
import type { ScriptedSubagent } from "./fixtures/subagents-extension";

export const PI_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-acp-agent-"));
writeFileSync(
  join(PI_AGENT_DIR, "settings.json"),
  JSON.stringify({
    defaultProvider: "faux",
    defaultModel: "faux-1",
    cacheWarming: "off",
    // So that `/compact` has something to summarize in a short test session.
    compaction: { keepRecentTokens: 1 },
  }),
);
mkdirSync(join(PI_AGENT_DIR, "prompts"));
writeFileSync(join(PI_AGENT_DIR, "prompts", "greet.md"), "---\ndescription: Greet someone\n---\nSay hello to $1.\n");
mkdirSync(join(PI_AGENT_DIR, "skills", "demo"), { recursive: true });
writeFileSync(
  join(PI_AGENT_DIR, "skills", "demo", "SKILL.md"),
  "---\nname: demo\ndescription: A demo skill\n---\nDo the demo.\n",
);
Bun.env.PI_CODING_AGENT_DIR = PI_AGENT_DIR;
delete Bun.env.PI_CODING_AGENT_SESSION_DIR;

export const PI_CLI = join(import.meta.dir, "..", "node_modules", ".bin", "pi");
export const FIXTURES = join(import.meta.dir, "fixtures");
const EXTENSIONS = ["faux-provider.ts", "ui-extension.ts"].map((name) => join(FIXTURES, name));

export function tempCwd(): string {
  return mkdtempSync(join(tmpdir(), "pi-acp-cwd-"));
}

/** The faux provider of the session opened last. */
export function faux(): FauxProviderHandle {
  const handle = globalThis.__piAcpFaux;
  if (!handle) throw new Error("the faux provider extension did not load");
  return handle;
}

export interface TestClient {
  connection: ClientConnection;
  updates: SessionNotification[];
  permissions: RequestPermissionRequest[];
  elicitations: CreateElicitationRequest[];
  /** How the client answers permission requests; by default it cancels them. `signal` aborts when the adapter
   *  withdraws the request. */
  answerPermission: (
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ) => RequestPermissionResponse | Promise<RequestPermissionResponse>;
  /** How the client answers elicitations; by default it cancels them. */
  answerElicitation: (
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ) => CreateElicitationResponse | Promise<CreateElicitationResponse>;
  /** The updates of one session, of one kind. */
  updatesOf<K extends SessionUpdate["sessionUpdate"]>(
    sessionId: string,
    kind: K,
  ): Extract<SessionUpdate, { sessionUpdate: K }>[];
  waitFor(predicate: (update: SessionUpdate) => boolean, timeoutMs?: number): Promise<SessionUpdate>;
  close(): void;
}

export interface ConnectOptions {
  /** Loaded on top of the faux provider and the dialogs fixture, as webmux's own extensions. */
  extensionPaths?: readonly string[];
  /** The client answers form elicitations, as webmux does; true by default. */
  elicitation?: boolean;
}

export async function connect(options: ConnectOptions = {}): Promise<TestClient> {
  const updates: SessionNotification[] = [];
  const connection = client({ name: "test" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    })
    .onRequest("session/request_permission", ({ params, signal }) => {
      test.permissions.push(params);
      return test.answerPermission(params, signal);
    })
    .onRequest("elicitation/create", ({ params, signal }) => {
      test.elicitations.push(params);
      return test.answerElicitation(params, signal);
    })
    .connect(
      createPiAcpAgent({ cliPath: PI_CLI, extensionPaths: [...EXTENSIONS, ...(options.extensionPaths ?? [])] }).app,
    );
  await connection.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: options.elicitation === false ? {} : { elicitation: { form: {} } },
  });
  const test: TestClient = {
    connection,
    updates,
    permissions: [],
    elicitations: [],
    answerPermission: () => ({ outcome: { outcome: "cancelled" } }),
    answerElicitation: () => ({ action: "cancel" }),
    updatesOf(sessionId, kind) {
      return updates
        .filter((notification) => notification.sessionId === sessionId)
        .map((notification) => notification.update)
        .filter(
          (update): update is Extract<SessionUpdate, { sessionUpdate: typeof kind }> => update.sessionUpdate === kind,
        );
    },
    async waitFor(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = updates.find((notification) => predicate(notification.update));
        if (found) return found.update;
        await Bun.sleep(10);
      }
      throw new Error("timed out waiting for an update");
    },
    close() {
      connection.close();
    },
  };
  return test;
}

/** A `connect` for the tests of a file, whose clients close after each test. */
export function useClients(): (options?: ConnectOptions) => Promise<TestClient> {
  let open: TestClient[] = [];
  afterEach(() => {
    for (const entry of open) entry.close();
    open = [];
  });
  return async (options) => {
    const created = await connect(options);
    open.push(created);
    return created;
  };
}

export async function newSession(
  test: TestClient,
  cwd = tempCwd(),
  systemPrompt?: string,
): Promise<{ sessionId: string; configOptions: unknown }> {
  const response = await test.connection.agent.request("session/new", {
    cwd,
    mcpServers: [],
    ...(systemPrompt ? { systemPrompt: { mode: "append", content: [{ type: "text", text: systemPrompt }] } } : {}),
  });
  return { sessionId: response.sessionId, configOptions: response.configOptions };
}

export function prompt(test: TestClient, sessionId: string, text: string): Promise<{ stopReason: string }> {
  return test.connection.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
}

export function chunkText(updates: SessionUpdate[]): string {
  return updates
    .map((update) => ("content" in update && update.content && "text" in update.content ? update.content.text : ""))
    .join("");
}

type ChildEvent = { type: string } & Record<string, unknown>;

/** A subagent's answer, as its `pi --mode rpc` prints it. */
export function childText(text: string): ChildEvent[] {
  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
  return [
    { type: "message_start", message },
    {
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: message },
    },
    { type: "message_end", message },
  ];
}

/** A subagent's bash call as it starts, then as it ends, as its `pi --mode rpc` prints them. */
export function childBash(
  toolCallId: string,
  command: string,
  output: string,
): { start: ChildEvent[]; end: ChildEvent[] } {
  const toolCall = { type: "toolCall", id: toolCallId, name: "bash", arguments: { command } };
  const message = { role: "assistant", content: [toolCall], stopReason: "toolUse" };
  return {
    start: [
      { type: "message_start", message },
      {
        type: "message_update",
        message,
        assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall, partial: message },
      },
      { type: "message_end", message },
      { type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } },
    ],
    end: [
      {
        type: "tool_execution_end",
        toolCallId,
        toolName: "bash",
        result: { content: [{ type: "text", text: output }], details: {} },
        isError: false,
      },
    ],
  };
}

/** The scripted subagent the `subagents-extension.ts` fixture started under `name`. */
export function scriptedSubagent(name: string): ScriptedSubagent {
  const found = globalThis.__piAcpSubagents?.get(name);
  if (!found) throw new Error(`no subagent ${name} was started`);
  return found;
}
