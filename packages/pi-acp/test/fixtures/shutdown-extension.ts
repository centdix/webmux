/** A pi extension that counts the `session_shutdown` events it sees, and marks them in `PI_ACP_SHUTDOWN_FILE`. */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare global {
  var __piAcpShutdowns: number | undefined;
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_shutdown", async () => {
    globalThis.__piAcpShutdowns = (globalThis.__piAcpShutdowns ?? 0) + 1;
    const file = process.env.PI_ACP_SHUTDOWN_FILE;
    if (file) appendFileSync(file, "shutdown\n");
  });
}
