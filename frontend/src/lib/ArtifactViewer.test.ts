// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  fetchWorktreeArtifacts: vi.fn(),
  fetchWorktreeArtifactContent: vi.fn(),
}));

vi.mock("./clipboard", () => ({ copyToClipboard: vi.fn() }));

import ArtifactViewer from "./ArtifactViewer.svelte";
import ArtifactViewerDialog from "./ArtifactViewerDialog.svelte";
import { copyToClipboard } from "./clipboard";
import { fetchWorktreeArtifactContent, fetchWorktreeArtifacts } from "./api";
import type { WorktreeArtifact } from "./types";

const originalShowModal = HTMLDialogElement.prototype.showModal;
const originalClose = HTMLDialogElement.prototype.close;

function artifact(overrides: Partial<WorktreeArtifact> = {}): WorktreeArtifact {
  return {
    id: "a1",
    path: "/tmp/wt/doc.md",
    title: "My doc",
    kind: "markdown",
    url: "http://localhost:5111/?artifact=a1#proj/main",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    exists: true,
    mtimeMs: 100,
    size: 10,
    ...overrides,
  };
}

function renderViewer(a: WorktreeArtifact, extra: Record<string, unknown> = {}): ReturnType<typeof render> {
  return render(ArtifactViewer, {
    props: {
      project: "p",
      worktreeId: "wt-1",
      artifact: a,
      sshHost: "",
      ide: "cursor",
      onclose: vi.fn(),
      ...extra,
    },
  });
}

describe("ArtifactViewer", () => {
  beforeEach(() => {
    vi.mocked(fetchWorktreeArtifacts).mockReset().mockResolvedValue([]);
    vi.mocked(fetchWorktreeArtifactContent).mockReset();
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
    vi.unstubAllGlobals();
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  });

  it("renders sanitized markdown", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({
      content: "# Hello\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>",
      mtimeMs: 100,
    });
    renderViewer(artifact());
    const body = await screen.findByTestId("artifact-markdown");
    expect(body.querySelector("h1")?.textContent).toBe("Hello");
    expect(body.innerHTML).not.toContain("<script");
    expect(body.innerHTML).not.toContain("onerror");
    expect(fetchWorktreeArtifactContent).toHaveBeenCalledWith("p", "wt-1", "a1");
  });

  it("offers review comments on markdown only", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "# Hello", mtimeMs: 100 });
    renderViewer(artifact());
    expect(await screen.findByText("Select text to leave a comment for the agent.")).toBeInTheDocument();
    cleanup();
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "plain", mtimeMs: 100 });
    renderViewer(artifact({ kind: "text", path: "/tmp/wt/a.txt" }));
    await screen.findByText("plain");
    expect(screen.queryByText("Select text to leave a comment for the agent.")).toBeNull();
  });

  it("renders html in a script-only sandboxed iframe", async () => {
    const html = "<h1>hi</h1><script>1</script>";
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: html, mtimeMs: 100 });
    renderViewer(artifact({ kind: "html", path: "/tmp/wt/a.html" }));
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
    renderViewer(artifact({ kind: "text", path: "/tmp/wt/a.txt" }));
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
    renderViewer(artifact());
    expect(await screen.findByText("File is gone")).toBeInTheDocument();
  });

  describe("polling", () => {
    async function flush(ms: number): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    }

    it("refetches content when the polled mtime changes", async () => {
      vi.useFakeTimers();
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v1", mtimeMs: 100 });
      renderViewer(artifact({ kind: "text" }));
      await flush(0);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(1);

      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact({ kind: "text", mtimeMs: 200 })]);
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v2", mtimeMs: 200 });
      await flush(2000);
      expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(1);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(2);
      expect(document.querySelector("pre")?.textContent).toBe("v2");
    });

    it("previews images and releases their object URLs on refresh and close", async () => {
      vi.useFakeTimers();
      const createObjectURL = vi.fn().mockReturnValueOnce("blob:old").mockReturnValueOnce("blob:new");
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
      const image = artifact({ kind: "image", title: "Screenshot", path: "/tmp/wt/screenshot.png" });
      const first = new Blob(["first"], { type: "image/png" });
      const second = new Blob(["second"], { type: "image/png" });
      vi.mocked(fetchWorktreeArtifactContent)
        .mockResolvedValueOnce({ content: first, mtimeMs: 100 })
        .mockResolvedValueOnce({ content: second, mtimeMs: 200 });
      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([{ ...image, mtimeMs: 200 }]);
      const viewer = renderViewer(image);
      await flush(0);
      expect(screen.getByRole("img", { name: "Screenshot" })).toHaveAttribute("src", "blob:old");
      expect(screen.queryByTitle("Copy content")).toBeNull();
      expect(createObjectURL).toHaveBeenCalledWith(first);

      await flush(2000);
      expect(screen.getByRole("img", { name: "Screenshot" })).toHaveAttribute("src", "blob:new");
      expect(createObjectURL).toHaveBeenCalledWith(second);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:old");
      viewer.unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:new");
    });

    it("does not refetch when the mtime is unchanged", async () => {
      vi.useFakeTimers();
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "v1", mtimeMs: 100 });
      renderViewer(artifact({ kind: "text" }));
      await flush(0);

      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact({ kind: "text", mtimeMs: 100 })]);
      await flush(4000);
      expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(2);
      expect(fetchWorktreeArtifactContent).toHaveBeenCalledTimes(1);
    });
  });

  it("shows open-in-IDE and copy-path actions without reload or remove", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "x", mtimeMs: 100 });
    renderViewer(artifact());
    await screen.findByTestId("artifact-markdown");
    const open = screen.getByRole("link", { name: /^Open in / });
    expect(open.getAttribute("href")).toContain("/tmp/wt/doc.md");
    expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("disables copy content until content is loaded", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockRejectedValue(new Error("File is gone"));
    renderViewer(artifact());
    await screen.findByText("File is gone");
    expect(screen.getByTitle("Copy content")).toBeDisabled();
  });

  it("copies content and path with a temporary confirmation on the clicked button only", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "# raw", mtimeMs: 100 });
    renderViewer(artifact());
    await screen.findByTestId("artifact-markdown");
    vi.useFakeTimers();

    await fireEvent.click(screen.getByTitle("Copy content"));
    expect(copyToClipboard).toHaveBeenCalledWith("# raw");
    expect(screen.getByTitle("Copy content")).toHaveTextContent("Copied");
    expect(screen.getByTitle("Copy path")).toHaveTextContent("Copy path");

    await fireEvent.click(screen.getByTitle("Copy path"));
    expect(copyToClipboard).toHaveBeenCalledWith("/tmp/wt/doc.md");
    expect(screen.getByTitle("Copy path")).toHaveTextContent("Copied");
    expect(screen.getByTitle("Copy content")).toHaveTextContent("Copy content");

    await vi.advanceTimersByTimeAsync(1600);
    expect(screen.getByTitle("Copy path")).toHaveTextContent("Copy path");
  });

  it("closes from its Close button", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "x", mtimeMs: 100 });
    const onclose = vi.fn();
    renderViewer(artifact(), { onclose });
    await screen.findByTestId("artifact-markdown");
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("renders inside a modal dialog for mobile", async () => {
    vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "x", mtimeMs: 100 });
    render(ArtifactViewerDialog, {
      props: { project: "p", worktreeId: "wt-1", artifact: artifact(), sshHost: "", ide: "cursor", onclose: vi.fn() },
    });
    await screen.findByTestId("artifact-markdown");
    expect(document.querySelector("dialog")?.open).toBe(true);
  });
});
