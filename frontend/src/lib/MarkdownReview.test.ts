// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ sendWorktreePrompt: vi.fn() }));
const toast = vi.hoisted(() => ({ show: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("./toast-context", () => ({ getToastController: () => toast }));

import MarkdownReview from "./MarkdownReview.svelte";
import { sendWorktreePrompt } from "./api";
import { markdownReviewStorageKey, unsavedDrafts } from "./markdown-review-storage";
import type { WorktreeArtifact } from "./types";

const artifact: WorktreeArtifact = {
  id: "a1",
  path: "/wt/docs/plan.md",
  title: "Plan",
  kind: "markdown",
  url: "http://localhost/?artifact=a1",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  exists: true,
  mtimeMs: 1,
  size: 1,
};
const target = { project: "p", worktreeId: "wt-1", documentId: "a1" };
const DOC =
  "# Authentication\n\nWe will store tokens in **localStorage** for now.\n\n## Database\n\nAll records migrate.";

function renderReview(source = DOC): ReturnType<typeof render> {
  return render(MarkdownReview, { props: { project: "p", worktreeId: "wt-1", artifact, source } });
}

/** Selects `quote` in the rendered document, as a reviewer dragging over it would. */
function select(quote: string): void {
  const root = screen.getByTestId("artifact-markdown");
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.textContent?.indexOf(quote) ?? -1;
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + quote.length);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return;
  }
  throw new Error(`"${quote}" is not in a single text node`);
}

async function addComment(quote: string, text: string): Promise<void> {
  select(quote);
  await fireEvent.click(await screen.findByRole("button", { name: "Add comment" }));
  const box = screen.getByRole("textbox", { name: "Comment" });
  await fireEvent.input(box, { target: { value: text } });
  await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
}

function stored(): unknown {
  return JSON.parse(localStorage.getItem(markdownReviewStorageKey(target)) ?? "null");
}

describe("MarkdownReview", () => {
  beforeEach(() => {
    vi.mocked(sendWorktreePrompt).mockReset();
    vi.clearAllMocks();
    localStorage.clear();
    unsavedDrafts.clear();
  });

  afterEach(() => {
    cleanup();
    document.getSelection()?.removeAllRanges();
  });

  it("adds comments from a selection and restores them on reopen", async () => {
    renderReview();
    expect(screen.getByText("Select text to leave a comment for the agent.")).toBeTruthy();
    await addComment("store tokens", "Use HTTP-only cookies?");
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(screen.getByRole("button", { name: "1 comment" })).toBeTruthy();
    expect(stored()).toMatchObject({
      comments: [{ anchor: { quote: "store tokens" }, text: "Use HTTP-only cookies?" }],
    });

    cleanup();
    renderReview();
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    expect(screen.getByText("Use HTTP-only cookies?")).toBeTruthy();
  });

  it("edits and deletes a comment from the list, and Escape cancels an edit", async () => {
    renderReview();
    await addComment("store tokens", "First");
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const box = screen.getByRole("textbox", { name: "Comment" });
    await fireEvent.input(box, { target: { value: "Discarded" } });
    await fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(screen.getByText("First")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "Second" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Second")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Delete comment 1" }));
    expect(screen.getByText("Select text to leave a comment for the agent.")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("keeps comments attached and the open editor intact when the document changes", async () => {
    const view = renderReview();
    await addComment("store tokens", "Cookies?");
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "Half typed" } });

    await view.rerender({ source: `Intro paragraph.\n\n${DOC}` });
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Half typed");
    expect(screen.queryByText("Passage changed")).toBeNull();
  });

  it("flags a vanished passage and sends its original quote only when asked", async () => {
    vi.mocked(sendWorktreePrompt).mockResolvedValue({ ok: true, delivery: "typed" });
    const view = renderReview();
    await addComment("All records migrate.", "How do we recover?");
    await view.rerender({ source: "# Authentication\n\nRewritten." });
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    expect(screen.getByText("Passage changed")).toBeTruthy();
    const sendButton = screen.getByRole("button", { name: "Send 1 comment to agent" });
    expect(sendButton).toHaveProperty("disabled", true);

    await fireEvent.click(screen.getByRole("checkbox"));
    expect(sendButton).toHaveProperty("disabled", false);
    await fireEvent.click(sendButton);
    expect(vi.mocked(sendWorktreePrompt).mock.calls[0][2].text).toContain(
      "[no longer in the file]\n```\nAll records migrate.\n```",
    );
  });

  it("reattaches a changed comment to a new selection", async () => {
    const view = renderReview();
    await addComment("All records migrate.", "How do we recover?");
    await view.rerender({ source: "# Authentication\n\nOnly new records migrate." });
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Reattach" }));
    select("new records");
    await fireEvent.click(await screen.findByRole("button", { name: "Reattach here" }));
    expect(screen.queryByText("Passage changed")).toBeNull();
    expect(stored()).toMatchObject({ comments: [{ anchor: { quote: "new records" }, text: "How do we recover?" }] });
  });

  it("sends the whole review once, then clears only what was sent", async () => {
    let resolve: (value: { ok: true; delivery: "queued" }) => void = () => {};
    vi.mocked(sendWorktreePrompt).mockReturnValue(new Promise((done) => (resolve = done)));
    renderReview();
    await addComment("All records migrate.", "Recovery?");
    await addComment("store tokens", "Cookies?");
    const instruction = screen.getByRole("textbox", { name: "Overall instruction" });
    await fireEvent.input(instruction, { target: { value: "Revise the plan only." } });
    const sendButton = screen.getByRole("button", { name: "Send 2 comments to agent" });
    await fireEvent.keyDown(instruction, { key: "Enter", metaKey: true });
    await fireEvent.click(sendButton);
    expect(sendWorktreePrompt).toHaveBeenCalledTimes(1);
    const [project, worktreeId, body] = vi.mocked(sendWorktreePrompt).mock.calls[0];
    expect([project, worktreeId, body.mode]).toEqual(["p", "wt-1", "queue"]);
    expect(body.text).toBe(
      [
        "Revise the plan only.",
        "Comments on /wt/docs/plan.md (line numbers are for the file as it is now):",
        "[L3]\n```\nstore tokens\n```\n\nCookies?",
        "[L7]\n```\nAll records migrate.\n```\n\nRecovery?",
      ].join("\n\n"),
    );

    resolve({ ok: true, delivery: "queued" });
    await waitFor(() => expect(screen.getByText("Select text to leave a comment for the agent.")).toBeTruthy());
    expect(toast.success).toHaveBeenCalledWith("Queued for the agent");
    expect(stored()).toBeNull();
  });

  it("keeps an open editor's text when another comment is chosen", async () => {
    renderReview();
    await addComment("store tokens", "First");
    await addComment("All records migrate.", "Second");
    await fireEvent.click(screen.getByRole("button", { name: "2 comments" }));
    const [editFirst, editSecond] = screen.getAllByRole("button", { name: "Edit" });
    await fireEvent.click(editFirst);
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "Unsaved" } });
    await fireEvent.click(editSecond);
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Unsaved");
  });

  it("keeps a comment changed while its review was being sent", async () => {
    let resolve: (value: { ok: true; delivery: "typed" }) => void = () => {};
    vi.mocked(sendWorktreePrompt).mockReturnValue(new Promise((done) => (resolve = done)));
    renderReview();
    await addComment("store tokens", "Before");
    await fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to agent" }));
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "After" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    resolve({ ok: true, delivery: "typed" });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(stored()).toMatchObject({ comments: [{ text: "After" }] });
  });

  it("keeps the review after a failed send so it can be retried", async () => {
    vi.mocked(sendWorktreePrompt).mockRejectedValueOnce(new Error("Agent not running"));
    renderReview();
    await addComment("store tokens", "Cookies?");
    await fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to agent" }));
    expect(await screen.findByText("Agent not running")).toBeTruthy();
    expect(stored()).toMatchObject({ comments: [{ text: "Cookies?" }] });

    vi.mocked(sendWorktreePrompt).mockResolvedValueOnce({ ok: true, delivery: "started" });
    await fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to agent" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Sent to the agent"));
    expect(sendWorktreePrompt).toHaveBeenCalledTimes(2);
  });
});
