import { onDestroy } from "svelte";
import { copyToClipboard } from "./clipboard";

const COPIED_RESET_MS = 1500;

export interface CopyFeedback<K extends string> {
  copy(key: K, text: string): void;
  isCopied(key: K): boolean;
}

/** Copies text and tracks which key was just copied for a short time. Call during component init. */
export function createCopyFeedback<K extends string>(): CopyFeedback<K> {
  let copiedKey = $state<K | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;

  onDestroy(() => clearTimeout(timer));

  return {
    copy(key: K, text: string): void {
      copyToClipboard(text);
      copiedKey = key;
      clearTimeout(timer);
      timer = setTimeout(() => (copiedKey = null), COPIED_RESET_MS);
    },
    isCopied(key: K): boolean {
      return copiedKey === key;
    },
  };
}
