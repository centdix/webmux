import { describe, expect, it } from "bun:test";
import type { PrEntry } from "../domain/model";
import { buildPrStack, findStackForBranch, parseGhStackFile, unlistedStackPrs } from "../services/gh-stack";

const url = (n: number): string => `https://github.com/o/r/pull/${n}`;

const file = {
  schemaVersion: 1,
  stacks: [
    {
      number: 7,
      branches: [
        { branch: "a", pullRequest: { number: 1, url: url(1) } },
        { branch: "b", pullRequest: { number: 2, url: url(2) } },
        { branch: "c" },
      ],
    },
    { number: 8, branches: [{ branch: "x", pullRequest: { number: 9, url: url(9) } }] },
    { branches: [] },
    "junk",
  ],
};

function openPr(number: number): PrEntry {
  return {
    repo: "",
    number,
    state: "open",
    isDraft: false,
    reviewDecision: "approved",
    url: url(number),
    updatedAt: "",
    ciStatus: "success",
    ciChecks: [],
    comments: [],
  };
}

describe("parseGhStackFile", () => {
  it("keeps well-formed stacks and branches without a PR", () => {
    expect(parseGhStackFile(file)).toEqual([
      {
        number: 7,
        branches: [
          { branch: "a", pr: { number: 1, url: url(1) } },
          { branch: "b", pr: { number: 2, url: url(2) } },
          { branch: "c", pr: null },
        ],
      },
      { number: 8, branches: [{ branch: "x", pr: { number: 9, url: url(9) } }] },
    ]);
  });

  it("returns nothing for a malformed file", () => {
    expect(parseGhStackFile(null)).toEqual([]);
    expect(parseGhStackFile({ stacks: "no" })).toEqual([]);
  });
});

describe("findStackForBranch", () => {
  const stacks = parseGhStackFile(file);

  it("finds the stack holding the branch", () => {
    expect(findStackForBranch(stacks, "b")?.number).toBe(7);
  });

  it("returns null for a branch in no stack", () => {
    expect(findStackForBranch(stacks, "main")).toBeNull();
  });
});

describe("buildPrStack", () => {
  const [stack, single] = parseGhStackFile(file);

  it("takes open PRs from the list and the others from statuses", () => {
    const open = new Map([["b", openPr(2)]]);
    const statuses = new Map([[1, { state: "merged" as const, isDraft: false }]]);
    expect(buildPrStack(stack, open, statuses)).toEqual({
      number: 7,
      layers: [
        {
          branch: "a",
          number: 1,
          url: url(1),
          state: "merged",
          isDraft: false,
          reviewDecision: "none",
          ciStatus: "none",
        },
        {
          branch: "b",
          number: 2,
          url: url(2),
          state: "open",
          isDraft: false,
          reviewDecision: "approved",
          ciStatus: "success",
        },
      ],
    });
  });

  it("returns null for a stack with a single PR", () => {
    expect(buildPrStack(single, new Map([["x", openPr(9)]]), new Map())).toBeNull();
  });
});

describe("unlistedStackPrs", () => {
  it("lists stack PRs the open list does not have, once each", () => {
    const [stack] = parseGhStackFile(file);
    expect(unlistedStackPrs([stack, stack], new Map([["b", openPr(2)]]))).toEqual([{ number: 1, url: url(1) }]);
  });

  it("treats a different PR on the same branch as unlisted", () => {
    const [stack] = parseGhStackFile(file);
    expect(
      unlistedStackPrs(
        [stack],
        new Map([
          ["a", openPr(5)],
          ["b", openPr(2)],
        ]),
      ),
    ).toEqual([{ number: 1, url: url(1) }]);
  });
});
