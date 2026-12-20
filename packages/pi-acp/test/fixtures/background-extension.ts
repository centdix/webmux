/** A pi extension like the ones webmux users run: `/bg` starts a run of its own a moment after the command ends
 *  (as agents.ts does with "agent-done"), and an input hook takes its time on prompts starting with `slowinput`. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.registerCommand("bg", {
    description: "Start a background run",
    handler: async () => {
      setTimeout(() => void pi.sendUserMessage("background work"), 50);
    },
  });
  pi.on("input", async (event) => {
    if (event.text.startsWith("slowinput")) await Bun.sleep(400);
    return { action: "continue" };
  });
}
