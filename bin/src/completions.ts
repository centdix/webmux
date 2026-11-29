import { basename, dirname, resolve } from "node:path";
import { parseGitWorktreePorcelain } from "../../backend/src/adapters/git";
import { BRANCH_COMMANDS, COMMANDS, type CommandCompletion, type CommandSpec, type FlagSpec } from "./commands";

// ── Types ──────────────────────────────────────────────────────────────────

type CompletionShell = "bash" | "zsh";

interface ListBranchesDeps {
  runGit: (args: string[]) => { exitCode: number; stdout: string };
}

// ── Pure logic ─────────────────────────────────────────────────────────────

export function extractBranches(
  porcelainOutput: string,
  mainWorktreePath: string | null,
): string[] {
  const entries = parseGitWorktreePorcelain(porcelainOutput);
  const resolvedMain = mainWorktreePath ? resolve(mainWorktreePath) : null;

  return entries
    .filter((e) => !e.bare && (!resolvedMain || resolve(e.path) !== resolvedMain))
    .map((e) => e.branch ?? basename(e.path));
}

// ── I/O boundary ───────────────────────────────────────────────────────────

function defaultRunGit(args: string[]): { exitCode: number; stdout: string } {
  const result = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout).trim(),
  };
}

export function listWorktreeBranches(
  deps: ListBranchesDeps = { runGit: defaultRunGit },
): string[] {
  const worktreeResult = deps.runGit(["worktree", "list", "--porcelain"]);
  if (worktreeResult.exitCode !== 0) return [];

  const commonDirResult = deps.runGit(["rev-parse", "--git-common-dir"]);
  const mainPath = commonDirResult.exitCode === 0 ? dirname(resolve(commonDirResult.stdout)) : null;

  return extractBranches(worktreeResult.stdout, mainPath);
}

// ── Completion handler (called via --completions) ──────────────────────────

export function handleCompletions(args: string[]): void {
  const subcommand = args[0];

  if (!subcommand || !BRANCH_COMMANDS.includes(subcommand)) {
    return;
  }

  const branches = listWorktreeBranches();
  for (const branch of branches) {
    console.log(branch);
  }
}

// ── Shell script generation ────────────────────────────────────────────────

function isCompletionShell(value: string): value is CompletionShell {
  return value === "bash" || value === "zsh";
}

export function runCompletionCommand(args: string[]): number {
  const shell = args[0];

  if (!shell || shell === "--help" || shell === "-h") {
    console.log([
      "Usage:",
      "  webmux completion <bash|zsh>",
      "",
      "Add this to your shell config to enable autocompletion:",
      "",
      "  # ~/.zshrc",
      '  eval "$(webmux completion zsh)"',
      "",
      "  # ~/.bashrc",
      '  eval "$(webmux completion bash)"',
    ].join("\n"));
    return 0;
  }

  if (!isCompletionShell(shell)) {
    console.error(`Unknown shell: ${shell}. Supported: bash, zsh`);
    return 1;
  }

  console.log(generateCompletionScript(shell));
  return 0;
}

export function generateCompletionScript(shell: CompletionShell): string {
  switch (shell) {
    case "zsh":
      return zshScript();
    case "bash":
      return bashScript();
  }
}

// ── Shell scripts (generated from the command table) ───────────────────────

type ChoicesCompletion = Extract<CommandCompletion, { kind: "choices" }>;

/** Commands by completion kind, in table order; branch commands share one case arm. */
function completionCases(): { branch: string[]; flags: CommandSpec[]; choices: { name: string; completion: ChoicesCompletion }[] } {
  const specs: readonly CommandSpec[] = COMMANDS;
  return {
    branch: [...BRANCH_COMMANDS],
    flags: specs.filter((spec) => spec.completion?.kind === "flags"),
    choices: specs.flatMap((spec) => spec.completion?.kind === "choices" ? [{ name: spec.name, completion: spec.completion }] : []),
  };
}

function visibleFlags(spec: CommandSpec): FlagSpec[] {
  return (spec.flags ?? []).filter((flag) => !flag.hidden);
}

function zshQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function zshDescribe(name: string, help: string | readonly string[]): string {
  const text = typeof help === "string" ? help : help.join(" ");
  return zshQuote(`${name}:${text}`);
}

/** A test that the previous word is not a flag expecting a value. */
function notAfterValueFlag(spec: CommandSpec, previousWord: string): string | null {
  const valueFlags = visibleFlags(spec).filter((flag) => flag.value);
  return valueFlags.length > 0 ? valueFlags.map((flag) => `[[ "${previousWord}" != "--${flag.name}" ]]`).join(" && ") : null;
}

function zshScript(): string {
  const { branch, flags, choices } = completionCases();
  const lines = [
    "#compdef webmux",
    "",
    "_webmux() {",
    "  local -a commands",
    "  commands=(",
    ...COMMANDS.map((command) => `    ${zshDescribe(command.name, command.summary)}`),
    "  )",
    "",
    "  if (( CURRENT == 2 )); then",
    "    _describe 'command' commands",
    "    return",
    "  fi",
    "",
    '  case "${words[2]}" in',
    `    ${branch.join("|")})`,
    "      if (( CURRENT == 3 )); then",
    "        local -a branches",
    '        branches=(${(f)"$(webmux --completions "${words[2]}" 2>/dev/null)"})',
    "        if (( ${#branches} )); then",
    "          _describe 'worktree' branches",
    "        fi",
    "      fi",
    "      ;;",
  ];
  for (const spec of flags) {
    const guard = notAfterValueFlag(spec, "${words[CURRENT-1]}");
    const indent = guard ? "        " : "      ";
    lines.push(
      `    ${spec.name})`,
      ...(guard ? [`      if ${guard}; then`] : []),
      `${indent}local -a opts`,
      `${indent}opts=(`,
      ...visibleFlags(spec).map((flag) => `${indent}  ${zshDescribe(`--${flag.name}`, flag.help)}`),
      `${indent})`,
      `${indent}_describe 'option' opts`,
      ...(guard ? ["      fi"] : []),
      "      ;;",
    );
  }
  for (const { name, completion } of choices) {
    lines.push(
      `    ${name})`,
      "      if (( CURRENT == 3 )); then",
      "        local -a choices",
      `        choices=(${completion.choices.map((choice) => zshDescribe(choice.name, choice.help)).join(" ")})`,
      `        _describe ${zshQuote(completion.label)} choices`,
      ...(completion.files ? ["        _files", "      else", "        _files"] : []),
      "      fi",
      "      ;;",
    );
  }
  lines.push("  esac", "}", "", "compdef _webmux webmux");
  return lines.join("\n");
}

function bashScript(): string {
  const { branch, flags, choices } = completionCases();
  const lines = [
    "_webmux() {",
    "  local cur prev",
    "  COMPREPLY=()",
    '  cur="${COMP_WORDS[COMP_CWORD]}"',
    '  prev="${COMP_WORDS[COMP_CWORD-1]}"',
    "",
    "  if [[ ${COMP_CWORD} -eq 1 ]]; then",
    `    COMPREPLY=($(compgen -W "${COMMANDS.map((command) => command.name).join(" ")}" -- "\${cur}"))`,
    "    return",
    "  fi",
    "",
    '  case "${COMP_WORDS[1]}" in',
    `    ${branch.join("|")})`,
    "      if [[ ${COMP_CWORD} -eq 2 ]]; then",
    "        local branches",
    '        branches=$(webmux --completions "${COMP_WORDS[1]}" 2>/dev/null)',
    '        COMPREPLY=($(compgen -W "${branches}" -- "${cur}"))',
    "      fi",
    "      ;;",
  ];
  for (const spec of flags) {
    const guard = notAfterValueFlag(spec, "${prev}");
    const indent = guard ? "        " : "      ";
    lines.push(
      `    ${spec.name})`,
      ...(guard ? [`      if ${guard}; then`] : []),
      `${indent}COMPREPLY=($(compgen -W "${visibleFlags(spec).map((flag) => `--${flag.name}`).join(" ")}" -- "\${cur}"))`,
      ...(guard ? ["      fi"] : []),
      "      ;;",
    );
  }
  for (const { name, completion } of choices) {
    const words = completion.choices.map((choice) => choice.name).join(" ");
    lines.push(`    ${name})`);
    if (completion.files) {
      // IFS is a newline so file names with spaces stay whole; compgen -W splits its word list on IFS too,
      // so the choices are newline-separated as well.
      const lineWords = completion.choices.map((choice) => choice.name).join("\\n");
      lines.push(
        "      compopt -o filenames 2>/dev/null",
        "      local IFS=$'\\n'",
        "      if [[ ${COMP_CWORD} -eq 2 ]]; then",
        `        COMPREPLY=($(compgen -W $'${lineWords}' -- "\${cur}") $(compgen -f -- "\${cur}"))`,
        "      else",
        '        COMPREPLY=($(compgen -f -- "${cur}"))',
        "      fi",
      );
    } else {
      lines.push(
        "      if [[ ${COMP_CWORD} -eq 2 ]]; then",
        `        COMPREPLY=($(compgen -W "${words}" -- "\${cur}"))`,
        "      fi",
      );
    }
    lines.push("      ;;");
  }
  lines.push("  esac", "}", "", "complete -F _webmux webmux");
  return lines.join("\n");
}
