/**
 * The dialogs extensions open (`ctx.ui`), shown to the ACP client: a choice is a permission request, text to type is
 * a form elicitation, a notification is a notice.
 */
import { randomUUID } from "node:crypto";
import type {
  AgentContext,
  PermissionOption,
  PermissionOptionKind,
  ElicitationPropertySchema,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { ExtensionUIDialogOptions, PiDialogs } from "./pi-sdk";
import { isRecord, type NoticeSeverity, textContent } from "./translate";

const CHOICE_PREFIX = "choice-";
const CONFIRM_OPTIONS: PermissionOption[] = [
  { optionId: "yes", name: "Yes", kind: "allow_once" },
  { optionId: "no", name: "No", kind: "reject_once" },
];
const DECLINE_NAME = /^\s*(?:no|deny|denied|reject|decline|cancel|abort|refuse|disallow|block|not now)\b/i;
const NEGATED_APPROVAL_NAME = /^\s*(?:do not|don['’]?t|never)\s+(?:allow|approve|accept|run|proceed|continue)\b/i;
const VALUE_FIELD = "value";

/** How a client shows a choice of a select: declining ones apart from the others. */
export function choiceKind(name: string): PermissionOptionKind {
  return DECLINE_NAME.test(name) || NEGATED_APPROVAL_NAME.test(name) ? "reject_once" : "allow_once";
}

export interface DialogHost {
  client: AgentContext;
  sessionId: string;
  /** The client answers form elicitations (`elicitation.form`); without them, text dialogs are dismissed. */
  canElicit: boolean;
  /** Aborted when the turn is cancelled or the session closes: the open dialogs are dismissed. */
  signal(): AbortSignal;
  /** Resolves once the updates sent so far went out, so the client has them before the dialog. */
  flush(): Promise<void>;
  notify(text: string, severity: NoticeSeverity): void;
}

export function createDialogs(host: DialogHost): PiDialogs {
  const signalFor = (opts: ExtensionUIDialogOptions | undefined): AbortSignal =>
    AbortSignal.any([
      host.signal(),
      ...(opts?.signal ? [opts.signal] : []),
      ...(opts?.timeout ? [AbortSignal.timeout(opts.timeout)] : []),
    ]);

  /** The option the user picked, or null when the dialog was dismissed. */
  const askPermission = async (
    method: string,
    title: string,
    details: { message?: string; options?: string[] },
    options: PermissionOption[],
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | null> => {
    const signal = signalFor(opts);
    if (signal.aborted) return null;
    await host.flush();
    const toolCall: ToolCallUpdate = {
      toolCallId: `pi-ui-${randomUUID()}`,
      title,
      kind: "other",
      status: "pending",
      rawInput: { method, title, ...details },
      ...(details.message ? { content: textContent(details.message) } : {}),
    };
    try {
      const response = await host.client.request(
        "session/request_permission",
        { sessionId: host.sessionId, toolCall, options },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      return response.outcome.outcome === "selected" ? response.outcome.optionId : null;
    } catch {
      return null;
    }
  };

  /** The text the user typed, or undefined when they did not answer. */
  const askText = async (
    title: string,
    field: ElicitationPropertySchema,
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | undefined> => {
    const signal = signalFor(opts);
    if (!host.canElicit || signal.aborted) return undefined;
    await host.flush();
    try {
      const response = await host.client.request(
        "elicitation/create",
        {
          mode: "form",
          sessionId: host.sessionId,
          message: title,
          requestedSchema: { type: "object", properties: { [VALUE_FIELD]: field }, required: [VALUE_FIELD] },
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      if (response.action !== "accept" || !isRecord(response.content)) return undefined;
      const value = response.content[VALUE_FIELD];
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async select(title, options, opts) {
      if (options.length === 0) return undefined;
      const choices = options.map((name, index) => ({
        optionId: `${CHOICE_PREFIX}${index}`,
        name,
        kind: choiceKind(name),
      }));
      const picked = await askPermission("select", title, { options }, choices, opts);
      const index = choices.findIndex((choice) => choice.optionId === picked);
      return index === -1 ? undefined : options[index];
    },
    async confirm(title, message, opts) {
      return (await askPermission("confirm", title, { message }, CONFIRM_OPTIONS, opts)) === "yes";
    },
    input(title, placeholder, opts) {
      return askText(title, { type: "string", ...(placeholder ? { description: placeholder } : {}) }, opts);
    },
    editor(title, prefill) {
      return askText(title, { type: "string", ...(prefill ? { default: prefill } : {}) }, undefined);
    },
    notify(message, type) {
      host.notify(message, type ?? "info");
    },
  };
}
