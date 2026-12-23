/**
 * The adapter process: ACP over stdio. pi runs in this process, so anything it or an extension prints would corrupt
 * the protocol on stdout: it goes to stderr instead, and only the connection writes to stdout.
 *
 * Env: see `PI_ACP_ENV`. The system prompt comes with `session/new`, `session/load` and `session/resume`.
 */
import { Console } from "node:console";
import { realpathSync } from "node:fs";
import { delimiter } from "node:path";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createPiAcpAgent } from "./agent";
import { PI_ACP_ENV } from "./launch-env";

const stdout = Bun.stdout.writer();
process.stdout.write = process.stderr.write.bind(process.stderr);
Object.assign(console, new Console(process.stderr, process.stderr));
console.write = (...data): number => {
  let bytes = 0;
  for (const chunk of data) {
    const buffer =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : ArrayBuffer.isView(chunk)
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(chunk);
    process.stderr.write(buffer);
    bytes += buffer.byteLength;
  }
  return bytes;
};

const cliPath = Bun.env[PI_ACP_ENV.cli] || Bun.which("pi");
if (!cliPath) {
  console.error("pi is not installed (not found on PATH)");
  process.exit(1);
}
// pi and its extensions take `process.argv[1]` for pi's own entry point: pi to find its install, `agents.ts` to
// relaunch pi for a subagent. Here it would be this adapter, which ignores pi's arguments.
process.argv[1] = realpathSync(Bun.which(cliPath) ?? cliPath);

const output = new WritableStream<Uint8Array>({
  async write(chunk) {
    stdout.write(chunk);
    await stdout.flush();
  },
});

const piAcp = createPiAcpAgent({
  cliPath,
  extensionPaths: (Bun.env[PI_ACP_ENV.extensions] ?? "").split(delimiter).filter(Boolean),
});
const connection = piAcp.app.connect(ndJsonStream(output, Bun.stdin.stream()));

/** Sessions shut down as pi does on quit (extensions' `session_shutdown`, MCP servers, credential writes). */
async function shutdown(): Promise<never> {
  await piAcp.dispose();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
await connection.closed;
await shutdown();
