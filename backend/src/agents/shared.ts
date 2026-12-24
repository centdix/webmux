export interface CommandHookConfig {
  type: "command";
  command: string;
  async?: boolean;
  timeout?: number;
}

export interface HookMatcherConfig {
  matcher?: string;
  hooks: CommandHookConfig[];
}

export interface HookConfigFile {
  hooks: Record<string, HookMatcherConfig[]>;
}

export interface StampedSession {
  sessionId: string;
  mtimeMs: number;
}

export function home(): string {
  const value = Bun.env.HOME;
  if (!value) throw new Error("HOME is required to resolve agent sessions");
  return value;
}

export function newestFirst(sessions: StampedSession[]): string[] {
  return sessions.sort((left, right) => right.mtimeMs - left.mtimeMs).map((entry) => entry.sessionId);
}

export function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The `--model` flag every built-in agent's CLI takes, or nothing to leave the CLI on its default. */
export function modelFlag(model: string | undefined): string {
  return model ? ` --model ${quoteShell(model)}` : "";
}

/** A shell word that expands to a file's contents when the command runs, so the text itself
 *  is never typed into the pane and never lands in the shell history. */
export function shellFileContents(path: string): string {
  return `"$(cat ${quoteShell(path)})"`;
}
