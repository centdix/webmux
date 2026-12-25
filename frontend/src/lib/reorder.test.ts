import { describe, expect, it } from "vitest";
import { applyManualOrder, dropLine, orderAfterDrop, recordMove } from "./reorder";
import type { ManualOrder } from "./types";

const none: ManualOrder = new Map();

function show(automatic: string, moved: ManualOrder): string {
  return applyManualOrder([...automatic], (item) => item, moved).join("");
}

describe("manual order", () => {
  it("shows the dropped order, then keeps moved items in place while the others sort themselves", () => {
    const first = recordMove(none, [..."bcda"], "a");
    const second = recordMove(first, [..."dbca"], "d");
    expect(show("abcd", second)).toBe("dbca");

    // c now sorts before b, and a new n before both.
    expect(show("acbd", second)).toBe("dcba");
    expect(show("nabcd", second)).toBe("dnbac");
  });

  it("keeps a moved item above those it was dropped above when one leaves the list", () => {
    const moved = recordMove(none, [..."bacd"], "a");

    expect(show("acd", moved)).toBe("acd");
  });
});

describe("dropping", () => {
  const blocks = [
    { key: "a", rowKeys: ["a", "a1"] },
    { key: "b", rowKeys: ["b", "b1"] },
    { key: "c", rowKeys: ["c"] },
  ];

  it("lands past the hovered block, whichever of its rows is hovered", () => {
    expect(dropLine(blocks, "a", "b")).toEqual({ rowKey: "b1", edge: "bottom" });
    expect(orderAfterDrop(blocks, "a", "b")).toEqual(["b", "a", "c"]);
    expect(dropLine(blocks, "c", "b1")).toEqual({ rowKey: "b", edge: "top" });
    expect(orderAfterDrop(blocks, "c", "b1")).toEqual(["a", "c", "b"]);
  });

  it("does nothing over its own rows or an item it cannot trade places with", () => {
    expect(dropLine(blocks, "a", "a1")).toBeNull();
    expect(dropLine(blocks, "a", "elsewhere")).toBeNull();
  });
});
