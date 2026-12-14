/**
 * Drives the adapter as an ACP client, in process, against the pi of the devDependency with the faux provider
 * (`fixtures/faux-provider.ts`, loaded like webmux's extension). pi's agent dir is a temp dir set before pi loads, so
 * the user's settings, sessions and logins are never read.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientConnection, type SessionNotification, type SessionUpdate, client } from "@agentclientprotocol/sdk";
import type { FauxProviderHandle } from "@earendil-works/pi-ai";
import { createPiAcpAgent } from "../src/agent";

export const PI_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-acp-agent-"));
writeFileSync(
  join(PI_AGENT_DIR, "settings.json"),
  JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", cacheWarming: "off" }),
);
Bun.env.PI_CODING_AGENT_DIR = PI_AGENT_DIR;
delete Bun.env.PI_CODING_AGENT_SESSION_DIR;

export const PI_CLI = join(import.meta.dir, "..", "node_modules", ".bin", "pi");
export const FIXTURES = join(import.meta.dir, "fixtures");
const FAUX_EXTENSION = join(FIXTURES, "faux-provider.ts");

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
  /** The updates of one session, of one kind. */
  updatesOf<K extends SessionUpdate["sessionUpdate"]>(
    sessionId: string,
    kind: K,
  ): Extract<SessionUpdate, { sessionUpdate: K }>[];
  waitFor(predicate: (update: SessionUpdate) => boolean, timeoutMs?: number): Promise<SessionUpdate>;
  close(): void;
}

/** `extensionPaths` load on top of the faux provider, as webmux's own extensions. */
export async function connect(extensionPaths: readonly string[] = []): Promise<TestClient> {
  const updates: SessionNotification[] = [];
  const connection = client({ name: "test" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    })
    .connect(createPiAcpAgent({ cliPath: PI_CLI, extensionPaths: [FAUX_EXTENSION, ...extensionPaths] }).app);
  await connection.agent.request("initialize", { protocolVersion: 1 });
  return {
    connection,
    updates,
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
}
