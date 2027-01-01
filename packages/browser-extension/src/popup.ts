import type { ConnectionState } from "./connection";
import type { SessionData, Settings } from "./storage";

interface View {
  status: string;
  tone?: "connected" | "warning";
  message?: string;
}

const ACTIVE_VIEWS: Record<Exclude<ConnectionState, "replaced" | "disconnected">, View> = {
  connecting: { status: "Connecting…" },
  connected: {
    status: "Connected",
    tone: "connected",
    message: "Your agents can use this browser, including sites you are signed in to.",
  },
  retrying: {
    status: "Retrying…",
    tone: "warning",
    message: "Can't reach webmux at this address. Check that it is running.",
  },
  incompatible: {
    status: "Update needed",
    tone: "warning",
    message:
      "Update the extension: this version does not work with your webmux server. Download it again from the dashboard's settings.",
  },
};

const element = (id: string) => document.getElementById(id)!;

async function activeTabOrigin(): Promise<string | null> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url && /^https?:/.test(tab.url) ? new URL(tab.url).origin : null;
}

function show(
  view: View,
  origin: string | null,
  action: { label: string; primary?: boolean; settings: Settings } | null,
) {
  element("status").textContent = view.status;
  element("status").className = view.tone ?? "";
  element("origin").textContent = origin;
  element("origin").hidden = origin === null;
  element("message").textContent = view.message ?? "";
  element("message").hidden = !view.message;
  const button = element("action");
  button.hidden = action === null;
  if (!action) return;
  button.textContent = action.label;
  button.className = action.primary ? "primary" : "";
  button.onclick = () => chrome.storage.local.set(action.settings);
}

async function render(): Promise<void> {
  const [{ origin, enabled }, { state }, tabOrigin] = await Promise.all([
    chrome.storage.local.get<Settings>(["origin", "enabled"]),
    chrome.storage.session.get<SessionData>("state"),
    activeTabOrigin(),
  ]);

  if (enabled && origin) {
    // Right after a click on Connect, the worker has not left its final state yet.
    const active = !state || state === "replaced" || state === "disconnected" ? "connecting" : state;
    return show(ACTIVE_VIEWS[active], origin, { label: "Disconnect", settings: { enabled: false } });
  }

  const replaced = state === "replaced" ? "Another browser connected to webmux, so this one was disconnected. " : "";
  if (!tabOrigin) {
    const message = `${replaced}Open your webmux dashboard in a tab, then click this icon again.`;
    return show({ status: "Not connected", message }, null, null);
  }
  const message = `${replaced}Connect only if this is your webmux dashboard: its agents will be able to use this browser, including sites you are signed in to.`;
  show({ status: "Not connected", message }, tabOrigin, {
    label: "Connect",
    primary: true,
    settings: { origin: tabOrigin, enabled: true, requested: true },
  });
}

chrome.storage.onChanged.addListener(render);
// Wakes the worker if Chrome stopped it, and cuts a pending retry short.
void chrome.runtime.sendMessage("popup opened");
void render();
