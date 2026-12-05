import { describe, expect, it } from "bun:test";
import {
  countReplacementChars,
  descendants,
  formatTable,
  median,
  parseProcStatPpid,
  parseProcStatTicks,
  percentile,
  type BenchResult,
} from "./bench-stats";

describe("percentile", () => {
  it("uses nearest rank", () => {
    expect(percentile([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([1, 2, 3, 4], 0)).toBe(1);
    expect(median([2, 1])).toBe(1);
  });

  it("is NaN for no values", () => {
    expect(percentile([], 50)).toBeNaN();
  });
});

describe("/proc stat parsing", () => {
  const line = "4242 (tmux: client) S 4000 4242 4242 0 -1 4194560 300 0 0 0 7 3 2 1 20 0 1 0 100 0 0";

  it("sums user, system and reaped children ticks", () => {
    expect(parseProcStatTicks(line)).toBe(7 + 3 + 2 + 1);
  });

  it("reads the parent pid past a command name with spaces", () => {
    expect(parseProcStatPpid(line)).toBe(4000);
  });
});

describe("descendants", () => {
  it("walks the whole tree under the root", () => {
    const parents = new Map([
      [2, 1],
      [3, 2],
      [4, 2],
      [5, 9],
      [6, 4],
    ]);
    expect(descendants(1, parents).sort()).toEqual([1, 2, 3, 4, 6]);
  });
});

describe("countReplacementChars", () => {
  it("counts U+FFFD only", () => {
    expect(countReplacementChars("a�─�⏺")).toBe(2);
  });
});

describe("formatTable", () => {
  const result = (label: string, values: number[]): BenchResult => ({
    label,
    date: "2026-12-05",
    commit: "abc",
    runs: values.length,
    metrics: { "echo.p50": { unit: "ms", values } },
  });

  it("shows median, min and max without a baseline", () => {
    const table = formatTable(result("now", [3, 1, 2]));
    expect(table).toContain("echo.p50");
    expect(table.split("\n")[2]).toMatch(/2\s+1\s+3$/);
  });

  it("shows the delta against a baseline", () => {
    const table = formatTable(result("new", [5]), result("main", [10]));
    expect(table).toContain("baseline (main)");
    expect(table.split("\n")[2]).toMatch(/10\s+5\s+-50\.0%$/);
  });
});
