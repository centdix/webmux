/**
 * Records `backend/src/__tests__/fixtures/acp/pi-background-subagent.jsonl`: the adapter run as webmux runs it (its
 * own process, ACP over stdio) with the faux provider, `subagents-extension.ts` and `background-subagent-extension.ts`,
 * in a temp home and pi agent dir, so that none of the user's skills, extensions or settings get in.
 *
 *   bun packages/pi-acp/test/record/background-subagent.ts [out.jsonl]
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PI_ACP_ENV } from "../../src/launch-env";

const PACKAGE = join(import.meta.dir, "..", "..");
const out =
  Bun.argv[2] ??
  join(PACKAGE, "..", "..", "backend", "src", "__tests__", "fixtures", "acp", "pi-background-subagent.jsonl");
const home = mkdtempSync(join(tmpdir(), "pi-acp-record-home-"));
const agentDir = join(home, ".pi", "agent");
mkdirSync(agentDir, { recursive: true });
writeFileSync(
  join(agentDir, "settings.json"),
  JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", cacheWarming: "off" }),
);
const cwd = "/tmp/acp-fixture/wt";
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "a.txt"), "a\n");

const extensions = [
  join(PACKAGE, "test", "fixtures", "faux-provider.ts"),
  join(PACKAGE, "test", "fixtures", "subagents-extension.ts"),
  join(import.meta.dir, "background-subagent-extension.ts"),
];
const adapter = Bun.spawn(["bun", join(PACKAGE, "src", "main.ts")], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "inherit",
  env: {
    ...Bun.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    [PI_ACP_ENV.cli]: join(PACKAGE, "node_modules", ".bin", "pi"),
    [PI_ACP_ENV.extensions]: extensions.join(delimiter),
  },
});

const started = Date.now();
const lines = [
  JSON.stringify({
    t: 0,
    dir: "note",
    msg: {
      note: "Recorded by packages/pi-acp/test/record/background-subagent.ts: pi 1.10.0, the faux provider and test/fixtures/subagents-extension.ts (agents.ts's subagent:* contract). agent_start launches `explore` in the background; its scripted child runs `ls` then `sleep 8` (2 s), answers, ends with its report, and the agent-done message starts a turn.",
    },
  }),
];
const record = (dir: string, msg: unknown): void => {
  lines.push(JSON.stringify({ t: Date.now() - started, dir, msg }));
};
const waiting = new Map<number, (message: { result?: Record<string, unknown> }) => void>();
let nextId = 0;
const request = (method: string, params: unknown): Promise<{ result?: Record<string, unknown> }> =>
  new Promise((resolve) => {
    const msg = { jsonrpc: "2.0", id: ++nextId, method, params };
    waiting.set(msg.id, resolve);
    record("client->agent", msg);
    adapter.stdin.write(`${JSON.stringify(msg)}\n`);
    adapter.stdin.flush();
  });

let answer = "";
void (async () => {
  let buffer = "";
  for await (const chunk of adapter.stdout) {
    buffer += new TextDecoder().decode(chunk);
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf("\n");
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      record("agent->client", msg);
      if (msg.id !== undefined && !msg.method) waiting.get(msg.id)?.(msg);
      const update = msg.params?.update;
      if (update?.sessionUpdate === "agent_message_chunk" && !update._meta) answer += update.content.text;
    }
  }
})();

await request("initialize", {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
    subagents: {},
  },
  clientInfo: { name: "webmux", version: "0.0.0" },
});
const created = await request("session/new", {
  cwd,
  mcpServers: [],
  systemPrompt: { mode: "append", content: [{ type: "text", text: "You are running inside webmux." }] },
});
await request("session/prompt", {
  sessionId: created.result?.sessionId,
  prompt: [{ type: "text", text: "Start a background agent that lists the files, then tell me when it reports." }],
});
// The agent-done turn answers after the subagent reports.
const deadline = Date.now() + 20_000;
while (!answer.endsWith("The agent reported back.") && Date.now() < deadline) await Bun.sleep(20);
await Bun.sleep(200);
adapter.kill();
await Bun.write(out, `${lines.join("\n")}\n`);
console.error(`recorded ${lines.length} messages to ${out}`);
