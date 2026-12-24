import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppNotification } from "./types";

vi.mock("./api", () => ({ dismissNotification: vi.fn(async () => {}) }));

import { dismissNotification } from "./api";
import { NotificationCenter } from "./notifications.svelte";

function notification(project: string, id: number, branch = "main"): AppNotification {
  return {
    id,
    project,
    worktreeId: `wt-${branch}`,
    branch,
    type: "agent_stopped",
    message: `${project} #${id}`,
    timestamp: 1,
  };
}

const originalNotification = globalThis.Notification;

describe("NotificationCenter", () => {
  beforeEach(() => {
    vi.mocked(dismissNotification).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      writable: true,
      value: originalNotification,
    });
  });

  it("keeps two projects' notifications with the same id apart", () => {
    const center = new NotificationCenter();

    center.receive(notification("alpha", 1), false);
    center.receive(notification("beta", 1), false);

    expect(center.toasts.map((toast) => toast.id)).toEqual(["notification:alpha:1", "notification:beta:1"]);
    center.removeDismissed({ project: "alpha", id: 1 });
    expect(center.active.map((n) => n.project)).toEqual(["beta"]);
    expect(center.history).toHaveLength(2);
    expect(center.unreadCount).toBe(2);
  });

  it("dedupes replayed history by project and id", () => {
    const center = new NotificationCenter();

    center.receiveInitial(notification("alpha", 1));
    center.receiveInitial(notification("beta", 1));
    center.receiveInitial(notification("alpha", 1));

    expect(center.history.map((n) => n.project)).toEqual(["beta", "alpha"]);
    expect(center.toasts).toEqual([]);
  });

  it("dismisses a toast through its own project's notification", () => {
    const center = new NotificationCenter();
    center.receive(notification("alpha", 7), false);
    center.receive(notification("beta", 7), false);

    center.dismissToast("notification:beta:7");

    expect(dismissNotification).toHaveBeenCalledWith(notification("beta", 7));
    expect(center.active.map((n) => n.project)).toEqual(["alpha"]);
  });

  it("marks worktrees unread by worktree key unless they are being viewed", () => {
    const center = new NotificationCenter();

    center.receive(notification("alpha", 1, "feat/x"), false);
    center.receive(notification("beta", 2, "feat/x"), true);

    expect([...center.unreadWorktrees]).toEqual(["alpha:wt-feat/x"]);
    center.markRead({ project: "alpha", id: "wt-feat/x" });
    expect(center.unreadWorktrees.size).toBe(0);
  });

  it("auto-dismisses toasts and tags browser notifications with the project", () => {
    vi.useFakeTimers();
    const shown: Array<{ title: string; tag?: string }> = [];
    class MockNotification {
      static permission = "granted";
      constructor(title: string, options?: NotificationOptions) {
        shown.push({ title, ...(options?.tag ? { tag: options.tag } : {}) });
      }
    }
    Object.defineProperty(globalThis, "Notification", { configurable: true, writable: true, value: MockNotification });
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const center = new NotificationCenter();

    center.receive(notification("alpha", 3), false);
    center.show({ tone: "info", message: "hello" });
    expect(center.toasts).toHaveLength(2);
    vi.advanceTimersByTime(4000);

    expect(center.toasts).toHaveLength(0);
    expect(shown).toEqual([{ title: "alpha #3", tag: "wm-alpha:3" }]);
    hasFocus.mockRestore();
  });

  it("opens the worktree from a system notification, shown only while unfocused", () => {
    const shown: MockNotification[] = [];
    class MockNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        shown.push(this);
      }
    }
    Object.defineProperty(globalThis, "Notification", { configurable: true, writable: true, value: MockNotification });
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const onopen = vi.fn();
    const center = new NotificationCenter();

    center.receive(notification("alpha", 1), false, onopen);
    expect(shown).toEqual([]);
    hasFocus.mockReturnValue(false);
    center.receive(notification("alpha", 2), false, onopen);
    shown[0].onclick?.();

    expect(onopen).toHaveBeenCalledOnce();
    expect(shown[0].close).toHaveBeenCalled();
    expect(center.active.map((n) => n.id)).toEqual([1]);
    hasFocus.mockRestore();
  });

  it("still takes notifications in a browser without the Notification API", async () => {
    Reflect.deleteProperty(globalThis, "Notification");
    const center = new NotificationCenter();

    await center.requestPermission();
    center.receive(notification("alpha", 1), false);

    expect(center.permission).toBe("unsupported");
    expect(center.history).toHaveLength(1);
  });

  it("keeps an auto-dismissed toast's notification on the server and in the bell", () => {
    vi.useFakeTimers();
    const center = new NotificationCenter();
    center.receive(notification("alpha", 4), false);

    vi.advanceTimersByTime(4000);

    expect(center.active).toEqual([]);
    expect(dismissNotification).not.toHaveBeenCalled();
    expect(center.history).toEqual([notification("alpha", 4)]);
  });

  it("does not re-toast or reorder notifications replayed on reconnect", () => {
    const center = new NotificationCenter();
    const replay = (): void => {
      for (let id = 1; id <= 6; id++) center.receiveInitial(notification("alpha", id));
      for (let id = 1; id <= 6; id++) center.receiveInitial(notification("beta", id));
    };
    replay();
    center.receive(notification("alpha", 7), false);
    const historyBefore = center.history.map((n) => `${n.project}:${n.id}`);
    const unreadBefore = center.unreadCount;

    center.receiveInitial(notification("alpha", 7));
    replay();

    expect(center.toasts.map((toast) => toast.id)).toEqual(["notification:alpha:7"]);
    expect(center.history.map((n) => `${n.project}:${n.id}`)).toEqual(historyBefore);
    expect(center.unreadCount).toBe(unreadBefore);
  });
});
