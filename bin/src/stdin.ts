import { CommandUsageError } from "./commands";

/** Reads all of stdin. Injectable so tests need no real stdin. */
export type StdinReader = () => Promise<string>;

/** The value of a free-text option that means "read stdin". */
export const STDIN_VALUE = "-";

export const readProcessStdin: StdinReader = () => Bun.stdin.text();

/** Replaces `-` values with stdin (one trailing newline trimmed). Stdin can feed only one option per command. */
export async function resolveStdinValues<K extends string>(
  values: Record<K, string | undefined>,
  readStdin: StdinReader = readProcessStdin,
): Promise<Record<K, string | undefined>> {
  const names = (Object.keys(values) as K[]).filter((name) => values[name] === STDIN_VALUE);
  if (names.length > 1) {
    throw new CommandUsageError(`Only one option can read stdin: ${names.map((name) => `--${name}`).join(" and ")} are both -`);
  }
  if (names.length === 0) return values;
  return { ...values, [names[0]]: (await readStdin()).replace(/\r?\n$/, "") };
}
