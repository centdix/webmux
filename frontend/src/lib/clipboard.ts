export function copyToClipboard(text: string): void {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {});
    return;
  }
  // Fallback for non-secure contexts (HTTP on non-localhost).
  // An open modal dialog makes everything outside it inert, so the textarea must live inside it.
  const host =
    document.activeElement?.closest("dialog[open]") ?? document.querySelector("dialog[open]") ?? document.body;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  host.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  host.removeChild(ta);
}
