import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  attach,
  cleanupStaleSessions,
  detach,
  getScrollback,
  interruptPrompt,
  resize,
  sendPrompt,
  setCallbacks,
  setTerminalAdapterDependenciesForTests,
} from "../adapters/terminal";

interface DeferredNumber {
  promise: Promise<number>;
  resolve: (value: number) => void;
}

function deferredNumber(): DeferredNumber {
  let resolve!: (value: number) => void;
  return {
    promise: new Promise<number>((res) => {
      resolve = res;
    }),
    resolve,
  };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function closedStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function createFakePtyProcess(pid: number, onKill: () => void) {
  const exit = deferredNumber();
  let killed = false;

  return {
    pid,
    stdin: {
      write(_data: Uint8Array): void {},
      flush(): void {},
    },
    stdout: closedStream(),
    stderr: closedStream(),
    exited: exit.promise,
    kill(): void {
      if (killed) return;
      killed = true;
      onKill();
      exit.resolve(0);
    },
  };
}

/** A fake PTY whose stdout the test feeds, to model the moment tmux attach-session draws. */
function createStreamingPtyProcess(pid: number) {
  const exit = deferredNumber();
  let push!: (bytes: Uint8Array) => void;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (bytes) => controller.enqueue(bytes);
    },
  });
  return {
    proc: {
      pid,
      stdin: {
        write(_data: Uint8Array): void {},
        flush(): void {},
      },
      stdout,
      stderr: closedStream(),
      exited: exit.promise,
      kill(): void {
        exit.resolve(0);
      },
    },
    emitOutput: (text: string): void => push(encode(text)),
    emitBytes: (bytes: Uint8Array): void => push(bytes),
  };
}

function isResizeWindow(args: string[]): boolean {
  return args[1] === "resize-window";
}

type TerminalAdapterDependencies = NonNullable<Parameters<typeof setTerminalAdapterDependenciesForTests>[0]>;

// Any dependency left to its default runs the real tmux, and tests run inside a webmux pane,
// so cleanupStaleSessions() would kill the live dashboard's wm-dash-5111-* sessions.
function setFakeDependencies(overrides: TerminalAdapterDependencies = {}): void {
  setTerminalAdapterDependenciesForTests({
    spawnPtyProcess: () => {
      throw new Error("unexpected PTY spawn: mock spawnPtyProcess in this test");
    },
    spawnTmuxProcess: () => ({
      stderr: closedStream(),
      exited: Promise.resolve(0),
      kill(): void {},
    }),
    sleep: async () => {},
    spawnSyncCommand: () => ({ exitCode: 0, stdout: encode(""), stderr: encode("") }),
    ...overrides,
  });
}

function extractGroupedSessionName(args: string[]): string {
  const joined = args.join(" ");
  const match = /new-session -d -s "([^"]+)"/.exec(joined);
  if (!match?.[1]) {
    throw new Error(`expected grouped session name in args: ${joined}`);
  }
  return match[1];
}

describe("terminal adapter", () => {
  beforeEach(() => {
    setFakeDependencies();
  });

  afterEach(async () => {
    await detach("attach-a");
    await detach("attach-b");
    cleanupStaleSessions();
    setTerminalAdapterDependenciesForTests();
  });

  it("keeps concurrent attaches isolated by attach id", async () => {
    const managedSessions = new Set<string>();
    let nextPid = 1000;

    setFakeDependencies({
      spawnPtyProcess: (args) => {
        const groupedSessionName = extractGroupedSessionName(args);
        managedSessions.add(groupedSessionName);
        return createFakePtyProcess(nextPid++, () => {
          managedSessions.delete(groupedSessionName);
        });
      },
      spawnSyncCommand: (args) => {
        if (args[0] === "tmux" && args[1] === "list-sessions") {
          return {
            exitCode: 0,
            stdout: encode([...managedSessions].join("\n")),
            stderr: encode(""),
          };
        }

        if (args[0] === "tmux" && args[1] === "kill-session") {
          const name = args[3];
          if (name && managedSessions.delete(name)) {
            return {
              exitCode: 0,
              stdout: encode(""),
              stderr: encode(""),
            };
          }
          return {
            exitCode: 1,
            stdout: encode(""),
            stderr: encode("can't find session"),
          };
        }

        return {
          exitCode: 0,
          stdout: encode(""),
          stderr: encode(""),
        };
      },
    });

    cleanupStaleSessions();
    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    await attach("attach-b", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    const afterAttach = [...managedSessions];
    await detach("attach-a");
    const afterFirstDetach = [...managedSessions];
    await detach("attach-b");
    const afterSecondDetach = [...managedSessions];

    expect(afterAttach).toHaveLength(2);
    expect(new Set(afterAttach).size).toBe(2);
    expect(afterFirstDetach).toHaveLength(1);
    expect(afterSecondDetach).toHaveLength(0);
  });

  it("hides the tmux status bar in the dashboard's grouped session only", async () => {
    let attachCommand = "";
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachCommand = args.join(" ");
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: () => ({ exitCode: 0, stdout: encode(""), stderr: encode("") }),
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    const groupedSessionName = extractGroupedSessionName(attachCommand.split(" "));

    expect(attachCommand).toContain(`set-option -t "${groupedSessionName}" status off`);
    expect(attachCommand).not.toContain(`set-option -t "owner" status off`);
  });

  it("selects the window by exact name so a vanished window never falls back to a prefix match", async () => {
    let attachCommand = "";
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachCommand = args.join(" ");
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: () => ({ exitCode: 0, stdout: encode(""), stderr: encode("") }),
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-b5ui" }, 80, 24);
    const groupedSessionName = extractGroupedSessionName(attachCommand.split(" "));

    expect(attachCommand).toContain(`select-window -t "${groupedSessionName}:=wm-b5ui"`);
    expect(attachCommand).toContain(`select-pane -t "${groupedSessionName}:=wm-b5ui.0"`);
  });

  it("sends ctrl-c to the target pane when interrupting a prompt", async () => {
    const tmuxCalls: string[][] = [];

    setFakeDependencies({
      spawnTmuxProcess: (args) => {
        tmuxCalls.push(args);
        return {
          stderr: closedStream(),
          exited: Promise.resolve(0),
          kill(): void {},
        };
      },
    });

    const result = await interruptPrompt({
      ownerSessionName: "owner",
      windowName: "wm-feature/search",
    });

    expect(result).toEqual({ ok: true });
    expect(tmuxCalls).toContainEqual([
      "tmux",
      "send-keys",
      "-t",
      "owner:=wm-feature/search.0",
      "C-c",
    ]);
  });

  it("waits before submitting a pasted prompt when a submit delay is provided", async () => {
    const tmuxCalls: string[][] = [];
    const slept: number[] = [];

    setFakeDependencies({
      sleep: async (ms) => {
        slept.push(ms);
      },
      spawnTmuxProcess: (args) => {
        tmuxCalls.push(args);
        return {
          stderr: closedStream(),
          exited: Promise.resolve(0),
          kill(): void {},
        };
      },
    });

    const result = await sendPrompt(
      "worktree-1",
      {
        ownerSessionName: "owner",
        windowName: "wm-feature/search",
      },
      "reply with EXACTLY OK",
      0,
      "Preamble:\n",
      200,
    );

    expect(result).toEqual({ ok: true });
    expect(slept).toEqual([200]);
    expect(tmuxCalls).toEqual([
      ["tmux", "send-keys", "-t", "owner:=wm-feature/search.0", "-l", "--", "Preamble:\n"],
      ["tmux", "load-buffer", "-b", expect.stringMatching(/^wm-prompt-/), "-",],
      ["tmux", "paste-buffer", "-rp", "-b", expect.stringMatching(/^wm-prompt-/), "-t", "owner:=wm-feature/search.0", "-d"],
      ["tmux", "send-keys", "-t", "owner:=wm-feature/search.0", "Enter"],
    ]);
  });

  it("defers a resize that arrives while the attach is still being set up and applies it once tmux draws", async () => {
    const tmuxCalls: string[][] = [];
    const pty = createStreamingPtyProcess(1000);
    setFakeDependencies({
      spawnPtyProcess: () => pty.proc,
      spawnTmuxProcess: (args) => {
        tmuxCalls.push(args);
        return { stderr: closedStream(), exited: Promise.resolve(0), kill(): void {} };
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 5);
    await resize("attach-a", 220, 50);

    expect(tmuxCalls.filter(isResizeWindow)).toEqual([]);

    pty.emitOutput("tmux redraw");
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(tmuxCalls.filter(isResizeWindow)).toEqual([
      ["tmux", "resize-window", "-t", expect.stringMatching(/:=wm-feature\/search$/), "-x", "220", "-y", "50"],
    ]);
  });

  it("does not resize after the first draw when no resize arrived during setup", async () => {
    const tmuxCalls: string[][] = [];
    const pty = createStreamingPtyProcess(1000);
    setFakeDependencies({
      spawnPtyProcess: () => pty.proc,
      spawnTmuxProcess: (args) => {
        tmuxCalls.push(args);
        return { stderr: closedStream(), exited: Promise.resolve(0), kill(): void {} };
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    pty.emitOutput("tmux redraw");
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(tmuxCalls.filter(isResizeWindow)).toEqual([]);

    await resize("attach-a", 100, 30);
    expect(tmuxCalls.filter(isResizeWindow)).toEqual([
      ["tmux", "resize-window", "-t", expect.stringMatching(/:=wm-feature\/search$/), "-x", "100", "-y", "30"],
    ]);
  });

  it("decodes multi-byte characters split across stdout reads without replacement chars", async () => {
    const pty = createStreamingPtyProcess(1000);
    setFakeDependencies({ spawnPtyProcess: () => pty.proc });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    const received: string[] = [];
    setCallbacks("attach-a", (data) => received.push(data), () => {});

    const bytes = encode("é─🚀");
    pty.emitBytes(bytes.subarray(0, 1));
    pty.emitBytes(bytes.subarray(1, 4));
    pty.emitBytes(bytes.subarray(4, 7));
    pty.emitBytes(bytes.subarray(7));
    for (let i = 0; i < 8; i++) await Bun.sleep(0);

    expect(received.join("")).toBe("é─🚀");
    expect(getScrollback("attach-a")).toBe("é─🚀");
  });

  it("sets up the grouped session in a single tmux invocation without blocking on a sync kill", async () => {
    let attachCommand = "";
    const syncCalls: string[][] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachCommand = args.join(" ");
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: (args) => {
        syncCalls.push(args);
        return { exitCode: 0, stdout: encode(""), stderr: encode("") };
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);

    expect(syncCalls).toEqual([]);
    expect(attachCommand.match(/\btmux /g)).toHaveLength(2);
  });
});
