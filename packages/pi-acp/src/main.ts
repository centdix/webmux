/**
 * The adapter process: ACP over stdio. pi runs in this process, so anything it or an extension prints would corrupt
 * the protocol on stdout: it goes to stderr instead, and only the connection writes to stdout.
 *
 * Env: `WEBMUX_PI_CLI` the `pi` binary (default: `pi` on the PATH), `WEBMUX_PI_EXTENSIONS` extension files every
 * session loads, separated like PATH. The system prompt comes with `session/new` and `session/load`.
 */
import { delimiter } from "node:path";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createPiAcpAgent } from "./agent";

const stdout = Bun.stdout.writer();
process.stdout.write = process.stderr.write.bind(process.stderr);
console.log = console.error;
console.info = console.error;
console.debug = console.error;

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

const connection = createPiAcpAgent({
  cliPath,
  extensionPaths: (Bun.env.WEBMUX_PI_EXTENSIONS ?? "").split(delimiter).filter(Boolean),
}).connect(ndJsonStream(output, Bun.stdin.stream()));

await connection.closed;
process.exit(0);
