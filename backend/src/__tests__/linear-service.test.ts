import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import {
  buildLinearIssuesResponse,
  fetchAssignedIssues,
  resetLinearCaches,
} from "../services/linear-service";

const originalFetch = globalThis.fetch;
const originalLinearApiKey = Bun.env.LINEAR_API_KEY;

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function createIssueNode(identifier: string, branchName: string): Record<string, unknown> {
  return {
    id: `${identifier.toLowerCase()}-id`,
    identifier,
    title: `${identifier} title`,
    description: `${identifier} description`,
    priority: 0,
    priorityLabel: "No priority",
    url: `https://linear.app/acme/issue/${identifier}`,
    branchName,
    dueDate: null,
    updatedAt: "2026-03-19T09:00:00.000Z",
    state: {
      name: "Todo",
      color: "#999999",
      type: "unstarted",
    },
    team: {
      name: "Engineering",
      key: "ENG",
    },
    labels: {
      nodes: [],
    },
    project: null,
  };
}

describe("buildLinearIssuesResponse", () => {
  it("returns a disabled state when the Linear integration is turned off", () => {
    const result = buildLinearIssuesResponse({
      integrationEnabled: false,
      apiKey: undefined,
    });

    expect(result).toEqual({
      ok: true,
      data: {
        availability: "disabled",
        issues: [],
      },
    });
  });

  it("returns a setup state when LINEAR_API_KEY is missing", () => {
    const result = buildLinearIssuesResponse({
      integrationEnabled: true,
      apiKey: "",
    });

    expect(result).toEqual({
      ok: true,
      data: {
        availability: "missing_api_key",
        issues: [],
      },
    });
  });

  it("returns an error when LINEAR_API_KEY is set but the fetch result is omitted", () => {
    const result = buildLinearIssuesResponse({
      integrationEnabled: true,
      apiKey: "linear-key",
    });

    expect(result).toEqual({
      ok: false,
      error: "Linear fetch result required when LINEAR_API_KEY is set",
    });
  });

  it("returns issues when the integration is enabled and configured", () => {
    const result = buildLinearIssuesResponse({
      integrationEnabled: true,
      apiKey: "linear-key",
      fetchResult: {
        ok: true,
        data: [
          {
            id: "issue-1",
            identifier: "ENG-123",
            title: "Ship the Linear panel",
            description: null,
            priority: 1,
            priorityLabel: "Urgent",
            url: "https://linear.app/acme/issue/ENG-123",
            branchName: "eng-123-linear-panel",
            dueDate: null,
            updatedAt: "2026-03-19T10:00:00.000Z",
            state: {
              name: "In Progress",
              color: "#f59e0b",
              type: "started",
            },
            team: {
              name: "Engineering",
              key: "ENG",
            },
            labels: [],
            project: null,
          },
        ],
      },
    });

    expect(result).toEqual({
      ok: true,
      data: {
        availability: "ready",
        issues: [
          {
            id: "issue-1",
            identifier: "ENG-123",
            title: "Ship the Linear panel",
            description: null,
            priority: 1,
            priorityLabel: "Urgent",
            url: "https://linear.app/acme/issue/ENG-123",
            branchName: "eng-123-linear-panel",
            dueDate: null,
            updatedAt: "2026-03-19T10:00:00.000Z",
            state: {
              name: "In Progress",
              color: "#f59e0b",
              type: "started",
            },
            team: {
              name: "Engineering",
              key: "ENG",
            },
            labels: [],
            project: null,
          },
        ],
      },
    });
  });

  it("propagates fetch errors when the integration is configured but the request fails", () => {
    const result = buildLinearIssuesResponse({
      integrationEnabled: true,
      apiKey: "linear-key",
      fetchResult: {
        ok: false,
        error: "Linear API 401: Unauthorized",
      },
    });

    expect(result).toEqual({
      ok: false,
      error: "Linear API 401: Unauthorized",
    });
  });
});

describe("fetchAssignedIssues caching", () => {
  let callCount = 0;
  let releaseResponses: () => void = () => {};

  beforeEach(() => {
    resetLinearCaches();
    Bun.env.LINEAR_API_KEY = "test-linear-key";
    process.env.LINEAR_API_KEY = "test-linear-key";
    callCount = 0;
    const gate = new Promise<void>((resolve) => {
      releaseResponses = resolve;
    });
    globalThis.fetch = Object.assign(
      async function fetchMock(): Promise<Response> {
        callCount += 1;
        await gate;
        return jsonResponse({
          data: { viewer: { assignedIssues: { nodes: [createIssueNode("ENG-1", "user/eng-1")] } } },
        });
      },
      { preconnect: originalFetch.preconnect },
    );
  });

  afterEach(() => {
    setSystemTime();
    resetLinearCaches();
    globalThis.fetch = originalFetch;
    if (originalLinearApiKey === undefined) {
      delete Bun.env.LINEAR_API_KEY;
      delete process.env.LINEAR_API_KEY;
      return;
    }
    Bun.env.LINEAR_API_KEY = originalLinearApiKey;
    process.env.LINEAR_API_KEY = originalLinearApiKey;
  });

  it("shares one in-flight request between concurrent callers on a cold cache", async () => {
    const first = fetchAssignedIssues();
    const second = fetchAssignedIssues({ maxAgeMs: 0 });
    releaseResponses();

    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(callCount).toBe(1);
    expect(secondResult).toEqual(firstResult);
    expect(firstResult.ok).toBe(true);
  });

  it("refetches only when the cached result is older than maxAgeMs", async () => {
    releaseResponses();
    setSystemTime(new Date("2026-11-01T10:00:00.000Z"));
    await fetchAssignedIssues();

    setSystemTime(new Date("2026-11-01T10:00:50.000Z"));
    await fetchAssignedIssues({ maxAgeMs: 55_000 });
    expect(callCount).toBe(1);

    setSystemTime(new Date("2026-11-01T10:01:00.000Z"));
    await fetchAssignedIssues({ maxAgeMs: 55_000 });
    expect(callCount).toBe(2);
  });
});

import {
  buildLinearPickupMarkdown,
  findLinkedGitHubPr,
  type LinearAttachment,
} from "../services/linear-service";

function attachment(partial: Partial<LinearAttachment> & { id: string; url: string; title: string; createdAt: string }): LinearAttachment {
  return {
    subtitle: null,
    sourceType: null,
    metadata: null,
    ...partial,
  };
}

describe("findLinkedGitHubPr", () => {
  it("returns null when there are no github attachments", () => {
    expect(findLinkedGitHubPr({ attachments: [] })).toBeNull();
  });

  it("prefers open over closed, then merged, then newest", () => {
    const result = findLinkedGitHubPr({
      attachments: [
        attachment({
          id: "1", url: "https://github.com/org/repo/pull/1", title: "PR 1",
          createdAt: "2026-05-01", sourceType: "github",
          metadata: { state: "closed", branchName: "feat/old" },
        }),
        attachment({
          id: "2", url: "https://github.com/org/repo/pull/2", title: "PR 2",
          createdAt: "2026-04-01", sourceType: "github",
          metadata: { state: "open", branchName: "feat/foo" },
        }),
        attachment({
          id: "3", url: "https://github.com/org/repo/pull/3", title: "PR 3",
          createdAt: "2026-06-01", sourceType: "github",
          metadata: { state: "merged", branchName: "feat/done" },
        }),
      ],
    });
    expect(result?.branch).toBe("feat/foo");
    expect(result?.state).toBe("open");
  });

  it("detects github attachments by URL when sourceType is missing", () => {
    const result = findLinkedGitHubPr({
      attachments: [
        attachment({
          id: "1", url: "https://github.com/org/repo/pull/42", title: "Pull 42",
          createdAt: "2026-05-01",
        }),
      ],
    });
    expect(result?.url).toBe("https://github.com/org/repo/pull/42");
    expect(result?.state).toBe("unknown");
  });

  it("ignores a linked github issue tagged sourceType 'github' (not a PR)", () => {
    // Linear's "GitHub Issues" sync attaches the source issue with
    // sourceType "github" and an /issues/ URL. It must not be treated as a PR,
    // else the oneshot seed resolves to a never-created branch.
    const result = findLinkedGitHubPr({
      attachments: [
        attachment({
          id: "1", url: "https://github.com/org/repo/issues/10105", title: "#10105 bug",
          createdAt: "2026-05-01", sourceType: "github",
        }),
      ],
    });
    expect(result).toBeNull();
  });
});

describe("buildLinearPickupMarkdown", () => {
  it("renders the pickup comment verbatim", () => {
    // Pins the exact wire format because external automation greps the
    // prefix — changing it silently would break those integrations.
    const md = buildLinearPickupMarkdown({
      branch: "eng-200-oneshot",
      pickedUpAt: new Date("2026-05-20T12:34:56.789Z"),
    });
    expect(md).toBe(
      "**Webmux pickup — branch `eng-200-oneshot`**\n" +
      "\n" +
      "- Picked up: 2026-05-20T12:34:56.789Z",
    );
  });
});
