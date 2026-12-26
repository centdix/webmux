import { dropLine, orderAfterDrop } from "./reorder";
import type { DropLine, ReorderBlock } from "./types";

const LONG_PRESS_MS = 400;
/** How far a finger may slip during the long press, in px. */
const PRESS_SLOP = 10;
/** Height of the bands at the list's ends that scroll it, and the most they scroll per frame, in px. */
const SCROLL_BAND = 56;
const SCROLL_STEP = 10;

interface ReorderDragOptions {
  /** Selector of the elements to drag: natively when `draggable`, else from a long press. */
  source: string;
  /** Attribute holding a row's key, on the source or an element around it. */
  keyAttribute: string;
  /** The dragged item and those it can trade places with, top to bottom. */
  blocksOf: (dragged: string) => ReorderBlock[];
  onmove: (order: string[], dragged: string) => void;
}

interface Press {
  source: Element;
  startX: number;
  startY: number;
  x: number;
  y: number;
  timer: number;
}

/** Reorders the items of a list by drag and drop, with a mouse or a finger,
 *  once `listen` is attached to it. */
export class ReorderDrag {
  readonly #options: ReorderDragOptions;
  #dragged = $state.raw<string | null>(null);
  #over = $state.raw<string | null>(null);
  #press: Press | null = null;
  #frame = 0;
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
    list.addEventListener("touchstart", (event) => this.#touch(event, list), { signal, passive: true });
    list.addEventListener("touchmove", (event) => this.#slide(event), { signal, passive: false });
    list.addEventListener("touchend", (event) => this.#release(event), { signal });
    list.addEventListener("touchcancel", () => this.#reset(), { signal });
    return () => {
      controller.abort();
      this.#reset();
    };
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

  #touch(event: TouchEvent, list: HTMLElement): void {
    this.#reset();
    const source = event.target instanceof Element ? event.target.closest<HTMLElement>(this.#options.source) : null;
    if (!source || source.draggable || event.touches.length !== 1) return;
    const { clientX: x, clientY: y } = event.touches[0];
    const timer = window.setTimeout(() => {
      this.#dragged = this.#keyAt(source);
      this.#follow(list);
    }, LONG_PRESS_MS);
    this.#press = { source, startX: x, startY: y, x, y, timer };
  }

  #slide(event: TouchEvent): void {
    const press = this.#press;
    if (!press) return;
    press.x = event.touches[0].clientX;
    press.y = event.touches[0].clientY;
    if (this.#dragged === null) {
      if (Math.hypot(press.x - press.startX, press.y - press.startY) > PRESS_SLOP) this.#reset();
    } else if (event.cancelable) {
      // Keeps the list from scrolling with the finger.
      event.preventDefault();
    } else {
      // It scrolls anyway when the finger landed while it was still coasting.
      this.#reset();
    }
  }

  /** Each frame of a touch drag: scrolls the list when the finger is near one
   *  of its ends, then finds the row under it. */
  #follow(list: HTMLElement): void {
    const press = this.#press;
    // The touch events of a row that left the list no longer reach it.
    if (!press?.source.isConnected) return this.#reset();
    const { top, bottom } = list.getBoundingClientRect();
    const past = Math.max(0, press.y - (bottom - SCROLL_BAND)) - Math.max(0, top + SCROLL_BAND - press.y);
    if (past !== 0) list.scrollTop += Math.max(-1, Math.min(1, past / SCROLL_BAND)) * SCROLL_STEP;
    this.#over = this.#keyAt(document.elementFromPoint(press.x, press.y));
    this.#frame = requestAnimationFrame(() => this.#follow(list));
  }

  #release(event: TouchEvent): void {
    if (this.#press && this.#dragged !== null) {
      // Not a tap: no click on the row.
      event.preventDefault();
      this.#over = this.#keyAt(document.elementFromPoint(this.#press.x, this.#press.y));
      this.#drop(event);
    } else {
      this.#reset();
    }
  }

  #drop(event: Event): void {
    const dragged = this.#dragged;
    const over = this.#over;
    const moves = this.#line !== null;
    this.#reset();
    if (dragged === null || over === null || !moves) return;
    event.preventDefault();
    this.#options.onmove(orderAfterDrop(this.#options.blocksOf(dragged), dragged, over), dragged);
  }

  #reset(): void {
    clearTimeout(this.#press?.timer);
    cancelAnimationFrame(this.#frame);
    this.#press = null;
    this.#dragged = null;
    this.#over = null;
  }
}
