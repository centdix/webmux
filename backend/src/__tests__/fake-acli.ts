import { appendFile, chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AcliRunner } from "../adapters/acli";
import { quoteShell } from "../agents/shared";
import workItems from "./fixtures/jira/work-items.json";

/** A stand-in for Atlassian's `acli`, installed as an executable on a test server's PATH. It knows the calls Webmux
 *  is meant to make and refuses every other one, so a wrong query fails a test instead of passing unnoticed.
 *
 *  Argument checks and signed-out errors were compared with acli 1.3.43 run without a login. The signed-in output
 *  follows samples other projects captured from acli 1.3.19 to 1.3.39, and is provisional until it is compared with
 *  a real site (docs/jira-cloud-plan.md, step 5). Behaviors that are easy to get wrong:
 *  - `search --fields` takes a short list of fields and refuses the rest, `project` and `updated` included, before
 *    it looks at the login. `view --fields` takes any field.
 *  - `self` points at an internal Atlassian host. Only `auth status` names the site a browser link needs.
 *  - Signed out, `view` fails without a word about the login; `auth status` tells why.
 *  - A failure exits 1 with its message on stderr. A success may write a notice to stderr too. */

export const FAKE_JIRA_SITE = "webmux-test.atlassian.net";
export const ASSIGNED_JQL = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
/** The exit code of a call Webmux should not have made. The real acli only uses 0 and 1. */
export const UNEXPECTED_CALL = 2;

export type FakeAcliState = "ready" | "signed-out" | "failing";

export interface FakeAcliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FakeAcliCall {
  args: string[];
  exitCode: number;
}

export interface FakeAcli {
  /** Applies to the calls that follow, so a test can fail a lookup and then let the retry through. */
  setState(state: FakeAcliState): Promise<void>;
  /** The calls made so far, oldest first. */
  calls(): Promise<FakeAcliCall[]>;
}

interface WorkItem {
  id: string;
  key: string;
  self: string;
  fields: Record<string, unknown> & {
    assignee: { accountId: string } | null;
    status: { statusCategory: { key: string } };
    updated: string;
  };
}

const WORK_ITEMS: WorkItem[] = workItems;
const CURRENT_USER = "712020:me";
const SEARCH_FIELDS = new Set(
  "key,summary,labels,assignee,description,reporter,status,priority,issuetype,creator".split(","),
);
const KNOWN_FIELDS = new Set(["key", ...WORK_ITEMS.flatMap((item) => Object.keys(item.fields))]);
const DEPRECATION_NOTICE =
  "Teamwork Graph CLI is now the recommended Atlassian CLI. Atlassian CLI will be deprecated in the future; we will share timelines well in advance. Learn more: https://developer.atlassian.com/cloud/twg-cli/\n";

function succeed(stdout: string): FakeAcliResult {
  return { exitCode: 0, stdout, stderr: DEPRECATION_NOTICE };
}

function fail(message: string): FakeAcliResult {
  return { exitCode: 1, stdout: "", stderr: `✗ Error: ${message}\n` };
}

function refuse(reason: string): FakeAcliResult {
  return { exitCode: UNEXPECTED_CALL, stdout: "", stderr: `fake acli: ${reason}\n` };
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The issue as `--json` prints it: Jira's REST shape with the asked fields, everything else null. */
function printedIssue(item: WorkItem, fields: string[]): Record<string, unknown> {
  return {
    changelog: null,
    editmeta: null,
    expand: "renderedFields,names,schema,operations,editmeta,changelog,versionedRepresentations",
    fields: Object.fromEntries(Object.entries(item.fields).filter(([name]) => fields.includes(name))),
    fieldsToInclude: null,
    id: item.id,
    key: item.key,
    names: null,
    operations: null,
    properties: null,
    renderedFields: null,
    schema: null,
    self: item.self,
    transitions: null,
    versionedRepresentations: null,
  };
}

function assignedItems(): WorkItem[] {
  return WORK_ITEMS.filter(
    ({ fields }) => fields.assignee?.accountId === CURRENT_USER && fields.status.statusCategory.key !== "done",
  ).sort((left, right) => Date.parse(right.fields.updated) - Date.parse(left.fields.updated));
}

function authStatus(state: FakeAcliState): FakeAcliResult {
  if (state === "signed-out") return fail("unauthorized: use 'acli jira auth login' to authenticate");
  return succeed(
    `✓ Authenticated\n  Site: ${FAKE_JIRA_SITE}\n  Email: dana@example.com\n  Authentication Type: oauth_global\n`,
  );
}

function search(args: string[], state: FakeAcliState): FakeAcliResult {
  const { values } = parseArgs({
    args,
    options: {
      jql: { type: "string" },
      fields: { type: "string" },
      paginate: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const fields = values.fields?.split(",") ?? [];
  const denied = fields.filter((field) => !SEARCH_FIELDS.has(field));
  if (denied.length === 1) return fail(`field '${denied[0]}' is not allowed`);
  if (denied.length > 1) return fail(`fields '${denied.join(", ")}' are not allowed`);
  if (values.jql !== ASSIGNED_JQL) return refuse(`unexpected JQL: ${values.jql}`);
  if (fields.length === 0) return refuse("search without --fields");
  if (!values.json) return refuse("search without --json");
  if (!values.paginate) return refuse("search without --paginate stops at 30 work items");

  if (state === "signed-out") return fail("unauthorized: use 'acli [product] auth login' to authenticate");
  if (state === "failing") return fail("failed to search work items");
  return succeed(toJson(assignedItems().map((item) => printedIssue(item, fields))));
}

function view(args: string[], state: FakeAcliState): FakeAcliResult {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { fields: { type: "string" }, json: { type: "boolean" } },
  });
  const [key] = positionals;
  if (key === undefined || positionals.length > 1) return fail("argument [key] is required");
  const fields = values.fields?.split(",") ?? [];
  const unknown = fields.filter((field) => !KNOWN_FIELDS.has(field));
  if (unknown.length > 0) return refuse(`no such field in the fixtures: ${unknown.join(", ")}`);
  if (fields.length === 0) return refuse("view without --fields");
  if (!values.json) return refuse("view without --json");

  if (state !== "ready") return fail("failed to fetch work item details");
  const item = WORK_ITEMS.find((candidate) => candidate.key === key);
  if (!item) return fail("Issue does not exist or you do not have permission to see it.");
  return succeed(toJson(printedIssue(item, fields)));
}

export function answerAcli(args: string[], state: FakeAcliState): FakeAcliResult {
  const command = args.slice(0, 3).join(" ");
  try {
    if (command === "jira auth status" && args.length === 3) return authStatus(state);
    if (command === "jira workitem search") return search(args.slice(3), state);
    if (command === "jira workitem view") return view(args.slice(3), state);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  return refuse(`unexpected command: ${args.join(" ")}`);
}

/** The fake without a process, for `AcliJiraClient`. Set `state` to change the answers that follow. */
export interface FakeAcliRunner {
  run: AcliRunner;
  state: FakeAcliState;
  calls: string[][];
}

export function createFakeAcliRunner(): FakeAcliRunner {
  const fake: FakeAcliRunner = {
    state: "ready",
    calls: [],
    run: async (args) => {
      fake.calls.push(args);
      return { timedOut: false, ...answerAcli(args, fake.state) };
    },
  };
  return fake;
}

/** Installs the fake as `acli` in `binDir`. Its state and its calls live in `dataDir`. */
export async function installFakeAcli(binDir: string, dataDir: string): Promise<FakeAcli> {
  const executable = join(binDir, "acli");
  await mkdir(dataDir, { recursive: true });
  const command = [process.execPath, import.meta.path, dataDir].map(quoteShell).join(" ");
  await Bun.write(executable, `#!/bin/sh\nexec ${command} "$@"\n`);
  await chmod(executable, 0o755);

  const setState = async (state: FakeAcliState): Promise<void> => {
    await Bun.write(join(dataDir, "state.json"), JSON.stringify(state));
  };
  await setState("ready");
  return {
    setState,
    calls: async () => {
      const file = Bun.file(join(dataDir, "calls.jsonl"));
      if (!(await file.exists())) return [];
      const lines = (await file.text()).trim().split("\n");
      return lines.map((line) => JSON.parse(line) as FakeAcliCall);
    },
  };
}

if (import.meta.main) {
  const [dataDir = "", ...args] = Bun.argv.slice(2);
  const state = (await Bun.file(join(dataDir, "state.json")).json()) as FakeAcliState;
  const result = answerAcli(args, state);
  const call: FakeAcliCall = { args, exitCode: result.exitCode };
  await appendFile(join(dataDir, "calls.jsonl"), `${JSON.stringify(call)}\n`);
  await Bun.write(Bun.stdout, result.stdout);
  await Bun.write(Bun.stderr, result.stderr);
  process.exitCode = result.exitCode;
}
