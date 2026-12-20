import { afterEach, describe, expect, it } from "bun:test";
import { chatTurnsConflict, refuseRestartDuringChatTurns } from "./chat-turns-guard";
import { ConflictError } from "./errors";

function stubFetch(impl: (input: string | URL | Request) => Promise<Response>): void {
  globalThis.fetch = Object.assign(impl, { preconnect: globalThis.fetch.preconnect });
}

describe("chat turns restart guard", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("lists the turns a restart would cut", () => {
    expect(chatTurnsConflict([])).toBeNull();
    expect(
      chatTurnsConflict([
        { project: "repo", worktreeId: "wt-a", branch: "feat/a", waiting: false },
        { project: "repo", worktreeId: "wt-b", branch: "feat/b", waiting: true },
      ])?.message,
    ).toBe(
      [
        "A restart would cut 2 chat turn(s) in flight:",
        "  repo: feat/a",
        "  repo: feat/b (waiting for approval)",
        "Wait for them to finish, or pass --force to restart anyway.",
      ].join("\n"),
    );
  });

  it("refuses while the server reports a turn in flight, unless forced", async () => {
    const urls: string[] = [];
    stubFetch(async (input) => {
      urls.push(String(input));
      return Response.json({ turns: [{ project: "repo", worktreeId: "wt-a", branch: "feat/a", waiting: false }] });
    });

    await expect(refuseRestartDuringChatTurns(5111, false)).rejects.toBeInstanceOf(ConflictError);
    await refuseRestartDuringChatTurns(5111, true);
    expect(urls).toEqual(["http://localhost:5111/api/chat/turns"]);
  });

  it("lets the restart through when the server is down or predates the route", async () => {
    stubFetch(async () => {
      throw Object.assign(new TypeError("Unable to connect"), { code: "ConnectionRefused" });
    });
    await refuseRestartDuringChatTurns(5111, false);

    stubFetch(async () => Response.json({ error: "Not found" }, { status: 404 }));
    await refuseRestartDuringChatTurns(5111, false);
  });
});
