import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { installFakeAcli, type FakeAcli } from "../../backend/src/__tests__/fake-acli";
import { REAL_TMUX, startE2eServer, waitFor, writeExecutable, type E2eServer } from "./e2e-server.ts";

/** End to end: starting work from Jira tickets. `acli` is the fake one, and a fake `claude` records the prompt it was
 *  launched with. */

let e2e: E2eServer;
let acli: FakeAcli;
let promptsDir = "";

/** The prompt the agent of the worktree on `branch` was launched with. */
async function launchedPrompt(branch: string): Promise<string> {
  const file = Bun.file(join(promptsDir, branch));
  await waitFor(() => file.exists(), `the agent on ${branch} to start`);
  return await file.text();
}

describe.skipIf(!REAL_TMUX)("Jira tickets end to end (real server and CLI, isolated tmux, fake acli)", () => {
  beforeAll(async () => {
    e2e = await startE2eServer("jira", async ({ binDir, dataDir }) => {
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
    });
  }, 60_000);

  afterAll(() => e2e?.stop(), 30_000);

  it("creates an ordinary worktree with its prompt and without asking Jira", async () => {
    const prompt = 'Fix the login page.\n\n- keep `code`, "quotes" and it\'s $HOME as they are';
    const added = await e2e.cliJson(["add", "plain-work", "--prompt", prompt, "--no-focus"]);
    expect(added).toMatchObject({ worktrees: [{ branch: "plain-work" }] });

    expect(await launchedPrompt("plain-work")).toBe(prompt);
    expect(await acli.calls()).toEqual([]);
  }, 60_000);
});
