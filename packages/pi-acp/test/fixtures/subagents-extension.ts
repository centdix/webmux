/**
 * A pi extension that runs background subagents the way the user's `~/.pi/agent/extensions/agents.ts` does, and tells
 * of them on pi's event bus with the same contract: `agent_start` returns at once, emits `subagent:start`, each of the
 * child's RPC events as `subagent:event`, then `subagent:end` with the report, and the "agent-done" message starts a
 * turn. The child is scripted: a test plays its events through `__piAcpSubagents`, by the subagent's name.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ScriptedSubagent {
  /** One of the child's events, as `pi --mode rpc` prints it. */
  event(event: { type: string }): void;
  end(report: string): void;
}

declare global {
  var __piAcpSubagents: Map<string, ScriptedSubagent> | undefined;
}

export default function (pi: ExtensionAPI): void {
  const subagents = new Map<string, ScriptedSubagent>();
  globalThis.__piAcpSubagents = subagents;
  let count = 0;
  pi.registerTool({
    name: "agent_start",
    label: "Start agent",
    description: "Start a background pi agent. Returns immediately; you're notified with its final answer.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, prompt: { type: "string" }, model: { type: "string" } },
      required: ["name", "prompt"],
    },
    async execute(toolCallId, params) {
      const id = `a${++count}`;
      const name = String(params.name);
      pi.events.emit("subagent:start", { toolCallId, id, name, model: params.model });
      subagents.set(name, {
        event: (event) => pi.events.emit("subagent:event", { toolCallId, id, event }),
        end: (report) => {
          pi.events.emit("subagent:end", { toolCallId, id, state: "done", report });
          pi.sendMessage(
            { customType: "agent-done", display: true, content: `Agent ${id} "${name}" finished:\n${report}` },
            { triggerTurn: true, deliverAs: "followUp" },
          );
        },
      });
      return { content: [{ type: "text", text: `Started ${id} "${name}".` }], details: {} };
    },
  });
}
