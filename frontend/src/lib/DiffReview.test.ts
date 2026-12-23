// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ sendWorktreePrompt: vi.fn() }));

import DiffReview from "./DiffReview.svelte";
import { sendWorktreePrompt } from "./api";
import { unsavedDrafts } from "./markdown-review-storage";

const HEADER = "diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n";
const DIFF = `${HEADER}@@ -1,4 +1,4 @@
 one
-two <b>
+TWO <b>
 three
 four
@@ -20,2 +20,3 @@
 twenty
+added
 last
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
index 1111111..0000000
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-first
-second
`;

function renderDiff(diff = DIFF): ReturnType<typeof render> {
  return render(DiffReview, {
    props: {
      project: "p",
      worktreeId: "wt-1",
      documentId: "diff:uncommitted",
      subject: "the uncommitted changes (git diff HEAD)",
      diff,
      truncated: false,
    },
  });
}

function lineCell(content: string, selector: string): Element {
  const row = [...document.querySelectorAll("tr")].find(
    (tr) => tr.querySelector(".d2h-code-line-ctn")?.textContent === content,
  );
  const cell = row?.querySelector(selector);
  if (!cell) throw new Error(`no line "${content}"`);
  return cell;
}

async function press(content: string, shiftKey = false): Promise<void> {
  await fireEvent.pointerDown(lineCell(content, ".d2h-code-linenumber"), { shiftKey });
}

async function clickLine(content: string, shiftKey = false): Promise<void> {
  await press(content, shiftKey);
  await fireEvent.pointerUp(window);
}

/** Drags from a line number over the code of other lines, without releasing. */
async function dragOver(from: string, ...over: string[]): Promise<void> {
  await press(from);
  for (const content of over) await fireEvent.pointerOver(lineCell(content, ".d2h-code-line-ctn"));
}

async function saveText(text: string): Promise<void> {
  const box = screen.getByRole("textbox", { name: "Comment" });
  await fireEvent.input(box, { target: { value: text } });
  await fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
}

async function sentText(): Promise<string> {
  await fireEvent.click(screen.getByRole("button", { name: /^Send \d+ comments? to agent$/ }));
  return vi.mocked(sendWorktreePrompt).mock.calls[0][2].text;
}

describe("DiffReview", () => {
  beforeEach(() => {
    vi.mocked(sendWorktreePrompt).mockReset().mockResolvedValue({ ok: true, delivery: "typed" });
    localStorage.clear();
    unsavedDrafts.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(cleanup);

  it("sends comments in diff order with their file, lines and quoted changes", async () => {
    renderDiff();
    await clickLine("second");
    await saveText("Why remove this?");
    await clickLine("two <b>");
    await clickLine("three", true);
    await saveText("Keep it lowercase");

    expect(await sentText()).toBe(
      [
        "Comments on the uncommitted changes (git diff HEAD):",
        "src/a.ts [L2-3]\n```diff\n-two <b>\n+TWO <b>\n three\n```\n\nKeep it lowercase",
        "gone.ts [deleted, was L2]\n```diff\n-second\n```\n\nWhy remove this?",
      ].join("\n\n"),
    );
    expect(await screen.findByText(/^Click a line number/)).toBeTruthy();
  });

  it("sends with Ctrl+Enter once no comment is being written, not with the press that saved the last one", async () => {
    renderDiff();
    await clickLine("one");
    await saveText("First");
    const diffArea = document.activeElement;
    if (!diffArea) throw new Error("nothing is focused");
    await fireEvent.keyDown(diffArea, { key: "Enter", ctrlKey: true, repeat: true });
    await clickLine("four");
    await fireEvent.keyDown(diffArea, { key: "Enter", ctrlKey: true });
    await saveText("Second");
    expect(sendWorktreePrompt).not.toHaveBeenCalled();

    await fireEvent.keyDown(diffArea, { key: "Enter", ctrlKey: true });
    expect(sendWorktreePrompt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendWorktreePrompt).mock.calls[0][2].text).toMatch(/First[^]*Second/);
  });

  it("comments on the lines dragged across, in either direction, once released", async () => {
    renderDiff();
    await dragOver("three", "TWO <b>", "one", "two <b>");
    expect(document.querySelectorAll("tr.diff-active")).toHaveLength(3);
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    await fireEvent.pointerUp(document.body);
    expect(screen.getByText("src/a.ts [L2-3]")).toBeTruthy();
    expect(document.querySelector("blockquote")).toBeNull();
    await saveText("Why?");
    expect(await sentText()).toContain("src/a.ts [L2-3]\n```diff\n-two <b>\n+TWO <b>\n three\n```\n\nWhy?");
  });

  it("stops a drag at the edge of its hunk", async () => {
    renderDiff();
    await dragOver("three", "last");
    await fireEvent.pointerUp(window);
    expect(screen.getByText("src/a.ts [L3-4]")).toBeTruthy();
    await dragOver("last", "one");
    await fireEvent.pointerUp(window);
    expect(screen.getByText("src/a.ts [L20-22]")).toBeTruthy();
  });

  it("ignores cancelled drags, other buttons and presses on the code", async () => {
    renderDiff();
    await dragOver("one", "three");
    await fireEvent.pointerCancel(window);
    await fireEvent.pointerUp(window);
    await fireEvent.pointerDown(lineCell("one", ".d2h-code-linenumber"), { button: 2 });
    await fireEvent.pointerUp(window);
    await fireEvent.pointerDown(lineCell("one", ".d2h-code-line-ctn"));
    await fireEvent.pointerUp(window);
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(document.querySelector("tr.diff-active")).toBeNull();
  });

  it("keeps a saved comment on its lines, and quotes them once they left the diff", async () => {
    renderDiff();
    await clickLine("added");
    await saveText("Explain");
    await fireEvent.click(screen.getByRole("button", { name: "Edit comment 1" }));
    await clickLine("last");
    expect(screen.getByText("src/a.ts [L21]")).toBeTruthy();
    cleanup();
    renderDiff(DIFF.replace("+added", "+changed"));
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(document.querySelector("blockquote")?.textContent).toContain("+added");
  });

  it("moves and extends the open comment without losing its text, within one hunk", async () => {
    renderDiff();
    await clickLine("one");
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "Half typed" } });
    await clickLine("four");
    await clickLine("three", true);
    expect(screen.getByText("src/a.ts [L3-4]")).toBeTruthy();
    await clickLine("added", true);
    expect(screen.getByText("src/a.ts [L21]")).toBeTruthy();
    await clickLine("last", true);
    expect(screen.getByText("src/a.ts [L21-22]")).toBeTruthy();
    await dragOver("one", "three");
    await fireEvent.pointerUp(window);
    expect(screen.getByText("src/a.ts [L1-3]")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Half typed");
  });

  it("finds restored comments at their new lines", async () => {
    renderDiff();
    await clickLine("added");
    await saveText("Explain");
    cleanup();
    renderDiff(`${HEADER}@@ -30,2 +40,3 @@\n twenty\n+added\n last\n`);
    expect(await sentText()).toContain("src/a.ts [L41]\n```diff\n+added\n```\n\nExplain");
  });

  it("flags a line that changed, even when it only got longer, and reattaches it", async () => {
    renderDiff();
    await clickLine("added");
    await saveText("Explain");
    cleanup();
    renderDiff(DIFF.replace("+added", "+added more"));
    expect(screen.getByRole("button", { name: "Send 1 comment to agent" })).toHaveProperty("disabled", true);
    await fireEvent.click(screen.getByRole("button", { name: "1 comment" }));
    expect(screen.getByText("src/a.ts [no longer in the diff]")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Reattach" }));
    await clickLine("added more");
    await clickLine("last", true);
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Explain");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await sentText()).toContain("src/a.ts [L21-22]\n```diff\n+added more\n last\n```\n\nExplain");
  });

  it("fences lines that contain a fence themselves", async () => {
    renderDiff(`${HEADER}@@ -1 +1,2 @@\n same\n+\`\`\`ts\n`);
    await clickLine("```ts");
    await saveText("Why?");
    expect(await sentText()).toContain("````diff\n+```ts\n````\n\nWhy?");
  });

  it("tells identical hunks of one file apart", async () => {
    const hunks = [10, 50, 90].map((line) => `@@ -${line},2 +${line},3 @@\n {\n+  x\n }\n`).join("");
    renderDiff(HEADER + hunks);
    const cell = document.querySelectorAll(".d2h-ins.d2h-code-linenumber")[1];
    await fireEvent.pointerDown(cell);
    await fireEvent.pointerUp(window);
    expect(screen.getByText("src/a.ts [L51]")).toBeTruthy();
  });

  it("does not move a comment to another file that has the same lines", async () => {
    renderDiff(`${HEADER}@@ -1 +1,2 @@\n same\n+line\n`);
    await clickLine("line");
    await saveText("Here");
    cleanup();
    renderDiff(`${HEADER}@@ -1 +1,2 @@\n same\n+line\n`.replaceAll("a.ts", "b.ts"));
    expect(screen.getByRole("button", { name: "Send 1 comment to agent" })).toHaveProperty("disabled", true);
  });

  it("takes a new diff once a drag ends, without scrolling back to the open comment", async () => {
    const { rerender } = renderDiff();
    await dragOver("one", "two <b>");
    await rerender({ diff: DIFF.replace("@@ -1,4 +1,4 @@", "@@ -1,4 +1,5 @@\n+zero") });
    expect(screen.queryByText("zero")).toBeNull();
    await fireEvent.pointerUp(window);
    expect(screen.getByText("zero")).toBeTruthy();
    expect(screen.getByText("src/a.ts [L2]")).toBeTruthy();

    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await rerender({ diff: DIFF });
    expect(screen.getByText("src/a.ts [L1]")).toBeTruthy();
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();

    await clickLine("four", true);
    expect(screen.getByText("src/a.ts [L1-4]")).toBeTruthy();
  });

  it("does not render an unchanged diff again", async () => {
    const { rerender } = renderDiff();
    const cell = lineCell("one", ".d2h-code-linenumber");
    await rerender({ diff: `${DIFF}` });
    expect(lineCell("one", ".d2h-code-linenumber")).toBe(cell);
  });
});
