import { describe, expect, it } from "vitest";
import { altArrowSequence } from "./terminal-keys";

const alt = { altKey: true, ctrlKey: false, metaKey: false, shiftKey: false };

describe("altArrowSequence", () => {
  it("maps Alt+Left/Right to word jumps", () => {
    expect(altArrowSequence({ ...alt, key: "ArrowLeft" }, false)).toBe("\x1b[1;5D");
    expect(altArrowSequence({ ...alt, key: "ArrowRight" }, false)).toBe("\x1b[1;5C");
    expect(altArrowSequence({ ...alt, key: "ArrowLeft" }, true)).toBe("\x1bb");
    expect(altArrowSequence({ ...alt, key: "ArrowRight" }, true)).toBe("\x1bf");
  });

  it("maps Alt+Up/Down to Ctrl+Up/Down outside macOS only", () => {
    expect(altArrowSequence({ ...alt, key: "ArrowUp" }, false)).toBe("\x1b[1;5A");
    expect(altArrowSequence({ ...alt, key: "ArrowDown" }, false)).toBe("\x1b[1;5B");
    expect(altArrowSequence({ ...alt, key: "ArrowUp" }, true)).toBeNull();
    expect(altArrowSequence({ ...alt, key: "ArrowDown" }, true)).toBeNull();
  });

  it("ignores other modifier combinations and keys", () => {
    expect(altArrowSequence({ ...alt, altKey: false, key: "ArrowLeft" }, false)).toBeNull();
    expect(altArrowSequence({ ...alt, shiftKey: true, key: "ArrowLeft" }, false)).toBeNull();
    expect(altArrowSequence({ ...alt, ctrlKey: true, key: "ArrowLeft" }, false)).toBeNull();
    expect(altArrowSequence({ ...alt, metaKey: true, key: "ArrowLeft" }, true)).toBeNull();
    expect(altArrowSequence({ ...alt, key: "b" }, false)).toBeNull();
  });
});
