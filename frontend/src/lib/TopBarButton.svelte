<script lang="ts" module>
  /** Outer box of a top bar control: every control gets the same height, radius, border and text size. */
  export function topBarFrameClass(mobile = false, outlined = false): string {
    return `inline-flex shrink-0 rounded-lg border font-medium whitespace-nowrap ${outlined ? "border-edge/70" : "border-transparent"} ${mobile ? "h-10 text-[13px]" : "h-8 text-[12.5px]"}`;
  }

  /** Clickable part of a top bar control: a whole button, or one segment of a split button. */
  export function topBarSegmentClass(mobile = false): string {
    return `inline-flex items-center justify-center gap-1.5 no-underline cursor-pointer transition-colors hover:bg-hover ${mobile ? "min-w-10 px-2.5" : "min-w-8 px-2"}`;
  }

  /** Classes of a `TopBarButton`, for other elements (e.g. links) that must look like one. */
  export function topBarBtnClass(mobile = false, outlined = false): string {
    return `${topBarFrameClass(mobile, outlined)} ${topBarSegmentClass(mobile)} text-muted hover:text-primary`;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  let {
    mobile = false,
    outlined = false,
    class: extraClass = "",
    children,
    ...rest
  }: HTMLButtonAttributes & {
    mobile?: boolean;
    outlined?: boolean;
    children: Snippet;
  } = $props();
</script>

<button type="button" class="{topBarBtnClass(mobile, outlined)} {extraClass}" {...rest}>
  {@render children()}
</button>
