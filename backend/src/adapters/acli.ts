import { JiraIssueKeySchema, JiraIssueStatusSchema, type JiraIssue } from "@webmux/api-contract";
import { z } from "zod";
import { descriptionToMarkdown, type MarkdownReader } from "../lib/adf-markdown";
import { log } from "../lib/log";
import { runWithTimeout, type ProcessResult } from "../lib/process";

/** Every call webmux makes to Atlassian's `acli`, signed in as the OS user that runs the server. The rest of the
 *  backend only sees `JiraClient`, so that the CLI can be replaced. */

const ACLI_TIMEOUT_MS = 20_000;
const ASSIGNED_JQL = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
/** `search` refuses `project` and `updated`. */
const FIELDS = "key,summary,status,priority,description";

export interface JiraLookupFailure {
  ok: false;
  /** `missing_cli` and `unauthenticated` need setup on the server: the ticket list reports them as its availability.
   *  `not_found` also covers a ticket the account may not see: Jira does not tell the two apart. */
  reason: "missing_cli" | "unauthenticated" | "not_found" | "failed";
  error: string;
}

export type JiraLookup<T> = { ok: true; data: T } | JiraLookupFailure;

export interface JiraAccount {
  /** Host name of the Jira site, such as `example.atlassian.net`. */
  site: string;
  email: string | null;
}

/** A ticket as Jira returns it. */
export type JiraWorkItem = Pick<JiraIssue, "key" | "title" | "status" | "priority" | "description">;

export interface JiraClient {
  readAccount(): Promise<JiraLookup<JiraAccount>>;
  /** The account's open tickets in every Jira project, most recently updated first. Their descriptions are escaped for
   *  a Markdown renderer. */
  searchAssigned(): Promise<JiraLookup<JiraWorkItem[]>>;
  /** One ticket, with its description as an agent reads it. */
  fetchWorkItem(key: string): Promise<JiraLookup<JiraWorkItem>>;
}

/** Runs `acli` with the given args; null when it is not installed. */
export type AcliRunner = (args: string[]) => Promise<ProcessResult | null>;

export async function spawnAcli(
  args: string[],
  { env = Bun.env, timeoutMs = ACLI_TIMEOUT_MS }: { env?: Record<string, string | undefined>; timeoutMs?: number } = {},
): Promise<ProcessResult | null> {
  const executable = Bun.which("acli", { PATH: env.PATH ?? "" });
  return executable ? await runWithTimeout([executable, ...args], { env, timeoutMs }) : null;
}

const MISSING_CLI: JiraLookupFailure = {
  ok: false,
  reason: "missing_cli",
  error:
    "Atlassian's acli is not installed on the webmux server (not found on its PATH). Install it from https://developer.atlassian.com/cloud/acli/, then run `acli jira auth login --web` as the user that runs webmux.",
};

const SIGNED_OUT: JiraLookupFailure = {
  ok: false,
  reason: "unauthenticated",
  error:
    "The webmux server is not signed in to Jira. Run `acli jira auth login --web` as the user that runs webmux, then try again.",
};

function failed(error: string): JiraLookupFailure {
  return { ok: false, reason: "failed", error };
}

/** The error in `acli`'s stderr, which can hold notices too. */
function errorMessage(stderr: string): string {
  const lines = stderr.split("\n").filter((line) => line.trim());
  const line = lines.find((candidate) => candidate.includes("Error: ")) ?? lines.at(-1) ?? "no error message";
  return line.replace(/^.*?Error: /, "").slice(0, 300);
}

/** Ticket text can end up typed into a terminal, where a tab is a key press and a control character breaks the
 *  command it is part of. */
function plainText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replaceAll("\t", "    ")
    .replace(/(?!\n)\p{Cc}/gu, "");
}

const RawWorkItemSchema = z.object({
  key: JiraIssueKeySchema,
  fields: z.object({
    summary: z.string(),
    status: z.object({
      name: z.string(),
      statusCategory: z.object({ key: JiraIssueStatusSchema.shape.category.catch("new") }).nullish(),
    }),
    priority: z.object({ name: z.string() }).nullish(),
    /** A rich text document, or plain text. */
    description: z.unknown(),
  }),
});

function workItemSchema(reader: MarkdownReader) {
  return RawWorkItemSchema.transform(({ key, fields: { summary, status, priority, description } }): JiraWorkItem => ({
    key,
    title: summary.replace(/\s+/g, " ").trim(),
    status: { name: status.name, category: status.statusCategory?.key ?? "new" },
    priority: priority?.name ?? null,
    description: descriptionToMarkdown(description, reader) || null,
  }));
}

function parseOutput<T>(stdout: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): JiraLookup<T> {
  try {
    const output: unknown = JSON.parse(stdout, (_key, value: unknown) =>
      typeof value === "string" ? plainText(value) : value,
    );
    return { ok: true, data: schema.parse(output) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(`[jira] unexpected acli output: ${reason.replace(/\s+/g, " ").slice(0, 300)}`);
    return failed("acli answered in a format webmux does not know");
  }
}

export class AcliJiraClient implements JiraClient {
  constructor(private readonly run: AcliRunner = spawnAcli) {}

  async readAccount(): Promise<JiraLookup<JiraAccount>> {
    const status = await this.call(["auth", "status"], (message) => failed(`Jira account check failed: ${message}`));
    if (!status.ok) return status;
    const site = /^\s*Site:\s*(?:https?:\/\/)?([\w.-]+)/m.exec(status.data)?.[1];
    if (!site) return failed("acli did not name the Jira site it is signed in to");
    return { ok: true, data: { site, email: /^\s*Email:\s*(\S+)/m.exec(status.data)?.[1] ?? null } };
  }

  async searchAssigned(): Promise<JiraLookup<JiraWorkItem[]>> {
    const found = await this.call(
      ["workitem", "search", "--jql", ASSIGNED_JQL, "--fields", FIELDS, "--paginate", "--json"],
      (message) => failed(`Jira search failed: ${message}`),
    );
    return found.ok ? parseOutput(found.data, z.array(workItemSchema("renderer"))) : found;
  }

  async fetchWorkItem(key: string): Promise<JiraLookup<JiraWorkItem>> {
    const viewed = await this.call(["workitem", "view", key, "--fields", FIELDS, "--json"], (message) =>
      /does not exist/i.test(message)
        ? {
            ok: false,
            reason: "not_found",
            error: `Jira ticket ${key} does not exist, or the server's Jira account cannot see it`,
          }
        : failed(`Jira ticket lookup failed: ${message}`),
    );
    return viewed.ok ? parseOutput(viewed.data, workItemSchema("agent")) : viewed;
  }

  /** The output of an `acli jira` command. Only its exit code tells success: it can print notices to stderr then too. */
  private async call(args: string[], toFailure: (message: string) => JiraLookupFailure): Promise<JiraLookup<string>> {
    const result = await this.run(["jira", ...args]).catch((error: unknown) =>
      failed(`acli did not start: ${error instanceof Error ? error.message : String(error)}`),
    );
    if (result === null) return MISSING_CLI;
    if ("ok" in result) return result;
    if (result.timedOut) return failed("acli did not answer in time");
    if (result.exitCode === 0) return { ok: true, data: result.stdout };
    const message = errorMessage(result.stderr);
    return /^unauthorized/i.test(message) ? SIGNED_OUT : toFailure(message);
  }
}
