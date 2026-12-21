import type { JiraIssue, JiraIssueAvailability, JiraIssuesResponse, LinkedJiraIssue } from "@webmux/api-contract";
import type { JiraClient, JiraLookup, JiraLookupFailure, JiraWorkItem } from "../adapters/acli";
import type { JiraIssueLink } from "../domain/model";
import { isValidBranchName, slugify } from "../domain/policies";
import { shareInFlight } from "../lib/async";
import { log } from "../lib/log";

/** How long the assigned tickets are used before Jira is asked again. */
const REFRESH_AFTER_MS = 60_000;
/** How long a snapshot keeps using them after that, while a refresh runs or after one that failed. */
const REFRESH_GRACE_MS = 60_000;
/** How long snapshots wait after a failed refresh: short enough to retry before the grace period hides the tickets. */
const RETRY_AFTER_MS = 30_000;
const MAX_BRANCH_SUMMARY_LENGTH = 50;

/** The ticket's key and summary, such as `ENG-123-fix-login`; the key alone when the summary leaves nothing usable. */
export function buildJiraBranchName(key: string, title: string): string {
  const words = slugify(title.normalize("NFKD").replace(/\p{M}+/gu, "")).split("-");
  let branch = key;
  for (const word of words) {
    const next = `${branch}-${word}`;
    if (!word || next.length > key.length + 1 + MAX_BRANCH_SUMMARY_LENGTH) break;
    branch = next;
  }
  return isValidBranchName(branch) ? branch : key;
}

function toJiraIssue(item: JiraWorkItem, site: string): JiraIssue {
  return {
    ...item,
    url: `https://${site}/browse/${item.key}`,
    projectKey: item.key.slice(0, item.key.lastIndexOf("-")),
    branchName: buildJiraBranchName(item.key, item.title),
  };
}

type SetupFailure = JiraLookupFailure & { reason: Exclude<JiraIssueAvailability, "disabled" | "ready"> };

function needsSetup(failure: JiraLookupFailure): failure is SetupFailure {
  return failure.reason === "missing_cli" || failure.reason === "unauthenticated";
}

/** The ticket a snapshot links to a worktree: the one it was created from, else the assigned one its branch names.
 *  `assigned` holds the tickets by key, and is the only source of a status. */
export function findLinkedJiraIssue(
  branch: string,
  saved: JiraIssueLink | null,
  assigned: ReadonlyMap<string, JiraIssue>,
): LinkedJiraIssue | null {
  if (saved) {
    const issue = assigned.get(saved.key);
    // Another site can have a ticket with the same key.
    return { key: saved.key, url: saved.url, status: issue?.url === saved.url ? issue.status : null };
  }
  for (const [key] of branch.matchAll(/(?<![a-z0-9])[a-z][a-z0-9]+-\d+(?![a-z0-9])/gi)) {
    const issue = assigned.get(key.toUpperCase());
    if (issue) return { key: issue.key, url: issue.url, status: issue.status };
  }
  return null;
}

/** A cached assignment search, shared by projects that use the same status filter. */
class AssignedJiraIssues {
  private assigned: { account: string; issues: Map<string, JiraIssue>; fetchedAt: number } | null = null;
  /** When a snapshot may start the next refresh. */
  private refreshAt = 0;

  /** The tickets assigned to the account. An empty list is a successful search. */
  readonly fetchAssignedIssues = shareInFlight(() => this.loadAssignedIssues());

  constructor(
    private readonly client: JiraClient,
    private readonly now: () => number,
    private readonly statuses: readonly string[],
  ) {}

  /** The assigned tickets by key as cached now, for a snapshot, which cannot wait for Jira. Starts a refresh in the
   *  background when one is due, and leaves out tickets too old to trust. */
  peekAssignedIssues(): ReadonlyMap<string, JiraIssue> {
    const now = this.now();
    if (now >= this.refreshAt) void this.fetchAssignedIssues();
    return this.assigned && now < this.assigned.fetchedAt + REFRESH_AFTER_MS + REFRESH_GRACE_MS
      ? this.assigned.issues
      : new Map();
  }

  private async loadAssignedIssues(): Promise<JiraLookup<JiraIssue[]>> {
    const startedAt = this.now();
    // Checked every time, so that a list never comes from an account or site the user has left.
    const signedIn = await this.client.readAccount();
    if (!signedIn.ok) return this.refreshFailed(signedIn);
    const { site, email } = signedIn.data;
    const account = `${site} ${email ?? ""}`;
    if (this.assigned?.account !== account) this.assigned = null;
    if (this.assigned && startedAt < this.assigned.fetchedAt + REFRESH_AFTER_MS) {
      return { ok: true, data: [...this.assigned.issues.values()] };
    }

    const found = await this.client.searchAssigned(this.statuses);
    if (!found.ok) return this.refreshFailed(found);
    const issues = found.data.map((item) => toJiraIssue(item, site));
    this.assigned = { account, issues: new Map(issues.map((issue) => [issue.key, issue])), fetchedAt: startedAt };
    this.refreshAt = startedAt + REFRESH_AFTER_MS;
    log.debug(`[jira] fetched ${issues.length} assigned tickets`);
    return { ok: true, data: issues };
  }

  /** Without a login the tickets are gone. After any other failure snapshots keep them for the grace period. */
  private refreshFailed(failure: JiraLookupFailure): JiraLookupFailure {
    log.warn(`[jira] ${failure.error}`);
    if (needsSetup(failure)) this.assigned = null;
    this.refreshAt = Math.max(this.refreshAt, this.now() + RETRY_AFTER_MS);
    return failure;
  }
}

export class JiraService {
  private readonly searches = new Map<string, AssignedJiraIssues>();

  constructor(
    private readonly client: JiraClient,
    private readonly now: () => number = Date.now,
  ) {}

  fetchAssignedIssues(statuses?: readonly string[]): Promise<JiraLookup<JiraIssue[]>> {
    return this.searchFor(statuses).fetchAssignedIssues();
  }

  /** Worktree linking uses all open assignments, independent of the ticket picker. */
  peekAssignedIssues(): ReadonlyMap<string, JiraIssue> {
    return this.searchFor().peekAssignedIssues();
  }

  /** One ticket for an agent's prompt: unlike in the list, its description is not escaped. */
  async fetchIssue(key: string): Promise<JiraLookup<JiraIssue>> {
    // The account comes first: it names the site, and a lookup that fails signed out does not say why.
    const account = await this.client.readAccount();
    if (!account.ok) return account;
    const item = await this.client.fetchWorkItem(key);
    return item.ok ? { ok: true, data: toJiraIssue(item.data, account.data.site) } : item;
  }

  private searchFor(statuses: readonly string[] = []): AssignedJiraIssues {
    const normalized = [...new Set(statuses)].sort();
    const key = JSON.stringify(normalized);
    let search = this.searches.get(key);
    if (!search) {
      search = new AssignedJiraIssues(this.client, this.now, normalized);
      this.searches.set(key, search);
    }
    return search;
  }
}

/** The assigned tickets, or why there are none: the integration is disabled (then Jira is not asked), or the server
 *  needs setup. */
export async function readAssignedJiraIssues(
  integrationEnabled: boolean,
  jira: Pick<JiraService, "fetchAssignedIssues">,
  statuses?: readonly string[],
): Promise<{ ok: true; data: JiraIssuesResponse } | JiraLookupFailure> {
  if (!integrationEnabled) return { ok: true, data: { availability: "disabled", issues: [] } };
  const result = await jira.fetchAssignedIssues(statuses);
  if (result.ok) return { ok: true, data: { availability: "ready", issues: result.data } };
  return needsSetup(result) ? { ok: true, data: { availability: result.reason, issues: [] } } : result;
}
