import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CiCheck, PrEntry } from "./types";

vi.mock("./api", () => {
  const client = { fetchCiLogs: vi.fn() };
  return {
    projectApi: vi.fn(() => client),
    sendWorktreePrompt: vi.fn(async () => ({ ok: true, delivery: "typed" })),
  };
});

import CiPanel from "./CiPanel.svelte";
import { projectApi, sendWorktreePrompt } from "./api";

const api = projectApi("myproject");

function check(name: string, status: CiCheck["status"], jobId: number | null): CiCheck {
  return { name, status, jobId, url: `https://github.com/org/repo/${name}` };
}

function prWith(ciChecks: CiCheck[], repo = ""): PrEntry {
  return {
    repo,
    number: 7,
    state: "open",
    isDraft: false,
    reviewDecision: "none",
    url: "https://github.com/org/repo/pull/7",
    updatedAt: "2026-01-01T00:00:00Z",
    ciStatus: "failed",
    ciChecks,
    comments: [],
  };
}

function renderPanel(pr: PrEntry): ReturnType<typeof render<typeof CiPanel>> {
  return render(CiPanel, { props: { project: "myproject", pr, worktreeId: "wt-ci", onclose: vi.fn() } });
}

describe("CiPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(sendWorktreePrompt).mockResolvedValue({ ok: true, delivery: "typed" });
    vi.mocked(api.fetchCiLogs).mockImplementation(async ({ params }) => ({
      logs: `log of ${params.jobId}\n##[error]boom ${params.jobId}`,
    }));
  });
  afterEach(cleanup);

  it("opens the log of each failed check, and folds the passed ones", async () => {
    renderPanel(prWith([check("lint", "success", 1), check("types", "failed", 2), check("e2e", "pending", 3)], "api"));

    expect(await screen.findByLabelText("Log of types")).toHaveTextContent("log of 2 boom 2");
    expect(screen.getByText("1 passed").closest("details")).not.toHaveAttribute("open");
    expect(api.fetchCiLogs).toHaveBeenCalledTimes(1);
    expect(api.fetchCiLogs).toHaveBeenCalledWith({ params: { jobId: 2 }, query: { repo: "api" } });
  });

  it("follows the checks of the PR, loading a re-run's log but none twice", async () => {
    const { rerender } = renderPanel(prWith([check("types", "failed", 2), check("e2e", "pending", 3)]));
    await screen.findByLabelText("Log of types");

    await rerender({ pr: prWith([check("types", "failed", 2), check("e2e", "failed", 3)]) });
    expect(await screen.findByLabelText("Log of e2e")).toHaveTextContent("boom 3");
    expect(api.fetchCiLogs).toHaveBeenCalledTimes(2);

    await rerender({ pr: prWith([check("types", "failed", 12), check("e2e", "success", 13)]) });
    await waitFor(() => expect(screen.getByLabelText("Log of types")).toHaveTextContent("boom 12"));
    expect(screen.queryByLabelText("Log of e2e")).toBeNull();
  });

  it("asks the agent to fix one check, then the others together", async () => {
    renderPanel(prWith([check("types", "failed", 2), check("unit", "failed", 3), check("e2e", "failed", 4)]));
    const card = screen.getByRole("article", { name: "types" });
    await fireEvent.click(await within(card).findByRole("button", { name: "Ask agent to fix" }));

    expect(sendWorktreePrompt).toHaveBeenLastCalledWith(
      "myproject",
      "wt-ci",
      expect.objectContaining({ text: "Check: types\nLogs:\nlog of 2\n##[error]boom 2" }),
    );
    expect(await within(card).findByText("Sent to the agent")).toBeInTheDocument();

    await fireEvent.click(await screen.findByRole("button", { name: "Ask agent to fix all 2" }));
    const { text } = vi.mocked(sendWorktreePrompt).mock.lastCall![2];
    expect(text).toContain("boom 3");
    expect(text).toContain("boom 4");
    expect(text).not.toContain("boom 2");
  });

  it("shows a failure to reach the agent once, and lets it be retried", async () => {
    vi.mocked(sendWorktreePrompt).mockRejectedValue(new Error("no agent"));
    renderPanel(prWith([check("types", "failed", 2), check("unit", "failed", 3)]));
    await fireEvent.click(await screen.findByRole("button", { name: "Ask agent to fix all 2" }));

    expect(await screen.findAllByText("no agent")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Ask agent to fix all 2" })).toBeEnabled();
  });

  it("retries a log that failed to load, and links to checks that have none", async () => {
    vi.mocked(api.fetchCiLogs).mockRejectedValueOnce(new Error("HTTP 502"));
    renderPanel(prWith([check("types", "failed", 2), check("deploy", "failed", null)]));

    expect(await screen.findByText("HTTP 502")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Log of types")).toHaveTextContent("boom 2");

    const deploy = screen.getByRole("article", { name: "deploy" });
    expect(deploy).toHaveTextContent("its log is not available here");
    expect(within(deploy).getByRole("link")).toHaveAttribute("href", "https://github.com/org/repo/deploy");
  });
});
