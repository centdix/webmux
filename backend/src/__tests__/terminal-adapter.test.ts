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
import type { TerminalSize } from "../services/terminal-resize-plan";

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

function fakeTerminal(resizes: TerminalSize[] = []) {
  return {
    write: (data: string): number => data.length,
    resize: (cols: number, rows: number): void => {
      resizes.push({ cols, rows });
    },
    close(): void {},
  };
}

function createFakePtyProcess(pid: number, onKill: () => void) {
  const exit = deferredNumber();
  let killed = false;

  return {
    pid,
    terminal: fakeTerminal(),
    exited: exit.promise,
    kill(): void {
      if (killed) return;
      killed = true;
      onKill();
      exit.resolve(0);
    },
  };
}

/** A fake PTY whose output the test feeds through the spawn's data callback. */
function createStreamingPtyProcess(pid: number) {
  const exit = deferredNumber();
  const resizes: TerminalSize[] = [];
  const spawns: SpawnPtyOptions[] = [];
  const spawn = (_args: string[], opts: SpawnPtyOptions) => {
    spawns.push(opts);
    return {
      pid,
      terminal: fakeTerminal(resizes),
      exited: exit.promise,
      kill(): void {
        exit.resolve(0);
      },
    };
  };
  const emitBytes = (bytes: Uint8Array): void => {
    const opts = spawns.at(-1);
    if (!opts) throw new Error("PTY not spawned yet");
    opts.onData(bytes);
  };
  return {
    spawn,
    spawns,
    resizes,
    emitBytes,
  };
}

type TerminalAdapterDependencies = NonNullable<Parameters<typeof setTerminalAdapterDependenciesForTests>[0]>;
type SpawnPtyOptions = Parameters<NonNullable<TerminalAdapterDependencies["spawnPtyProcess"]>>[1];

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
  const i = args.indexOf("new-session");
  const name = args[i + 3];
  if (i < 0 || args[i + 2] !== "-s" || !name) {
    throw new Error(`expected grouped session name in args: ${args.join(" ")}`);
  }
  return name;
}

function containsSubsequence(args: string[], expected: string[]): boolean {
  return args.some((_, i) => expected.every((arg, j) => args[i + j] === arg));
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
    let attachArgs: string[] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachArgs = args;
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: () => ({ exitCode: 0, stdout: encode(""), stderr: encode("") }),
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    const groupedSessionName = extractGroupedSessionName(attachArgs);

    expect(containsSubsequence(attachArgs, [";", "set-option", "-t", groupedSessionName, "status", "off", ";"])).toBe(
      true,
    );
    expect(containsSubsequence(attachArgs, ["set-option", "-t", "owner", "status"])).toBe(false);
  });

  it("selects the window by exact name so a vanished window never falls back to a prefix match", async () => {
    let attachArgs: string[] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachArgs = args;
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: () => ({ exitCode: 0, stdout: encode(""), stderr: encode("") }),
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-b5ui" }, 80, 24);
    const groupedSessionName = extractGroupedSessionName(attachArgs);

    expect(containsSubsequence(attachArgs, [";", "select-window", "-t", `${groupedSessionName}:=wm-b5ui`, ";"])).toBe(
      true,
    );
    expect(containsSubsequence(attachArgs, [";", "select-pane", "-t", `${groupedSessionName}:=wm-b5ui.0`, ";"])).toBe(
      true,
    );
  });

  it("makes the attached window follow the client size even if a past resize-window left it manual", async () => {
    let attachArgs: string[] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachArgs = args;
        return createFakePtyProcess(1000, () => {});
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-b5ui" }, 80, 24);
    const windowTarget = `${extractGroupedSessionName(attachArgs)}:=wm-b5ui`;

    expect(
      containsSubsequence(attachArgs, [
        ";",
        "select-window",
        "-t",
        windowTarget,
        ";",
        "set-option",
        "-w",
        "-t",
        windowTarget,
        "window-size",
        "latest",
        ";",
      ]),
    ).toBe(true);
  });

  it("unzooms the selected window without quoting its name into a tmux command string", async () => {
    let attachArgs: string[] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachArgs = args;
        return createFakePtyProcess(1000, () => {});
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-it's" }, 80, 24);
    const windowTarget = `${extractGroupedSessionName(attachArgs)}:=wm-it's`;

    expect(
      containsSubsequence(attachArgs, [
        ";",
        "if-shell",
        "-F",
        "-t",
        windowTarget,
        "#{window_zoomed_flag}",
        "resize-pane -Z",
        ";",
      ]),
    ).toBe(true);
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
    expect(tmuxCalls).toContainEqual(["tmux", "send-keys", "-t", "owner:=wm-feature/search.0", "C-c"]);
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
      ["tmux", "load-buffer", "-b", expect.stringMatching(/^wm-prompt-/), "-"],
      [
        "tmux",
        "paste-buffer",
        "-rp",
        "-b",
        expect.stringMatching(/^wm-prompt-/),
        "-t",
        "owner:=wm-feature/search.0",
        "-d",
      ],
      ["tmux", "send-keys", "-t", "owner:=wm-feature/search.0", "Enter"],
    ]);
  });

  it("spawns the PTY at the client's size and resizes the PTY itself, not the tmux window", async () => {
    const tmuxCalls: string[][] = [];
    const pty = createStreamingPtyProcess(1000);
    setFakeDependencies({
      spawnPtyProcess: pty.spawn,
      spawnTmuxProcess: (args) => {
        tmuxCalls.push(args);
        return { stderr: closedStream(), exited: Promise.resolve(0), kill(): void {} };
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 5);
    resize("attach-a", 220, 50);

    expect(pty.spawns.map(({ cols, rows }) => ({ cols, rows }))).toEqual([{ cols: 80, rows: 5 }]);
    expect(pty.resizes).toEqual([{ cols: 220, rows: 50 }]);
    expect(tmuxCalls).toEqual([]);
  });

  it("decodes multi-byte characters split across stdout reads without replacement chars", async () => {
    const pty = createStreamingPtyProcess(1000);
    setFakeDependencies({ spawnPtyProcess: pty.spawn });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);
    const received: string[] = [];
    setCallbacks(
      "attach-a",
      (data) => received.push(data),
      () => {},
    );

    const bytes = encode("é─🚀");
    pty.emitBytes(bytes.subarray(0, 1));
    pty.emitBytes(bytes.subarray(1, 4));
    pty.emitBytes(bytes.subarray(4, 7));
    pty.emitBytes(bytes.subarray(7));

    expect(received.join("")).toBe("é─🚀");
    expect(getScrollback("attach-a")).toBe("é─🚀");
  });

  it("sets up the grouped session and attaches in a single tmux invocation without blocking on a sync kill", async () => {
    let attachArgs: string[] = [];
    const syncCalls: string[][] = [];
    setFakeDependencies({
      spawnPtyProcess: (args) => {
        attachArgs = args;
        return createFakePtyProcess(1000, () => {});
      },
      spawnSyncCommand: (args) => {
        syncCalls.push(args);
        return { exitCode: 0, stdout: encode(""), stderr: encode("") };
      },
    });

    await attach("attach-a", { ownerSessionName: "owner", windowName: "wm-feature/search" }, 80, 24);

    expect(syncCalls).toEqual([]);
    expect(attachArgs.filter((arg) => arg === "tmux")).toEqual(["tmux"]);
    expect(attachArgs[0]).toBe("tmux");
    expect(attachArgs.slice(-4)).toEqual([";", "attach-session", "-t", extractGroupedSessionName(attachArgs)]);
  });
});
