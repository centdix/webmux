/**
 * A pi extension that talks to the user: `/ask` opens each kind of dialog in turn, then notifies and shows a custom
 * message; `/boom` fails. Tests read what the dialogs returned in `__piAcpUi`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare global {
  var __piAcpUi: Record<string, unknown> | undefined;
}

export default function (pi: ExtensionAPI): void {
  pi.registerCommand("ask", {
    description: "Ask the user a few things",
    handler: async (_args, ctx) => {
      const answers: Record<string, unknown> = {};
      globalThis.__piAcpUi = answers;
      answers.color = await ctx.ui.select("Pick a color", ["Red", "Blue", "No thanks"]);
      if (answers.color === undefined) return;
      answers.sure = await ctx.ui.confirm("Sure?", `Really ${String(answers.color)}?`);
      answers.name = await ctx.ui.input("Your name?", "first name");
      answers.notes = await ctx.ui.editor("Notes", "draft notes");
      ctx.ui.notify(`Picked ${String(answers.color)}`, "warning");
      pi.sendMessage({ customType: "agent-done", content: "Agent reviewer finished.", display: true });
      pi.sendMessage({ customType: "hidden", content: "Not for the user.", display: false });
    },
  });
  pi.registerCommand("boom", {
    description: "Fails",
    handler: async () => {
      throw new Error("kaboom");
    },
  });
}
