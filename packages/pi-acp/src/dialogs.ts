/**
 * The dialogs extensions open (`ctx.ui`), shown to the ACP client: a choice or text to type is a form elicitation (a
 * choice falls back on a permission request when the client takes no elicitations), a confirmation is a permission
 * request, a notification is a notice.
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

  /** Sends a request once the client has the updates before it; null when the dialog was dismissed meanwhile. */
  const ask = async <T>(signal: AbortSignal, request: (signal: AbortSignal) => Promise<T>): Promise<T | null> => {
    if (signal.aborted) return null;
    await host.flush();
    if (signal.aborted) return null;
    try {
      return await request(signal);
    } catch {
      return null;
    }
  };

  /** The option the user picked, or null when the dialog was dismissed. */
  const askPermission = async (
    method: string,
    title: string,
    details: { message?: string; options?: string[] },
    options: PermissionOption[],
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | null> => {
    const toolCall: ToolCallUpdate = {
      toolCallId: `pi-ui-${randomUUID()}`,
      title,
      kind: "other",
      status: "pending",
      rawInput: { method, title, ...details },
      ...(details.message ? { content: textContent(details.message) } : {}),
    };
    const response = await ask(signalFor(opts), (signal) =>
      host.client.request(
        "session/request_permission",
        { sessionId: host.sessionId, toolCall, options },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
    );
    return response?.outcome.outcome === "selected" ? response.outcome.optionId : null;
  };

  /** The answer to a one-field form: the field's value, "" for an accepted form left empty, undefined otherwise. */
  const askForm = async (
    title: string,
    field: ElicitationPropertySchema,
    required: boolean,
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | undefined> => {
    const response = await ask(signalFor(opts), (signal) =>
      host.client.request(
        "elicitation/create",
        {
          mode: "form",
          sessionId: host.sessionId,
          message: title,
          requestedSchema: {
            type: "object",
            properties: { [VALUE_FIELD]: field },
            ...(required ? { required: [VALUE_FIELD] } : {}),
          },
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
    );
    if (response?.action !== "accept") return undefined;
    const value = isRecord(response.content) ? response.content[VALUE_FIELD] : undefined;
    return typeof value === "string" ? value : "";
  };

  /** Text to type: a form whose field may be left empty. */
  const askText = (
    title: string,
    field: ElicitationPropertySchema,
    opts: ExtensionUIDialogOptions | undefined,
  ): Promise<string | undefined> => {
    if (!host.canElicit) {
      host.notify(`An extension asked "${title}", which needs an answer this client cannot give.`, "warning");
      return Promise.resolve(undefined);
    }
    return askForm(title, field, false, opts);
  };

  return {
    async select(title, options, opts) {
      if (options.length === 0) return undefined;
      if (host.canElicit) {
        const field: ElicitationPropertySchema = {
          type: "string",
          oneOf: options.map((option) => ({ const: option, title: option })),
        };
        const picked = await askForm(title, field, true, opts);
        return picked !== undefined && options.includes(picked) ? picked : undefined;
      }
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
