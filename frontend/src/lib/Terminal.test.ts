import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTheme } from "./themes";

const { MockFitAddon, MockTerminal } = vi.hoisted(() => {
  class MockFitAddon {
    static instances: MockFitAddon[] = [];

    fit = vi.fn();

    constructor() {
      MockFitAddon.instances.push(this);
    }
  }

  class MockTerminal {
    static instances: MockTerminal[] = [];

    options: { theme?: unknown } = {};
    cols = 80;
    rows = 24;
    modes = { mouseTrackingMode: "none" };
    parser = { registerOscHandler: vi.fn(() => true) };
    loadAddon = vi.fn();
    onSelectionChange = vi.fn();
    attachCustomKeyEventHandler = vi.fn<(handler: (e: KeyboardEvent) => boolean) => void>();
    input = vi.fn();
    focus = vi.fn();
    writeln = vi.fn();
    write = vi.fn();
    clearSelection = vi.fn();
    dispose = vi.fn();

    constructor(_options: unknown) {
      MockTerminal.instances.push(this);
    }

    open(container: HTMLElement): void {
      const xterm = document.createElement("div");
      xterm.className = "xterm";
      const viewport = document.createElement("div");
      viewport.className = "xterm-viewport";
      xterm.appendChild(viewport);
      container.appendChild(xterm);
    }

    onData(_handler: (data: string) => void): void {}

    getSelection(): string {
      return "";
    }

    hasSelection(): boolean {
      return false;
    }
  }

  return { MockFitAddon, MockTerminal };
});

vi.mock("@xterm/xterm", () => ({ Terminal: MockTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: MockFitAddon }));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));
vi.mock("./terminal-webgl", () => ({ loadWebglRenderer: vi.fn() }));

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  uploadFiles: vi.fn(async () => ({ files: [{ path: "/tmp/webmux-uploads/shot.png" }] })),
}));

import { uploadFiles } from "./api";
import Terminal from "./Terminal.svelte";

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code, reason, wasClean: true }));
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitMessage(message: object): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close", { code, reason, wasClean: false }));
  }
}

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("Terminal reconnect", () => {
  let documentHidden = false;

  beforeEach(() => {
    MockTerminal.instances = [];
    MockFitAddon.instances = [];
    MockWebSocket.instances = [];

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => documentHidden,
    });

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    }) as typeof requestAnimationFrame;
  });

  afterEach(() => {
    cleanup();
    documentHidden = false;
  });

  it("reconnects immediately after a visible-tab socket close", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-reconnect", terminalTheme: getTheme("github-dark").terminal },
    });

    expect(MockWebSocket.instances).toHaveLength(1);
    const firstSocket = MockWebSocket.instances[0]!;
    expect(firstSocket.url).toBe(`ws://${location.host}/api/projects/myproject/ws/wt-reconnect`);
    firstSocket.emitOpen();
    firstSocket.emitMessage({ type: "attached" });

    expect(firstSocket.sent).toContain('{"type":"resize","cols":80,"rows":24}');

    firstSocket.emitClose();

    expect(MockWebSocket.instances).toHaveLength(2);
    const secondSocket = MockWebSocket.instances[1]!;
    // Reconnects to the same worktree by id, whatever its branch is now.
    expect(secondSocket.url).toBe(firstSocket.url);
    secondSocket.emitOpen();
    secondSocket.emitMessage({ type: "attached" });

    const terminal = MockTerminal.instances[0]!;
    expect(terminal.writeln).toHaveBeenCalledWith("\r\n\x1b[90m[Disconnected]\x1b[0m");
    expect(terminal.writeln).toHaveBeenCalledWith("\r\n\x1b[32m[Reconnected]\x1b[0m");
  });

  it("only retries once automatically for a visible-tab close", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-retry-once", terminalTheme: getTheme("github-dark").terminal },
    });

    const firstSocket = MockWebSocket.instances[0]!;
    firstSocket.emitOpen();
    firstSocket.emitClose();

    expect(MockWebSocket.instances).toHaveLength(2);

    const secondSocket = MockWebSocket.instances[1]!;
    secondSocket.emitOpen();
    secondSocket.emitMessage({ type: "error", message: "Worktree not found" });
    secondSocket.emitClose(1011, "Worktree not found");

    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it("waits for the tab to become visible before reconnecting hidden closes", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-visible", terminalTheme: getTheme("github-dark").terminal },
    });

    const firstSocket = MockWebSocket.instances[0]!;
    firstSocket.emitOpen();

    documentHidden = true;
    firstSocket.emitClose();

    expect(MockWebSocket.instances).toHaveLength(1);

    documentHidden = false;
    document.dispatchEvent(new Event("visibilitychange"));

    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it("applies theme updates to the terminal instance", async () => {
    const initialTheme = getTheme("github-dark").terminal;
    const nextTheme = getTheme("github-light").terminal;
    const rendered = render(Terminal, {
      props: {
        project: "myproject",
        worktreeId: "wt-theme",
        terminalTheme: initialTheme,
      },
    });

    const terminal = MockTerminal.instances[0]!;
    expect(terminal.options.theme).toBe(initialTheme);

    await rendered.rerender({
      worktreeId: "wt-theme",
      terminalTheme: nextTheme,
    });

    expect(terminal.options.theme).toBe(nextTheme);
  });

  it("leaves the focus alone when autofocus is off, as beside the chat", () => {
    render(Terminal, {
      props: {
        project: "myproject",
        worktreeId: "wt-no-focus",
        terminalTheme: getTheme("github-dark").terminal,
        autofocus: false,
      },
    });
    MockWebSocket.instances[0]!.emitOpen();

    expect(MockTerminal.instances[0]!.focus).not.toHaveBeenCalled();
  });

  it("renders stale terminal refresh controls inside the terminal surface", async () => {
    const onrefreshagentterminal = vi.fn();
    render(Terminal, {
      props: {
        project: "myproject",
        worktreeId: "wt-stale",
        terminalTheme: getTheme("github-dark").terminal,
        agentTerminalStale: true,
        onrefreshagentterminal,
      },
    });

    expect(screen.getByText("Terminal stale")).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(onrefreshagentterminal).toHaveBeenCalledTimes(1);
  });
});

describe("Terminal uploads", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
  });

  it("uploads a dropped image to the worktree by its id", async () => {
    const { container } = render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-upload", terminalTheme: getTheme("github-dark").terminal },
    });
    const dropZone = container.querySelector("div");
    if (!dropZone) throw new Error("expected the terminal container");

    await fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [],
        getData: (type: string) => (type === "text/uri-list" ? "data:image/png;base64,iVBORw0KGgo=" : ""),
      },
    });

    await vi.waitFor(() => expect(uploadFiles).toHaveBeenCalledWith("myproject", "wt-upload", [expect.any(File)]));
  });
});

describe("Terminal input", () => {
  beforeEach(() => {
    MockTerminal.instances = [];
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
  });

  it("sends a word jump for Alt+Left, as xterm.js 5 did", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-keys", terminalTheme: getTheme("github-dark").terminal },
    });
    const terminal = MockTerminal.instances[0]!;
    const handler = terminal.attachCustomKeyEventHandler.mock.calls[0]![0];

    const handled = handler(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true }));

    expect(handled).toBe(false);
    expect(terminal.input).toHaveBeenCalledWith(expect.stringMatching(/^\x1b(b|\[1;5D)$/));
  });

  it("leaves Ctrl+V to the browser outside macOS so the paste event fires", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-paste", terminalTheme: getTheme("github-dark").terminal },
    });
    const handler = MockTerminal.instances[0]!.attachCustomKeyEventHandler.mock.calls[0]![0];

    expect(handler(new KeyboardEvent("keydown", { key: "v", ctrlKey: true }))).toBe(false);
  });

  it("keeps Ctrl+D, Ctrl+K and Ctrl+Up for the shell, and leaves Cmd+K and Ctrl+Shift+Up to the app", () => {
    render(Terminal, {
      props: { project: "myproject", worktreeId: "wt-shell", terminalTheme: getTheme("github-dark").terminal },
    });
    const handler = MockTerminal.instances[0]!.attachCustomKeyEventHandler.mock.calls[0]![0];

    expect(handler(new KeyboardEvent("keydown", { key: "d", ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true }))).toBe(true);
    expect(handler(new KeyboardEvent("keydown", { key: "k", metaKey: true }))).toBe(false);
    expect(handler(new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, shiftKey: true }))).toBe(false);
  });

  it("turns a vertical swipe into a wheel event while the app tracks the mouse", () => {
    const { container } = render(Terminal, {
      props: {
        project: "myproject",
        worktreeId: "wt-touch",
        isMobile: true,
        terminalTheme: getTheme("github-dark").terminal,
      },
    });
    MockTerminal.instances[0]!.modes.mouseTrackingMode = "vt200";
    const xterm = container.querySelector(".xterm");
    if (!(xterm instanceof HTMLElement)) throw new Error("expected the xterm element");
    const wheel = vi.fn<(e: WheelEvent) => void>();
    xterm.addEventListener("wheel", wheel);

    const touchAt = (pageY: number) => [{ pageX: 10, pageY, clientX: 10, clientY: pageY }];
    xterm.dispatchEvent(Object.assign(new Event("touchstart"), { touches: touchAt(100) }));
    const move = Object.assign(new Event("touchmove", { cancelable: true }), { touches: touchAt(60) });
    xterm.dispatchEvent(move);

    expect(wheel).toHaveBeenCalledTimes(1);
    expect(wheel.mock.calls[0]![0].deltaY).toBe(40);
    expect(move.defaultPrevented).toBe(true);
  });
});
