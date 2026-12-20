import { describe, expect, it } from "bun:test";
import {
  agentSlotSizePct,
  CANNOT_CHAT_MESSAGE,
  effectiveAgentMode,
  planAgentModeSwitch,
  resolveCreateAgentMode,
  windowPaneTemplates,
} from "../domain/agent-mode";
import type { PaneTemplate } from "../domain/config";

const agentPane: PaneTemplate = { id: "agent", kind: "agent", focus: true };
const shellPane: PaneTemplate = { id: "shell", kind: "shell", split: "right", sizePct: 30 };

describe("resolveCreateAgentMode", () => {
  const base = {
    requested: undefined,
    profileDefault: undefined,
    projectDefault: "chat",
    oneshot: false,
    canChat: true,
    agentPane: true,
  } as const;

  it("falls back to the project's default mode when the request and the profile name none", () => {
    expect(resolveCreateAgentMode({ ...base, projectDefault: "terminal" })).toEqual({ ok: true, mode: "terminal" });
    expect(resolveCreateAgentMode({ ...base, projectDefault: "terminal", profileDefault: "chat" })).toEqual({
      ok: true,
      mode: "chat",
    });
  });

  it("starts a chat-capable agent in chat unless the request or the profile says terminal", () => {
    expect(resolveCreateAgentMode(base)).toEqual({ ok: true, mode: "chat" });
    expect(resolveCreateAgentMode({ ...base, profileDefault: "terminal" })).toEqual({ ok: true, mode: "terminal" });
    expect(resolveCreateAgentMode({ ...base, requested: "chat", profileDefault: "terminal" })).toEqual({
      ok: true,
      mode: "chat",
    });
    expect(resolveCreateAgentMode({ ...base, requested: "terminal" })).toEqual({ ok: true, mode: "terminal" });
  });

  it("keeps a profile without an agent pane in terminal unless the request or the profile says chat", () => {
    expect(resolveCreateAgentMode({ ...base, agentPane: false })).toEqual({ ok: true, mode: "terminal" });
    expect(resolveCreateAgentMode({ ...base, agentPane: false, requested: "chat" })).toEqual({
      ok: true,
      mode: "chat",
    });
    expect(resolveCreateAgentMode({ ...base, agentPane: false, profileDefault: "chat" })).toEqual({
      ok: true,
      mode: "chat",
    });
  });

  it("runs a oneshot and an agent that cannot chat in terminal, refusing an explicit chat request", () => {
    expect(resolveCreateAgentMode({ ...base, oneshot: true, profileDefault: "chat" })).toEqual({
      ok: true,
      mode: "terminal",
    });
    expect(resolveCreateAgentMode({ ...base, canChat: false })).toEqual({ ok: true, mode: "terminal" });
    expect(resolveCreateAgentMode({ ...base, requested: "chat", oneshot: true })).toEqual({
      ok: false,
      error: "A oneshot run always runs in terminal mode",
    });
    expect(resolveCreateAgentMode({ ...base, requested: "chat", canChat: false })).toEqual({
      ok: false,
      error: CANNOT_CHAT_MESSAGE,
    });
  });
});

describe("effectiveAgentMode", () => {
  it("chats only when chat is stored and still possible", () => {
    expect(effectiveAgentMode("chat", true)).toBe("chat");
    expect(effectiveAgentMode("chat", false)).toBe("terminal");
    expect(effectiveAgentMode(undefined, true)).toBe("terminal");
    expect(effectiveAgentMode("terminal", true)).toBe("terminal");
  });
});

describe("planAgentModeSwitch", () => {
  const idle = { canChat: true, agentBusy: false, interrupt: false };

  it("does nothing for the current mode and switches an idle agent both ways", () => {
    expect(planAgentModeSwitch({ ...idle, current: "chat", target: "chat" })).toEqual({ kind: "unchanged" });
    expect(planAgentModeSwitch({ ...idle, current: "chat", target: "terminal" })).toEqual({
      kind: "switch",
      from: "chat",
      to: "terminal",
      stopBusyAgent: false,
    });
    expect(planAgentModeSwitch({ ...idle, current: "terminal", target: "chat" })).toMatchObject({ kind: "switch" });
  });

  it("refuses to cut a busy agent unless asked to interrupt it", () => {
    expect(planAgentModeSwitch({ ...idle, agentBusy: true, current: "chat", target: "terminal" })).toEqual({
      kind: "refused",
      error: "A chat turn is in flight; interrupt it to switch to terminal mode (webmux mode --interrupt)",
    });
    expect(planAgentModeSwitch({ ...idle, agentBusy: true, current: "terminal", target: "chat" })).toMatchObject({
      kind: "refused",
    });
    expect(
      planAgentModeSwitch({ ...idle, agentBusy: true, interrupt: true, current: "chat", target: "terminal" }),
    ).toEqual({ kind: "switch", from: "chat", to: "terminal", stopBusyAgent: true });
  });

  it("refuses chat to an agent that cannot chat", () => {
    expect(planAgentModeSwitch({ ...idle, canChat: false, current: "terminal", target: "chat" })).toEqual({
      kind: "refused",
      error: CANNOT_CHAT_MESSAGE,
    });
  });
});

describe("chat window layout", () => {
  it("drops the agent pane from a chat window", () => {
    expect(windowPaneTemplates([agentPane, shellPane], "chat")).toEqual([shellPane]);
    expect(windowPaneTemplates([agentPane, shellPane], "terminal")).toEqual([agentPane, shellPane]);
  });

  it("gives the restored agent pane what the profile leaves it next to the right-hand pane", () => {
    expect(agentSlotSizePct([agentPane, shellPane])).toBe(70);
    expect(agentSlotSizePct([agentPane, { ...shellPane, split: "bottom" }])).toBe(50);
    expect(agentSlotSizePct([agentPane])).toBe(50);
  });
});
