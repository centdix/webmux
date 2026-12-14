/**
 * The adapter process: ACP over stdio. pi runs in this process, so anything it or an extension prints would corrupt
 * the protocol on stdout: it goes to stderr instead, and only the connection writes to stdout.
 *
 * Env: `WEBMUX_PI_CLI` the `pi` binary (default: `pi` on the PATH), `WEBMUX_PI_EXTENSIONS` extension files every
 * session loads, separated like PATH. The system prompt comes with `session/new` and `session/load`.
 */
import { Console } from "node:console";
import { delimiter } from "node:path";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createPiAcpAgent } from "./agent";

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

const cliPath = Bun.env.WEBMUX_PI_CLI || Bun.which("pi");
if (!cliPath) {
  console.error("pi is not installed (not found on PATH)");
  process.exit(1);
}

const output = new WritableStream<Uint8Array>({
  async write(chunk) {
    stdout.write(chunk);
    await stdout.flush();
  },
});

const piAcp = createPiAcpAgent({
  cliPath,
  extensionPaths: (Bun.env.WEBMUX_PI_EXTENSIONS ?? "").split(delimiter).filter(Boolean),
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
