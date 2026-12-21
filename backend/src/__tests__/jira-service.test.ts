import { beforeEach, describe, expect, it } from "bun:test";
import type { JiraIssue } from "@webmux/api-contract";
import type { JiraAccount, JiraClient, JiraLookup, JiraLookupFailure, JiraWorkItem } from "../adapters/acli";
import { isValidBranchName } from "../domain/policies";
import {
  buildJiraBranchName,
  findLinkedJiraIssue,
  JiraService,
  readAssignedJiraIssues,
} from "../services/jira-service";

const SITE = "webmux-test.atlassian.net";
const FAILED: JiraLookupFailure = { ok: false, reason: "failed", error: "Jira is down" };
const SIGNED_OUT: JiraLookupFailure = { ok: false, reason: "unauthenticated", error: "sign in" };

function workItem(key: string, status = "To Do"): JiraWorkItem {
  return { key, title: "Fix login", status: { name: status, category: "new" }, priority: null, description: "Secret" };
}

describe("buildJiraBranchName", () => {
  it.each([
    ["ENG-123", "Fix login", "ENG-123-fix-login"],
    ["WEB2-45", "Résumé upload: 500 on files > 10 MB?", "WEB2-45-resume-upload-500-on-files-10-mb"],
    ["ENG-1", "[API] feature/x.lock ~^ @{now}..", "ENG-1-api-feature-x-lock-now"],
    ["ENG-2", "ログインを直す", "ENG-2"],
    ["ENG-3", "", "ENG-3"],
    [
      "ENG-4",
      "Stop the exporter from dropping rows when the connection closes early",
      "ENG-4-stop-the-exporter-from-dropping-rows-when-the",
    ],
    ["ENG-5", "x".repeat(80), "ENG-5"],
  ])("names %s %j %s", (key, title, expected) => {
    const branch = buildJiraBranchName(key, title);
    expect(branch).toBe(expected);
    expect(isValidBranchName(branch)).toBe(true);
  });
});

describe("findLinkedJiraIssue", () => {
  const issue = (key: string, site = SITE): JiraIssue => ({
    ...workItem(key),
    url: `https://${site}/browse/${key}`,
    projectKey: "",
    branchName: "",
  });
  const assigned = new Map(["ENG-123", "WEB2-45"].map((key) => [key, issue(key)]));
  const link = (key: string): { key: string; url: string } => ({ key, url: `https://${SITE}/browse/${key}` });
  const status = { name: "To Do", category: "new" as const };

  it.each([
    ["ENG-123-fix-login", "ENG-123"],
    ["feature/eng-123-fix", "ENG-123"],
    ["eng-123", "ENG-123"],
    ["codex-ENG-123_retry", "ENG-123"],
    ["release-2-web2-45", "WEB2-45"],
    ["web2-45-after-eng-123", "WEB2-45"],
    ["eng-1234-logout", null],
    ["eng-12", null],
    ["xeng-123", null],
    ["eng-123b", null],
    ["fix-login", null],
  ])("links the branch %s to %p", (branch, key) => {
    expect(findLinkedJiraIssue(branch, null, assigned)).toEqual(key ? { ...link(key), status } : null);
  });

  it("keeps the ticket a worktree was created from, whatever its branch says", () => {
    expect(findLinkedJiraIssue("eng-123-fix", link("WEB2-45"), assigned)).toEqual({ ...link("WEB2-45"), status });
    expect(findLinkedJiraIssue("eng-123-fix", link("ENG-9"), assigned)).toEqual({ ...link("ENG-9"), status: null });
  });

  it("takes no status from the same key on another site", () => {
    const elsewhere = new Map([["ENG-123", issue("ENG-123", "other.atlassian.net")]]);
    expect(findLinkedJiraIssue("x", link("ENG-123"), elsewhere)).toEqual({ ...link("ENG-123"), status: null });
  });
});

describe("JiraService", () => {
  let now = 0;
  let calls: string[] = [];
  let account: JiraLookup<JiraAccount>;
  let assigned: JiraLookup<JiraWorkItem[]>;
  let service: JiraService;
  const keys = (): string[] => [...service.peekAssignedIssues().keys()];

  beforeEach(() => {
    now = 1_000_000;
    calls = [];
    account = { ok: true, data: { site: SITE, email: "dana@example.com" } };
    assigned = { ok: true, data: [workItem("ENG-123")] };
    const client: JiraClient = {
      readAccount: async () => {
        calls.push("account");
        return account;
      },
      searchAssigned: async (statuses) => {
        calls.push(statuses?.length ? `search ${statuses.join(", ")}` : "search");
        return assigned;
      },
      fetchWorkItem: async (key) => {
        calls.push(`view ${key}`);
        return key === "ENG-123" ? { ok: true, data: workItem(key) } : FAILED;
      },
    };
    service = new JiraService(client, () => now);
  });

  it("adds the site's link, the project and a branch to a ticket", async () => {
    expect(await service.fetchIssue("ENG-123")).toEqual({
      ok: true,
      data: {
        ...workItem("ENG-123"),
        url: `https://${SITE}/browse/ENG-123`,
        projectKey: "ENG",
        branchName: "ENG-123-fix-login",
      },
    });
    expect(await service.fetchIssue("ENG-9")).toEqual(FAILED);
    account = SIGNED_OUT;
    expect(await service.fetchIssue("ENG-123")).toEqual(SIGNED_OUT);
    expect(calls).toEqual(["account", "view ENG-123", "account", "view ENG-9", "account"]);
  });

  it("shares one search between concurrent callers and reuses it for a minute", async () => {
    const [first, second] = await Promise.all([service.fetchAssignedIssues(), service.fetchAssignedIssues()]);
    expect(first).toBe(second);
    expect(calls).toEqual(["account", "search"]);

    now += 59_000;
    expect(await service.fetchAssignedIssues()).toEqual(first);
    expect(calls).toEqual(["account", "search", "account"]);

    now += 1_000;
    await service.fetchAssignedIssues();
    expect(calls).toEqual(["account", "search", "account", "account", "search"]);
  });

  it("shares identical filters without reusing results across different filters or in snapshots", async () => {
    await service.fetchAssignedIssues();
    assigned = { ok: true, data: [workItem("WEB2-45")] };
    const [first, second] = await Promise.all([
      readAssignedJiraIssues(true, service, ["To Do", "Backlog"]),
      readAssignedJiraIssues(true, service, ["Backlog", "To Do"]),
    ]);
    expect(first).toMatchObject({ data: { issues: [{ key: "WEB2-45" }] } });
    expect(second).toEqual(first);
    expect(keys()).toEqual(["ENG-123"]);
    expect(calls).toEqual(["account", "search", "account", "search Backlog, To Do"]);
  });

  it.each([
    ["account", { site: SITE, email: "sam@example.com" }],
    ["site", { site: "other.atlassian.net", email: "dana@example.com" }],
  ])("searches again when the %s changes", async (_what, data) => {
    await service.fetchAssignedIssues();
    account = { ok: true, data };
    assigned = { ok: true, data: [workItem("OPS-1")] };
    expect(await service.fetchAssignedIssues()).toMatchObject({
      data: [{ key: "OPS-1", url: `https://${data.site}/browse/OPS-1` }],
    });
    expect(keys()).toEqual(["OPS-1"]);
  });

  it("gives snapshots the cached tickets at once, refreshing them in the background", async () => {
    expect(keys()).toEqual([]);
    expect(keys()).toEqual([]);
    await service.fetchAssignedIssues();
    expect(calls).toEqual(["account", "search"]);
    expect(keys()).toEqual(["ENG-123"]);
    expect(calls).toHaveLength(2);

    assigned = { ok: true, data: [workItem("WEB2-45")] };
    now += 60_000;
    expect(keys()).toEqual(["ENG-123"]);
    await service.fetchAssignedIssues();
    expect(keys()).toEqual(["WEB2-45"]);
  });

  it("hides tickets from a snapshot that comes long after the last refresh", async () => {
    await service.fetchAssignedIssues();
    now += 120_000;
    expect(keys()).toEqual([]);
  });

  it.each([
    ["the login expires", SIGNED_OUT],
    ["acli is removed", { ...SIGNED_OUT, reason: "missing_cli" as const }],
  ])("forgets the tickets when %s", async (_when, failure) => {
    await service.fetchAssignedIssues();
    now += 60_000;
    account = failure;
    expect(await service.fetchAssignedIssues()).toEqual(failure);
    expect(keys()).toEqual([]);
  });

  it.each([
    ["search", (): void => void (assigned = FAILED)],
    ["account check", (): void => void (account = FAILED)],
  ])("keeps the tickets for snapshots through one failed %s, without calling it a success", async (_what, fail) => {
    await service.fetchAssignedIssues();
    now += 60_000;
    fail();
    expect(await service.fetchAssignedIssues()).toEqual(FAILED);
    expect(keys()).toEqual(["ENG-123"]);
    // The list does not pass the old tickets off as current ones.
    expect(await service.fetchAssignedIssues()).toEqual(FAILED);

    // The retry comes while the tickets can still be shown, so that their links never disappear.
    account = { ok: true, data: { site: SITE, email: "dana@example.com" } };
    assigned = { ok: true, data: [workItem("ENG-123", "In Review")] };
    const callsBefore = calls.length;
    now += 29_000;
    expect(keys()).toEqual(["ENG-123"]);
    expect(calls).toHaveLength(callsBefore);
    now += 1_000;
    expect(keys()).toEqual(["ENG-123"]);
    await service.fetchAssignedIssues();
    expect(service.peekAssignedIssues().get("ENG-123")?.status.name).toBe("In Review");
  });

  it("shows no ticket older than the grace period, however often the refresh fails", async () => {
    await service.fetchAssignedIssues();
    assigned = FAILED;
    for (const [elapsed, expected] of [
      [60_000, ["ENG-123"]],
      [59_000, ["ENG-123"]],
      [1_000, []],
      [30_000, []],
    ] as const) {
      now += elapsed;
      expect(await service.fetchAssignedIssues()).toEqual(FAILED);
      expect(keys()).toEqual([...expected]);
    }
  });

  it("does not check the account on every snapshot after a check that failed between two refreshes", async () => {
    await service.fetchAssignedIssues();
    const signedIn = account;
    now += 10_000;
    account = FAILED;
    expect(await service.fetchAssignedIssues()).toEqual(FAILED);
    account = signedIn;
    const callsBefore = calls.length;
    now += 49_000;
    expect(keys()).toEqual(["ENG-123"]);
    expect(calls).toHaveLength(callsBefore);
  });

  it("drops the tickets of the account it left, even when the new one cannot be searched", async () => {
    await service.fetchAssignedIssues();
    account = { ok: true, data: { site: SITE, email: "sam@example.com" } };
    assigned = FAILED;
    expect(await service.fetchAssignedIssues()).toEqual(FAILED);
    expect(keys()).toEqual([]);
  });

  it("reports an empty search as ready, and each failure for what it is", async () => {
    assigned = { ok: true, data: [] };
    expect(await readAssignedJiraIssues(true, service)).toEqual({
      ok: true,
      data: { availability: "ready", issues: [] },
    });
    account = SIGNED_OUT;
    expect(await readAssignedJiraIssues(true, service)).toMatchObject({ data: { availability: "unauthenticated" } });
    account = { ...SIGNED_OUT, reason: "missing_cli" };
    expect(await readAssignedJiraIssues(true, service)).toMatchObject({ data: { availability: "missing_cli" } });
    account = FAILED;
    expect(await readAssignedJiraIssues(true, service)).toEqual(FAILED);
  });
});
