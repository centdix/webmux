<script lang="ts" module>
  export type BtnVariant = "default" | "cta" | "danger" | "accent-outline" | "danger-outline";

  const base = "rounded-md border cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";

  const sizes: Record<string, string> = {
    normal: "px-3 py-1.5 text-xs",
    small: "px-2.5 py-1 text-[11px] font-semibold",
  };

  const variants: Record<BtnVariant, string> = {
    default: "border-edge bg-surface text-primary hover:bg-hover",
    cta: "border-accent bg-accent text-white hover:opacity-90",
    danger: "border-danger bg-danger text-white hover:opacity-90",
    "accent-outline":
      "border-accent text-accent bg-surface hover:bg-[color-mix(in_oklab,var(--color-accent)_10%,var(--color-surface))]",
    "danger-outline": "border-danger text-danger bg-surface hover:bg-danger/10",
  };

  /** Classes of a `Btn`, for other elements (e.g. links) that must look like one. */
  export function btnClass(variant: BtnVariant = "default", small = false): string {
    return `${base} ${sizes[small ? "small" : "normal"]} ${variants[variant]}`;
  }
</script>

<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  let {
    variant = "default",
    small = false,
    class: extraClass = "",
    children,
    ...rest
  }: HTMLButtonAttributes & {
    variant?: BtnVariant;
    small?: boolean;
    children: Snippet;
  } = $props();
</script>

<button class="{btnClass(variant, small)} {extraClass}" {...rest}>
  {@render children()}
</button>
