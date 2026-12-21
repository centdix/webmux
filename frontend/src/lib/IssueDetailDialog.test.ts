// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJiraIssue } from "../test-fixtures/jira";
import { fromJiraIssue } from "./issues";
import IssueDetailDialog from "./IssueDetailDialog.svelte";
import type { JiraIssue } from "./types";

function renderTicket(overrides: Partial<JiraIssue>): HTMLElement {
  render(IssueDetailDialog, {
    props: {
      issue: fromJiraIssue(createJiraIssue("ENG-123", "Fix login", overrides)),
      onassign: vi.fn(),
      onclose: vi.fn(),
    },
  });
  return screen.getByRole("dialog");
}

describe("IssueDetailDialog", () => {
  // jsdom has no modal dialogs.
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement): void {
      this.open = true;
    };
  });
  afterEach(cleanup);

  it("shows a Jira ticket's status, priority and link, and renders its Markdown description", () => {
    const dialog = within(
      renderTicket({ description: "See the [report](https://example.com/42).\n\n- Clear the `cookie`\n" }),
    );

    expect(dialog.getByText("Jira")).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "ENG-123" })).toHaveAttribute(
      "href",
      "https://example.atlassian.net/browse/ENG-123",
    );
    expect(dialog.getByText("In Progress")).toBeInTheDocument();
    expect(dialog.getByText("· High")).toBeInTheDocument();
    const report = dialog.getByRole("link", { name: "report" });
    expect(report).toHaveAttribute("href", "https://example.com/42");
    expect(report).toHaveAttribute("target", "_blank");
    expect(dialog.getByRole("listitem")).toHaveTextContent("Clear the cookie");
  });

  it("shows a ticket without priority or description", () => {
    const dialog = within(renderTicket({ priority: null }));

    expect(dialog.getByText("No description")).toBeInTheDocument();
    expect(dialog.queryByText(/^·/)).not.toBeInTheDocument();
  });
});
