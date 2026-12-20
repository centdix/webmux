import { describe, expect, it } from "vitest";
import { normalizeTextForPrompt, stripTerminalControls } from "./promptUtils";

describe("stripTerminalControls", () => {
  it("removes escape sequences and control characters but keeps Unicode and indentation", () => {
    expect(stripTerminalControls("\x1B[31mrouge\x1B[0m café 日本\r\n\tcode\x07\x9B")).toBe("rouge café 日本\n\tcode");
  });

  it("turns lone carriage returns into newlines", () => {
    expect(stripTerminalControls("a\rb")).toBe("a\nb");
  });
});

describe("normalizeTextForPrompt", () => {
  it("keeps printable ASCII only", () => {
    expect(normalizeTextForPrompt("\x1B[1mok\x1B[0m é\n")).toBe("ok \n");
  });

  it("keeps the end of text over the limit", () => {
    expect(normalizeTextForPrompt("abcdef", 3)).toBe("[... truncated]\ndef");
  });
});
