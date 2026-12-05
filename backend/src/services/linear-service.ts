import { log } from "../lib/log";

export type { LinkedLinearIssue } from "../domain/model";

interface GqlError {
  message: string;
}

interface GqlResponse<T> {
  data?: T;
  errors?: GqlError[];
}

interface GqlIssueState {
  name: string;
  color: string;
  type: string;
}

interface GqlTeam {
  name: string;
  key: string;
}

interface GqlLabel {
  name: string;
  color: string;
}

interface GqlProject {
  name: string;
}

interface GqlIssueNode {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  priorityLabel: string;
  url: string;
  branchName: string;
  dueDate: string | null;
  updatedAt: string;
  state: GqlIssueState;
  team: GqlTeam;
  labels: { nodes: GqlLabel[] };
  project: GqlProject | null;
}

interface AssignedIssuesQueryData {
  viewer: {
    assignedIssues: {
      nodes: GqlIssueNode[];
    };
  };
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number;
  priorityLabel: string;
  url: string;
  branchName: string;
  dueDate: string | null;
  updatedAt: string;
  state: { name: string; color: string; type: string };
  team: { name: string; key: string };
  labels: { name: string; color: string }[];
  project: string | null;
}

export type LinearIssueAvailability = "disabled" | "missing_api_key" | "ready";

export interface LinearIssuesResponse {
  availability: LinearIssueAvailability;
  issues: LinearIssue[];
}

export type FetchIssuesResult = { ok: true; data: LinearIssue[] } | { ok: false; error: string };

export type BuildLinearIssuesResponseResult = { ok: true; data: LinearIssuesResponse } | { ok: false; error: string };

const ASSIGNED_ISSUES_QUERY = `
  query AssignedIssues {
    viewer {
      assignedIssues(
        filter: { state: { type: { nin: ["completed", "canceled"] } } }
        orderBy: updatedAt
        first: 50
      ) {
        nodes {
          id
          identifier
          title
          description
          priority
          priorityLabel
          url
          branchName
          dueDate
          updatedAt
          state { name color type }
          team { name key }
          labels { nodes { name color } }
          project { name }
        }
      }
    }
  }
`;

function gqlErrorMessage(raw: GqlResponse<unknown>): string | null {
  return raw.errors && raw.errors.length > 0 ? raw.errors.map((error) => error.message).join("; ") : null;
}

export function parseIssuesResponse(raw: GqlResponse<AssignedIssuesQueryData>): FetchIssuesResult {
  const error = gqlErrorMessage(raw);
  if (error) {
    return { ok: false, error };
  }
  if (!raw.data) {
    return { ok: false, error: "No data in response" };
  }

  const issues: LinearIssue[] = raw.data.viewer.assignedIssues.nodes.map((node) => ({
    id: node.id,
    identifier: node.identifier,
    title: node.title,
    description: node.description,
    priority: node.priority,
    priorityLabel: node.priorityLabel,
    url: node.url,
    branchName: node.branchName,
    dueDate: node.dueDate,
    updatedAt: node.updatedAt,
    state: node.state,
    team: node.team,
    labels: node.labels.nodes,
    project: node.project?.name ?? null,
  }));
  return { ok: true, data: issues };
}

export function buildLinearIssuesResponse(input: {
  integrationEnabled: boolean;
  apiKey: string | undefined;
  fetchResult?: FetchIssuesResult;
}): BuildLinearIssuesResponseResult {
  if (!input.integrationEnabled) {
    return {
      ok: true,
      data: {
        availability: "disabled",
        issues: [],
      },
    };
  }

  if (!input.apiKey?.trim()) {
    return {
      ok: true,
      data: {
        availability: "missing_api_key",
        issues: [],
      },
    };
  }

  if (!input.fetchResult) {
    return { ok: false, error: "Linear fetch result required when LINEAR_API_KEY is set" };
  }

  if (!input.fetchResult.ok) {
    return input.fetchResult;
  }

  return {
    ok: true,
    data: {
      availability: "ready",
      issues: input.fetchResult.data,
    },
  };
}

/** The issues assigned to the Linear user, or why there are none: the integration
 *  is disabled, or `LINEAR_API_KEY` is unset (then nothing is fetched). */
export async function readAssignedIssues(integrationEnabled: boolean): Promise<BuildLinearIssuesResponseResult> {
  const apiKey = Bun.env.LINEAR_API_KEY;
  const fetchResult = integrationEnabled && apiKey?.trim() ? await fetchAssignedIssues() : undefined;
  return buildLinearIssuesResponse({ integrationEnabled, apiKey, fetchResult });
}

export function branchMatchesIssue(worktreeBranch: string, issueBranchName: string): boolean {
  if (!worktreeBranch || !issueBranchName) return false;
  if (worktreeBranch === issueBranchName) return true;

  const issueSlashIdx = issueBranchName.indexOf("/");
  if (issueSlashIdx !== -1) {
    const suffix = issueBranchName.slice(issueSlashIdx + 1);
    if (worktreeBranch === suffix) return true;
  }

  const wtSlashIdx = worktreeBranch.indexOf("/");
  if (wtSlashIdx !== -1) {
    const wtSuffix = worktreeBranch.slice(wtSlashIdx + 1);
    if (wtSuffix === issueBranchName) return true;
    if (issueSlashIdx !== -1 && wtSuffix === issueBranchName.slice(issueSlashIdx + 1)) return true;
  }
  return false;
}

const CACHE_TTL_MS = 300_000;
let issueCache: { data: FetchIssuesResult; fetchedAt: number } | null = null;
let issueFetchInFlight: Promise<FetchIssuesResult> | null = null;

export function resetLinearCaches(): void {
  issueCache = null;
  issueFetchInFlight = null;
}

async function postLinearGraphql<T>(
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ ok: true; data: GqlResponse<T> } | { ok: false; error: string }> {
  const apiKey = Bun.env.LINEAR_API_KEY;
  if (!apiKey) {
    return { ok: false, error: "LINEAR_API_KEY not set" };
  }

  try {
    const res = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: apiKey,
      },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });

    if (!res.ok) {
      const text = await res.text();
      return { ok: false, error: `Linear API ${res.status}: ${text.slice(0, 200)}` };
    }

    return {
      ok: true,
      data: (await res.json()) as GqlResponse<T>,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

/** Assigned issues of the API key's viewer (process-wide, not per project).
 *  A cached result younger than `maxAgeMs` is reused; concurrent callers share
 *  one in-flight request. */
export async function fetchAssignedIssues(options?: { maxAgeMs?: number }): Promise<FetchIssuesResult> {
  const maxAgeMs = options?.maxAgeMs ?? CACHE_TTL_MS;
  if (issueCache && Date.now() - issueCache.fetchedAt < maxAgeMs) {
    return issueCache.data;
  }
  if (issueFetchInFlight) return issueFetchInFlight;

  const request = requestAssignedIssues().finally(() => {
    if (issueFetchInFlight === request) issueFetchInFlight = null;
  });
  issueFetchInFlight = request;
  return request;
}

async function requestAssignedIssues(): Promise<FetchIssuesResult> {
  const now = Date.now();
  const response = await postLinearGraphql<AssignedIssuesQueryData>(ASSIGNED_ISSUES_QUERY);
  if (!response.ok) {
    log.error(`[linear] fetch failed: ${response.error}`);
    return { ok: false, error: response.error };
  }

  const result = parseIssuesResponse(response.data);
  if (result.ok) {
    issueCache = { data: result, fetchedAt: now };
    log.debug(`[linear] fetched ${result.data.length} assigned issues`);
  } else {
    log.error(`[linear] GraphQL error: ${result.error}`);
  }

  return result;
}

// ── Issue + attachments query (for --from-linear seeding) ───────────────────

const ISSUE_WITH_ATTACHMENTS_QUERY = `
  query IssueWithAttachments($id: String!) {
    issue(id: $id) {
      identifier
      title
      description
      url
      branchName
      attachments {
        nodes {
          url
          sourceType
          metadata
          createdAt
        }
      }
    }
  }
`;

const COMMENT_CREATE_MUTATION = `
  mutation CommentCreate($issueId: String!, $body: String!) {
    commentCreate(input: { issueId: $issueId, body: $body }) {
      success
      comment {
        id
        url
      }
    }
  }
`;

interface GqlAttachmentNode {
  url: string;
  sourceType: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

interface GqlIssueWithAttachments {
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  branchName: string;
  attachments: { nodes: GqlAttachmentNode[] };
}

interface IssueWithAttachmentsQueryData {
  issue: GqlIssueWithAttachments | null;
}

interface CommentCreateMutationData {
  commentCreate: {
    success: boolean;
    comment: { id: string; url: string } | null;
  };
}

export interface LinearAttachment {
  url: string;
  sourceType: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface LinearIssueWithAttachments {
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  branchName: string;
  attachments: LinearAttachment[];
}

export type FetchIssueWithAttachmentsResult =
  { ok: true; data: LinearIssueWithAttachments } | { ok: false; error: string; status: number };

export type CreateCommentResult = { ok: true; data: { id: string; url: string } } | { ok: false; error: string };

export interface LinkedGitHubPr {
  branch: string | null;
  state: "open" | "closed" | "merged" | "unknown";
}

function inferPrStateFromAttachment(attachment: LinearAttachment): LinkedGitHubPr["state"] {
  const meta = attachment.metadata ?? {};
  const rawState = typeof meta.state === "string" ? meta.state.toLowerCase() : null;
  if (rawState === "open" || rawState === "closed" || rawState === "merged") return rawState;
  const status = typeof meta.status === "string" ? meta.status.toLowerCase() : null;
  if (status === "open" || status === "closed" || status === "merged") return status;
  return "unknown";
}

function inferPrBranchFromAttachment(attachment: LinearAttachment): string | null {
  const meta = attachment.metadata ?? {};
  if (typeof meta.branchName === "string" && meta.branchName.trim()) return meta.branchName.trim();
  if (typeof meta.headRefName === "string" && meta.headRefName.trim()) return meta.headRefName.trim();
  return null;
}

const STATE_PRIORITY: Record<LinkedGitHubPr["state"], number> = {
  open: 0,
  merged: 1,
  closed: 2,
  unknown: 3,
};

export function findLinkedGitHubPr(issue: { attachments: LinearAttachment[] }): LinkedGitHubPr | null {
  const githubAttachments = issue.attachments.filter((a) => {
    if (a.sourceType === "githubPR" || a.sourceType === "github_pull_request") {
      return true;
    }
    // `sourceType: "github"` covers both linked PRs and linked issues, so it is
    // not enough on its own — a synced GitHub *issue* (Linear's "GitHub Issues"
    // team) would otherwise be treated as a PR, and the oneshot seed resolves to
    // a branch that was never created ("Branch not found"). Only /pull/ URLs are PRs.
    return /github\.com\/.+\/pull\/\d+/i.test(a.url);
  });
  if (githubAttachments.length === 0) return null;

  const prs: LinkedGitHubPr[] = githubAttachments.map((a) => ({
    branch: inferPrBranchFromAttachment(a),
    state: inferPrStateFromAttachment(a),
  }));

  // Sort by state priority (open > merged > closed > unknown), then keep insertion order otherwise.
  const indexed = prs.map((pr, idx) => ({ pr, idx, attachment: githubAttachments[idx] }));
  indexed.sort((a, b) => {
    const stateDiff = STATE_PRIORITY[a.pr.state] - STATE_PRIORITY[b.pr.state];
    if (stateDiff !== 0) return stateDiff;
    return b.attachment.createdAt.localeCompare(a.attachment.createdAt);
  });
  return indexed[0].pr;
}

export interface LinearPickupMarkdownInput {
  branch: string;
  pickedUpAt: Date;
}

/** Build the structured pickup comment posted when the auto-create watcher picks up a
 *  `webmux_oneshot`-labeled issue. The prefix (`**Webmux pickup — branch ...**`) is the
 *  contract external automation greps on, so the format is fixed by tests. */
export function buildLinearPickupMarkdown(input: LinearPickupMarkdownInput): string {
  return [`**Webmux pickup — branch \`${input.branch}\`**`, "", `- Picked up: ${input.pickedUpAt.toISOString()}`].join(
    "\n",
  );
}

export async function fetchIssueWithAttachments(issueIdentifierOrId: string): Promise<FetchIssueWithAttachmentsResult> {
  const response = await postLinearGraphql<IssueWithAttachmentsQueryData>(ISSUE_WITH_ATTACHMENTS_QUERY, {
    id: issueIdentifierOrId,
  });
  if (!response.ok) {
    return { ok: false, error: response.error, status: 502 };
  }
  const error = gqlErrorMessage(response.data);
  if (error) {
    return { ok: false, error, status: 502 };
  }
  const issue = response.data.data?.issue;
  if (!issue) {
    return { ok: false, error: `Linear issue not found: ${issueIdentifierOrId}`, status: 404 };
  }
  return {
    ok: true,
    data: {
      identifier: issue.identifier,
      title: issue.title,
      description: issue.description,
      url: issue.url,
      branchName: issue.branchName,
      attachments: issue.attachments.nodes.map((node) => ({
        url: node.url,
        sourceType: node.sourceType,
        metadata: node.metadata,
        createdAt: node.createdAt,
      })),
    },
  };
}

export async function createIssueComment(input: { issueId: string; body: string }): Promise<CreateCommentResult> {
  const response = await postLinearGraphql<CommentCreateMutationData>(COMMENT_CREATE_MUTATION, {
    issueId: input.issueId,
    body: input.body,
  });
  if (!response.ok) return { ok: false, error: response.error };
  const error = gqlErrorMessage(response.data);
  if (error) return { ok: false, error };
  const payload = response.data.data?.commentCreate;
  if (!payload?.success || !payload.comment) {
    return { ok: false, error: "Linear commentCreate did not succeed" };
  }
  return { ok: true, data: payload.comment };
}
