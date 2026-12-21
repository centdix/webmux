// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ResizeHandle from "./ResizeHandle.svelte";

function renderHandle(direction: 1 | -1, oncommit = vi.fn(), axis: "x" | "y" = "x"): HTMLElement {
  render(ResizeHandle, { props: { size: 300, min: 200, max: 400, axis, direction, label: "Resize", oncommit } });
  return screen.getByRole("separator", { name: "Resize" });
}

describe("ResizeHandle", () => {
  afterEach(cleanup);

  it("widens a left column when dragged right and commits on release", async () => {
    const oncommit = vi.fn();
    const handle = renderHandle(1, oncommit);
    await fireEvent.pointerDown(handle, { clientX: 500 });
    expect(screen.getByTestId("resize-overlay")).toBeInTheDocument();
    expect(document.body).toHaveClass("select-none");
    await fireEvent.pointerMove(window, { clientX: 550 });
    expect(handle.getAttribute("aria-valuenow")).toBe("350");
    expect(oncommit).not.toHaveBeenCalled();
    await fireEvent.pointerUp(window);
    expect(oncommit).toHaveBeenCalledWith(350);
    expect(screen.queryByTestId("resize-overlay")).toBeNull();
    expect(document.body).not.toHaveClass("select-none");
  });

  it("widens a right column when dragged left, within its bounds", async () => {
    const oncommit = vi.fn();
    const handle = renderHandle(-1, oncommit);
    await fireEvent.pointerDown(handle, { clientX: 500 });
    await fireEvent.pointerMove(window, { clientX: 300 });
    await fireEvent.pointerUp(window);
    expect(oncommit).toHaveBeenCalledWith(400);
  });

  it("grows a bottom section when dragged up", async () => {
    const oncommit = vi.fn();
    const handle = renderHandle(-1, oncommit, "y");
    expect(handle).toHaveAttribute("aria-orientation", "horizontal");
    await fireEvent.pointerDown(handle, { clientY: 500 });
    await fireEvent.pointerMove(window, { clientY: 450 });
    expect(handle).toHaveAttribute("aria-valuenow", "350");
    await fireEvent.pointerUp(window);
    expect(oncommit).toHaveBeenCalledWith(350);
  });

  it("uses up and down instead of left and right for a horizontal divider", async () => {
    const oncommit = vi.fn();
    const handle = renderHandle(-1, oncommit, "y");
    await fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(oncommit).not.toHaveBeenCalled();
    await fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(oncommit).toHaveBeenLastCalledWith(310);
    await fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(oncommit).toHaveBeenLastCalledWith(300);
  });

  it("resizes with the arrow keys in the column's direction", async () => {
    const oncommit = vi.fn();
    const handle = renderHandle(-1, oncommit);
    await fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(oncommit).toHaveBeenLastCalledWith(310);
    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(oncommit).toHaveBeenLastCalledWith(300);
  });
});
