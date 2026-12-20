/**
 * A pi extension that runs background subagents the way the user's `~/.pi/agent/extensions/agents.ts` does, and tells
 * of them on pi's event bus with the same contract: `agent_start` returns at once, emits `subagent:start`, each of the
 * child's RPC events as `subagent:event`, then `subagent:end` with the report, and the "agent-done" message starts a
 * turn. The child is scripted: a test plays its events through `__piAcpSubagents`, by the subagent's name. A
 * subagent prompted `fail at once` fails before `agent_start` returns.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ScriptedSubagent {
  /** One of the child's events, as `pi --mode rpc` prints it. */
  event(event: { type: string }): void;
  /** `state` as agents.ts sends it: `done` (the default), `failed` or `stopped`. */
  end(report: string, state?: string): void;
}

declare global {
  var __piAcpSubagents: Map<string, ScriptedSubagent> | undefined;
}

export default function (pi: ExtensionAPI): void {
  const subagents = new Map<string, ScriptedSubagent>();
  globalThis.__piAcpSubagents = subagents;
  let count = 0;
  // As in agents.ts: once the session is closed or replaced, this pi is stale and emit throws.
  const tell = (channel: string, data: object): void => {
    try {
      pi.events.emit(channel, data);
    } catch {
      // Stale pi: nothing left to tell.
    }
  };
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
      tell("subagent:start", { toolCallId, id, name, model: params.model });
      const subagent: ScriptedSubagent = {
        event: (event) => tell("subagent:event", { toolCallId, id, event }),
        end: (report, state = "done") => {
          tell("subagent:end", { toolCallId, id, state, report });
          try {
            pi.sendMessage(
              { customType: "agent-done", display: true, content: `Agent ${id} "${name}" finished:\n${report}` },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          } catch {
            // Stale pi: the session is gone.
          }
        },
      };
      subagents.set(name, subagent);
      if (params.prompt === "fail at once") subagent.end("could not start", "failed");
      return { content: [{ type: "text", text: `Started ${id} "${name}".` }], details: {} };
    },
  });
}
