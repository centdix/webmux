const ALT_ARROW_SEQUENCES: Record<string, { mac?: string; other: string }> = {
  ArrowLeft: { mac: "\x1bb", other: "\x1b[1;5D" },
  ArrowRight: { mac: "\x1bf", other: "\x1b[1;5C" },
  ArrowUp: { other: "\x1b[1;5A" },
  ArrowDown: { other: "\x1b[1;5B" },
};

// xterm.js 6 dropped its Alt+arrow -> word jump mapping; keep sending what 5.x sent.
export function altArrowSequence(
  e: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
  isMac: boolean,
): string | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  const sequences = ALT_ARROW_SEQUENCES[e.key];
  if (!sequences) return null;
  return (isMac ? sequences.mac : sequences.other) ?? null;
}
