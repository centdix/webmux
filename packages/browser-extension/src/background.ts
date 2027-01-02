import type { ExtensionRequest } from "@webmux/api-contract/browser";
import { Connection, type ConnectionState } from "./connection";
import { attach, detach, detachAll, sendCommand } from "./debugger";
import type { SessionData, Settings } from "./storage";
import { activateTab, listTabs, openTab } from "./tabs";

const ALARM = "reconnect";

function browserName(): string {
  // Missing from TypeScript's DOM types.
  const { brands } = (navigator as unknown as { userAgentData: { brands: { brand: string; version: string }[] } })
    .userAgentData;
  const real = brands.filter(({ brand }) => !/not.*brand/i.test(brand));
  const { brand, version } = real.find(({ brand }) => brand !== "Chromium") ?? real[0]!;
  return `${brand.replace("Google ", "")} ${version}`;
}

async function handle(request: ExtensionRequest): Promise<unknown> {
  switch (request.method) {
    case "tabs.list":
      return listTabs();
    case "tabs.open":
      return openTab(request.params.url, request.params.worktree);
    case "tabs.close":
      await chrome.tabs.remove(request.params.tabId);
      return null;
    case "tabs.activate":
      await activateTab(request.params.tabId);
      return null;
    case "debugger.attach":
      await attach(request.params.tabId);
      return null;
    case "debugger.detach":
      await detach(request.params.tabId);
      return null;
    case "debugger.send": {
      const { tabId, sessionId, method, params } = request.params;
      return sendCommand(tabId, sessionId, method, params);
    }
  }
}

function onState(state: ConnectionState): void {
  void chrome.storage.session.set<SessionData>({ state });
  if (state === "connected" && settings.requested) {
    settings.requested = false;
    void chrome.storage.local.set<Settings>({ requested: false });
  }
  if (state === "replaced" || state === "disconnected") {
    settings.enabled = false;
    void chrome.storage.local.set<Settings>({ enabled: false });
    void chrome.alarms.clear(ALARM);
  } else {
    void chrome.alarms.create(ALARM, { periodInMinutes: state === "incompatible" ? 1 : 0.5 });
  }
  // The relay starts over on every connection, and nobody may control the browser without one.
  if (state !== "connected") void detachAll();
}

const connection = new Connection({
  browser: () => ({ name: browserName(), extensionVersion: chrome.runtime.getManifest().version }),
  identity: () => ({ installId: settings.installId!, requested: settings.requested ?? false }),
  handle,
  onState,
});

// Kept in memory so that a wakeup racing with a final close code cannot read the old value and reconnect.
let settings: Settings = {};
const loaded = chrome.storage.local.get<Settings>().then(async (stored) => {
  settings = { ...stored, installId: stored.installId ?? crypto.randomUUID() };
  if (!stored.installId) await chrome.storage.local.set<Settings>({ installId: settings.installId });
});

async function ensureConnected(): Promise<void> {
  await loaded;
  if (settings.enabled && settings.origin) connection.connect(settings.origin);
  else connection.disconnect();
}

// Every one of these starts the worker if Chrome stopped it. Chrome only does so for listeners added right away.
chrome.runtime.onStartup.addListener(ensureConnected);
chrome.runtime.onInstalled.addListener(ensureConnected);
chrome.alarms.onAlarm.addListener(ensureConnected);
// Sent by the popup when it opens.
chrome.runtime.onMessage.addListener(() => void ensureConnected());
chrome.storage.local.onChanged.addListener(async (changes) => {
  await loaded;
  if (changes.origin) settings.origin = changes.origin.newValue as string | undefined;
  if (changes.requested) settings.requested = changes.requested.newValue as boolean | undefined;
  if (changes.enabled) settings.enabled = changes.enabled.newValue as boolean | undefined;
  await ensureConnected();
});
chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (tabId !== undefined) connection.send({ type: "event", tabId, sessionId, method, params });
});
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId !== undefined) connection.send({ type: "detached", tabId, reason });
});

void ensureConnected();
