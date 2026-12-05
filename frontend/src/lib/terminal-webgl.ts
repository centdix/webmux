import type { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

export function loadWebglRenderer(term: Terminal): void {
  let addon: WebglAddon | undefined;
  try {
    addon = new WebglAddon();
    addon.onContextLoss(() => addon?.dispose());
    term.loadAddon(addon);
  } catch {
    addon?.dispose();
  }
}
