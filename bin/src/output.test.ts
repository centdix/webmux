import { describe, expect, it } from "bun:test";
import { formatCell, formatTable } from "./output";

describe("formatCell", () => {
  it("prints empty values as - and folds tabs and newlines", () => {
    expect(formatCell(null)).toBe("-");
    expect(formatCell(undefined)).toBe("-");
    expect(formatCell("")).toBe("-");
    expect(formatCell(false)).toBe("false");
    expect(formatCell(0)).toBe("0");
    expect(formatCell("a\tb\nc")).toBe("a b c");
  });
});

describe("formatTable", () => {
  it("prints a header then tab-separated rows", () => {
    expect(
      formatTable(
        ["label", "port"],
        [
          ["web", 3000],
          ["api", null],
        ],
      ),
    ).toEqual(["label\tport", "web\t3000", "api\t-"]);
  });
});
