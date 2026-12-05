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
    modes: { mouseTrackingMode: string } = { mouseTrackingMode: "none" };
    parser = { registerOscHandler: vi.fn(() => true) };
    loadAddon = vi.fn();
    onSelectionChange = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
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
      const screen = document.createElement("div");
      screen.className = "xterm-screen";
      xterm.appendChild(screen);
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
    render(Terminal, { props: { project: "myproject", worktreeId: "wt-reconnect", terminalTheme: getTheme("github-dark").terminal } });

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
    render(Terminal, { props: { project: "myproject", worktreeId: "wt-retry-once", terminalTheme: getTheme("github-dark").terminal } });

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
    render(Terminal, { props: { project: "myproject", worktreeId: "wt-visible", terminalTheme: getTheme("github-dark").terminal } });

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
    const { container } = render(Terminal, { props: { project: "myproject", worktreeId: "wt-upload", terminalTheme: getTheme("github-dark").terminal } });
    const dropZone = container.querySelector("div");
    if (!dropZone) throw new Error("expected the terminal container");

    await fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [],
        getData: (type: string) => type === "text/uri-list" ? "data:image/png;base64,iVBORw0KGgo=" : "",
      },
    });

    await vi.waitFor(() => expect(uploadFiles).toHaveBeenCalledWith("myproject", "wt-upload", [expect.any(File)]));
  });
});

describe("Terminal touch scroll", () => {
  beforeEach(() => {
    MockTerminal.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.ResizeObserver = MockResizeObserver as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
  });

  it("sends one wheel line per cell height of swipe while the app tracks the mouse", async () => {
    const { container } = render(Terminal, { props: { project: "myproject", worktreeId: "wt-touch", isMobile: true, terminalTheme: getTheme("github-dark").terminal } });
    MockTerminal.instances[0]!.modes.mouseTrackingMode = "vt200";
    const xterm = container.querySelector<HTMLElement>(".xterm")!;
    Object.defineProperty(container.querySelector(".xterm-screen"), "clientHeight", { value: 240 });
    const wheels: WheelEvent[] = [];
    xterm.addEventListener("wheel", (e) => wheels.push(e));
    const at = (pageY: number) => ({ touches: [{ pageX: 50, pageY, clientX: 50, clientY: pageY }] });

    await fireEvent.touchStart(xterm, at(100));
    await fireEvent.touchMove(xterm, at(96));
    expect(wheels).toHaveLength(0);
    await fireEvent.touchMove(xterm, at(90));
    await fireEvent.touchMove(xterm, at(110));

    expect(wheels.map((e) => [e.deltaY, e.deltaMode])).toEqual([[1, WheelEvent.DOM_DELTA_LINE], [-1, WheelEvent.DOM_DELTA_LINE]]);
  });
});
