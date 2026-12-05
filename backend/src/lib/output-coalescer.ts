/** Coalescing window: under half a 60 Hz frame, so merged chunks still land in
 *  the frame xterm.js would have painted them in anyway. */
export const OUTPUT_COALESCE_WINDOW_MS = 8;

export interface CoalescerClock {
  now: () => number;
  /** Runs `fn` after `ms`; returns a function that cancels it. */
  schedule: (fn: () => void, ms: number) => () => void;
}

export interface OutputCoalescer {
  /** Sends `data` now if nothing went out in the last window, else buffers it until the window ends. */
  push: (data: string) => void;
  /** Sends any buffered output now. */
  flush: () => void;
  /** Drops buffered output and cancels the pending flush. */
  dispose: () => void;
}

const realClock: CoalescerClock = {
  now: () => performance.now(),
  schedule: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

export function createOutputCoalescer(
  send: (data: string) => void,
  windowMs: number = OUTPUT_COALESCE_WINDOW_MS,
  clock: CoalescerClock = realClock,
): OutputCoalescer {
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let buffer = "";
  let cancelPending: (() => void) | null = null;

  const flush = (): void => {
    cancelPending?.();
    cancelPending = null;
    if (buffer.length === 0) return;
    const data = buffer;
    buffer = "";
    lastSentAt = clock.now();
    send(data);
  };

  return {
    push: (data) => {
      if (cancelPending) {
        buffer += data;
        return;
      }
      const now = clock.now();
      const elapsed = now - lastSentAt;
      if (elapsed >= windowMs) {
        lastSentAt = now;
        send(data);
        return;
      }
      buffer = data;
      cancelPending = clock.schedule(flush, windowMs - elapsed);
    },
    flush,
    dispose: () => {
      cancelPending?.();
      cancelPending = null;
      buffer = "";
    },
  };
}
