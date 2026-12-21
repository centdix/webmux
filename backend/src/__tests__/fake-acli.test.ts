import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerAcli,
  ASSIGNED_JQL,
  FAKE_JIRA_SITE,
  installFakeAcli,
  UNEXPECTED_CALL,
  type FakeAcli,
  type FakeAcliResult,
} from "./fake-acli";

const FIELDS = "key,summary,status,priority,description";

function searchArgs(overrides: { jql?: string; fields?: string } = {}): string[] {
  const { jql = ASSIGNED_JQL, fields = FIELDS } = overrides;
  return ["jira", "workitem", "search", "--jql", jql, "--fields", fields, "--paginate", "--json"];
}

function viewArgs(key: string, fields = `${FIELDS},project`): string[] {
  return ["jira", "workitem", "view", key, "--fields", fields, "--json"];
}

describe("fake acli requests", () => {
  it("lists the open assignments of every project, most recently updated first", () => {
    const result = answerAcli(searchArgs(), "ready");
    expect(result.exitCode).toBe(0);
    const issues = JSON.parse(result.stdout) as { key: string; fields: Record<string, unknown> }[];
    expect(issues.map((issue) => issue.key)).toEqual(["ENG-123", "WEB2-45", "WEB2-7"]);
    expect(Object.keys(issues[0]?.fields ?? {}).sort()).toEqual(["description", "priority", "status", "summary"]);
    expect(issues[1]?.fields).toMatchObject({ description: null, priority: null });
  });

  it("refuses the fields the real search refuses, before looking at the login", () => {
    expect(answerAcli(searchArgs({ fields: `${FIELDS},project` }), "signed-out")).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "✗ Error: field 'project' is not allowed\n",
    });
    expect(answerAcli(searchArgs({ fields: "key,project,updated" }), "ready").stderr).toBe(
      "✗ Error: fields 'project, updated' are not allowed\n",
    );
  });

  it.each([
    ["another query", searchArgs({ jql: "project = ENG" })],
    ["a search without pagination", searchArgs().filter((arg) => arg !== "--paginate")],
    ["a search without JSON", searchArgs().filter((arg) => arg !== "--json")],
    ["an unknown flag", [...searchArgs(), "--verbose"]],
    ["a misspelled field", viewArgs("ENG-123", "sumary")],
    ["a command that writes", ["jira", "workitem", "transition", "--key", "ENG-123", "--status", "Done"]],
  ])("refuses %s", (_name, args) => {
    const result = answerAcli(args, "ready");
    expect(result.exitCode).toBe(UNEXPECTED_CALL);
    expect(result.stderr).toStartWith("fake acli: ");
  });
});

describe("fake acli on PATH", () => {
  let root = "";
  let acli: FakeAcli;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "webmux-fake-acli-"));
    acli = await installFakeAcli(join(root, "bin"), join(root, "it's data"));
  });
  beforeEach(() => acli.setState("ready"));
  afterAll(() => rm(root, { recursive: true, force: true }));

  async function run(args: string[]): Promise<FakeAcliResult> {
    const proc = Bun.spawn(["/usr/bin/env", "acli", ...args], {
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  }

  it("names the signed-in site and opens a ticket from any project", async () => {
    expect((await run(["jira", "auth", "status"])).stdout).toContain(`Site: ${FAKE_JIRA_SITE}\n`);

    const viewed = await run(viewArgs("ENG-123"));
    expect(viewed.exitCode).toBe(0);
    expect(JSON.parse(viewed.stdout)).toMatchObject({
      key: "ENG-123",
      fields: { summary: "Fix login", project: { key: "ENG" }, description: { type: "doc" } },
    });
  });

  it("fails every call while signed out, and recovers", async () => {
    await acli.setState("signed-out");
    const [status, search, view] = await Promise.all([
      run(["jira", "auth", "status"]),
      run(searchArgs()),
      run(viewArgs("ENG-123")),
    ]);
    expect([status, search, view].map((result) => [result.exitCode, result.stdout])).toEqual([
      [1, ""],
      [1, ""],
      [1, ""],
    ]);
    expect(status.stderr).toContain("unauthorized");
    expect(search.stderr).toContain("unauthorized");
    expect(view.stderr).toBe("✗ Error: failed to fetch work item details\n");

    await acli.setState("ready");
    expect((await run(searchArgs())).exitCode).toBe(0);
  });

  it("fails lookups while Jira is failing, though the login is fine", async () => {
    await acli.setState("failing");
    expect((await run(["jira", "auth", "status"])).exitCode).toBe(0);
    expect(await run(searchArgs())).toMatchObject({ exitCode: 1, stdout: "" });
    expect(await run(viewArgs("ENG-123"))).toMatchObject({ exitCode: 1, stdout: "" });
  });

  it("reports a missing ticket and records each call", async () => {
    const before = (await acli.calls()).length;
    const missing = await run(viewArgs("ENG-999"));
    expect(missing).toMatchObject({ exitCode: 1, stdout: "" });
    expect(missing.stderr).toContain("does not exist or you do not have permission");
    expect((await acli.calls()).slice(before)).toEqual([{ args: viewArgs("ENG-999"), exitCode: 1 }]);
  });
});
