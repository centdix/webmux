import { CommandUsageError } from "./commands";

/** Reads all of stdin; `option` names the option that asked for it. Injectable so tests need no real stdin. */
export type StdinReader = (option?: string) => Promise<string>;

/** Whether we can prompt the user. In a non-TTY (CI, a pipe, a service runner)
 *  stdin can't answer a confirm, so callers bail with a `--yes` hint instead of
 *  hanging on a prompt nobody can see. */
export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY);
}

/** The value of a free-text option that means "read stdin". */
export const STDIN_VALUE = "-";

export const readProcessStdin: StdinReader = async (option) => {
  if (process.stdin.isTTY) {
    throw new CommandUsageError(
      `${option ? `--${option} ` : ""}${STDIN_VALUE} reads stdin, but stdin is a terminal; pipe the text in`,
    );
  }
  return Bun.stdin.text();
};

/** Replaces `-` values with stdin (one trailing newline trimmed). Stdin can feed only one option per command, and must not be blank. */
export async function resolveStdinValues<K extends string>(
  values: Record<K, string | undefined>,
  readStdin: StdinReader = readProcessStdin,
): Promise<Record<K, string | undefined>> {
  const names = (Object.keys(values) as K[]).filter((name) => values[name] === STDIN_VALUE);
  if (names.length > 1) {
    throw new CommandUsageError(
      `Only one option can read stdin: ${names.map((name) => `--${name}`).join(" and ")} are both -`,
    );
  }
  if (names.length === 0) return values;
  const text = (await readStdin(names[0])).replace(/\r?\n$/, "");
  if (!text.trim()) throw new CommandUsageError(`--${names[0]} cannot be empty`);
  return { ...values, [names[0]]: text };
}
