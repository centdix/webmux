import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { ComponentProps } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJiraIssue } from "../test-fixtures/jira";
import JiraPanel from "./JiraPanel.svelte";
import type { JiraIssue, JiraIssuesResponse } from "./types";

function ready(...issues: JiraIssue[]): JiraIssuesResponse {
  return { availability: "ready", issues };
}

function renderPanel(props: Partial<ComponentProps<typeof JiraPanel>> = {}) {
  const callbacks = { onretry: vi.fn(), onassign: vi.fn(), onselect: vi.fn() };
  render(JiraPanel, {
    props: {
      projectName: "webmux",
      response: undefined,
      error: null,
      loading: false,
      collapsed: false,
      ...callbacks,
      ...props,
    },
  });
  return callbacks;
}

const LOGIN = createJiraIssue("ENG-123", "Fix login");
const UPLOAD = createJiraIssue("WEB2-45", "Resume upload", {
  status: { name: "To Do", category: "new" },
  priority: null,
});

describe("JiraPanel", () => {
  afterEach(cleanup);

  it("lists the tickets in the server's order, with their key, status, priority and link", () => {
    renderPanel({ response: ready(UPLOAD, LOGIN) });

    expect(screen.getByRole("button", { name: /^Jira \(2\) · webmux/ })).toBeInTheDocument();
    const links = screen.getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["WEB2-45", UPLOAD.url],
      ["ENG-123", LOGIN.url],
    ]);
    expect(screen.getByText("To Do")).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getAllByText("High")).toHaveLength(1);
  });

  it("filters by key or title", async () => {
    renderPanel({ response: ready(UPLOAD, LOGIN) });
    const search = screen.getByPlaceholderText("Search issues…");

    await fireEvent.input(search, { target: { value: "eng-123" } });
    expect(screen.getByText("Fix login")).toBeInTheDocument();
    expect(screen.queryByText("Resume upload")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Jira \(1\/2\)/ })).toBeInTheDocument();

    await fireEvent.input(search, { target: { value: "upload" } });
    expect(screen.getByText("Resume upload")).toBeInTheDocument();
    expect(screen.queryByText("Fix login")).not.toBeInTheDocument();
  });

  it("tells loading, no tickets and a failed load apart, folded or not", async () => {
    renderPanel();
    expect(screen.getByText("Loading your Jira tickets…")).toBeInTheDocument();
    cleanup();

    renderPanel({ response: ready() });
    expect(screen.getByText("No open Jira tickets assigned to you right now.")).toBeInTheDocument();
    cleanup();

    const { onretry } = renderPanel({ error: "Jira search failed: timeout", collapsed: true });
    const header = screen.getByRole("button", { name: /^Jira \(failed\) · webmux/ });
    expect(screen.queryByText("Jira search failed: timeout")).not.toBeInTheDocument();
    await fireEvent.click(header);
    expect(screen.getByText("Jira search failed: timeout")).toBeInTheDocument();
    expect(screen.queryByText(/No open Jira tickets/)).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onretry).toHaveBeenCalledOnce();
  });

  it("keeps the tickets it has when a refresh fails", () => {
    renderPanel({ response: ready(LOGIN), error: "Jira search failed", loading: true });

    expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled();
    expect(screen.getByText("Fix login")).toBeInTheDocument();
  });

  it.each([
    ["missing_cli", /^Install Atlassian's acli on the webmux server, then run acli jira auth login --web as the user/],
    ["unauthenticated", /^The webmux server is not signed in to Jira\. Run acli jira auth login --web as the user/],
  ] as const)("explains how to recover from %s", async (availability, guidance) => {
    const { onretry } = renderPanel({ response: { availability, issues: [] } });

    const button = screen.getByRole("button", { name: "Check again" });
    expect(button.parentElement?.querySelector("p")?.textContent?.replace(/\s+/g, " ").trim()).toMatch(guidance);
    expect(screen.queryByPlaceholderText("Search issues…")).not.toBeInTheDocument();
    await fireEvent.click(button);
    expect(onretry).toHaveBeenCalledOnce();
  });

  it("hands over the ticket to implement or open, named as a Jira one", async () => {
    const { onassign, onselect } = renderPanel({ response: ready(LOGIN) });

    await fireEvent.click(screen.getByRole("button", { name: "Implement" }));
    expect(onassign).toHaveBeenCalledWith(expect.objectContaining({ provider: "jira", key: "ENG-123" }));
    expect(onselect).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByText("Fix login"));
    expect(onselect).toHaveBeenCalledWith(expect.objectContaining({ provider: "jira", key: "ENG-123" }));
  });
});
