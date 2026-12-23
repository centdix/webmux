// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ sendWorktreePrompt: vi.fn() }));

import DiffReview from "./DiffReview.svelte";
import { sendWorktreePrompt } from "./api";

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

async function clickLine(content: string, shiftKey = false): Promise<void> {
  const row = [...document.querySelectorAll("tr")].find(
    (tr) => tr.querySelector(".d2h-code-line-ctn")?.textContent === content,
  );
  const cell = row?.querySelector(".d2h-code-linenumber");
  if (!cell) throw new Error(`no line "${content}"`);
  await fireEvent.click(cell, { shiftKey });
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
        "Please address these comments on the uncommitted changes (git diff HEAD):",
        "src/a.ts [L2-3]\n> -two <b>\n> +TWO <b>\n>  three\nKeep it lowercase",
        "gone.ts [deleted, was L2]\n> -second\nWhy remove this?",
      ].join("\n\n"),
    );
    expect(await screen.findByText(/^Click a line number/)).toBeTruthy();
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
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Half typed");
  });

  it("finds restored comments at their new lines", async () => {
    renderDiff();
    await clickLine("added");
    await saveText("Explain");
    cleanup();
    renderDiff(`${HEADER}@@ -30,2 +40,3 @@\n twenty\n+added\n last\n`);
    expect(await sentText()).toContain("src/a.ts [L41]\n> +added\nExplain");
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
    expect(await sentText()).toContain("src/a.ts [L21-22]\n> +added more\n>  last\nExplain");
  });

  it("tells identical hunks of one file apart", async () => {
    const hunks = [10, 50, 90].map((line) => `@@ -${line},2 +${line},3 @@\n {\n+  x\n }\n`).join("");
    renderDiff(HEADER + hunks);
    const cell = document.querySelectorAll(".d2h-ins.d2h-code-linenumber")[1];
    await fireEvent.click(cell);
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
});
