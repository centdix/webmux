import type { BrowserTab } from "@webmux/api-contract/browser";
import type { SessionData } from "./storage";

async function loadGroups(): Promise<Record<string, number>> {
  const { groups } = await chrome.storage.session.get<SessionData>("groups");
  return groups ?? {};
}

function describeTab(tab: chrome.tabs.Tab, worktreeId: string | null): BrowserTab {
  return {
    id: tab.id!,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title ?? "",
    active: tab.active,
    worktreeId,
  };
}

export async function listTabs(): Promise<BrowserTab[]> {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), loadGroups()]);
  const worktrees = new Map(Object.entries(groups).map(([worktreeId, groupId]) => [groupId, worktreeId]));
  return tabs.filter((tab) => tab.id !== undefined).map((tab) => describeTab(tab, worktrees.get(tab.groupId) ?? null));
}

let lastOpen: Promise<unknown> = Promise.resolve();

/** One at a time, so that two first tabs of a worktree don't each create its group. */
export function openTab(url: string, worktree: { id: string; label: string }): Promise<BrowserTab> {
  const opened = lastOpen.then(() => openInGroup(url, worktree));
  lastOpen = opened.catch(() => {});
  return opened;
}

async function openInGroup(url: string, worktree: { id: string; label: string }): Promise<BrowserTab> {
  // Chrome would resolve it against the extension's own address.
  if (!URL.canParse(url)) throw new Error(`Not a full URL: "${url}". It must start with http:// or https://.`);
  const groups = await loadGroups();
  const known = groups[worktree.id];
  // Gone once the user closes the group or its last tab.
  const group = known === undefined ? null : await chrome.tabGroups.get(known).catch(() => null);
  const tab = await createBackgroundTab(url, group?.windowId);
  if (group) {
    await chrome.tabs.group({ tabIds: [tab.id!], groupId: group.id });
  } else {
    const groupId = await chrome.tabs.group({ tabIds: [tab.id!], createProperties: { windowId: tab.windowId } });
    await chrome.storage.session.set<SessionData>({ groups: { ...groups, [worktree.id]: groupId } });
    await chrome.tabGroups.update(groupId, { title: worktree.label });
  }
  return describeTab(tab, worktree.id);
}

async function createBackgroundTab(url: string, windowId: number | undefined): Promise<chrome.tabs.Tab> {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  if (windows.length > 0) return chrome.tabs.create({ url, active: false, windowId });
  // Chrome can run without a window, on macOS above all.
  const created = await chrome.windows.create({ url, focused: false });
  return created!.tabs![0]!;
}

export async function activateTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab!.windowId, { focused: true });
}
