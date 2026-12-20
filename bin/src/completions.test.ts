import { describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRANCH_COMMANDS, COMMANDS, CommandUsageError } from "./commands";
import {
  extractBranches,
  generateCompletionScript,
  handleCompletions,
  listWorktreeBranches,
  runCompletionCommand,
} from "./completions";

describe("extractBranches", () => {
  const porcelain = [
    "worktree /repo",
    "HEAD abc123",
    "branch refs/heads/main",
    "",
    "worktree /repo/.worktrees/fix-bug",
    "HEAD def456",
    "branch refs/heads/fix-bug",
    "",
    "worktree /repo/.worktrees/feature-auth",
    "HEAD 789abc",
    "branch refs/heads/feature-auth",
    "",
  ].join("\n");

  it("returns non-main, non-bare branches", () => {
    expect(extractBranches(porcelain, "/repo")).toEqual(["fix-bug", "feature-auth"]);
  });

  it("returns all branches when mainWorktreePath is null", () => {
    expect(extractBranches(porcelain, null)).toEqual(["main", "fix-bug", "feature-auth"]);
  });

  it("falls back to basename when branch is missing", () => {
    const detached = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.worktrees/orphan-wt",
      "HEAD def456",
      "detached",
      "",
    ].join("\n");

    expect(extractBranches(detached, "/repo")).toEqual(["orphan-wt"]);
  });
});

describe("listWorktreeBranches", () => {
  it("returns branches using injected git", () => {
    const porcelain = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.worktrees/fix-bug",
      "HEAD def456",
      "branch refs/heads/fix-bug",
      "",
    ].join("\n");

    const branches = listWorktreeBranches({
      runGit: (args: string[]) => {
        if (args[0] === "worktree") {
          return { exitCode: 0, stdout: porcelain };
        }
        if (args[0] === "rev-parse") {
          return { exitCode: 0, stdout: "/repo/.git" };
        }
        return { exitCode: 1, stdout: "" };
      },
    });

    expect(branches).toEqual(["fix-bug"]);
  });

  it("returns empty array when git fails", () => {
    const branches = listWorktreeBranches({
      runGit: () => ({ exitCode: 1, stdout: "" }),
    });

    expect(branches).toEqual([]);
  });
});

describe("generateCompletionScript", () => {
  const zsh = generateCompletionScript("zsh");
  const bash = generateCompletionScript("bash");

  it("lists every command of the table in both scripts", () => {
    const bashCommands = bash
      .match(/COMP_CWORD} -eq 1 ]]; then\n\s+COMPREPLY=\(\$\(compgen -W "([^"]+)"/)?.[1]
      ?.split(" ");
    expect(bashCommands).toEqual(COMMANDS.map((command) => command.name));
    for (const command of COMMANDS) {
      expect(zsh).toContain(`    '${command.name}:${command.summary}'`);
    }
  });

  it("completes branches for every branch command in both scripts", () => {
    const arm = `    ${BRANCH_COMMANDS.join("|")})`;
    expect(BRANCH_COMMANDS).toContain("label");
    expect(BRANCH_COMMANDS).not.toContain("merge");
    expect(BRANCH_COMMANDS).not.toContain("tab");
    expect(zsh).toContain(arm);
    expect(bash).toContain(arm);
  });

  it("offers port and artifact subcommands as separate words in bash, and files only after the artifact subcommand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-completion-"));
    try {
      await Bun.write(join(dir, "plan.md"), "# plan");
      const complete = (words: string, cword: number): string =>
        Bun.spawnSync(
          [
            "bash",
            "-c",
            `${bash}\nCOMP_WORDS=(${words}); COMP_CWORD=${cword}; _webmux; printf '%s|' "\${COMPREPLY[@]}"`,
          ],
          {
            cwd: dir,
            stdout: "pipe",
            stderr: "pipe",
          },
        ).stdout.toString();
      expect(complete('webmux artifact ""', 2)).toBe("add|ls|rm|");
      expect(complete('webmux port ""', 2)).toBe("get|ls|rm|");
      expect(complete('webmux pane ""', 2)).toBe("add|ls|read|rm|");
      expect(complete('webmux artifact add ""', 3)).toBe("plan.md|");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("completes every choice of the table, including service restart", () => {
    expect(zsh).toContain("'restart:Restart the service (e.g. to reload config env)'");
    expect(bash).toContain('compgen -W "install uninstall restart status logs"');
  });

  it("completes command names after help", () => {
    const names = COMMANDS.map((command) => command.name).join(" ");
    expect(zsh).toContain("    help)\n      if (( CURRENT == 3 )); then\n        _describe 'command' commands");
    expect(bash).toContain(
      `    help)\n      if [[ \${COMP_CWORD} -eq 2 ]]; then\n        COMPREPLY=($(compgen -W "${names}" -- "\${cur}"))`,
    );
  });
});

describe("handleCompletions", () => {
  it("outputs nothing for unknown subcommands", () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    handleCompletions(["add"]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("runCompletionCommand", () => {
  it("prints usage for --help", () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    const code = runCompletionCommand(["--help"]);
    expect(code).toBe(0);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('eval "$(webmux completion zsh)"'));
    spy.mockRestore();
  });

  it("rejects a missing or unknown shell as a usage error", () => {
    expect(() => runCompletionCommand([])).toThrow(new CommandUsageError("Missing required argument: <bash|zsh>"));
    expect(() => runCompletionCommand(["fish"])).toThrow(
      new CommandUsageError("Unknown shell: fish. Supported: bash, zsh"),
    );
  });

  it("outputs zsh completion script", () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    const code = runCompletionCommand(["zsh"]);
    expect(code).toBe(0);
    const output = spy.mock.calls[0]?.[0];
    expect(output).toContain("#compdef webmux");
    expect(output).toContain("compdef _webmux webmux");
    expect(output).toContain("label:Set or clear a workspace label");
    expect(output).toContain("prune:Remove all closed (not open) worktrees in the current project");
    expect(output).toContain("artifact:Register, list, or unregister a file shown in the dashboard");
    expect(output).toContain("'rm:Unregister an artifact (never deletes the file)'");
    expect(output).not.toContain('_webmux "$@"');
    expect(output).toContain(
      "'--all-projects:List worktrees of every project the server serves, grouped by project (missing or broken registry entries are skipped by the server)'",
    );
    spy.mockRestore();
  });

  it("outputs bash completion script", () => {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    const code = runCompletionCommand(["bash"]);
    expect(code).toBe(0);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("complete -F _webmux webmux"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("prune"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("send mode port artifact pane prune"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('compgen -W "get ls rm"'));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("compopt -o filenames"));
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('compgen -W "--search --all-projects --json"'));
    spy.mockRestore();
  });
});
