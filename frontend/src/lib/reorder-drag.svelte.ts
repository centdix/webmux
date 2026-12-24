import { dropLine, orderAfterDrop } from "./reorder";
import type { DropLine, ReorderBlock } from "./types";

interface ReorderDragOptions {
  /** Selector of the `draggable` elements. */
  source: string;
  /** Attribute holding a row's key, on the source or an element around it. */
  keyAttribute: string;
  /** The dragged item and those it can trade places with, top to bottom. */
  blocksOf: (dragged: string) => ReorderBlock[];
  onmove: (order: string[], dragged: string) => void;
}

/** Reorders the items of a list by native drag and drop, once `listen` is attached to it. */
export class ReorderDrag {
  readonly #options: ReorderDragOptions;
  #dragged = $state.raw<string | null>(null);
  #over = $state.raw<string | null>(null);
  readonly #line = $derived.by((): DropLine | null =>
    this.#dragged === null || this.#over === null
      ? null
      : dropLine(this.#options.blocksOf(this.#dragged), this.#dragged, this.#over),
  );

  constructor(options: ReorderDragOptions) {
    this.#options = options;
  }

  get dragged(): string | null {
    return this.#dragged;
  }

  /** The side of a row to draw the drop line on. */
  edgeOf(rowKey: string): DropLine["edge"] | null {
    return this.#line?.rowKey === rowKey ? this.#line.edge : null;
  }

  readonly listen = (list: HTMLElement): (() => void) => {
    const controller = new AbortController();
    const { signal } = controller;
    list.addEventListener("dragstart", (event) => this.#start(event), { signal });
    list.addEventListener("dragover", (event) => this.#hover(event), { signal });
    list.addEventListener("dragleave", (event) => this.#leave(event, list), { signal });
    list.addEventListener("drop", (event) => this.#drop(event), { signal });
    list.addEventListener("dragend", () => this.#reset(), { signal });
    return () => controller.abort();
  };

  #keyAt(target: EventTarget | null): string | null {
    const { keyAttribute } = this.#options;
    return target instanceof Element ? (target.closest(`[${keyAttribute}]`)?.getAttribute(keyAttribute) ?? null) : null;
  }

  #start(event: DragEvent): void {
    this.#reset();
    if (!(event.target instanceof Element) || !event.target.matches(this.#options.source)) return;
    this.#dragged = this.#keyAt(event.target);
    if (!event.dataTransfer) return;
    event.dataTransfer.effectAllowed = "move";
    // A type of our own: a text one could be dropped into an input.
    event.dataTransfer.setData("application/x-webmux-reorder", this.#dragged ?? "");
  }

  #hover(event: DragEvent): void {
    if (this.#dragged === null) return;
    this.#over = this.#keyAt(event.target);
    if (this.#line) event.preventDefault();
  }

  #leave(event: DragEvent, list: HTMLElement): void {
    if (!(event.relatedTarget instanceof Node) || !list.contains(event.relatedTarget)) this.#over = null;
  }

  #drop(event: DragEvent): void {
    const dragged = this.#dragged;
    const over = this.#over;
    const moves = this.#line !== null;
    this.#reset();
    if (dragged === null || over === null || !moves) return;
    event.preventDefault();
    this.#options.onmove(orderAfterDrop(this.#options.blocksOf(dragged), dragged, over), dragged);
  }

  #reset(): void {
    this.#dragged = null;
    this.#over = null;
  }
}
