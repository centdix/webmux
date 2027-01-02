const PROTOCOL_VERSION = "1.3";

export async function attach(tabId: number): Promise<void> {
  try {
    await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
  } catch (error) {
    // Chrome only says this about our own attachment: other extensions and DevTools can share a tab with us.
    if (!errorText(error).startsWith("Another debugger is already attached"))
      throw new Error(explainError(error), { cause: error });
  }
}

export async function detach(tabId: number): Promise<void> {
  await chrome.debugger.detach({ tabId }).catch((error) => {
    throw new Error(explainError(error), { cause: error });
  });
}

export async function sendCommand(
  tabId: number,
  sessionId: string | undefined,
  method: string,
  params: Record<string, unknown> | undefined,
): Promise<unknown> {
  try {
    return await chrome.debugger.sendCommand({ tabId, sessionId }, method, params);
  } catch (error) {
    throw new Error(explainError(error), { cause: error });
  }
}

/** Asks Chrome instead of keeping a list: attachments outlive the service worker. */
export async function detachAll(): Promise<void> {
  const targets = await chrome.debugger.getTargets();
  const attached = targets.filter((target) => target.attached && target.tabId !== undefined);
  // Those that only DevTools is attached to fail.
  await Promise.allSettled(attached.map((target) => chrome.debugger.detach({ tabId: target.tabId })));
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Chrome's own message, or a clearer one. A failed command's is a JSON string with a `message`. */
export function explainError(error: unknown): string {
  const text = errorText(error);
  if (text.startsWith("{")) {
    const { message, data } = JSON.parse(text);
    return data ? `${message}: ${data}` : message;
  }
  if (text.includes("Cannot access a chrome:// URL")) {
    return "Chrome does not let extensions control chrome:// pages.";
  }
  if (text.includes("chrome-extension:// URL of different extension")) {
    return "Chrome refused: this page belongs to another extension or contains a frame one added, as password managers do. Turn that extension off for this site, or use a separate Chrome profile.";
  }
  return text;
}
