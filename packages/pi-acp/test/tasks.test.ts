import { expect, test } from "bun:test";
import { join } from "node:path";
import { FIXTURES, newSession, useClients } from "./helpers";
import "./fixtures/tasks-extension";

const client = useClients();

test("tells the client how many background tasks the user's extension runs", async () => {
  const test = await client({ extensionPaths: [join(FIXTURES, "tasks-extension.ts")] });
  const { sessionId } = await newSession(test);
  globalThis.__piAcpTellTasks?.(1);
  globalThis.__piAcpTellTasks?.(0);
  await test.waitForBackgroundTasks(2);
  expect(test.backgroundTasks).toEqual([
    { sessionId, running: 1 },
    { sessionId, running: 0 },
  ]);
});
