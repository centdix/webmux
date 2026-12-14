/**
 * Plays a background subagent for `background-subagent.ts` (and a demo webmux profile), on top of the faux provider
 * and `subagents-extension.ts`: the model starts `explore`, whose child runs `ls`, then `sleep 8` (for
 * `PI_ACP_DEMO_STEP_MS`, 2 s by default), answers and reports. A prompt that mentions "fail" starts one that fails
 * at once instead.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { childBash, childText } from "../fixtures/child-events";

const REPORT = "Found one file, a.txt.";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    globalThis.__piAcpFaux?.setResponses([
      (context) => {
        const fail = JSON.stringify(context.messages.at(-1) ?? "").includes("fail");
        const input = fail
          ? { name: "broken", prompt: "fail at once", model: "haiku" }
          : { name: "explore", prompt: "List the files, wait a bit, then report.", model: "haiku" };
        return fauxAssistantMessage([fauxToolCall("agent_start", input, { id: "call_agent_start_1" })], {
          stopReason: "toolUse",
        });
      },
      fauxAssistantMessage("Started the agent in the background."),
      fauxAssistantMessage("The agent reported back."),
    ]);
  });
  pi.events.on("subagent:start", async (data) => {
    if (typeof data !== "object" || data === null || !("name" in data) || data.name !== "explore") return;
    await Bun.sleep(300);
    const child = globalThis.__piAcpSubagents?.get("explore");
    if (!child) return;
    const play = (events: { type: string }[]): void => {
      for (const event of events) child.event(event);
    };
    const ls = childBash("child_1", "ls", "a.txt\n");
    const sleep = childBash("child_2", "sleep 8", "");
    play(ls.start);
    await Bun.sleep(200);
    play(ls.end);
    await Bun.sleep(300);
    play(sleep.start);
    await Bun.sleep(Number(Bun.env.PI_ACP_DEMO_STEP_MS ?? 2000));
    play(sleep.end);
    await Bun.sleep(200);
    play(childText(REPORT));
    await Bun.sleep(200);
    child.end(REPORT);
  });
}
