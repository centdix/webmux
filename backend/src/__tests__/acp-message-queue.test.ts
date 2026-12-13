import { describe, expect, it } from "bun:test";
import {
  AcpMessageQueue,
  MAX_QUEUED_MESSAGES,
  holdsQueue,
  isSteerInjected,
  readSteeringSupport,
  resolveSendMode,
} from "../services/acp-message-queue";

describe("resolveSendMode", () => {
  it("defaults to steer when the adapter can, else queue", () => {
    expect(resolveSendMode(undefined, true)).toEqual({ ok: true, mode: "steer" });
    expect(resolveSendMode(undefined, false)).toEqual({ ok: true, mode: "queue" });
  });

  it("keeps an explicit mode, and refuses a steer the adapter cannot take", () => {
    expect(resolveSendMode("queue", true)).toEqual({ ok: true, mode: "queue" });
    expect(resolveSendMode("steer", true)).toEqual({ ok: true, mode: "steer" });
    expect(resolveSendMode("steer", false).ok).toBe(false);
  });
});

describe("steering extension", () => {
  it("reads the support advertised in the initialize _meta", () => {
    expect(readSteeringSupport({ steering: { supported: true } })).toBe(true);
    expect(readSteeringSupport({ steering: { supported: false } })).toBe(false);
    expect(readSteeringSupport({ sessionRead: {} })).toBe(false);
    expect(readSteeringSupport(undefined)).toBe(false);
  });

  it("tells an injected steer from one the client keeps", () => {
    expect(isSteerInjected({ outcome: "injected" })).toBe(true);
    expect(isSteerInjected({ outcome: "promptRequired", reason: "noRunningTurn" })).toBe(false);
    expect(isSteerInjected({ outcome: "failed" })).toBe(false);
    expect(isSteerInjected(null)).toBe(false);
  });
});

describe("holdsQueue", () => {
  it("holds after a failed turn only (a stopped one is held by the Stop itself)", () => {
    expect(holdsQueue("error")).toBe(true);
    expect(holdsQueue("cancelled")).toBe(false);
    expect(holdsQueue("end_turn")).toBe(false);
    expect(holdsQueue("max_tokens")).toBe(false);
    expect(holdsQueue("refusal")).toBe(false);
  });
});

describe("AcpMessageQueue", () => {
  it("drains oldest first, with messages put in front ahead", () => {
    const queue = new AcpMessageQueue();
    queue.add("a");
    queue.add("b");
    queue.add("first", true);
    expect(queue.list.map((message) => message.text)).toEqual(["first", "a", "b"]);
    expect(queue.next()?.text).toBe("first");
    expect(queue.next()?.text).toBe("a");
    expect(queue.list.map((message) => message.text)).toEqual(["b"]);
  });

  it("edits and removes by id", () => {
    const queue = new AcpMessageQueue();
    const a = queue.add("a");
    const b = queue.add("b");
    expect(queue.edit(a.id, "a2")).toBe(true);
    expect(queue.edit("missing", "x")).toBe(false);
    expect(queue.remove(b.id)?.text).toBe("b");
    expect(queue.remove(b.id)).toBeNull();
    expect(queue.list).toEqual([{ id: a.id, text: "a2" }]);
  });

  it("drains nothing while held, and reports paused only with messages waiting", () => {
    const queue = new AcpMessageQueue();
    queue.hold();
    expect(queue.paused).toBe(false);
    const a = queue.add("a");
    expect(queue.paused).toBe(true);
    expect(queue.next()).toBeNull();
    queue.resume();
    expect(queue.paused).toBe(false);
    expect(queue.next()?.id).toBe(a.id);
  });

  it("puts a message back at its place, with its id", () => {
    const queue = new AcpMessageQueue();
    queue.add("a");
    const b = queue.add("b");
    queue.add("c");
    const removed = queue.remove(b.id);
    if (removed) queue.restore(removed, 1);
    expect(queue.list.map((message) => message.text)).toEqual(["a", "b", "c"]);
    expect(queue.list[1]?.id).toBe(b.id);
  });

  it("is full at its capacity", () => {
    const queue = new AcpMessageQueue();
    for (let index = 1; index < MAX_QUEUED_MESSAGES; index += 1) queue.add(`m${index}`);
    expect(queue.full).toBe(false);
    queue.add("last");
    expect(queue.full).toBe(true);
  });
});
