import { existsSync, readFileSync, rmSync } from "node:fs";
import { getAgentAdapter } from "../agents";
import { closeAssistant } from "../agents/shared";
import type {
  InitAgentCommandSpec,
  InitAgentStreamEvent,
  InitAgentStreamState,
  InitPromptSpec,
} from "../agents/types";
import type { AgentKind } from "../domain/config";
import { isRecord } from "../lib/type-guards";
import type { ProjectConfigContext } from "./project-config-template";

export type { InitAgentCommandSpec, InitAgentStreamEvent, InitPromptSpec };

export type InitAuthoringChoice = AgentKind | "manual";

export interface InitAgentRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  summary: string;
}

export interface InitAgentRunHandlers {
  onEvent?: (event: InitAgentStreamEvent) => void;
  /** Kill the agent if it runs longer than this (ms). Used server-side so a
   *  hung analysis can't stall project setup forever. */
  timeoutMs?: number;
}

export function buildInitPromptSpec(context: ProjectConfigContext): InitPromptSpec {
  const systemPrompt = [
    "You are bootstrapping a local repository for webmux.",
    "A starter `.webmux.yaml` already exists at the repo root.",
    "Inspect the repository in the current working directory and edit that existing `.webmux.yaml` in place.",
    "Do not modify any other file.",
    "Do not ask the user questions. Infer the config from the repository contents.",
    "Be efficient: inspect only the files needed to determine the project name, main branch, service layout, dev commands, and ports.",
    "The active, uncommented YAML must be valid and minimal.",
    "Do not remove other starter sections or their explanatory comments just because they are unused.",
    "Keep optional examples and comments in place so the user can uncomment and use them later.",
    `Set workspace.defaultAgent to ${context.defaultAgent}.`,
    "Use this config shape:",
    "name: infer from the repository",
    "workspace.mainBranch: infer from git",
    "workspace.worktreeRoot: keep ../worktrees unless there is clear evidence of an existing alternative",
    "profiles.default.runtime: host",
    "profiles.default.envPassthrough: []",
    "profiles.default.panes: start with an agent pane focused true, then add command panes for real services",
    "Command panes should use the repository's real dev command. When it starts a server that listens on a port, get the port from webmux with a short label and pass it in the env var the dev server reads, e.g. `PORT=$(webmux port get web) bun run dev`.",
    "Do not add a services section; webmux assigns ports on demand through `webmux port get`.",
    "Use split: right for the first command pane and split: bottom for later command panes.",
    "Include integrations.github.linkedRepos as an empty list, integrations.linear.enabled as true, and startupEnvs as an empty object.",
    "Only include optional sections like auto_name, lifecycleHooks, sandbox/docker config, mounts, or systemPrompt if the repository gives clear evidence they are needed.",
    "Prefer editing the existing keys over replacing the file with a completely different shape.",
    "Preserve the existing template structure and comments unless a specific change requires updating them.",
    "Before finishing, verify that `.webmux.yaml` exists and contains the final YAML.",
  ].join("\n");

  return {
    systemPrompt,
    userPrompt: "Adapt the existing starter `.webmux.yaml` for this repository.",
  };
}

export function buildInitAgentCommand(
  agent: AgentKind,
  prompt: InitPromptSpec,
  outputPrefix = "webmux-init",
): InitAgentCommandSpec {
  return getAgentAdapter(agent).buildInitCommand(prompt, outputPrefix);
}

export function parseInitAgentStreamLine(
  agent: AgentKind,
  line: string,
  state: InitAgentStreamState = { assistantSnapshot: "", lastStatus: null },
): InitAgentStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }

  if (!isRecord(parsed)) return [];
  return getAgentAdapter(agent).parseInitStreamLine(parsed, state);
}

async function consumeStructuredStream(
  stream: ReadableStream<Uint8Array> | null,
  agent: AgentKind,
  onEvent?: (event: InitAgentStreamEvent) => void,
): Promise<{ raw: string; assistantText: string }> {
  if (!stream) return { raw: "", assistantText: "" };

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const state: InitAgentStreamState = { assistantSnapshot: "", lastStatus: null };
  let buffer = "";
  let raw = "";
  let assistantText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const text = decoder.decode(value, { stream: true });
    raw += text;
    buffer += text;

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      for (const event of parseInitAgentStreamLine(agent, line, state)) {
        if (event.kind === "assistant_delta") assistantText += event.text;
        onEvent?.(event);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }

  const tail = decoder.decode();
  raw += tail;
  buffer += tail;

  const finalLine = buffer.replace(/\r$/, "");
  if (finalLine) {
    for (const event of parseInitAgentStreamLine(agent, finalLine, state)) {
      if (event.kind === "assistant_delta") assistantText += event.text;
      onEvent?.(event);
    }
  }

  for (const event of closeAssistant(state)) {
    onEvent?.(event);
  }

  return { raw, assistantText };
}

async function consumeRawStream(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let raw = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }

  return raw + decoder.decode();
}

export async function runInitAgentCommand(
  spec: InitAgentCommandSpec,
  cwd: string,
  handlers: InitAgentRunHandlers = {},
): Promise<InitAgentRunResult> {
  const proc = Bun.spawn([spec.cmd, ...spec.args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const timeout = handlers.timeoutMs
    ? setTimeout(() => {
        try { proc.kill(); } catch { /* already exited */ }
      }, handlers.timeoutMs)
    : null;

  try {
    const [exitCode, stdoutResult, stderr] = await Promise.all([
      proc.exited,
      consumeStructuredStream(proc.stdout, spec.agent, handlers.onEvent),
      consumeRawStream(proc.stderr),
    ]);

    return finalizeAgentRun(spec, exitCode, stdoutResult, stderr);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function finalizeAgentRun(
  spec: InitAgentCommandSpec,
  exitCode: number,
  stdoutResult: { raw: string; assistantText: string },
  stderr: string,
): InitAgentRunResult {

  let summary = stdoutResult.assistantText.trim();
  if (spec.summaryPath && existsSync(spec.summaryPath)) {
    try {
      summary = readFileSync(spec.summaryPath, "utf8").trim() || summary;
    } finally {
      rmSync(spec.summaryPath, { force: true });
    }
  }

  return { exitCode, stdout: stdoutResult.raw, stderr, summary };
}
