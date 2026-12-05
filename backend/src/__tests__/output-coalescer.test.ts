import { describe, expect, it } from "bun:test";
import { createOutputCoalescer, type CoalescerClock, type OutputCoalescer } from "../lib/output-coalescer";

interface FakeClock extends CoalescerClock {
  advance: (ms: number) => void;
  pendingCount: () => number;
}

function createFakeClock(): FakeClock {
  let time = 1_000;
  let timers: { at: number; fn: () => void }[] = [];
  return {
    now: () => time,
    schedule: (fn, ms) => {
      const timer = { at: time + ms, fn };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
    advance: (ms) => {
      time += ms;
      const due = timers.filter((t) => t.at <= time);
      timers = timers.filter((t) => t.at > time);
      for (const t of due) t.fn();
    },
    pendingCount: () => timers.length,
  };
}

function setup(): { clock: FakeClock; sent: string[]; coalescer: OutputCoalescer } {
  const clock = createFakeClock();
  const sent: string[] = [];
  const coalescer = createOutputCoalescer((data) => sent.push(data), 8, clock);
  return { clock, sent, coalescer };
}

describe("createOutputCoalescer", () => {
  it("sends the first chunk immediately", () => {
    const { clock, sent, coalescer } = setup();
    coalescer.push("a");
    expect(sent).toEqual(["a"]);
    expect(clock.pendingCount()).toBe(0);
  });

  it("sends an isolated chunk immediately once the window has passed", () => {
    const { clock, sent, coalescer } = setup();
    coalescer.push("a");
    clock.advance(8);
    coalescer.push("b");
    expect(sent).toEqual(["a", "b"]);
  });

  it("coalesces a burst into one message at the end of the window", () => {
    const { clock, sent, coalescer } = setup();
    coalescer.push("a");
    clock.advance(2);
    coalescer.push("b");
    coalescer.push("c");
    clock.advance(3);
    coalescer.push("d");
    expect(sent).toEqual(["a"]);
    clock.advance(2);
    expect(sent).toEqual(["a"]);
    clock.advance(1);
    expect(sent).toEqual(["a", "bcd"]);
  });

  it("keeps batching once per window during a sustained flood", () => {
    const { clock, sent, coalescer } = setup();
    for (let i = 0; i < 24; i++) {
      coalescer.push(String(i % 10));
      clock.advance(1);
    }
    expect(sent).toEqual(["0", "1234567", "89012345", "67890123"]);
  });

  it("flush sends buffered output before a following message", () => {
    const { clock, sent, coalescer } = setup();
    coalescer.push("a");
    coalescer.push("b");
    coalescer.flush();
    sent.push("<exit>");
    expect(sent).toEqual(["a", "b", "<exit>"]);
    expect(clock.pendingCount()).toBe(0);
    clock.advance(20);
    expect(sent).toEqual(["a", "b", "<exit>"]);
  });

  it("flush with nothing buffered sends nothing", () => {
    const { sent, coalescer } = setup();
    coalescer.flush();
    expect(sent).toEqual([]);
  });

  it("dispose drops buffered output and cancels the pending flush", () => {
    const { clock, sent, coalescer } = setup();
    coalescer.push("a");
    coalescer.push("b");
    coalescer.dispose();
    expect(clock.pendingCount()).toBe(0);
    clock.advance(20);
    expect(sent).toEqual(["a"]);
  });
});
