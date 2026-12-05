import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "./clipboard";

describe("copyToClipboard fallback", () => {
  let parentAtCopy: Element | null;

  beforeEach(() => {
    parentAtCopy = null;
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    document.execCommand = vi.fn(() => {
      parentAtCopy = document.querySelector("textarea")?.parentElement ?? null;
      return true;
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("puts the fallback textarea inside the open dialog so a modal does not make it inert", () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    const button = document.createElement("button");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    button.focus();

    copyToClipboard("hello");

    expect(document.execCommand).toHaveBeenCalledWith("copy");
    expect(parentAtCopy).toBe(dialog);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("uses the body when no dialog is open", () => {
    copyToClipboard("hello");
    expect(parentAtCopy).toBe(document.body);
  });
});
