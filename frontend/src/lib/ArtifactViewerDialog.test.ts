// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  fetchWorktreeArtifacts: vi.fn(),
  fetchWorktreeArtifactContent: vi.fn(),
  deleteWorktreeArtifact: vi.fn(),
}));

import ArtifactViewerDialog from "./ArtifactViewerDialog.svelte";
import { deleteWorktreeArtifact, fetchWorktreeArtifactContent, fetchWorktreeArtifacts } from "./api";
import type { WorktreeArtifact } from "./types";

const originalShowModal = HTMLDialogElement.prototype.showModal;
const originalClose = HTMLDialogElement.prototype.close;

function artifact(overrides: Partial<WorktreeArtifact> = {}): WorktreeArtifact {
  return {
    id: "a1",
    path: "/tmp/wt/doc.md",
    title: "My doc",
    kind: "markdown",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    exists: true,
    mtimeMs: 100,
    size: 10,
    ...overrides,
  };
}

function renderDialog(a: WorktreeArtifact, extra: Record<string, unknown> = {}): ReturnType<typeof render> {
  return render(ArtifactViewerDialog, {
    props: {
      project: "p",
      worktreeId: "wt-1",
      artifact: a,
      sshHost: "",
      ide: "cursor",
      onremove: vi.fn(),
      onclose: vi.fn(),
      ...extra,
    },
  });
}


describe("ArtifactViewerDialog", () => {
  beforeEach(() => {
    vi.mocked(fetchWorktreeArtifacts).mockReset().mockResolvedValue([]);
    vi.mocked(fetchWorktreeArtifactContent).mockReset();
    vi.mocked(deleteWorktreeArtifact).mockReset();
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement): void {
      this.open = true;
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement): void {
      this.open = false;
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  });

  it("renders sanitized markdown", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({
      content: "# Hello\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>",
      mtimeMs: 100,
    });
    renderDialog(artifact());
    const body = await screen.findByTestId("artifact-markdown");
    expect(body.querySelector("h1")?.textContent).toBe("Hello");
    expect(body.innerHTML).not.toContain("<script");
    expect(body.innerHTML).not.toContain("onerror");
    expect(fetchWorktreeArtifactContent).toHaveBeenCalledWith("p", "wt-1", "a1");
  });

  it("renders html in a script-only sandboxed iframe", async () => {
    const html = "<h1>hi</h1><script>1</script>";
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: html, mtimeMs: 100 });
    renderDialog(artifact({ kind: "html", path: "/tmp/wt/a.html" }));
    const iframe = await waitFor(() => {
      const el = document.querySelector("iframe");
      expect(el).not.toBeNull();
      return el as HTMLIFrameElement;
    });
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("srcdoc")).toBe(html);
  });

  it("renders text in a pre", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "plain <b>text</b>", mtimeMs: 100 });
    renderDialog(artifact({ kind: "text", path: "/tmp/wt/a.txt" }));
    const pre = await waitFor(() => {
      const el = document.querySelector("pre");
      expect(el).not.toBeNull();
      return el as HTMLPreElement;
    });
    expect(pre.textContent).toBe("plain <b>text</b>");
    expect(pre.querySelector("b")).toBeNull();
  });

  it("shows the error when the content fetch fails", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockRejectedValue(new Error("File is gone"));
    renderDialog(artifact());
    expect(await screen.findByText("File is gone")).toBeInTheDocument();
  });

  describe("polling", () => {
    async function flush(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    }

    it("refetches content when the polled mtime changes", async () => {
      vi.useFakeTimers();
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v1", mtimeMs: 100 });
      renderDialog(artifact({ kind: "text" }));
      await flush(0);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(1);

      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact({ kind: "text", mtimeMs: 200 })]);
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v2", mtimeMs: 200 });
      await flush(2000);
      expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(1);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(2);
      expect(document.querySelector("pre")?.textContent).toBe("v2");
    });

    it("does not refetch when the mtime is unchanged", async () => {
      vi.useFakeTimers();
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v1", mtimeMs: 100 });
      renderDialog(artifact({ kind: "text" }));
      await flush(0);

      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact({ kind: "text", mtimeMs: 100 })]);
      await flush(4000);
      expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(2);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(1);
    });
  });

  it("removes the artifact then calls onremove and onclose", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "x", mtimeMs: 100 });
    vi.mocked(deleteWorktreeArtifact).mockResolvedValue(undefined);
    const onremove = vi.fn();
    const onclose = vi.fn();
    renderDialog(artifact(), { onremove, onclose });
    await screen.findByTestId("artifact-markdown");
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onclose).toHaveBeenCalled());
    expect(deleteWorktreeArtifact).toHaveBeenCalledWith("p", "wt-1", "a1");
    expect(onremove).toHaveBeenCalledWith("a1");
  });
});
