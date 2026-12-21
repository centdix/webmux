import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcliJiraClient, spawnAcli } from "../adapters/acli";
import type { ProcessResult } from "../lib/process";
import { createFakeAcliRunner, FAKE_JIRA_SITE, installFakeAcli } from "./fake-acli";

function exited(result: Partial<Extract<ProcessResult, { timedOut: false }>>): ProcessResult {
  return { timedOut: false, exitCode: 0, stdout: "", stderr: "", ...result };
}

/** A client whose `acli` always answers `result`. */
function answering(result: ProcessResult | null): AcliJiraClient {
  return new AcliJiraClient(async () => result);
}

function workItem(key: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { key, fields: { summary: "Fix login", status: { name: "Open" }, ...fields } };
}

describe("AcliJiraClient", () => {
  it("reads the site and account it is signed in to", async () => {
    expect(await new AcliJiraClient(createFakeAcliRunner().run).readAccount()).toEqual({
      ok: true,
      data: { site: FAKE_JIRA_SITE, email: "dana@example.com" },
    });
    expect(await answering(exited({ stdout: "Site: https://example.atlassian.net/\n" })).readAccount()).toEqual({
      ok: true,
      data: { site: "example.atlassian.net", email: null },
    });
  });

  it("finds the open assignments of every project, a status without a category counting as new", async () => {
    const found = await new AcliJiraClient(createFakeAcliRunner().run).searchAssigned();
    expect(found).toMatchObject({
      ok: true,
      data: [
        {
          key: "ENG-123",
          title: "Fix login",
          status: { name: "In Progress", category: "indeterminate" },
          priority: "High",
          description: expect.stringContaining("- Clear the stale cookie"),
        },
        { key: "WEB2-45", status: { name: "To Do", category: "new" }, priority: null, description: null },
        { key: "WEB2-7", status: { name: "Triage", category: "new" } },
      ],
    });
  });

  it("adds quoted status names to the assignment search", async () => {
    const client = new AcliJiraClient(async (args) => {
      expect(args[args.indexOf("--jql") + 1]).toBe(
        'assignee = currentUser() AND statusCategory != Done AND status IN ("Backlog", "To Do", "In Progress", "Needs \\"QA\\"") ORDER BY updated DESC',
      );
      return exited({ stdout: "[]" });
    });
    expect(await client.searchAssigned(["Backlog", "To Do", "In Progress", 'Needs "QA"'])).toEqual({
      ok: true,
      data: [],
    });
  });

  it("takes every ticket of a result longer than a page", async () => {
    const keys = Array.from({ length: 75 }, (_, index) => `ENG-${index + 1}`);
    const found = await answering(
      exited({ stdout: JSON.stringify(keys.map((key) => workItem(key))) }),
    ).searchAssigned();
    expect(found.ok && found.data.map((item) => item.key)).toEqual(keys);
  });

  it("reads tickets with missing fields, plain text and text a terminal would act on", async () => {
    const items = [
      workItem("ENG-1"),
      workItem("ENG-2", { summary: "Tabs\tand\r\nlines", description: "if x:\r\n\treturn\u0003\u001b[31m" }),
    ];
    expect(await answering(exited({ stdout: JSON.stringify(items) })).searchAssigned()).toEqual({
      ok: true,
      data: [
        {
          key: "ENG-1",
          title: "Fix login",
          status: { name: "Open", category: "new" },
          priority: null,
          description: null,
        },
        {
          key: "ENG-2",
          title: "Tabs and lines",
          status: { name: "Open", category: "new" },
          priority: null,
          description: "if x\\:<br>\u00a0\u00a0\u00a0\u00a0return\\[31m",
        },
      ],
    });
    expect(await answering(exited({ stdout: JSON.stringify(items[1]) })).fetchWorkItem("ENG-2")).toMatchObject({
      ok: true,
      data: { title: "Tabs and lines", description: "if x:\n    return[31m" },
    });
  });

  it("escapes typed text in the list, which is rendered, and not in a ticket, which an agent reads", async () => {
    const client = new AcliJiraClient(createFakeAcliRunner().run);
    const listed = await client.searchAssigned();
    expect(listed.ok && listed.data.find((item) => item.key === "WEB2-7")?.description).toBe(
      [
        "GET \\/users\\/\\<id\\> returns Promise\\<User\\>\\, but the \\_\\_init\\_\\_ method needs a map\\.<br>Do not load \\<img src\\=https\\:\\/\\/example\\.com\\/map\\.png\\>",
        "Compare <strong>price</strong> \\& \\*terms\\*\\.",
      ].join("\n\n"),
    );
    expect(await client.fetchWorkItem("WEB2-7")).toMatchObject({
      ok: true,
      data: {
        description: [
          "GET /users/<id> returns Promise<User>, but the __init__ method needs a map.\nDo not load <img src=https://example.com/map.png>",
          "Compare **price** & *terms*.",
        ].join("\n\n"),
      },
    });
  });

  it("cleans control characters before it escapes", async () => {
    const description = {
      type: "doc",
      content: ["a", "\u0001 \u0001 \u0001\tx"].map((text) => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      })),
    };
    const found = await answering(
      exited({ stdout: JSON.stringify([workItem("ENG-1", { description })]) }),
    ).searchAssigned();
    expect(found.ok && found.data[0]?.description).toBe(`a\n\n${"\u00a0".repeat(6)}x`);
  });

  it("tells an empty search from output it cannot read", async () => {
    expect(await answering(exited({ stdout: "[]\n" })).searchAssigned()).toEqual({ ok: true, data: [] });
    for (const stdout of ["", "No work items found", "{}", '[{"key":"ENG-1"}]']) {
      expect(await answering(exited({ stdout })).searchAssigned()).toMatchObject({ ok: false, reason: "failed" });
    }
    expect(await answering(exited({ stdout: "✓ Authenticated\n" })).readAccount()).toMatchObject({
      ok: false,
      reason: "failed",
    });
  });

  it("opens a ticket of someone else", async () => {
    const client = new AcliJiraClient(createFakeAcliRunner().run);
    expect(await client.fetchWorkItem("ENG-1234")).toMatchObject({ ok: true, data: { title: "Fix logout" } });
  });

  it.each([
    "Issue does not exist or you do not have permission to see it.",
    "Le ticket n'existe pas ou vous n'êtes pas autorisé à la voir.",
  ])("does not infer a status from acli's human-readable error: %s", async (message) => {
    const client = answering(exited({ exitCode: 1, stderr: `✗ Error: ${message}\n` }));
    expect(await client.fetchWorkItem("ENG-999")).toMatchObject({ ok: false, reason: "failed" });
  });

  it("separates what needs setup from a Jira failure", async () => {
    const acli = createFakeAcliRunner();
    const client = new AcliJiraClient(acli.run);
    acli.state = "signed-out";
    expect(await client.readAccount()).toMatchObject({ ok: false, reason: "unauthenticated" });
    expect(await client.searchAssigned()).toMatchObject({ ok: false, reason: "unauthenticated" });
    acli.state = "failing";
    expect(await client.searchAssigned()).toEqual({
      ok: false,
      reason: "failed",
      error: "Jira search failed: failed to search work items",
    });
    expect(await answering(null).readAccount()).toMatchObject({ ok: false, reason: "missing_cli" });
    expect(await answering({ timedOut: true }).readAccount()).toMatchObject({ ok: false, reason: "failed" });
  });

  it("does not mistake every failed account check for a missing login", async () => {
    const stderr = "✗ Error: failed to read the credentials: keyring is locked\n";
    expect(await answering(exited({ exitCode: 1, stderr })).readAccount()).toEqual({
      ok: false,
      reason: "failed",
      error: "Jira account check failed: failed to read the credentials: keyring is locked",
    });
  });

  it("reports the error, not the notice printed next to it", async () => {
    const stderr = "Atlassian CLI will be deprecated\n✗ Error: rate limited\nTry again later\n";
    expect(await answering(exited({ exitCode: 1, stderr })).fetchWorkItem("ENG-1")).toMatchObject({
      reason: "failed",
      error: "Jira ticket lookup failed: rate limited",
    });
  });
});

describe("spawnAcli", () => {
  let root = "";
  const binDir = (name: string): string => join(root, name);
  const env = (name: string): Record<string, string | undefined> => ({
    ...Bun.env,
    PATH: `${binDir(name)}:/usr/bin:/bin`,
  });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "webmux-acli-"));
    await Promise.all(["fake", "hanging", "broken"].map((name) => mkdir(binDir(name))));
    await installFakeAcli(binDir("fake"), join(root, "data"));
    for (const [name, script] of [
      ["hanging", "#!/bin/sh\nexec sleep 30\n"],
      ["broken", "#!/no/such/interpreter\n"],
    ] as const) {
      await Bun.write(join(binDir(name), "acli"), script);
      await chmod(join(binDir(name), "acli"), 0o755);
    }
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("passes a ticket through a real process", async () => {
    const client = new AcliJiraClient((args) => spawnAcli(args, { env: env("fake") }));
    expect(await client.fetchWorkItem("ENG-123")).toMatchObject({ ok: true, data: { title: "Fix login" } });
  });

  it("returns null when acli is not on the PATH", async () => {
    expect(await spawnAcli(["jira"], { env: { PATH: binDir("empty") } })).toBeNull();
  });

  it("gives up on an acli that hangs", async () => {
    const startedAt = Date.now();
    expect(await spawnAcli(["jira"], { env: env("hanging"), timeoutMs: 100 })).toEqual({ timedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("reports an acli that cannot start as a failure", async () => {
    const client = new AcliJiraClient((args) => spawnAcli(args, { env: env("broken") }));
    expect(await client.readAccount()).toMatchObject({ ok: false, reason: "failed" });
  });
});
