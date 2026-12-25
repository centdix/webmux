import type { DropLine, ManualOrder, ReorderBlock } from "./types";

/** `items` with those moved by hand back in their place: right after as many
 *  items as are left of those they were dropped below. The others fill the
 *  remaining places, in the given order. */
export function applyManualOrder<T>(items: T[], keyOf: (item: T) => string, moved: ManualOrder): T[] {
  const present = new Set(items.map(keyOf));
  const placed = items
    .flatMap((item) => {
      const above = moved.get(keyOf(item));
      return above ? [{ item, place: above.filter((key) => present.has(key)).length }] : [];
    })
    .sort((a, b) => a.place - b.place);
  const result = items.filter((item) => !moved.has(keyOf(item)));
  for (const { item, place } of placed) result.splice(place, 0, item);
  return result;
}

/** `moved` once `key` was dropped, leaving its siblings in `order`. Siblings
 *  moved earlier are placed again, as the drop may have shifted them. */
export function recordMove(moved: ManualOrder, order: string[], key: string): ManualOrder {
  const next = new Map(moved);
  order.forEach((sibling, index) => {
    if (sibling === key || moved.has(sibling)) next.set(sibling, order.slice(0, index));
  });
  return next;
}

/** Where dropping `dragged` over the row `over` puts it: past that row's
 *  block, in the direction of the drag. Null when nothing would move. */
export function dropLine(blocks: ReorderBlock[], dragged: string, over: string): DropLine | null {
  const from = blocks.findIndex((block) => block.key === dragged);
  const to = blocks.findIndex((block) => block.rowKeys.includes(over));
  if (from === -1 || to === -1 || from === to) return null;
  const { rowKeys } = blocks[to];
  return to > from ? { rowKey: rowKeys[rowKeys.length - 1], edge: "bottom" } : { rowKey: rowKeys[0], edge: "top" };
}

/** The blocks' keys once `dragged` is dropped over the row `over`. */
export function orderAfterDrop(blocks: ReorderBlock[], dragged: string, over: string): string[] {
  const to = blocks.findIndex((block) => block.rowKeys.includes(over));
  const order = blocks.map((block) => block.key).filter((key) => key !== dragged);
  order.splice(to, 0, dragged);
  return order;
}
