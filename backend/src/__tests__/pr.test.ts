import { describe, expect, it } from "bun:test";
import { mapWithConcurrency, startSerializedInterval } from "../lib/async";
import type { PrEntry } from "../domain/model";
import {
  dedupeLatestChecks,
  mapChecks,
  isRateLimitError,
  nextBackoff,
  buildOpenPrsQuery,
  parseOpenPrs,
  parsePrBatch,
  parseReviewComments,
  prKey,
  prRepoSlug,
  PR_STATUS,
  summarizeChecks,
} from "../services/pr-service";

// Mirror the GhCheckEntry shape from pr-service (not exported) closely enough
// for these summarizers, which only read the fields referenced below.
type CheckEntry = Parameters<typeof dedupeLatestChecks>[0][number];

function checkRun(over: Record<string, unknown> = {}): CheckEntry {
  return {
    __typename: "CheckRun",
    name: "codex-review",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: "https://github.com/o/r/actions/runs/1/job/1",
    startedAt: "2026-07-23T09:00:00Z",
    completedAt: "2026-07-23T09:05:00Z",
    ...over,
  } as CheckEntry;
}

describe("parseReviewComments", () => {
  it("parses normal review comments", () => {
    const json = JSON.stringify([
      {
        body: "Looks good",
        path: "src/main.ts",
        line: 42,
        diff_hunk: "@@ -40,3 +40,5 @@\n code here",
        user: { login: "alice" },
        created_at: "2026-01-15T10:00:00Z",
      },
      {
        body: "Needs fix",
        path: "src/utils.ts",
        line: 10,
        diff_hunk: "@@ -8,3 +8,5 @@",
        user: { login: "bob" },
        created_at: "2026-01-16T12:00:00Z",
        in_reply_to_id: 123,
      },
    ]);

    const result = parseReviewComments(json);
    expect(result).toHaveLength(2);
    // Sorted by most recent first
    expect(result[0].type).toBe("inline");
    expect(result[0].author).toBe("bob");
    expect(result[0].path).toBe("src/utils.ts");
    expect(result[0].line).toBe(10);
    expect(result[0].isReply).toBe(true);
    expect(result[0].diffHunk).toBe("@@ -8,3 +8,5 @@");

    expect(result[1].type).toBe("inline");
    expect(result[1].author).toBe("alice");
    expect(result[1].line).toBe(42);
    expect(result[1].isReply).toBe(false);
    expect(result[1].diffHunk).toContain("code here");
  });

  it("returns empty array for empty input", () => {
    expect(parseReviewComments("[]")).toEqual([]);
  });

  it("handles missing/null fields gracefully", () => {
    const json = JSON.stringify([
      {
        body: null,
        path: null,
        line: null,
        diff_hunk: null,
        user: null,
        created_at: null,
      },
    ]);

    const result = parseReviewComments(json);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("inline");
    expect(result[0].author).toBe("unknown");
    expect(result[0].body).toBe("");
    expect(result[0].path).toBe("");
    expect(result[0].line).toBeNull();
    expect(result[0].diffHunk).toBe("");
    expect(result[0].isReply).toBe(false);
  });

  it("truncates to 50 comments", () => {
    const comments = Array.from({ length: 60 }, (_, i) => ({
      body: `comment ${i}`,
      path: "file.ts",
      line: i,
      diff_hunk: "",
      user: { login: "user" },
      created_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
    }));
    const result = parseReviewComments(JSON.stringify(comments));
    expect(result).toHaveLength(50);
  });
});

describe("parseOpenPrs", () => {
  function parseOne(over: Record<string, unknown> = {}): PrEntry | undefined {
    const node = {
      number: 42,
      headRefName: "feature/x",
      state: "OPEN",
      isDraft: false,
      reviewDecision: null,
      updatedAt: "2026-07-23T09:00:00Z",
      url: "https://github.com/o/r/pull/42",
      comments: { nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
      ...over,
    };
    return parseOpenPrs(JSON.stringify({ data: { repository: { b0: { nodes: [node] } } } }), "lib").get("feature/x");
  }

  it.each<[string | null, PrEntry["reviewDecision"]]>([
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["REVIEW_REQUIRED", "review_required"],
    [null, "none"],
  ])("maps review decision %s to %s", (raw, expected) => {
    expect(parseOne({ reviewDecision: raw })?.reviewDecision).toBe(expected);
  });

  it("reads whether a PR is a draft", () => {
    expect(parseOne()?.isDraft).toBe(false);
    expect(parseOne({ isDraft: true })?.isDraft).toBe(true);
  });

  it("reads the checks of the last commit and the comments", () => {
    const contexts = { nodes: [checkRun({ name: "types", conclusion: "FAILURE" })] };
    const pr = parseOne({
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
      comments: { nodes: [{ author: null, body: "hi", createdAt: "2026-07-23T09:00:00Z" }] },
    });
    expect(pr).toMatchObject({
      repo: "lib",
      ciStatus: "failed",
      ciChecks: [{ name: "types", status: "failed" }],
      comments: [{ author: "unknown", body: "hi" }],
    });
  });

  it("leaves out branches without an open PR, and throws on an unusable response", () => {
    expect(parseOpenPrs('{"data":{"repository":{"b0":{"nodes":[]},"b1":null}}}', "").size).toBe(0);
    expect(() => parseOpenPrs('{"data":{"repository":null}}', "")).toThrow();
    expect(() => parseOpenPrs("", "")).toThrow();
  });
});

describe("buildOpenPrsQuery", () => {
  it("escapes branch names", () => {
    expect(buildOpenPrsQuery(['say-"hi"'])).toContain('b0: pullRequests(headRefName: "say-\\"hi\\""');
  });
});

describe("parsePrBatch — stale-entry refresh", () => {
  it("re-reads state and draft flag per PR number", () => {
    // A PR absent from the open-PR list but still open (failed repo fetch or
    // limit truncation) must not keep a stale draft flag.
    const json = JSON.stringify({
      data: {
        repository: {
          pr1: { state: "OPEN", isDraft: true },
          pr2: { state: "OPEN", isDraft: false },
          pr3: { state: "MERGED", isDraft: false },
        },
      },
    });
    expect(parsePrBatch(json, PR_STATUS.read)).toEqual(
      new Map([
        [1, { state: "open", isDraft: true }],
        [2, { state: "open", isDraft: false }],
        [3, { state: "merged", isDraft: false }],
      ]),
    );
  });

  it("omits PRs the response could not resolve", () => {
    const json = JSON.stringify({ data: { repository: { pr1: null, pr2: { state: "CLOSED" } } } });
    expect(parsePrBatch(json, PR_STATUS.read)).toEqual(new Map([[2, { state: "closed", isDraft: false }]]));
  });

  it("returns null for unusable output", () => {
    expect(parsePrBatch("not json", PR_STATUS.read)).toBeNull();
    expect(parsePrBatch(JSON.stringify({ data: { repository: null } }), PR_STATUS.read)).toBeNull();
    expect(parsePrBatch(JSON.stringify({ errors: [{ type: "RATE_LIMITED" }] }), PR_STATUS.read)).toBeNull();
  });
});

describe("prKey", () => {
  it("keys by the real repo so equal PR numbers in different repos differ", () => {
    const a = prKey({ repo: "", number: 12, url: "https://github.com/org/a/pull/12" });
    const b = prKey({ repo: "", number: 12, url: "https://github.com/org/b/pull/12" });
    expect(a).toBe("github.com/org/a#12");
    expect(b).toBe("github.com/org/b#12");
  });
});

describe("prRepoSlug", () => {
  it("resolves aliases and full names, and nothing else", () => {
    const linked = [{ repo: "org/api-server", alias: "api" }];
    expect(prRepoSlug("api", linked)).toBe("org/api-server");
    expect(prRepoSlug("org/other.js", linked)).toBe("org/other.js");
    for (const label of ["other", "org/..", "org/a/b", "org/a?x=1"]) expect(prRepoSlug(label, linked)).toBeNull();
  });
});

describe("isRateLimitError", () => {
  it("detects primary, secondary and HTTP 429 rate limits", () => {
    expect(isRateLimitError("GraphQL: API rate limit exceeded for user ID 1.")).toBe(true);
    expect(isRateLimitError("gh: You have exceeded a secondary rate limit. (HTTP 403)")).toBe(true);
    expect(isRateLimitError("HTTP/2.0 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("HTTP 429: Too Many Requests")).toBe(true);
  });

  it("ignores other failures", () => {
    expect(isRateLimitError("HTTP 404: Not Found")).toBe(false);
    expect(isRateLimitError("HTTP 403: Resource not accessible by integration")).toBe(false);
  });
});

describe("nextBackoff", () => {
  it("doubles from 10s and caps at 5 minutes", () => {
    let backoff = nextBackoff(undefined, 0);
    expect(backoff).toEqual({ failures: 1, until: 10_000 });
    backoff = nextBackoff(backoff, 0);
    expect(backoff).toEqual({ failures: 2, until: 20_000 });
    for (let i = 0; i < 10; i++) backoff = nextBackoff(backoff, 0);
    expect(backoff.until).toBe(300_000);
  });
});

describe("summarizeChecks — cancelled/superseded runs", () => {
  it("does not report failed when a codex run was cancelled by a re-trigger", () => {
    // Real-world shape: `/review` cancels the auto codex run (concurrency
    // cancel-in-progress); the fresh run posts under a different check name.
    const checks = [
      checkRun({ name: "codex-review", conclusion: "CANCELLED", completedAt: "2026-07-23T09:32:58Z" }),
      checkRun({ name: "codex / codex-review", conclusion: "SUCCESS", completedAt: "2026-07-23T09:40:00Z" }),
    ];
    expect(summarizeChecks(checks)).toBe("success");
  });

  it("latest run of the same check name wins over an earlier cancelled one", () => {
    const checks = [
      checkRun({ conclusion: "CANCELLED", completedAt: "2026-07-23T09:32:58Z" }),
      checkRun({ conclusion: "SUCCESS", startedAt: "2026-07-23T09:33:00Z", completedAt: "2026-07-23T09:40:00Z" }),
    ];
    expect(summarizeChecks(checks)).toBe("success");
  });

  it("still reports failed for a genuine failing run", () => {
    expect(summarizeChecks([checkRun({ conclusion: "FAILURE" })])).toBe("failed");
  });

  it("reports none when every check is cancelled (no verdict)", () => {
    expect(summarizeChecks([checkRun({ conclusion: "CANCELLED" })])).toBe("none");
  });

  it("treats a still-running check as pending despite the zero completedAt sentinel", () => {
    const checks = [
      checkRun({ conclusion: "CANCELLED", completedAt: "2026-07-23T09:32:58Z" }),
      checkRun({
        status: "IN_PROGRESS",
        conclusion: "",
        startedAt: "2026-07-23T09:35:00Z",
        completedAt: "0001-01-01T00:00:00Z",
      }),
    ];
    expect(summarizeChecks(checks)).toBe("pending");
  });
});

describe("dedupeLatestChecks / mapChecks", () => {
  it("keeps only the latest entry per check name", () => {
    const deduped = dedupeLatestChecks([
      checkRun({ conclusion: "CANCELLED", completedAt: "2026-07-23T09:32:58Z" }),
      checkRun({ conclusion: "SUCCESS", completedAt: "2026-07-23T09:40:00Z" }),
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({ conclusion: "SUCCESS" });
  });

  it("maps a cancelled run to skipped rather than failed", () => {
    const mapped = mapChecks([checkRun({ name: "solo", conclusion: "CANCELLED" })]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].status).toBe("skipped");
  });

  it("reads the job id of GitHub Actions checks only", () => {
    const mapped = mapChecks([
      checkRun({ name: "actions", detailsUrl: "https://github.com/o/r/actions/runs/12/job/34" }),
      checkRun({ name: "external", detailsUrl: "https://ci.example.com/runs/12" }),
    ]);
    expect(mapped.map((check) => check.jobId)).toEqual([34, null]);
  });
});

describe("mapWithConcurrency", () => {
  it("maps all items with results in order", async () => {
    const items = [1, 2, 3, 4, 5];
    const result = await mapWithConcurrency(items, 2, async (n) => n * 10);
    expect(result).toEqual([10, 20, 30, 40, 50]);
  });

  it("limits concurrency", async () => {
    let active = 0;
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5, 6];
    await mapWithConcurrency(items, 3, async (n) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(10);
      active--;
      return n;
    });
    expect(maxActive).toBeLessThanOrEqual(3);
  });

  it("handles empty input", async () => {
    const result = await mapWithConcurrency([], 5, async (n: number) => n);
    expect(result).toEqual([]);
  });
});

describe("startSerializedInterval", () => {
  it("coalesces overlapping ticks into a single rerun", async () => {
    const ticks: Array<() => void> = [];
    const completions: Array<() => void> = [];
    let runs = 0;
    const stop = startSerializedInterval(
      async () => {
        runs += 1;
        await new Promise<void>((resolve) => {
          completions.push(resolve);
        });
      },
      1000,
      {
        scheduleEvery: (handler) => {
          ticks.push(handler);
          return ticks.length;
        },
        cancelSchedule: () => {},
      },
    );

    await Promise.resolve();
    expect(runs).toBe(1);

    ticks[0]!();
    ticks[0]!();
    expect(runs).toBe(1);

    completions.shift()?.();
    for (let i = 0; i < 10 && runs < 2; i += 1) {
      await Promise.resolve();
    }
    expect(runs).toBe(2);

    completions.shift()?.();
    await Promise.resolve();
    stop();
  });

  it("stops scheduling reruns after disposal", async () => {
    const ticks: Array<() => void> = [];
    const completions: Array<() => void> = [];
    let runs = 0;
    let cancelledHandle: number | null = null;
    const stop = startSerializedInterval(
      async () => {
        runs += 1;
        await new Promise<void>((resolve) => {
          completions.push(resolve);
        });
      },
      1000,
      {
        scheduleEvery: (handler) => {
          ticks.push(handler);
          return 42;
        },
        cancelSchedule: (handle) => {
          cancelledHandle = handle;
        },
      },
    );

    await Promise.resolve();
    expect(runs).toBe(1);
    ticks[0]!();
    stop();
    completions.shift()?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(cancelledHandle === 42).toBe(true);
    expect(runs).toBe(1);
  });
});
