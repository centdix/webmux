import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ContextMenu from "./ContextMenu.svelte";

const children = createRawSnippet(() => ({ render: () => `<button role="menuitem">Item</button>` }));

describe("ContextMenu", () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
  });

  function openMenu(): { trigger: HTMLElement; other: HTMLElement; unmount: () => void } {
    const trigger = document.body.appendChild(document.createElement("button"));
    const other = document.body.appendChild(document.createElement("button"));
    const { unmount } = render(ContextMenu, {
      props: { x: 0, y: 0, label: "Menu", trigger, onclose: vi.fn(), children },
    });
    expect(screen.getByRole("menuitem")).toHaveFocus();
    return { trigger, other, unmount };
  }

  it("gives the focus back to its trigger when its focused item goes away with it", async () => {
    const { trigger, unmount } = openMenu();
    // Chromium fires this on the focused element it removes; jsdom does not.
    await fireEvent.focusOut(screen.getByRole("menuitem"), { relatedTarget: null });
    unmount();
    expect(trigger).toHaveFocus();
  });

  it("leaves the focus where the user moved it", () => {
    const { other, unmount } = openMenu();
    other.focus();
    unmount();
    expect(other).toHaveFocus();
  });
});
