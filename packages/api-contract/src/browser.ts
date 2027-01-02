import { z } from "zod";

/** ID Chrome derives from the `key` in the extension's manifest. Websites cannot fake this origin. */
export const BROWSER_EXTENSION_ID = "ngaofgmafcjkelpkcadbmdkbloddpfog";
export const BROWSER_EXTENSION_ORIGIN = `chrome-extension://${BROWSER_EXTENSION_ID}`;

/** Bump on any change to the messages between the relay and the extension that breaks an installed extension. */
export const BROWSER_PROTOCOL_VERSION = 1;

/** Chrome stops an extension's service worker after 30s without WebSocket traffic. */
export const BROWSER_HEARTBEAT_MS = 20_000;

/** Largest WebSocket message the server accepts: screenshots, response bodies and traces are big. */
export const BROWSER_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** File name of the packed extension, served next to the dashboard. */
export const BROWSER_EXTENSION_ZIP = "webmux-browser-extension.zip";

/** WebSocket close codes of the two browser sockets. */
export const BROWSER_CLOSE_CODES = {
  /** To the extension: another browser connected. Stay disconnected until the user connects again. */
  replaced: 4001,
  /** To the extension: disconnected from the dashboard. Stay disconnected until the user connects again. */
  disconnected: 4002,
  /** To the extension: its protocol version is not the server's. Retry slowly: either side may be updated. */
  incompatible: 4003,
  /** To a script: no browser is connected, or it dropped. */
  noBrowser: 4004,
} as const;

// ── Dashboard and CLI status ────────────────────────────────────────────────

export const BrowserInfoSchema = z.object({
  /** Such as `Chrome 159`. */
  name: z.string(),
  extensionVersion: z.string(),
  /** Dashboard origin the extension connected to, as that machine reaches it. */
  origin: z.string(),
});
export type BrowserInfo = z.infer<typeof BrowserInfoSchema>;

export const BrowserStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("connected"), browser: BrowserInfoSchema }),
  z.object({ state: z.literal("disconnected") }),
  /** A browser keeps trying to connect with an extension this server cannot talk to. */
  z.object({ state: z.literal("incompatible"), browser: BrowserInfoSchema }),
]);
export type BrowserStatus = z.infer<typeof BrowserStatusSchema>;

// ── Shared pieces ───────────────────────────────────────────────────────────

export const BrowserTabSchema = z.object({
  id: z.number().int(),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  /** Worktree whose tab group holds the tab; null for the user's own tabs. */
  worktreeId: z.string().nullable(),
});
export type BrowserTab = z.infer<typeof BrowserTabSchema>;

const TabParamsSchema = z.object({ tabId: z.number().int() });

/** A DevTools protocol command for a tab, or for one of its child targets when `sessionId` is set. */
const SendParamsSchema = TabParamsSchema.extend({
  sessionId: z.string().optional(),
  method: z.string(),
  params: z.record(z.unknown()).optional(),
});

const ResponseSchema = z.object({
  type: z.literal("response"),
  id: z.number().int(),
  /** Set when the request failed; `result` is then absent. */
  error: z.string().optional(),
  result: z.unknown(),
});

/** A DevTools protocol event of an attached tab. */
const EventSchema = z.object({
  type: z.literal("event"),
  tabId: z.number().int(),
  sessionId: z.string().optional(),
  method: z.string(),
  params: z.unknown(),
});

/** Chrome detached a tab: it closed, or the user dismissed the debugging banner. */
const DetachedSchema = z.object({
  type: z.literal("detached"),
  tabId: z.number().int(),
  reason: z.string(),
});

// ── Relay <-> extension ─────────────────────────────────────────────────────

/** What the relay asks of the extension. Results: `tabs.list` → `BrowserTab[]`, `tabs.open` → `BrowserTab`,
 *  `debugger.send` → the command's result, the others → null. */
export const ExtensionRequestSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("tabs.list"), params: z.object({}) }),
  /** Opens in the background, in the worktree's tab group. */
  z.object({
    method: z.literal("tabs.open"),
    params: z.object({ url: z.string(), worktree: z.object({ id: z.string(), label: z.string() }) }),
  }),
  z.object({ method: z.literal("tabs.close"), params: TabParamsSchema }),
  z.object({ method: z.literal("tabs.activate"), params: TabParamsSchema }),
  /** Succeeds when the extension is already attached to the tab. */
  z.object({ method: z.literal("debugger.attach"), params: TabParamsSchema }),
  z.object({ method: z.literal("debugger.detach"), params: TabParamsSchema }),
  z.object({ method: z.literal("debugger.send"), params: SendParamsSchema }),
]);
export type ExtensionRequest = z.infer<typeof ExtensionRequestSchema>;

export const RelayToExtensionSchema = z.discriminatedUnion("type", [
  /** Answers a compatible `hello`: the browser is now the connected one. */
  z.object({ type: z.literal("welcome") }),
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("request"), id: z.number().int(), request: ExtensionRequestSchema }),
]);
export type RelayToExtension = z.infer<typeof RelayToExtensionSchema>;

export const ExtensionToRelaySchema = z.discriminatedUnion("type", [
  /** First message on the socket. Never change its shape: a server must be able to read the version of any extension. */
  z.object({
    type: z.literal("hello"),
    protocol: z.number().int(),
    browser: BrowserInfoSchema,
    /** Stays the same for one installed extension. */
    installId: z.string(),
    /** The user clicked Connect, as opposed to the extension reconnecting by itself. Only then may it replace another browser. */
    requested: z.boolean(),
  }),
  /** Sent every `BROWSER_HEARTBEAT_MS`, answered by `pong`. */
  z.object({ type: z.literal("ping") }),
  ResponseSchema,
  EventSchema,
  DetachedSchema,
]);
export type ExtensionToRelay = z.infer<typeof ExtensionToRelaySchema>;

// ── Relay <-> script (`webmux browser run`) ─────────────────────────────────

/** Query of the script socket: the worktree whose tab group its tabs open in. */
export const BrowserClientQuerySchema = z.object({ worktreeId: z.string().min(1), label: z.string().min(1) });

/** What a script asks of the relay, which attaches to a tab on its first `tabs.send`. Same results as `ExtensionRequest`. */
export const BrowserClientRequestSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("tabs.list"), params: z.object({}) }),
  z.object({ method: z.literal("tabs.open"), params: z.object({ url: z.string() }) }),
  z.object({ method: z.literal("tabs.close"), params: TabParamsSchema }),
  z.object({ method: z.literal("tabs.activate"), params: TabParamsSchema }),
  z.object({ method: z.literal("tabs.send"), params: SendParamsSchema }),
]);
export type BrowserClientRequest = z.infer<typeof BrowserClientRequestSchema>;

export const ClientToRelaySchema = z.object({
  type: z.literal("request"),
  id: z.number().int(),
  request: BrowserClientRequestSchema,
});
export type ClientToRelay = z.infer<typeof ClientToRelaySchema>;

/** Events only reach the scripts that sent a command to the tab. */
export const RelayToClientSchema = z.discriminatedUnion("type", [
  /** First message, when a browser is connected. Otherwise the socket closes with `noBrowser`. */
  z.object({ type: z.literal("ready"), browser: BrowserInfoSchema }),
  ResponseSchema,
  EventSchema,
  DetachedSchema,
]);
export type RelayToClient = z.infer<typeof RelayToClientSchema>;
