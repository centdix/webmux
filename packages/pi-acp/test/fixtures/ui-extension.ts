/**
 * A pi extension that talks to the user: `/ask` opens each kind of dialog in turn, then notifies and shows a custom
 * message; `/twice` asks twice; `/timed` asks with a timeout; `/boom` fails. Tests read what the dialogs returned in
 * `__piAcpUi`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare global {
  var __piAcpUi: Record<string, unknown> | undefined;
  /** Set by a test: the extension asks a question as its session shuts down. */
  var __piAcpAskOnShutdown: boolean | undefined;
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
  pi.registerCommand("twice", {
    description: "Asks twice, whatever the first answer",
    handler: async (_args, ctx) => {
      const answers: Record<string, unknown> = {};
      globalThis.__piAcpUi = answers;
      answers.first = await ctx.ui.select("First", ["A", "B"]);
      answers.second = await ctx.ui.confirm("Second", "Still there?");
    },
  });
  pi.registerCommand("timed", {
    description: "Asks with a timeout",
    handler: async (_args, ctx) => {
      globalThis.__piAcpUi = { picked: await ctx.ui.select("Quick", ["A"], { timeout: 100 }) };
    },
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    if (globalThis.__piAcpAskOnShutdown)
      globalThis.__piAcpUi = { save: await ctx.ui.confirm("Save?", "Before quitting") };
  });
  pi.registerCommand("boom", {
    description: "Fails",
    handler: async () => {
      throw new Error("kaboom");
    },
  });
}
