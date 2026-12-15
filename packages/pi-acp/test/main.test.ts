import { expect, test } from "bun:test";
import { join } from "node:path";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { PI_CLI, tempCwd } from "./helpers";

test("serves ACP on stdio with the extensions from its env, keeping their output off stdout", async () => {
  const fixtures = join(import.meta.dir, "fixtures");
  const shutdownFile = join(tempCwd(), "shutdown.log");
  const relaunchFile = join(tempCwd(), "relaunch.log");
  const extensions = ["faux-provider.ts", "noisy-extension.ts", "shutdown-extension.ts", "relaunch-extension.ts"];
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env,
      WEBMUX_PI_CLI: PI_CLI,
      WEBMUX_PI_EXTENSIONS: extensions.map((name) => join(fixtures, name)).join(":"),
      PI_ACP_SHUTDOWN_FILE: shutdownFile,
      PI_ACP_RELAUNCH_FILE: relaunchFile,
    },
  });
  const input = new WritableStream<Uint8Array>({
    write(chunk) {
      proc.stdin.write(chunk);
      proc.stdin.flush();
    },
  });
  const [protocol, stdoutCopy] = proc.stdout.tee();
  const connection = client({ name: "test" }).connect(ndJsonStream(input, protocol));
  try {
    await connection.agent.request("initialize", { protocolVersion: 1 });
    const created = await connection.agent.request("session/new", { cwd: tempCwd(), mcpServers: [] });
    expect(created.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("faux/faux-1");
  } finally {
    connection.close();
    proc.stdin.end();
  }
  expect(await proc.exited).toBe(0);
  // Every line on stdout is the protocol's.
  for (const line of (await new Response(stdoutCopy).text()).split("\n").filter(Boolean)) {
    expect(() => JSON.parse(line)).not.toThrow();
  }
  // The open session was shut down as the adapter exited.
  expect(await Bun.file(shutdownFile).text()).toBe("shutdown\n");
  // An extension relaunching pi as `agents.ts` does for a subagent gets pi, not this adapter.
  const piVersion = Bun.spawnSync([PI_CLI, "--version"]).stdout.toString().trim();
  expect((await Bun.file(relaunchFile).text()).trim()).toBe(piVersion);
  const stderr = await new Response(proc.stderr).text();
  expect(stderr).toContain("noisy extension loaded");
  for (const output of ["wrote", "informed", "extension dir", "extension table", "console.write"]) {
    expect(stderr).toContain(output);
  }
});
