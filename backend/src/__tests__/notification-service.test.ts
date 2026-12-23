import { describe, expect, it } from "bun:test";
import { NotificationService, type NotificationEvent } from "../services/notification-service";

describe("NotificationService", () => {
  it("creates notifications only for user-visible runtime events", () => {
    const notifications = new NotificationService("webmux");

    const started = notifications.recordEvent(
      { worktreeId: "wt_search", type: "agent_status_changed", lifecycle: "running" },
      "feature/search",
    );
    const stopped = notifications.recordEvent({ worktreeId: "wt_search", type: "agent_stopped" }, "feature/search");

    expect(started).toBeNull();
    expect(stopped?.type).toBe("agent_stopped");
    expect(notifications.list()).toHaveLength(1);
  });

  it("stores runtime_error notifications with details, and nothing for printed PR urls", () => {
    const notifications = new NotificationService("webmux");

    const printed = notifications.recordEvent(
      { worktreeId: "wt_search", type: "pr_urls_printed", urls: ["https://github.com/org/repo/pull/123"] },
      "feature/search",
    );
    const error = notifications.recordEvent(
      { worktreeId: "wt_search", type: "runtime_error", message: "agent crashed" },
      "feature/search",
    );

    expect(printed).toBeNull();
    expect(error?.branch).toBe("feature/search");
    expect(error?.worktreeId).toBe("wt_search");
    expect(error?.message).toContain("agent crashed");
    expect(notifications.list()).toHaveLength(1);
  });

  it("dismisses notifications by id", () => {
    const notifications = new NotificationService("webmux");
    const item = notifications.recordEvent({ worktreeId: "wt_search", type: "agent_stopped" }, "feature/search");

    expect(item).not.toBeNull();
    expect(notifications.dismiss(item!.id)).toBe(true);
    expect(notifications.list()).toHaveLength(0);
  });

  it("stamps the project prefix on every notification", () => {
    const notifications = new NotificationService("webmux");
    const item = notifications.recordEvent({ worktreeId: "wt_search", type: "agent_stopped" }, "feature/search");

    expect(item?.project).toBe("webmux");
    expect(notifications.list()[0]?.project).toBe("webmux");
  });

  it("emits live notification and dismiss events to subscribers until unsubscribed", () => {
    const notifications = new NotificationService("webmux");
    const events: NotificationEvent[] = [];
    const unsubscribe = notifications.subscribe((event) => events.push(event));

    const live = notifications.recordEvent({ worktreeId: "wt_search", type: "agent_stopped" }, "feature/search");
    notifications.dismiss(live!.id);
    unsubscribe();
    notifications.recordEvent({ worktreeId: "wt_search", type: "agent_stopped" }, "feature/search");

    expect(events).toEqual([
      { event: "notification", data: live! },
      { event: "dismiss", data: { project: "webmux", id: live!.id } },
    ]);
  });
});
