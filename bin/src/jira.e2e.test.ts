import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { projectApiBasePath, type ProjectWorktreeSnapshot } from "@webmux/api-contract";
import { FAKE_JIRA_SITE, installFakeAcli, UNEXPECTED_CALL, type FakeAcli } from "../../backend/src/__tests__/fake-acli";
import { REAL_TMUX, startE2eServer, waitFor, writeExecutable, type E2eServer } from "./e2e-server.ts";

/** End to end: starting work from Jira tickets, through the API as the dashboard does and with the CLI. `acli` is the
 *  fake one, and a fake `claude` records the prompt it was launched with. */

let e2e: E2eServer;
let acli: FakeAcli;
let promptsDir = "";

async function startServer(name: string, extraConfig?: string): Promise<void> {
  const installTools = async ({ binDir, dataDir }: { binDir: string; dataDir: string }): Promise<void> => {
    promptsDir = join(dataDir, "prompts");
    acli = await installFakeAcli(binDir, join(dataDir, "acli"));
    // The prompt is the last argument. It is moved into place so a reader never sees half of it.
    await writeExecutable(
      join(binDir, "claude"),
      `#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo "2.1.346 (Claude Code)"; exit 0; }
mkdir -p "${promptsDir}"
printf '%s' "\${@: -1}" > "${promptsDir}/.$$"
mv "${promptsDir}/.$$" "${promptsDir}/$(git branch --show-current)"
exec sleep 600
`,
    );
  };
  e2e = await startE2eServer(name, installTools, extraConfig);
}

/** The prompt the agent of the worktree on `branch` was launched with. */
async function launchedPrompt(branch: string): Promise<string> {
  const file = Bun.file(join(promptsDir, branch));
  await waitFor(() => file.exists(), `the agent on ${branch} to start`);
  return await file.text();
}

/** `project` is a prefix: the name of the repository's directory. */
function projectFetch(path: string, init?: RequestInit, project = "repo"): Promise<Response> {
  return fetch(`http://localhost:${e2e.port}${projectApiBasePath(project)}${path}`, init);
}

async function createWorktree(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const response = await projectFetch("/worktrees", { method: "POST", body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function worktrees(project?: string): Promise<ProjectWorktreeSnapshot[]> {
  const response = await projectFetch("/worktrees", undefined, project);
  return ((await response.json()) as { worktrees: ProjectWorktreeSnapshot[] }).worktrees;
}

async function jiraIssueOf(branch: string): Promise<ProjectWorktreeSnapshot["jiraIssue"]> {
  return (await worktrees()).find((worktree) => worktree.branch === branch)?.jiraIssue;
}

function browseUrl(key: string): string {
  return `https://${FAKE_JIRA_SITE}/browse/${key}`;
}

describe.skipIf(!REAL_TMUX)("Jira tickets end to end (real server, isolated tmux, fake acli)", () => {
  beforeAll(() => startServer("jira", "integrations:\n  jira:\n    enabled: true\n"), 60_000);
  afterAll(() => e2e?.stop(), 30_000);

  it("starts a ticket of each Jira project on its own branch, with its text and the user's instructions", async () => {
    const instructions = "Start with a failing test.";
    expect(await createWorktree({ fromJira: { issueKey: "ENG-123" }, prompt: instructions })).toMatchObject({
      status: 201,
      body: { worktrees: [{ branch: "ENG-123-fix-login" }] },
    });
    const uploadBranch = "WEB2-45-resume-upload-500-on-files-10-mb";
    expect(await createWorktree({ fromJira: { issueKey: "WEB2-45" } })).toMatchObject({
      status: 201,
      body: { worktrees: [{ branch: uploadBranch }] },
    });

    expect(await launchedPrompt("ENG-123-fix-login")).toBe(
      [
        `This worktree is for Jira ticket **ENG-123** — ${browseUrl("ENG-123")}`,
        "",
        "## Ticket: Fix login",
        "",
        "Signing in with an expired session redirects forever. See the [incident report](https://example.com/incidents/42).",
        "",
        "- Clear the stale cookie",
        "- Redirect to `/login` once",
        "",
        "```ts",
        "if (session.expired) {",
        '  return redirect("/login");',
        "}",
        "```",
        "",
        "---",
        "",
        instructions,
      ].join("\n"),
    );
    expect(await launchedPrompt(uploadBranch)).toBe(
      `This worktree is for Jira ticket **WEB2-45** — ${browseUrl("WEB2-45")}\n\n## Ticket: Résumé upload: 500 on files > 10 MB?`,
    );

    await waitFor(async () => Boolean((await jiraIssueOf(uploadBranch))?.status), "the assigned tickets");
    expect(await jiraIssueOf(uploadBranch)).toEqual({
      key: "WEB2-45",
      url: browseUrl("WEB2-45"),
      status: { name: "To Do", category: "new" },
    });
    expect(await jiraIssueOf("ENG-123-fix-login")).toEqual({
      key: "ENG-123",
      url: browseUrl("ENG-123"),
      status: { name: "In Progress", category: "indeterminate" },
    });
  }, 60_000);

  it("leaves nothing behind when the lookup fails, and creates the worktree on a retry", async () => {
    const request = { fromJira: { issueKey: "ENG-1234" }, branch: "my-logout-work" };
    // Not the window names: tmux renames the windows webmux did not create after what runs in them.
    const panePids = (): number[] => e2e.tmuxPanes().map((pane) => pane.pid);
    const before = { branches: (await worktrees()).map((worktree) => worktree.branch), panes: panePids() };

    await acli.setState("failing");
    expect(await createWorktree(request)).toEqual({
      status: 502,
      body: { error: "Couldn't load this Jira ticket. Check the key and your access, then try again." },
    });
    await acli.setState("signed-out");
    expect(await createWorktree(request)).toMatchObject({ status: 503 });
    expect((await worktrees()).map((worktree) => worktree.branch)).toEqual(before.branches);
    expect(panePids()).toEqual(before.panes);
    expect(await Bun.file(join(promptsDir, request.branch)).exists()).toBe(false);

    await acli.setState("ready");
    expect(await createWorktree(request)).toMatchObject({
      status: 201,
      body: { worktrees: [{ branch: request.branch }] },
    });
    expect(await launchedPrompt(request.branch)).toContain("## Ticket: Fix logout");
    // Nobody is assigned to the ticket, so its status is not known.
    expect(await jiraIssueOf(request.branch)).toEqual({ key: "ENG-1234", url: browseUrl("ENG-1234"), status: null });
  }, 60_000);

  it("starts the same ticket from the CLI in the repository it runs in, on the branch given", async () => {
    const website = await e2e.addProject("website");
    const instructions = "Only touch the login page.";

    const { code, stdout, stderr } = await e2e.cli(
      ["add", "my-login-work", "--from-jira", "eng-123", "--prompt", instructions, "--json"],
      website,
    );

    expect({ code, progress: stderr.split("\n")[0] }).toEqual({
      code: 0,
      progress: "Resolving Jira ticket ENG-123...",
    });
    expect(JSON.parse(stdout)).toEqual({
      worktrees: [
        expect.objectContaining({
          branch: "my-login-work",
          jiraIssue: expect.objectContaining({ key: "ENG-123", url: browseUrl("ENG-123") }),
        }),
      ],
    });
    expect((await worktrees("website")).map((worktree) => worktree.branch)).toEqual(["my-login-work"]);
    expect((await worktrees()).map((worktree) => worktree.branch)).not.toContain("my-login-work");
    const prompt = await launchedPrompt("my-login-work");
    expect(prompt).toContain("## Ticket: Fix login");
    expect(prompt.split(instructions)).toHaveLength(2);
    expect(prompt).toEndWith(`\n\n---\n\n${instructions}`);
  }, 60_000);

  it("reports a failed lookup from the CLI, and creates the worktree on a retry", async () => {
    const before = (await worktrees()).map((worktree) => worktree.branch);
    const message = "Couldn't load this Jira ticket. Check the key and your access, then try again.";

    await acli.setState("failing");
    const failed = await e2e.cli(["add", "--from-jira", "WEB2-7"]);
    expect(failed).toEqual({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining(`error: ${message}`),
    });
    await acli.setState("ready");
    const unknown = await e2e.cli(["add", "--from-jira", "WEB2-999", "--json"]);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout)).toEqual({ error: { code: "failed", message } });
    expect((await worktrees()).map((worktree) => worktree.branch)).toEqual(before);

    const branch = "WEB2-7-pick-a-map-provider";
    expect(await e2e.cli(["add", "--from-jira", "web2-7"])).toMatchObject({
      code: 0,
      stdout: `Created worktree ${branch}\n`,
    });
    // The agent reads what was typed in Jira, without escapes.
    expect(await launchedPrompt(branch)).toEndWith(
      "## Ticket: Pick a map provider\n\nGET /users/<id> returns Promise<User>, but the __init__ method needs a map.\nDo not load <img src=https://example.com/map.png>\n\nCompare **price** & *terms*.",
    );
  }, 60_000);

  it("serves only the test repositories, not the project of the webmux pane the tests run in", async () => {
    const response = await fetch(`http://localhost:${e2e.port}/api/projects`);
    const { projects } = (await response.json()) as { projects: { prefix: string }[] };
    expect(projects.map((project) => project.prefix).sort()).toEqual(["repo", "website"]);
  });

  it("passes the complete Jira seed and long instructions to the terminal agent", async () => {
    const branch = "jira-long-seed";
    const instructions = "Details: café, 'quotes', and $(literal shell syntax)\n".repeat(400) + "End.";
    expect(Buffer.byteLength(instructions)).toBeGreaterThan(16_000);
    expect(
      await createWorktree({ branch, fromJira: { issueKey: "ENG-123" }, prompt: instructions, agentMode: "terminal" }),
    ).toMatchObject({ status: 201, body: { worktrees: [{ branch }] } });
    const prompt = await launchedPrompt(branch);
    expect((await worktrees()).find((tree) => tree.branch === branch)?.agentMode).toBe("terminal");
    expect(prompt).toStartWith(`This worktree is for Jira ticket **ENG-123** — ${browseUrl("ENG-123")}`);
    expect(prompt).toEndWith(`\n\n---\n\n${instructions}`);
  }, 60_000);

  it("only makes the calls the fake acli knows", async () => {
    const calls = await acli.calls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.exitCode === UNEXPECTED_CALL)).toEqual([]);
  });
});

describe.skipIf(!REAL_TMUX)("Jira disabled end to end (real server and CLI, isolated tmux, fake acli)", () => {
  beforeAll(() => startServer("jira-off"), 60_000);
  afterAll(() => e2e?.stop(), 30_000);

  it("creates an ordinary worktree with its prompt, refuses a ticket, and never calls acli", async () => {
    const prompt = 'Fix the login page.\n\n- keep `code`, "quotes" and it\'s $HOME as they are';
    const added = await e2e.cliJson(["add", "plain-work", "--prompt", prompt, "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch: "plain-work" }] });
    expect(await launchedPrompt("plain-work")).toBe(prompt);

    expect(await createWorktree({ fromJira: { issueKey: "ENG-123" } })).toEqual({
      status: 503,
      body: { error: expect.stringContaining("integrations.jira.enabled") },
    });
    expect(await e2e.cli(["add", "--from-jira", "ENG-123"])).toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining("integrations.jira.enabled"),
    });
    expect(await (await projectFetch("/jira/issues")).json()).toEqual({ availability: "disabled", issues: [] });
    expect((await worktrees()).map((worktree) => [worktree.branch, worktree.jiraIssue])).toEqual([
      ["plain-work", null],
    ]);
    expect(await acli.calls()).toEqual([]);
  }, 60_000);
});
