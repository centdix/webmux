import { expect, test } from "bun:test";
import { join } from "node:path";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { PI_CLI, tempCwd } from "./helpers";

test("serves ACP on stdio with the extensions from its env, keeping their output off stdout", async () => {
  const fixtures = join(import.meta.dir, "fixtures");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env,
      WEBMUX_PI_CLI: PI_CLI,
      WEBMUX_PI_EXTENSIONS: [join(fixtures, "faux-provider.ts"), join(fixtures, "noisy-extension.ts")].join(":"),
    },
  });
  const input = new WritableStream<Uint8Array>({
    write(chunk) {
      proc.stdin.write(chunk);
      proc.stdin.flush();
    },
  });
  const connection = client({ name: "test" }).connect(ndJsonStream(input, proc.stdout));
  try {
    await connection.agent.request("initialize", { protocolVersion: 1 });
    const created = await connection.agent.request("session/new", { cwd: tempCwd(), mcpServers: [] });
    expect(created.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("faux/faux-1");
  } finally {
    connection.close();
    proc.stdin.end();
    await proc.exited;
  }
  const stderr = await new Response(proc.stderr).text();
  expect(stderr).toContain("noisy extension loaded");
  expect(stderr).toContain("noisy extension wrote");
});
