/**
 * A pi extension that tells how many background tasks run on pi's event bus, as the user's
 * `~/.pi/agent/extensions/tasks.ts` does each time one starts or ends. A test tells through `__piAcpTellTasks`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare global {
  var __piAcpTellTasks: ((running: number) => void) | undefined;
}

export default function (pi: ExtensionAPI): void {
  globalThis.__piAcpTellTasks = (running) => pi.events.emit("tasks:running", { running });
}
