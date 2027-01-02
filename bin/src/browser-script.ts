import { mkdir } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import vm from "node:vm";
import {
  BROWSER_CLOSE_CODES,
  RelayToClientSchema,
  type BrowserClientRequest,
  type BrowserInfo,
  type BrowserTab,
  type ClientToRelay,
  type RelayToClient,
} from "@webmux/api-contract";
import { keyEvent } from "./browser-keys";
import { formatSnapshot, type AxNode } from "./browser-snapshot";

const DEFAULT_WAIT_MS = 30_000;
/** How long a tab may ignore its first command before a dialog is suspected. */
const DIALOG_CHECK_MS = 1000;
/** Chrome repeats or fails to draw what lies further down. */
const MAX_IMAGE_HEIGHT = 16_384;
const BLANK_PAGE = "about:blank";
const DIALOG_EVENT = "Page.javascriptDialogOpening";

/** No browser is connected to webmux. */
export class NoBrowserError extends Error {}

/** The event a call waited for did not come. */
class WaitTimeoutError extends Error {}

class StillLoadingError extends Error {}

/** Nothing usable answers at the page's address. */
class UnreachableError extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type BrowserEvent = Extract<RelayToClient, { type: "event" }>;
type EventListener = (event: BrowserEvent) => void;

interface PendingCall {
  /** Named when the script times out. */
  label: string;
  tabId?: number;
  reject(error: Error): void;
}

interface PendingRequest extends PendingCall {
  resolve(result: unknown): void;
}

function isLocalHost(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(hostname);
}

/** A `localhost` URL as the browser reaches it: on the dashboard's address when the browser is on another machine. */
export function reachableUrl(url: string, origin: string): string {
  const dashboard = new URL(origin);
  if (!URL.canParse(url) || isLocalHost(dashboard.hostname)) return url;
  const target = new URL(url);
  if (!isLocalHost(target.hostname)) return url;
  // Its own default port, not the dashboard's.
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  if (target.protocol === "http:") target.protocol = dashboard.protocol;
  target.hostname = dashboard.hostname;
  target.port = port;
  return target.href;
}

function detachMessage(tabId: number, reason: string): string {
  if (reason === "target_closed") return `Tab ${tabId} was closed`;
  if (reason === "canceled_by_user") return `The user stopped the debugging of tab ${tabId}`;
  return `Chrome detached tab ${tabId}: ${reason}`;
}

/** One script's socket to the relay. */
export class BrowserConnection {
  private readonly requests = new Map<number, PendingRequest>();
  private readonly waits = new Set<PendingCall>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  /** Tabs whose Page events are on. */
  private readonly ready = new Map<number, Promise<unknown>>();
  private nextId = 1;
  private dropped: Error | null = null;

  private constructor(
    private readonly socket: WebSocket,
    readonly browser: BrowserInfo,
    readonly notify: (message: string) => void,
  ) {}

  /** `notify` is told about the dialogs that were answered for the script. */
  static connect(url: string, notify: (message: string) => void): Promise<BrowserConnection> {
    const { promise, resolve, reject } = Promise.withResolvers<BrowserConnection>();
    const socket = new WebSocket(url);
    let connection: BrowserConnection | null = null;
    socket.onmessage = ({ data }) => {
      const message = RelayToClientSchema.parse(JSON.parse(String(data)));
      if (message.type === "ready") {
        connection = new BrowserConnection(socket, message.browser, notify);
        resolve(connection);
      } else connection?.handle(message);
    };
    socket.onclose = ({ code, reason }) => {
      if (connection) connection.drop(new Error(reason || "Lost the connection to the webmux server"));
      else if (code === BROWSER_CLOSE_CODES.noBrowser) reject(new NoBrowserError(reason));
      else reject(new Error("The webmux server refused the browser connection (is it up to date?)"));
    };
    return promise;
  }

  close(): void {
    this.socket.close();
  }

  /** What the script is waiting for. */
  pendingLabels(): string[] {
    return this.pending().map(({ label }) => label);
  }

  private pending(): PendingCall[] {
    return [...this.requests.values(), ...this.waits];
  }

  request<T>(request: BrowserClientRequest): Promise<T> {
    if (this.dropped) return Promise.reject(this.dropped);
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const id = this.nextId++;
    const isCommand = request.method === "tabs.send";
    const label = isCommand ? request.params.method : request.method;
    const tabId = isCommand ? request.params.tabId : undefined;
    // Results are Chrome's own, in the shape the caller names.
    this.requests.set(id, { label, tabId, resolve: (result) => resolve(result as T), reject });
    this.socket.send(JSON.stringify({ type: "request", id, request } satisfies ClientToRelay));
    return promise;
  }

  async send<T>(tabId: number, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
    await this.prepare(tabId);
    return this.request<T>({ method: "tabs.send", params: { tabId, method, params, sessionId } });
  }

  /** Turns Page events on, without which Chrome does not say that a dialog froze the page. */
  prepare(tabId: number): Promise<unknown> {
    const known = this.ready.get(tabId);
    if (known) return known;
    const enabled = this.request({ method: "tabs.send", params: { tabId, method: "Page.enable" } });
    this.ready.set(tabId, enabled);
    // A dialog from before this script, while the tab was still attached: its event is long gone.
    const timer = setTimeout(() => void this.answerDialog(tabId, "dialog", ""), DIALOG_CHECK_MS);
    enabled.then(
      () => clearTimeout(timer),
      () => {
        clearTimeout(timer);
        this.ready.delete(tabId);
      },
    );
    return enabled;
  }

  /** Returns a function that stops listening. */
  on(tabId: number, method: string, listener: EventListener): () => void {
    const key = `${tabId} ${method}`;
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners.add(listener));
    return () => listeners.delete(listener);
  }

  /** The params of the first event that `accept` returns true for. */
  waitFor(
    tabId: number,
    methods: string[],
    { timeout, accept = () => true }: { timeout: number; accept?: (event: BrowserEvent) => boolean },
  ): Promise<unknown> {
    if (this.dropped) return Promise.reject(this.dropped);
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const label = methods.join(" or ");
    const wait: PendingCall = { label, tabId, reject };
    this.waits.add(wait);
    const stops = methods.map((method) =>
      this.on(tabId, method, (event) => {
        if (accept(event)) resolve(event.params);
      }),
    );
    const timer = setTimeout(
      () => reject(new WaitTimeoutError(`No ${label} event within ${timeout / 1000} s`)),
      timeout,
    );
    return promise.finally(() => {
      clearTimeout(timer);
      this.waits.delete(wait);
      for (const stop of stops) stop();
    });
  }

  private handle(message: Exclude<RelayToClient, { type: "ready" }>): void {
    switch (message.type) {
      case "response": {
        const request = this.requests.get(message.id);
        this.requests.delete(message.id);
        if (message.error === undefined) request?.resolve(message.result);
        else request?.reject(new Error(message.error));
        return;
      }
      case "event": {
        const listeners = this.listeners.get(`${message.tabId} ${message.method}`);
        if (message.method === DIALOG_EVENT && !listeners?.size) {
          const { type, message: text } = message.params as { type: string; message: string };
          void this.answerDialog(message.tabId, type, text);
        }
        for (const listener of [...(listeners ?? [])]) listener(message);
        return;
      }
      case "detached":
        this.ready.delete(message.tabId);
        for (const call of this.pending()) {
          if (call.tabId === message.tabId) call.reject(new Error(detachMessage(message.tabId, message.reason)));
        }
    }
  }

  private async answerDialog(tabId: number, type: string, text: string): Promise<void> {
    // Accepting a beforeunload dialog lets the page go.
    const accept = type === "beforeunload";
    const params = { tabId, method: "Page.handleJavaScriptDialog", params: { accept } };
    try {
      await this.request({ method: "tabs.send", params });
    } catch {
      return; // None was open, or something else answered it first.
    }
    this.notify(
      `${accept ? "accepted" : "dismissed"} ${type} on tab ${tabId}${text ? `: ${JSON.stringify(text)}` : ""}`,
    );
  }

  private drop(error: Error): void {
    this.dropped = error;
    for (const { reject } of this.pending()) reject(error);
  }
}

interface RemoteObject {
  value?: unknown;
  unserializableValue?: string;
  objectId?: string;
}

interface ThrownObject extends RemoteObject {
  subtype?: string;
  className?: string;
  description?: string;
}

interface EvaluateResult {
  result: RemoteObject;
  exceptionDetails?: { text: string; exception?: ThrownObject };
}

interface Viewport {
  clientWidth: number;
  clientHeight: number;
}

/** A point of the element inside the viewport, null when it has no visible box. */
function clickPoint(quads: number[][], { clientWidth, clientHeight }: Viewport): { x: number; y: number } | null {
  for (const quad of quads) {
    const xs = [0, 2, 4, 6].map((i) => Math.min(Math.max(quad[i] ?? 0, 0), clientWidth));
    const ys = [1, 3, 5, 7].map((i) => Math.min(Math.max(quad[i] ?? 0, 0), clientHeight));
    if (Math.max(...xs) - Math.min(...xs) < 1 || Math.max(...ys) - Math.min(...ys) < 1) continue;
    const center = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    return { x: center(xs), y: center(ys) };
  }
  return null;
}

/** Runs in the page. */
const ELEMENT_STATE = `function () {
  if (!this.isConnected) return "gone";
  return this.checkVisibility({ visibilityProperty: true }) ? "visible" : "hidden";
}`;

/** Runs in the page. Chrome puts the caret before the text that is already there. */
const CARET_TO_END = `function () {
  getSelection().modify("move", "forward", "documentboundary");
}`;

/** Runs in the page. Some inputs, such as email ones, have no \`selectionStart\`. */
const HAS_SELECTED_TEXT = `function () {
  if (this.getRootNode().activeElement !== this) return false;
  const { selectionStart, selectionEnd } = this;
  return typeof selectionStart === "number" ? selectionStart !== selectionEnd : getSelection().toString() !== "";
}`;

/** Runs in the page, which hears about it as if the user had picked the options. Returns what went wrong, or null. */
const SELECT_OPTIONS = `function (wanted) {
  if (!(this instanceof this.ownerDocument.defaultView.HTMLSelectElement)) {
    return "is not a <select>: click it to open its menu, take a new snapshot, then click the option";
  }
  if (this.matches(":disabled")) return "is disabled";
  if (wanted.length > 1 && !this.multiple) return "takes only one option";
  const clean = (text) => text.replace(/\\s+/g, " ").trim();
  const options = [...this.options];
  const picked = [];
  for (const name of wanted) {
    const option =
      options.find((o) => clean(o.label) === clean(name) || clean(o.text) === clean(name)) ??
      options.find((o) => o.value === name);
    if (!option) {
      const names = options.slice(0, 60).map((o) => clean(o.label)).join(", ");
      const more = options.length > 60 ? ", and " + (options.length - 60) + " more" : "";
      return "has no option " + JSON.stringify(name) + ". Options: " + names + more;
    }
    if (option.matches(":disabled")) return "has its option " + JSON.stringify(name) + " disabled";
    picked.push(option);
  }
  for (const option of options) option.selected = picked.includes(option);
  for (const type of ["input", "change"]) this.dispatchEvent(new Event(type, { bubbles: true }));
  return null;
}`;

class Tab {
  readonly #connection: BrowserConnection;
  readonly #cwd: string;

  constructor(
    connection: BrowserConnection,
    cwd: string,
    readonly id: number,
  ) {
    this.#connection = connection;
    this.#cwd = cwd;
  }

  #send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.#connection.send<T>(this.id, method, params);
  }

  async #evaluate(expression: string, returnByValue: boolean): Promise<RemoteObject> {
    const params = { expression, returnByValue, awaitPromise: true, userGesture: true };
    const { result, exceptionDetails } = await this.#send<EvaluateResult>("Runtime.evaluate", params);
    if (exceptionDetails) {
      const { text, exception } = exceptionDetails;
      throw new Error(exception ? await this.#describeThrown(exception) : text);
    }
    return result;
  }

  /** A page can throw anything, and Chrome only describes errors usefully. */
  async #describeThrown({ subtype, className, description, value, objectId }: ThrownObject): Promise<string> {
    if (subtype === "error" || className === "DOMException") {
      return (description ?? className ?? "Error").replace(/\n\s+at <anonymous>:.*/g, "");
    }
    if (!className || !objectId) return `Uncaught ${description ?? JSON.stringify(value)}`;
    const json = await this.#call<unknown>(objectId, "function () { return JSON.stringify(this); }").catch(() => null);
    return `Uncaught ${typeof json === "string" ? json : description}`;
  }

  async #call<T>(objectId: string, functionDeclaration: string, ...args: unknown[]): Promise<T> {
    const params = {
      objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    };
    return (await this.#send<{ result: { value: T } }>("Runtime.callFunctionOn", params)).result.value;
  }

  /** The object ID of a visible element. */
  async #find(target: number | string): Promise<string> {
    const isRef = /^\d+$/.test(String(target));
    const name = isRef ? `ref ${target}` : JSON.stringify(target);
    const objectId = await (isRef ? this.#resolveRef(Number(target)) : this.#query(String(target)));
    const state = objectId ? await this.#call<string>(objectId, ELEMENT_STATE) : "gone";
    if (!objectId || state === "gone") {
      throw new Error(
        isRef
          ? `No element with ${name}: the page changed since that snapshot, take a new one`
          : `No element matches ${name}`,
      );
    }
    if (state === "hidden") throw new Error(`The element ${name} is hidden`);
    return objectId;
  }

  async #resolveRef(backendNodeId: number): Promise<string | undefined> {
    try {
      const { object } = await this.#send<{ object: RemoteObject }>("DOM.resolveNode", { backendNodeId });
      return object.objectId;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("No node")) return undefined;
      throw error;
    }
  }

  async #query(selector: string): Promise<string | undefined> {
    return (await this.#evaluate(`document.querySelector(${JSON.stringify(selector)})`, false)).objectId;
  }

  async url(): Promise<unknown> {
    return this.eval("location.href");
  }

  async title(): Promise<unknown> {
    return this.eval("document.title");
  }

  async snapshot(options?: { full?: boolean }): Promise<string> {
    const { nodes } = await this.#send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
    return formatSnapshot(nodes, options);
  }

  async click(target: number | string): Promise<void> {
    const objectId = await this.#find(target);
    await this.#send("DOM.scrollIntoViewIfNeeded", { objectId });
    const [{ quads }, { cssLayoutViewport }] = await Promise.all([
      this.#send<{ quads: number[][] }>("DOM.getContentQuads", { objectId }),
      this.#send<{ cssLayoutViewport: Viewport }>("Page.getLayoutMetrics"),
    ]);
    const point = clickPoint(quads, cssLayoutViewport);
    if (!point) throw new Error(`The element ${JSON.stringify(target)} has no visible area to click`);
    const button = { ...point, button: "left", clickCount: 1 };
    await this.#send("Input.dispatchMouseEvent", { type: "mousePressed", ...button });
    await this.#send("Input.dispatchMouseEvent", { type: "mouseReleased", ...button });
  }

  async type(target: number | string, text: string): Promise<void> {
    const objectId = await this.#find(target);
    // Selected text is meant to be replaced.
    if (!(await this.#call<boolean>(objectId, HAS_SELECTED_TEXT))) {
      await this.#send("DOM.focus", { objectId });
      await this.#call(objectId, CARET_TO_END);
    }
    await this.#send("Input.insertText", { text });
  }

  /** Chrome draws the menu of a `<select>` outside the page, so its options cannot be clicked. */
  async select(target: number | string, option: string | string[]): Promise<void> {
    const objectId = await this.#find(target);
    const problem = await this.#call<string | null>(objectId, SELECT_OPTIONS, [option].flat());
    if (problem) throw new Error(`The element ${JSON.stringify(target)} ${problem}`);
  }

  async press(key: string): Promise<void> {
    const event = keyEvent(key);
    await this.#send("Input.dispatchKeyEvent", { type: event.text ? "keyDown" : "rawKeyDown", ...event });
    await this.#send("Input.dispatchKeyEvent", { ...event, type: "keyUp", text: undefined, commands: undefined });
  }

  async eval(js: string): Promise<unknown> {
    const { value, unserializableValue } = await this.#evaluate(js, true);
    if (unserializableValue === undefined) return value;
    return unserializableValue.endsWith("n") ? BigInt(unserializableValue.slice(0, -1)) : Number(unserializableValue);
  }

  /** Returns the absolute path of the image. */
  async screenshot(path: string, { fullPage = false }: { fullPage?: boolean } = {}): Promise<string> {
    const file = resolve(this.#cwd, path);
    const extension = extname(file).slice(1).toLowerCase();
    const format = extension === "jpg" ? "jpeg" : extension;
    if (!["png", "jpeg", "webp"].includes(format)) throw new Error(`Not a .png, .jpg or .webp file: ${path}`);
    const params: Record<string, unknown> = { format };
    if (fullPage) {
      const { cssContentSize } = await this.#send<{ cssContentSize: { width: number; height: number } }>(
        "Page.getLayoutMetrics",
      );
      const { width, height } = cssContentSize;
      if (height > MAX_IMAGE_HEIGHT) {
        this.#connection.notify(`${path} shows the first ${MAX_IMAGE_HEIGHT} of ${Math.round(height)} pixels`);
      }
      const clip = { x: 0, y: 0, width, height: Math.min(height, MAX_IMAGE_HEIGHT), scale: 1 };
      Object.assign(params, { captureBeyondViewport: true, clip });
    }
    // Chrome stops drawing background tabs after a few seconds, and the capture then hangs. A screencast resumes it.
    await this.#send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 });
    try {
      const { data } = await this.#send<{ data: string }>("Page.captureScreenshot", params);
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(file, Buffer.from(data, "base64"));
    } finally {
      await this.#send("Page.stopScreencast").catch(() => {});
    }
    return file;
  }

  async send(
    method: string,
    params?: Record<string, unknown>,
    { sessionId }: { sessionId?: string } = {},
  ): Promise<unknown> {
    return this.#connection.send(this.id, method, params, sessionId);
  }

  /** Returns a function that stops listening. */
  on(event: string, fn: (params: unknown, source: { sessionId?: string }) => unknown): () => void {
    // Chrome only reports the events of a tab that got a command.
    const { stack } = new Error();
    void this.#connection.prepare(this.id).catch((error: Error) => {
      // Nothing awaits this: left unhandled, it fails the script.
      error.stack = stack;
      throw error;
    });
    return this.#connection.on(this.id, event, ({ params, sessionId }) => {
      queueMicrotask(() => fn(params, { sessionId }));
    });
  }

  async waitFor(event: string, { timeout = DEFAULT_WAIT_MS }: { timeout?: number } = {}): Promise<unknown> {
    const [params] = await Promise.all([
      this.#connection.waitFor(this.id, [event], { timeout }),
      this.#connection.prepare(this.id),
    ]);
    return params;
  }

  async activate(): Promise<void> {
    await this.#connection.request({ method: "tabs.activate", params: { tabId: this.id } });
  }

  async close(): Promise<void> {
    // So that a page that asks before it closes gets an answer. Chrome's own pages refuse, and need none.
    await Promise.race([this.#connection.prepare(this.id).catch(() => {}), sleep(2 * DIALOG_CHECK_MS)]);
    await this.#connection.request({ method: "tabs.close", params: { tabId: this.id } });
  }
}

/** Why a page on this machine may be out of the browser's reach. */
function portHint(url: string, address: string): string {
  if (!URL.canParse(url) || !isLocalHost(new URL(url).hostname)) return "";
  const { port, protocol } = new URL(address);
  const entry = `port ${port || (protocol === "https:" ? 443 : 80)} needs its own \`tailscale serve\` or \`ssh -L\` entry`;
  return address === url
    ? `. If the browser runs on another machine, ${entry}`
    : `. The browser runs on another machine, where localhost stands for the dashboard's address: the server must be running, and ${entry}`;
}

/** Resolves once the tab shows `address`, redirects made by the page itself included. */
async function loadPage(connection: BrowserConnection, tabId: number, address: string): Promise<void> {
  let committed = false;
  const loaded = connection.waitFor(tabId, ["Page.frameNavigated", "Page.loadEventFired"], {
    timeout: DEFAULT_WAIT_MS,
    accept: ({ method, params }) => {
      if (method === "Page.loadEventFired") return committed;
      const { frame } = params as { frame: { parentId?: string; url: string } };
      if (!frame.parentId) committed = frame.url !== BLANK_PAGE;
      return false;
    },
  });
  const navigated = connection.send<{ errorText?: string }>(tabId, "Page.navigate", { url: address });
  await Promise.all([
    loaded.catch((error) => {
      if (!(error instanceof WaitTimeoutError)) throw error;
      const seconds = DEFAULT_WAIT_MS / 1000;
      throw new StillLoadingError(
        `${address} is still loading after ${seconds} s. Its tab stays open: tabs.get(${tabId})`,
      );
    }),
    navigated.then(({ errorText }) => {
      if (!errorText) return;
      const message = `Could not load ${address}: ${errorText}`;
      throw /CONNECTION|SSL|TIMED_OUT|ADDRESS/.test(errorText) ? new UnreachableError(message) : new Error(message);
    }),
  ]);
}

/** A tab as `tabs.list()` shows it. */
interface ListedTab extends Omit<BrowserTab, "worktreeId"> {
  owner: "me" | "other worktree" | "user";
}

export interface ScriptOptions {
  /** Script socket of the relay, with its query. */
  url: string;
  worktreeId: string;
  source: string;
  /** Absolute path the script's own `import()` calls are resolved from. */
  filename: string;
  timeoutMs: number;
  /** Directory of relative screenshot paths. */
  cwd: string;
  /** Told about the dialogs that were answered for the script. */
  notify: (message: string) => void;
}

function createTabs(connection: BrowserConnection, { worktreeId, cwd }: ScriptOptions) {
  const get = (id: number | string): Tab => {
    if (!/^\d+$/.test(String(id))) throw new Error(`Not a tab ID: ${JSON.stringify(id)}`);
    return traceCalls(new Tab(connection, cwd, Number(id)));
  };
  return traceCalls({
    get,
    async list(): Promise<ListedTab[]> {
      const tabs = await connection.request<BrowserTab[]>({ method: "tabs.list", params: {} });
      return tabs.map(({ worktreeId: owner, ...tab }) => ({
        ...tab,
        owner: owner === null ? "user" : owner === worktreeId ? "me" : "other worktree",
      }));
    },
    async open(url: string): Promise<Tab> {
      if (!/^(https?:|file:|about:|data:)/.test(url)) {
        throw new Error(`Cannot open ${JSON.stringify(url)}: it must start with http:// or https://`);
      }
      const address = reachableUrl(url, connection.browser.origin);
      // Navigating a blank tab, rather than opening the page, is what makes Chrome tell why it fails.
      const { id } = await connection.request<BrowserTab>({ method: "tabs.open", params: { url: BLANK_PAGE } });
      const tab = get(id);
      if (address === BLANK_PAGE) return tab;
      try {
        await loadPage(connection, id, address);
      } catch (error) {
        if (error instanceof StillLoadingError) throw error;
        await tab.close().catch(() => {});
        throw error instanceof UnreachableError ? new Error(error.message + portHint(url, address)) : error;
      }
      return tab;
    },
  });
}

/** Makes a failed call carry the stack of the call itself: by the time Chrome answers, the script is not on it. */
function traceCalls<T extends object>(api: T): T {
  return new Proxy(api, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: unknown[]): unknown => {
        const { stack } = new Error();
        const result: unknown = member.apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error) => {
          if (error instanceof Error) error.stack = stack;
          throw error;
        });
      };
    },
  });
}

/** `message`, then the script's line the error comes from. */
function describeScriptError(error: unknown, source: string, filename: string): string {
  if (!(error instanceof Error)) return String(error);
  const message = error.name === "Error" ? error.message : `${error.name}: ${error.message}`;
  const frame = error.stack?.match(new RegExp(`${RegExp.escape(filename)}:(\\d+)`));
  if (!frame) return message;
  const line = Number(frame[1]);
  return `${message}\n    at line ${line}: ${source.split("\n")[line - 1]?.trim() ?? ""}`;
}

type Script = (tabs: ReturnType<typeof createTabs>, pause: typeof sleep) => Promise<unknown>;

/** Runs `source` as the body of an async function, with `tabs` and `sleep` in scope. */
export async function runBrowserScript(options: ScriptOptions): Promise<void> {
  const { source, filename, timeoutMs } = options;
  const failure = Promise.withResolvers<never>();
  // Errors outside of the script's own promise: in its event listeners, timers and calls without await.
  process.on("uncaughtException", failure.reject);
  process.on("unhandledRejection", failure.reject);
  let connection = null as BrowserConnection | null;
  const timer = setTimeout(() => {
    const [waiting] = connection?.pendingLabels() ?? [];
    const detail =
      waiting === "Page.enable"
        ? ": a tab does not answer, maybe because of a dialog that only the user can close"
        : waiting
          ? `, waiting for ${waiting}`
          : "";
    failure.reject(new Error(`The script timed out after ${timeoutMs / 1000} s${detail} (--timeout allows more)`));
  }, timeoutMs);

  const run = async (): Promise<void> => {
    connection = await BrowserConnection.connect(options.url, options.notify);
    // Same line numbers as the source; `vm` is what names the file in stack traces and resolves imports from it.
    const script: Script = vm.runInThisContext(`(async (tabs, sleep) => {${source}\n})`, {
      filename,
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    await script(createTabs(connection, options), sleep);
  };
  try {
    await Promise.race([run(), failure.promise]);
  } catch (error) {
    if (error instanceof NoBrowserError) throw error;
    throw new Error(describeScriptError(error, source, filename), { cause: error });
  } finally {
    clearTimeout(timer);
    process.off("uncaughtException", failure.reject);
    process.off("unhandledRejection", failure.reject);
    connection?.close();
  }
}
