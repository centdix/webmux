import { readWorktreePrs, updateWorktreePrs } from "../adapters/fs";
import type { LinkedRepoConfig } from "../domain/config";
import type { CiCheck, PrComment, PrEntry, PrStack } from "../domain/model";
import { mapWithConcurrency, startSerializedInterval } from "../lib/async";
import { log } from "../lib/log";
import { runWithTimeout, type ProcessResult } from "../lib/process";
import { isRecord } from "../lib/type-guards";
import { buildPrStack, readGhStacks, unlistedStackPrs, type GhStack, type StackPrStatus } from "./gh-stack";

/** PRs one auto-remove sweep reads, and review comments kept per PR. */
const PR_FETCH_LIMIT = 50;
const GH_TIMEOUT_MS = 15_000;

// ── Internal GH API shapes ────────────────────────────────────────────────────

type GhCheckStatus = "QUEUED" | "IN_PROGRESS" | "COMPLETED" | "WAITING" | "REQUESTED" | "PENDING";

type GhCheckConclusion = "SUCCESS" | "FAILURE" | "NEUTRAL" | "CANCELLED" | "SKIPPED" | "TIMED_OUT" | "ACTION_REQUIRED";

interface GhComment {
  author: { login: string } | null;
  body: string;
  createdAt: string;
}

interface GhReviewComment {
  body: string;
  path: string;
  line: number | null;
  diff_hunk: string;
  user: { login: string };
  created_at: string;
  in_reply_to_id?: number;
}

// CheckRun entries from GitHub Actions
interface GhCheckRunEntry {
  __typename: "CheckRun";
  conclusion: GhCheckConclusion | null;
  status: GhCheckStatus;
  name: string;
  detailsUrl: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

// StatusContext entries from external CI (e.g. Vercel)
interface GhStatusContextEntry {
  __typename: "StatusContext";
  context: string;
  state: "SUCCESS" | "FAILURE" | "PENDING" | "ERROR" | "EXPECTED";
  targetUrl: string | null;
  createdAt?: string | null;
}

type GhCheckEntry = GhCheckRunEntry | GhStatusContextEntry;

interface GhPrEntry {
  number: number;
  headRefName: string;
  state: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  updatedAt: string;
  url: string;
  comments: { nodes: GhComment[] };
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: GhCheckEntry[] } } | null } }[] };
}

/** Response of `buildOpenPrsQuery`: the open PR of each branch, if any. */
interface GhOpenPrsResponse {
  data?: { repository?: Record<string, { nodes: GhPrEntry[] } | null> | null } | null;
}

type FetchPrsResult = { ok: true; data: Map<string, PrEntry> } | { ok: false; error: string; rateLimited: boolean };

/** What tells whether a command opened a PR. None of it changes later. */
interface PrOrigin {
  createdAt: number;
  byViewer: boolean;
  branch: string;
}

/** Outcome of one `gh` invocation. */
export type GhRunResult = ProcessResult;

/** Runs `gh` with the given args (without the leading "gh"). */
export type GhRunner = (args: string[], cwd: string | undefined) => Promise<GhRunResult>;

export interface PrSyncDeps {
  runGh: GhRunner;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** gh-stack's stacks for the repository of a worktree git dir. */
  readGhStacks: (gitDir: string) => Promise<GhStack[]>;
}

// ── Per-project state for rate-limit mitigation ──────────────────────────────

/** Review comments last fetched for one PR, reused while `updatedAt` is unchanged
 *  and revalidated with `etag` (a 304 doesn't count against the rate limit). */
interface CachedReviewComments {
  /** Repo label the PR was listed under ("" for the project repo, else the alias). */
  repo: string;
  updatedAt: string;
  comments: PrComment[];
  etag: string | null;
}

/** GitHub quota a call draws from: `gh pr list`, `gh repo view` and `gh api graphql` use the
 *  GraphQL points budget, `gh api repos/...` the separate REST request budget. */
export type GhBucket = "graphql" | "rest";

/** Exponential backoff for one repo label and bucket after GitHub reported a rate limit. */
export interface RepoBackoff {
  failures: number;
  until: number;
}

/** Caches and backoff owned by one project. Must not be shared across projects:
 *  each sync evicts entries for PRs its repos no longer list as open. */
export interface PrSyncState {
  /** Keyed by `prKey` (real host/owner/repo + PR number). */
  reviewComments: Map<string, CachedReviewComments>;
  /** Keyed by `backoffKey` (bucket + repo label). */
  backoff: Map<string, RepoBackoff>;
  /** Where each repo lives on GitHub, keyed by repo label. */
  repoRefs: Map<string, RepoRef>;
  /** Merged or closed stack PRs, keyed by URL: final, so never fetched again. */
  finalStackPrs: Map<string, StackPrStatus>;
  /** PRs whose URL a command printed, keyed by `prKey`: never looked up again. */
  prOrigins: Map<string, PrOrigin>;
  /** Opened PRs already reported to the user, by `prKey`. */
  reportedPrs: Set<string>;
}

/** Backoff key for a repo label ("" for the project repo, else the alias) and bucket. */
export function backoffKey(repoLabel: string, bucket: GhBucket): string {
  return `${bucket}:${repoLabel}`;
}

export function createPrSyncState(): PrSyncState {
  return {
    reviewComments: new Map(),
    backoff: new Map(),
    repoRefs: new Map(),
    finalStackPrs: new Map(),
    prOrigins: new Map(),
    reportedPrs: new Set(),
  };
}

const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 5 * 60_000;

// ── Pure helper functions (exported for unit testing) ─────────────────────────

/** Group key for an entry: check-run name, or external status context. */
function checkEntryKey(c: GhCheckEntry): string {
  return c.__typename === "StatusContext" ? `status:${c.context}` : `check:${c.name}`;
}

/** Parse an ISO timestamp to epoch ms, 0 when absent/invalid. */
function toEpoch(ts: string | null | undefined): number {
  const t = ts ? new Date(ts).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Recency of an entry (epoch ms) for latest-wins dedupe. For a check run, use
 * the later of startedAt/completedAt: GitHub reports completedAt as a zero
 * sentinel ("0001-01-01T00:00:00Z") while still running, so a live run would
 * otherwise sort as ancient and lose to an older completed run.
 */
function checkEntryTime(c: GhCheckEntry): number {
  if (c.__typename === "StatusContext") return toEpoch(c.createdAt);
  return Math.max(toEpoch(c.startedAt), toEpoch(c.completedAt));
}

/** A CANCELLED check-run is a superseded/aborted run, not a failing verdict. */
function isCancelled(c: GhCheckEntry): boolean {
  return c.__typename === "CheckRun" && c.conclusion === "CANCELLED";
}

/**
 * Collapse the rollup to the most recent entry per check name / status context.
 * Re-triggering a workflow (e.g. `/review` re-running codex CI) leaves the prior
 * run in the rollup under the same name; keeping only the latest lets the fresh
 * result win instead of a stale run masking it. Latest wins by completion time,
 * falling back to array order (GitHub returns oldest-first) on ties.
 */
export function dedupeLatestChecks(checks: GhCheckEntry[]): GhCheckEntry[] {
  const latest = new Map<string, GhCheckEntry>();
  for (const c of checks) {
    const key = checkEntryKey(c);
    const prev = latest.get(key);
    if (!prev || checkEntryTime(c) >= checkEntryTime(prev)) latest.set(key, c);
  }
  return [...latest.values()];
}

/** Summarize CI check status from a statusCheckRollup array. */
export function summarizeChecks(checks: GhCheckEntry[] | null): PrEntry["ciStatus"] {
  if (!checks || checks.length === 0) return "none";
  // Drop CANCELLED runs: a codex CI review cancelled when `/review` re-triggers
  // it (concurrency cancel-in-progress) reports CANCELLED, which must not mask
  // the latest run — otherwise the PR stays "failed" forever. Also dedupe so a
  // same-name re-run's fresh result wins over the superseded one.
  const relevant = dedupeLatestChecks(checks).filter((c) => !isCancelled(c));
  if (relevant.length === 0) return "none";
  const allDone = relevant.every((c) =>
    c.__typename === "StatusContext" ? c.state !== "PENDING" && c.state !== "EXPECTED" : c.status === "COMPLETED",
  );
  if (!allDone) return "pending";
  const allPass = relevant.every((c) => {
    if (c.__typename === "StatusContext") return c.state === "SUCCESS";
    return c.conclusion === "SUCCESS" || c.conclusion === "NEUTRAL" || c.conclusion === "SKIPPED";
  });
  return allPass ? "success" : "failed";
}

/** Parse a GitHub Actions job ID from a details URL. Returns null when not found. */
export function parseJobId(detailsUrl: string | null): number | null {
  if (!detailsUrl) return null;
  const match = detailsUrl.match(/\/actions\/runs\/\d+\/job\/(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

/** Derive a typed check status from GH conclusion/status fields. */
export function deriveCheckStatus(check: GhCheckEntry): CiCheck["status"] {
  if (check.__typename === "StatusContext") {
    const s = check.state;
    if (s === "SUCCESS") return "success";
    if (s === "PENDING" || s === "EXPECTED") return "pending";
    return "failed";
  }
  if (check.status !== "COMPLETED") return "pending";
  const c = check.conclusion;
  if (c === "SUCCESS" || c === "NEUTRAL") return "success";
  // CANCELLED = superseded (e.g. codex CI re-triggered by `/review`); not a failure.
  if (c === "SKIPPED" || c === "CANCELLED") return "skipped";
  return "failed";
}

/** Map raw GH check entries to typed CiCheck array. */
export function mapChecks(checks: GhCheckEntry[] | null): CiCheck[] {
  if (!checks || checks.length === 0) return [];
  return dedupeLatestChecks(checks).map((c) => {
    const name = c.__typename === "StatusContext" ? c.context : c.name;
    const url = c.__typename === "StatusContext" ? c.targetUrl : c.detailsUrl;
    return {
      name,
      status: deriveCheckStatus(c),
      url,
      jobId: parseJobId(url),
    };
  });
}

/** Parse raw `gh api` review comments JSON into typed array. Keeps most recent 50. */
export function parseReviewComments(json: string): PrComment[] {
  const raw = JSON.parse(json) as GhReviewComment[];
  const sorted = raw.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  return sorted.slice(0, PR_FETCH_LIMIT).map((c) => ({
    type: "inline" as const,
    author: c.user?.login ?? "unknown",
    body: c.body ?? "",
    createdAt: c.created_at ?? "",
    path: c.path ?? "",
    line: c.line ?? null,
    diffHunk: c.diff_hunk ?? "",
    isReply: c.in_reply_to_id !== undefined,
  }));
}

function parseReviewDecision(raw: string | null | undefined): PrEntry["reviewDecision"] {
  if (raw === "APPROVED") return "approved";
  if (raw === "CHANGES_REQUESTED") return "changes_requested";
  if (raw === "REVIEW_REQUIRED") return "review_required";
  return "none";
}

const PR_FRAGMENT = `fragment pr on PullRequest {
  number headRefName state isDraft reviewDecision updatedAt url
  comments(last: 100) { nodes { author { login } body createdAt } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl startedAt completedAt }
    ... on StatusContext { context state targetUrl createdAt }
  } } } } } }
}`;

/** GraphQL query reading the most recent open PR of each branch in one call. */
export function buildOpenPrsQuery(branches: string[]): string {
  const fields = branches.map(
    (branch, i) =>
      `b${i}: pullRequests(headRefName: ${JSON.stringify(branch)}, states: OPEN, first: 1, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...pr } }`,
  );
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }
${PR_FRAGMENT}`;
}

function toPrEntry(pr: GhPrEntry, repoLabel: string): PrEntry {
  const checks = pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? null;
  return {
    repo: repoLabel,
    number: pr.number,
    branch: pr.headRefName,
    state: pr.state.toLowerCase() as PrEntry["state"],
    isDraft: pr.isDraft === true,
    reviewDecision: parseReviewDecision(pr.reviewDecision),
    url: pr.url,
    updatedAt: pr.updatedAt ?? "",
    ciStatus: summarizeChecks(checks),
    ciChecks: mapChecks(checks),
    comments: pr.comments.nodes.map((c) => ({
      type: "comment" as const,
      author: c.author?.login ?? "unknown",
      body: c.body ?? "",
      createdAt: c.createdAt ?? "",
    })),
  };
}

/** Parse the response of `buildOpenPrsQuery` into a branch → PrEntry map. Throws when it is unusable. */
export function parseOpenPrs(json: string, repoLabel: string): Map<string, PrEntry> {
  const { data } = JSON.parse(json) as GhOpenPrsResponse;
  if (!data?.repository) throw new Error("no repository in the response");
  const prs = new Map<string, PrEntry>();
  for (const found of Object.values(data.repository)) {
    const pr = found?.nodes[0];
    if (pr) prs.set(pr.headRefName, toPrEntry(pr, repoLabel));
  }
  return prs;
}

interface RepoRef {
  host: string;
  owner: string;
  name: string;
}

interface PrRef extends RepoRef {
  number: number;
}

/** Parse `https://<host>/<owner>/<repo>/pull/<n>`. Returns null for anything else. */
export function parsePrUrl(url: string): PrRef | null {
  const match = url.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (!match) return null;
  return { host: match[1], owner: match[2], name: match[3], number: parseInt(match[4], 10) };
}

/** `host/owner/name`, lowercase: GitHub ignores the case of all three. */
function repoKey(ref: RepoRef): string {
  return `${ref.host}/${ref.owner}/${ref.name}`.toLowerCase();
}

function refKey(ref: PrRef): string {
  return `${repoKey(ref)}#${ref.number}`;
}

/** Key of a PR: the real repo it lives in plus its number, so equal PR numbers in
 *  different repos never collide. */
export function prKey(entry: Pick<PrEntry, "repo" | "number" | "url">): string {
  const ref = parsePrUrl(entry.url);
  return ref ? refKey(ref) : `${entry.repo}#${entry.number}`;
}

/** The `PrEntry.repo` of a repo. An unknown `projectRepo` (not resolved yet) matches nothing. */
function repoLabelOf(ref: RepoRef, linkedRepos: LinkedRepoConfig[], projectRepo: RepoRef | undefined): string {
  if (projectRepo && repoKey(ref) === repoKey(projectRepo)) return "";
  const slug = `${ref.owner}/${ref.name}`;
  return linkedRepos.find((lr) => lr.repo.toLowerCase() === slug.toLowerCase())?.alias ?? slug;
}

/** `owner/name` of the repo a non-empty `PrEntry.repo` stands for; null when it is neither an alias nor a full name. */
export function prRepoSlug(label: string, linkedRepos: LinkedRepoConfig[]): string | null {
  const linked = linkedRepos.find((lr) => lr.alias === label);
  if (linked) return linked.repo;
  return /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(label) ? label : null;
}

/** Whether `gh` output reports a GitHub primary or secondary rate limit. */
export function isRateLimitError(output: string): boolean {
  return /rate limit|HTTP\/?[\d.]* 429/i.test(output);
}

/** Next backoff after another rate-limited call: 10s, 20s, 40s, … capped at 5 min. */
export function nextBackoff(prev: RepoBackoff | undefined, now: number): RepoBackoff {
  const failures = (prev?.failures ?? 0) + 1;
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
  return { failures, until: now + delay };
}

/** What to read of each PR of a batch, and how. */
interface PrSelection<T> {
  fields: string;
  /** The fragment `fields` spreads, if any. */
  fragment?: string;
  /** Null for a PR without the needed fields. */
  read: (pr: Record<string, unknown>) => T | null;
}

/** GraphQL query reading several PRs of one repo in one call. */
function buildPrBatchQuery(numbers: number[], { fields, fragment = "" }: PrSelection<unknown>): string {
  const prs = numbers.map((n) => `pr${n}: pullRequest(number: ${n}) { ${fields} }`);
  return `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${prs.join(" ")} } }${fragment}`;
}

/** Parse the response of `buildPrBatchQuery`: PR number → what `read` makes of it. PRs that don't
 *  resolve, or that `read` refuses, are omitted. Returns null when unusable. */
export function parsePrBatch<T>(json: string, read: (pr: Record<string, unknown>) => T | null): Map<number, T> | null {
  try {
    const data = JSON.parse(json) as { data?: { repository?: unknown } };
    const repository = data.data?.repository;
    if (!isRecord(repository)) return null;
    const prs = new Map<number, T>();
    for (const [alias, value] of Object.entries(repository)) {
      const match = alias.match(/^pr(\d+)$/);
      const pr = match && isRecord(value) ? read(value) : null;
      if (match && pr !== null) prs.set(parseInt(match[1], 10), pr);
    }
    return prs;
  } catch {
    return null;
  }
}

export const PR_STATUS: PrSelection<StackPrStatus> = {
  fields: "state isDraft",
  read: (pr) =>
    typeof pr.state === "string"
      ? { state: pr.state.toLowerCase() as PrEntry["state"], isDraft: pr.isDraft === true }
      : null,
};

function wholePr(repoLabel: string): PrSelection<PrEntry> {
  return { fields: "...pr", fragment: PR_FRAGMENT, read: (pr) => toPrEntry(pr as unknown as GhPrEntry, repoLabel) };
}

const PR_ORIGIN: PrSelection<PrOrigin> = {
  fields: "createdAt viewerDidAuthor headRefName",
  read: (pr) =>
    typeof pr.createdAt === "string" && typeof pr.headRefName === "string"
      ? { createdAt: toEpoch(pr.createdAt), byViewer: pr.viewerDidAuthor === true, branch: pr.headRefName }
      : null,
};

// ── I/O functions ─────────────────────────────────────────────────────────────

async function spawnGh(args: string[], cwd: string | undefined): Promise<GhRunResult> {
  return await runWithTimeout(["gh", ...args], { timeoutMs: GH_TIMEOUT_MS, ...(cwd ? { cwd } : {}) });
}

type GhOutcome = "ok" | "rate_limited" | "failed";

function ghOutcome(result: { ok: true } | { ok: false; rateLimited: boolean }): GhOutcome {
  if (result.ok) return "ok";
  return result.rateLimited ? "rate_limited" : "failed";
}

const DEFAULT_PR_SYNC_DEPS: PrSyncDeps = { runGh: spawnGh, now: Date.now, sleep: Bun.sleep, readGhStacks };

function isBackingOff(state: PrSyncState, repoLabel: string, bucket: GhBucket, now: number): boolean {
  const backoff = state.backoff.get(backoffKey(repoLabel, bucket));
  return backoff !== undefined && now < backoff.until;
}

/** Reset a repo's backoff for one bucket after a successful call, or extend it
 *  after a rate limit. Other failures leave it unchanged. */
function recordGhOutcome(
  state: PrSyncState,
  repoLabel: string,
  bucket: GhBucket,
  outcome: GhOutcome,
  now: number,
): void {
  const key = backoffKey(repoLabel, bucket);
  if (outcome === "ok") {
    state.backoff.delete(key);
  } else if (outcome === "rate_limited") {
    const backoff = nextBackoff(state.backoff.get(key), now);
    state.backoff.set(key, backoff);
    log.warn(
      `[pr] GitHub ${bucket} rate limit for repo "${repoLabel || "current"}"; backing off ${Math.round((backoff.until - now) / 1000)}s`,
    );
  }
}

type RepoRefResult = { ok: true; data: RepoRef } | { ok: false; error: string; rateLimited: boolean };

/** Resolve a repo as `gh` does (the project's own from the cwd's remotes), once per project and repo. */
async function resolveRepoRef(
  { label, slug }: RepoTarget,
  cwd: string | undefined,
  state: PrSyncState,
  runGh: GhRunner,
): Promise<RepoRefResult> {
  const known = state.repoRefs.get(label);
  if (known) return { ok: true, data: known };
  const name = slug ?? "current";
  const result = await runGh(["repo", "view", ...(slug ? [slug] : []), "--json", "url"], cwd);
  if (result.timedOut) return { ok: false, error: `gh repo view timed out for ${name}`, rateLimited: false };
  const url = result.stdout.match(/"url":\s*"https?:\/\/([^/"]+)\/([^/"]+)\/([^/"]+)"/);
  if (result.exitCode !== 0 || !url) {
    return {
      ok: false,
      error: `gh repo view failed for ${name} (exit ${result.exitCode}): ${result.stderr.trim()}`,
      rateLimited: isRateLimitError(result.stderr),
    };
  }
  const ref = { host: url[1], owner: url[2], name: url[3] };
  state.repoRefs.set(label, ref);
  return { ok: true, data: ref };
}

/** Run a GraphQL query taking `$owner` and `$name`. */
function runRepoQuery(ref: RepoRef, query: string, runGh: GhRunner): Promise<GhRunResult> {
  return runGh(
    [
      "api",
      "graphql",
      "--hostname",
      ref.host,
      "-f",
      `query=${query}`,
      "-f",
      `owner=${ref.owner}`,
      "-f",
      `name=${ref.name}`,
    ],
    undefined,
  );
}

/** Fetch the open PRs of the given branches in one repo, as a map of branch → PrEntry. */
async function fetchOpenPrs(
  target: RepoTarget,
  branches: string[],
  cwd: string | undefined,
  state: PrSyncState,
  runGh: GhRunner,
): Promise<FetchPrsResult> {
  const ref = await resolveRepoRef(target, cwd, state, runGh);
  if (!ref.ok) return ref;
  const name = target.slug ?? "current";
  const result = await runRepoQuery(ref.data, buildOpenPrsQuery(branches), runGh);
  if (result.timedOut) return { ok: false, error: `PR query timed out for ${name}`, rateLimited: false };
  try {
    // gh exits non-zero when part of the query failed but still prints the rest.
    return { ok: true, data: parseOpenPrs(result.stdout, target.label) };
  } catch (err) {
    return {
      ok: false,
      error: `PR query failed for ${name} (exit ${result.exitCode}): ${result.stderr.trim() || err}`,
      rateLimited: isRateLimitError(`${result.stderr}\n${result.stdout}`),
    };
  }
}

interface RepoTarget {
  /** "" for the project repo, else the linked-repo alias. */
  label: string;
  /** undefined for the project repo (resolved by `gh` from the cwd). */
  slug: string | undefined;
}

const PROJECT_REPO: RepoTarget = { label: "", slug: undefined };

function repoTargets(linkedRepos: LinkedRepoConfig[]): RepoTarget[] {
  return [PROJECT_REPO, ...linkedRepos.map(({ repo, alias }) => ({ label: alias, slug: repo }))];
}

function sortByCreatedAt(comments: PrComment[]): PrComment[] {
  return comments.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

type ReviewCommentsResult =
  | { kind: "fetched"; comments: PrComment[]; etag: string | null }
  | { kind: "not_modified" }
  | { kind: "failed"; rateLimited: boolean };

/** Fetch inline review comments for a single PR via `gh api`, revalidating with
 *  `etag` when given. Conditional requests (304) don't count against GitHub's rate limit. */
async function fetchReviewComments(
  { host, owner, name, number }: PrRef,
  etag: string | null,
  runGh: GhRunner,
): Promise<ReviewCommentsResult> {
  const apiPath = `repos/${owner}/${name}/pulls/${number}/comments?per_page=100`;
  const args = ["api", apiPath, "--hostname", host, "--include"];

  if (etag) {
    args.push("--header", `If-None-Match: ${etag}`);
  }

  const result = await runGh(args, undefined);
  if (result.timedOut) return { kind: "failed", rateLimited: false };

  const raw = result.stdout;
  const failedCall = (): ReviewCommentsResult => ({
    kind: "failed",
    rateLimited: isRateLimitError(`${result.stderr}\n${raw}`),
  });

  // gh api --include prefixes the body with HTTP headers separated by a blank line
  let blankLineIdx = raw.indexOf("\r\n\r\n");
  let separatorLen = 4;
  if (blankLineIdx === -1) {
    blankLineIdx = raw.indexOf("\n\n");
    separatorLen = 2;
  }
  if (blankLineIdx === -1) {
    // No headers found — may be an error or empty response
    if (result.exitCode !== 0) return failedCall();
    try {
      return { kind: "fetched", comments: parseReviewComments(raw), etag: null };
    } catch {
      return { kind: "failed", rateLimited: false };
    }
  }

  const headerBlock = raw.slice(0, blankLineIdx);
  const body = raw.slice(blankLineIdx + separatorLen);

  // Check for 304 Not Modified
  if (headerBlock.includes("304 Not Modified")) {
    log.debug(`[pr] etag cache hit for PR #${number}`);
    return { kind: "not_modified" };
  }

  if (result.exitCode !== 0) return failedCall();

  // Parse ETag from response headers
  const etagMatch = headerBlock.match(/^etag:\s*(.+)$/im);

  try {
    return {
      kind: "fetched",
      comments: parseReviewComments(body),
      etag: etagMatch ? etagMatch[1].trim() : null,
    };
  } catch {
    return { kind: "failed", rateLimited: false };
  }
}

type PrBatchResult<T> = { ok: true; data: Map<number, T> } | { ok: false; rateLimited: boolean };

/** Read several PRs of one repo with a single GraphQL call. */
async function fetchPrBatch<T>(
  ref: RepoRef,
  numbers: number[],
  selection: PrSelection<T>,
  runGh: GhRunner,
): Promise<PrBatchResult<T>> {
  const result = await runRepoQuery(ref, buildPrBatchQuery(numbers, selection), runGh);
  if (result.timedOut) return { ok: false, rateLimited: false };

  // gh exits non-zero when one alias fails to resolve but still prints the rest.
  const prs = parsePrBatch(result.stdout, selection.read);
  if (prs) return { ok: true, data: prs };
  // A repo that doesn't exist, or that the user cannot see, is an answer too.
  if (result.stdout.includes('"NOT_FOUND"')) return { ok: true, data: new Map() };
  return {
    ok: false,
    rateLimited: result.exitCode !== 0 && isRateLimitError(`${result.stderr}\n${result.stdout}`),
  };
}

/** Re-read the stored PRs the branch queries did not return: those still marked open, and those stored
 *  before their branch was. One call per repo (not per PR), returning them by the `prKey` they are stored
 *  under: GitHub answers for a renamed repo with its new URL. */
async function fetchStoredPrs(
  stored: ReadonlyMap<string, PrEntry[]>,
  branchPrs: ReadonlyMap<string, PrEntry[]>,
  labelOf: (entry: PrEntry) => string,
  state: PrSyncState,
  deps: PrSyncDeps,
): Promise<Map<string, PrEntry>> {
  const unlisted = [...stored].flatMap(([branch, entries]) => {
    const listed = new Set(branchPrs.get(branch)?.map(prKey));
    return entries.filter((entry) => !listed.has(prKey(entry)));
  });
  const now = deps.now();
  const byRepo = new Map<string, { ref: RepoRef; numbers: Set<number> }>();
  for (const entry of unlisted) {
    if (entry.state !== "open" && entry.branch !== undefined) continue;
    const label = labelOf(entry);
    const ref = parsePrUrl(entry.url);
    if (!ref || isBackingOff(state, label, "graphql", now)) continue;
    const group = byRepo.get(label) ?? { ref, numbers: new Set<number>() };
    group.numbers.add(ref.number);
    byRepo.set(label, group);
  }

  const prs = new Map<string, PrEntry>();
  await Promise.all(
    [...byRepo].map(async ([label, { ref, numbers }]) => {
      const result = await fetchPrBatch(ref, [...numbers], wholePr(label), deps.runGh);
      recordGhOutcome(state, label, "graphql", ghOutcome(result), now);
      if (!result.ok) return;
      for (const [number, entry] of result.data) prs.set(refKey({ ...ref, number }), entry);
    }),
  );
  return prs;
}

/** `entry` with the stack it belongs to now, or `entry` itself when that is the one it has. */
function withStack(entry: PrEntry, stack: PrStack | undefined): PrEntry {
  return Bun.deepEquals(entry.stack, stack) ? entry : { ...entry, stack };
}

/** A worktree's PRs after a sync: its branch's open ones, then the others it already had, updated.
 *  `stacks` is null when they could not be read: each PR then keeps its own.
 *  Returns `current` itself when nothing changed. */
function mergeStoredPrs(
  current: PrEntry[],
  branchPrs: PrEntry[],
  storedPrs: ReadonlyMap<string, PrEntry>,
  stacks: ReadonlyMap<number, PrStack> | null,
  labelOf: (entry: PrEntry) => string,
): PrEntry[] {
  const stackOf = (entry: PrEntry): PrStack | undefined => (entry.repo === "" ? stacks?.get(entry.number) : undefined);
  const listed = new Set(branchPrs.map(prKey));
  const others = current
    .map((entry) => {
      const repo = labelOf(entry);
      const latest = storedPrs.get(prKey(entry)) ?? (repo === entry.repo ? entry : { ...entry, repo });
      return withStack(latest, stacks ? stackOf(latest) : entry.stack);
    })
    .filter((entry) => !listed.has(prKey(entry)));
  if (branchPrs.length === 0 && others.every((entry, i) => entry === current[i])) return current;
  return [...branchPrs.map((entry) => withStack(entry, stackOf(entry))), ...others];
}

/** Look up where PRs come from, one call per repo, into `state.prOrigins`. Returns false when a call
 *  failed and is worth repeating. */
async function fetchPrOrigins(
  refs: PrRef[],
  labelOf: (ref: RepoRef) => string,
  state: PrSyncState,
  deps: PrSyncDeps,
): Promise<boolean> {
  const byRepo = Map.groupBy(
    refs.filter((ref) => !state.prOrigins.has(refKey(ref))),
    repoKey,
  );
  const now = deps.now();
  const done = await Promise.all(
    [...byRepo.values()].map(async (group) => {
      const [repo] = group;
      const label = labelOf(repo);
      if (isBackingOff(state, label, "graphql", now)) return false;
      const numbers = group.map((ref) => ref.number);
      const result = await fetchPrBatch(repo, numbers, PR_ORIGIN, deps.runGh);
      recordGhOutcome(state, label, "graphql", ghOutcome(result), now);
      if (!result.ok) return false;
      for (const [number, origin] of result.data) state.prOrigins.set(refKey({ ...repo, number }), origin);
      return true;
    }),
  );
  return done.every(Boolean);
}

/** How long before being reported a PR may have been opened, when the command's start is unknown. */
const UNKNOWN_START_WINDOW_MS = 10 * 60_000;
/** Tolerated difference between this machine's clock and GitHub's. */
const CLOCK_SKEW_MS = 30_000;
const MAX_PRINTED_URLS = 20;
/** Longer than the first rate-limit backoff. */
const ORIGIN_RETRY_DELAY_MS = 15_000;

export interface PrintedPrUrls {
  /** Git dir of the worktree the command ran in. */
  gitDir: string;
  urls: string[];
  /** When the command started (epoch ms), if known. */
  startedAt: number | undefined;
}

export type OpenedPr = PrEntry & { branch: string };

export interface PrLinkContext {
  worktreeGitDirs: ReadonlyMap<string, string>;
  linkedRepos: LinkedRepoConfig[];
  projectDir: string;
  state: PrSyncState;
}

/** Link to a worktree the PRs a command run there opened, in any repo. A printed URL proves nothing (it
 *  may come from a list or a doc), so GitHub tells: the PR must be the user's and as recent as the command.
 *  Returns the PRs not returned before. */
export async function linkOpenedPrs(
  printed: PrintedPrUrls,
  { worktreeGitDirs, linkedRepos, projectDir, state }: PrLinkContext,
  deps: PrSyncDeps = DEFAULT_PR_SYNC_DEPS,
): Promise<OpenedPr[]> {
  const since = (printed.startedAt ?? deps.now() - UNKNOWN_START_WINDOW_MS) - CLOCK_SKEW_MS;
  const refs = printed.urls.map(parsePrUrl).filter((ref) => ref !== null);
  const candidates = [...new Map(refs.map((ref) => [refKey(ref), ref])).values()].slice(-MAX_PRINTED_URLS);
  if (candidates.length === 0) return [];

  const labelOf = (ref: RepoRef): string => repoLabelOf(ref, linkedRepos, state.repoRefs.get(PROJECT_REPO.label));
  const lookUp = async (): Promise<boolean> => {
    const projectRepo = await resolveRepoRef(PROJECT_REPO, projectDir, state, deps.runGh);
    return (await fetchPrOrigins(candidates, labelOf, state, deps)) && projectRepo.ok;
  };
  let complete = await lookUp();
  if (!complete) {
    await deps.sleep(ORIGIN_RETRY_DELAY_MS);
    complete = await lookUp();
  }
  if (!complete) log.warn(`[pr] could not check who opened ${printed.urls.join(", ")}`);

  const opened = candidates.flatMap((ref): OpenedPr[] => {
    const origin = state.prOrigins.get(refKey(ref));
    if (!origin?.byViewer || origin.createdAt < since) return [];
    const repo = labelOf(ref);
    // The PR of a branch checked out in another worktree is that worktree's: the sync finds it by its branch.
    const synced = repoTargets(linkedRepos).some(({ label }) => label === repo);
    const owner = synced ? worktreeGitDirs.get(origin.branch) : undefined;
    return owner === undefined || owner === printed.gitDir ? [newPrEntry(ref, repo, origin.branch)] : [];
  });
  await updateWorktreePrs(printed.gitDir, (current) => {
    const known = new Set(current.map(prKey));
    const added = opened.filter((entry) => !known.has(prKey(entry)));
    return added.length > 0 ? [...added, ...current] : current;
  });

  const unreported = opened.filter((entry) => !state.reportedPrs.has(prKey(entry)));
  for (const entry of unreported) state.reportedPrs.add(prKey(entry));
  return unreported;
}

/** A PR just opened: the next sync fills in the rest. */
function newPrEntry(ref: PrRef, repo: string, branch: string): OpenedPr {
  return {
    repo,
    number: ref.number,
    branch,
    state: "open",
    isDraft: false,
    reviewDecision: "none",
    url: `https://${ref.host}/${ref.owner}/${ref.name}/pull/${ref.number}`,
    updatedAt: "",
    ciStatus: "none",
    ciChecks: [],
    comments: [],
  };
}

/** The stack to show on each project-repo PR of `stacks`, by PR number. Stack PRs
 *  missing from the open list are read with one GraphQL call; merged or closed ones
 *  are cached for good. */
async function readPrStacks(
  branchPrs: ReadonlyMap<string, PrEntry[]>,
  stacks: GhStack[],
  state: PrSyncState,
  deps: PrSyncDeps,
): Promise<Map<number, PrStack>> {
  const openPrs = new Map<string, PrEntry>();
  for (const [branch, entries] of branchPrs) {
    const own = entries.find((e) => e.repo === "");
    if (own) openPrs.set(branch, own);
  }

  const statuses = new Map<number, StackPrStatus>();
  /** PR number → URL of stack PRs whose state is not known yet. */
  const toFetch = new Map<number, string>();
  for (const pr of unlistedStackPrs(stacks, openPrs)) {
    const final = state.finalStackPrs.get(pr.url);
    if (final) statuses.set(pr.number, final);
    else toFetch.set(pr.number, pr.url);
  }
  const ref = parsePrUrl(toFetch.values().next().value ?? "");
  const now = deps.now();
  if (ref && !isBackingOff(state, "", "graphql", now)) {
    const result = await fetchPrBatch(ref, [...toFetch.keys()], PR_STATUS, deps.runGh);
    recordGhOutcome(state, "", "graphql", ghOutcome(result), now);
    if (result.ok) {
      for (const [number, status] of result.data) {
        statuses.set(number, status);
        const url = toFetch.get(number);
        if (url && status.state !== "open") state.finalStackPrs.set(url, status);
      }
    }
  }

  const byNumber = new Map<number, PrStack>();
  for (const stack of stacks) {
    const prStack = buildPrStack(stack, openPrs, statuses);
    if (!prStack) continue;
    for (const { number } of prStack.layers) byNumber.set(number, prStack);
  }
  return byNumber;
}

/** Add to each PR its inline review comments. PRs that haven't been updated reuse cached ones (saves
 *  API calls), and so do repos whose REST budget is in backoff. */
async function attachReviewComments(entries: PrEntry[], state: PrSyncState, deps: PrSyncDeps): Promise<void> {
  const now = deps.now();
  const reviewTuples: {
    entry: PrEntry;
    key: string;
    ref: PrRef;
    cached: CachedReviewComments | undefined;
  }[] = [];
  const restBackoffRepos = new Set<string>();
  for (const entry of entries) {
    const ref = parsePrUrl(entry.url);
    if (!ref) continue;
    const key = refKey(ref);
    const cached = state.reviewComments.get(key);
    if (cached?.updatedAt === entry.updatedAt) {
      log.debug(`[pr] skipping comments for PR #${entry.number} (unchanged)`);
      entry.comments = sortByCreatedAt([...entry.comments, ...cached.comments]);
    } else if (isBackingOff(state, entry.repo, "rest", now)) {
      restBackoffRepos.add(entry.repo);
      entry.comments = sortByCreatedAt([...entry.comments, ...(cached?.comments ?? [])]);
    } else {
      reviewTuples.push({ entry, key, ref, cached });
    }
  }
  for (const repo of restBackoffRepos) {
    log.info(`[pr] skipping review comments for repo "${repo || "current"}": rate-limit backoff`);
  }
  if (reviewTuples.length > 0) {
    log.debug(`[pr] fetching review comments for ${reviewTuples.length} PR(s)`);
    // Once a repo's comments call is rate limited, issue no more for it this round.
    const rateLimitedRepos = new Set<string>();
    const succeededRepos = new Set<string>();
    const reviewResults = await mapWithConcurrency(
      reviewTuples,
      5,
      async (t): Promise<ReviewCommentsResult | { kind: "skipped" }> => {
        if (rateLimitedRepos.has(t.entry.repo)) return { kind: "skipped" };
        const result = await fetchReviewComments(t.ref, t.cached?.etag ?? null, deps.runGh);
        if (result.kind === "failed" && result.rateLimited) rateLimitedRepos.add(t.entry.repo);
        if (result.kind !== "failed") succeededRepos.add(t.entry.repo);
        return result;
      },
    );
    for (let i = 0; i < reviewTuples.length; i++) {
      const { entry, key, cached } = reviewTuples[i];
      const result = reviewResults[i];
      const comments = result.kind === "fetched" ? result.comments : (cached?.comments ?? []);
      // A rate-limited or skipped PR leaves the cache untouched, so it is retried
      // once the backoff ends.
      const retryLater = result.kind === "skipped" || (result.kind === "failed" && result.rateLimited);
      if (!retryLater) {
        state.reviewComments.set(key, {
          repo: entry.repo,
          updatedAt: entry.updatedAt,
          comments,
          etag: result.kind === "fetched" ? result.etag : (cached?.etag ?? null),
        });
      }
      entry.comments = sortByCreatedAt([...entry.comments, ...comments]);
    }
    for (const repo of rateLimitedRepos) recordGhOutcome(state, repo, "rest", "rate_limited", deps.now());
    for (const repo of succeededRepos) {
      if (!rateLimitedRepos.has(repo)) recordGhOutcome(state, repo, "rest", "ok", deps.now());
    }
  }
}

/** Sync PR status into the webmux storage of every worktree: its branch's PRs and those opened from it.
 *  `state` holds this project's caches and backoff and must not be shared with
 *  another project. Resolves to whether any stored PR changed. */
export async function syncPrStatus(
  getWorktreeGitDirs: () => Promise<Map<string, string>>,
  linkedRepos: LinkedRepoConfig[],
  projectDir: string | undefined,
  state: PrSyncState,
  deps: PrSyncDeps = DEFAULT_PR_SYNC_DEPS,
): Promise<boolean> {
  log.debug(`[pr] starting sync (${1 + linkedRepos.length} repo(s))`);
  const worktreeGitDirs = await getWorktreeGitDirs();
  const anyGitDir = worktreeGitDirs.values().next().value;
  if (anyGitDir === undefined) return false;
  const activeBranches = new Set(worktreeGitDirs.keys());
  const stored = new Map(
    await Promise.all(
      [...worktreeGitDirs].map(async ([branch, gitDir]) => [branch, await readWorktreePrs(gitDir)] as const),
    ),
  );
  const storedNumbers = new Set([...stored.values()].flat().flatMap((pr) => (pr.repo === "" ? [pr.number] : [])));
  // A stack also shows its layers that have no worktree.
  const stacks = (await deps.readGhStacks(anyGitDir)).filter((stack) =>
    stack.branches.some(({ branch, pr }) => activeBranches.has(branch) || (pr && storedNumbers.has(pr.number))),
  );
  const branches = [
    ...new Set([...activeBranches, ...stacks.flatMap((stack) => stack.branches.map(({ branch }) => branch))]),
  ];

  const now = deps.now();
  // Fetch current repo + all linked repos in parallel, skipping repos in backoff.
  const allRepoResults = await Promise.all(
    repoTargets(linkedRepos).map(async (target) => {
      const { label, slug } = target;
      if (isBackingOff(state, label, "graphql", now)) {
        log.info(`[pr] skipping PRs of ${slug ?? "current"}: rate-limit backoff`);
        return { label, result: null };
      }
      const result = await fetchOpenPrs(target, branches, projectDir, state, deps.runGh);
      recordGhOutcome(state, label, "graphql", ghOutcome(result), now);
      return { label, result };
    }),
  );

  // Log fetch errors; aggregate successes into branch → PrEntry[].
  const branchPrs = new Map<string, PrEntry[]>();
  const listedRepos = new Set<string>();
  for (const { label, result } of allRepoResults) {
    if (!result) continue;
    if (!result.ok) {
      log.error(`[pr] ${result.error}`);
      continue;
    }
    listedRepos.add(label);
    for (const [branch, entry] of result.data) {
      const existing = branchPrs.get(branch) ?? [];
      // A linked repo may be the project's own.
      if (!existing.some((pr) => prKey(pr) === prKey(entry))) existing.push(entry);
      branchPrs.set(branch, existing);
    }
  }

  const projectRepo = state.repoRefs.get(PROJECT_REPO.label);
  const labelOf = (entry: PrEntry): string => {
    const ref = parsePrUrl(entry.url);
    return ref && projectRepo ? repoLabelOf(ref, linkedRepos, projectRepo) : entry.repo;
  };
  const storedPrs = await fetchStoredPrs(stored, branchPrs, labelOf, state, deps);
  // Stack layers without a worktree show no comments.
  const shownPrs = [...[...activeBranches].flatMap((branch) => branchPrs.get(branch) ?? []), ...storedPrs.values()];
  await attachReviewComments(shownPrs, state, deps);
  const prStacks = listedRepos.has(PROJECT_REPO.label) ? await readPrStacks(branchPrs, stacks, state, deps) : null;

  const updates = await Promise.all(
    [...worktreeGitDirs].map(([branch, gitDir]) =>
      updateWorktreePrs(gitDir, (current) =>
        mergeStoredPrs(current, branchPrs.get(branch) ?? [], storedPrs, prStacks, labelOf),
      ),
    ),
  );
  log.debug(`[pr] synced ${worktreeGitDirs.size} worktree(s) with PR data from ${listedRepos.size} repo(s)`);

  // Evict cached comments for PRs no longer open — only in repos whose PR query
  // succeeded this sync, so a failed or skipped call never wipes the cache.
  const readRepos = new Set([...listedRepos, ...[...storedPrs.values()].map((entry) => entry.repo)]);
  const openKeys = new Set(shownPrs.filter((entry) => entry.state === "open").map(prKey));
  for (const [key, cached] of state.reviewComments) {
    if (readRepos.has(cached.repo) && !openKeys.has(key)) state.reviewComments.delete(key);
  }
  return updates.includes(true);
}

/** Start periodic PR status sync. Returns a cleanup function that stops the monitor.
 *  When `isActive` is provided, a tick is skipped whenever it returns false; the
 *  server passes `dashboardActivity.prSyncGate(prefix)`, which paces each
 *  project's sync by dashboard focus. `onChanged` runs after a sync that changed a stored PR. */
export function startPrMonitor(
  getWorktreeGitDirs: () => Promise<Map<string, string>>,
  linkedRepos: LinkedRepoConfig[],
  projectDir: string | undefined,
  state: PrSyncState,
  intervalMs: number = 10_000,
  isActive?: () => boolean,
  onChanged?: () => Promise<void>,
): () => void {
  const run = async (): Promise<void> => {
    if (isActive && !isActive()) {
      log.debug("[pr] skipping PR sync: no active clients");
      return;
    }
    try {
      if (await syncPrStatus(getWorktreeGitDirs, linkedRepos, projectDir, state)) await onChanged?.();
    } catch (err: unknown) {
      log.error(`[pr] sync error: ${err}`);
    }
  };

  return startSerializedInterval(run, intervalMs);
}

/** Fetch the PR state for every branch across the current repo and all linked
 *  repos, one `gh pr list --state all` call per repo. Unlike the display sync
 *  (open-only), this sees merged/closed PRs, so the auto-remove sweep can detect a
 *  merge even when no earlier open-state sync ever recorded the PR.
 *
 *  Returns null if any repo query failed or is in rate-limit backoff: a failed query
 *  is indistinguishable from "this branch has no PR here", and since auto-remove reads
 *  this live (no persisted fallback), proceeding on partial data could drop an open
 *  cross-repo PR and wrongly remove a merged-in-main worktree. Callers must treat
 *  null as "skip this sweep". */
export async function fetchBranchPrStates(
  linkedRepos: LinkedRepoConfig[],
  projectDir: string | undefined,
  state: PrSyncState,
  deps: PrSyncDeps = DEFAULT_PR_SYNC_DEPS,
): Promise<Map<string, PrEntry["state"][]> | null> {
  const now = deps.now();
  const targets = repoTargets(linkedRepos);
  if (targets.some(({ label }) => isBackingOff(state, label, "graphql", now))) {
    log.info("[auto-remove] skipping PR state fetch: rate-limit backoff");
    return null;
  }
  const perRepo = await Promise.all(
    targets.map(async ({ label, slug }) => {
      const result = await fetchRepoBranchStates(slug, projectDir, deps.runGh);
      recordGhOutcome(state, label, "graphql", ghOutcome(result), now);
      return result;
    }),
  );

  const states = new Map<string, PrEntry["state"][]>();
  for (const result of perRepo) {
    if (!result.ok) return null;
    for (const { branch, state: prState } of result.data) {
      const existing = states.get(branch) ?? [];
      existing.push(prState);
      states.set(branch, existing);
    }
  }
  return states;
}

type RepoBranchStatesResult =
  { ok: true; data: Array<{ branch: string; state: PrEntry["state"] }> } | { ok: false; rateLimited: boolean };

/** Returns a failure (not []) so the caller can distinguish a failed query from a
 *  repo that genuinely has no matching PRs. */
async function fetchRepoBranchStates(
  repoSlug: string | undefined,
  cwd: string | undefined,
  runGh: GhRunner,
): Promise<RepoBranchStatesResult> {
  const args = [
    "pr",
    "list",
    "--state",
    "all",
    "--json",
    "headRefName,state",
    // On a repo with heavy merged/closed history an
    // older PR for a still-checked-out branch may fall outside the window and never
    // be swept -- best-effort, but fails safe (a missed cleanup, never a wrong one).
    "--limit",
    String(PR_FETCH_LIMIT),
  ];
  if (repoSlug) args.push("--repo", repoSlug);

  const result = await runGh(args, cwd);
  if (result.timedOut) return { ok: false, rateLimited: false };
  if (result.exitCode !== 0) return { ok: false, rateLimited: isRateLimitError(result.stderr) };

  try {
    const raw = JSON.parse(result.stdout) as Array<{
      headRefName: string;
      state: string;
    }>;
    return {
      ok: true,
      data: raw.map((r) => ({
        branch: r.headRefName,
        state: r.state.toLowerCase() as PrEntry["state"],
      })),
    };
  } catch {
    return { ok: false, rateLimited: false };
  }
}

/** Periodically sweep merged worktrees. Runs independently of dashboard activity:
 *  PRs merge while nobody is watching the dashboard, and cleanup must happen anyway. */
export function startAutoRemoveMonitor(run: () => Promise<void>, intervalMs: number = 60_000): () => void {
  return startSerializedInterval(
    () =>
      run().catch((err: unknown) => {
        log.error(`[auto-remove] sweep error: ${err}`);
      }),
    intervalMs,
  );
}
