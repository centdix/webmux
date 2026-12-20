/** A pi extension that registers pi's scripted faux provider; tests set its responses through `__piAcpFaux`. */
import { type FauxProviderHandle, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare global {
  var __piAcpFaux: FauxProviderHandle | undefined;
}

export default function (pi: ExtensionAPI): void {
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "faux-1", name: "Faux One", reasoning: true, contextWindow: 100_000 },
      { id: "faux-2", name: "Faux Two", contextWindow: 50_000 },
    ],
  });
  pi.registerProvider(faux.provider);
  globalThis.__piAcpFaux = faux;
}
