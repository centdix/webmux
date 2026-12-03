#!/usr/bin/env bun

import * as p from "@clack/prompts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { which, getGitRoot } from "./shared.ts";
import { checkDependencies, printDependencyReport } from "./deps.ts";
import { AGENT_ADAPTERS, AGENT_KINDS } from "../../backend/src/agents/index.ts";
import type { AgentKind } from "../../backend/src/domain/config.ts";
import {
  buildInitAgentCommand,
  buildInitPromptSpec,
  runInitAgentCommand,
  type InitAgentStreamEvent,
  type InitAuthoringChoice,
} from "../../backend/src/services/init-authoring.ts";
import { buildStarterTemplate, detectDefaultAgent, detectProjectConfigContext } from "../../backend/src/services/project-config-template.ts";

function agentLabel(agent: AgentKind): string {
  return AGENT_ADAPTERS[agent].label;
}

function isAgentInstalled(agent: AgentKind): boolean {
  return Boolean(which(AGENT_ADAPTERS[agent].binary));
}

function createAgentStreamPrinter(label: string): {
  onEvent: (event: InitAgentStreamEvent) => void;
  finish: () => void;
  sawAssistantText: () => boolean;
} {
  const prefix = `  ${label}: `;
  let atLineStart = true;
  let assistantActive = false;
  let sawAssistantText = false;

  const closeAssistantLine = (): void => {
    if (assistantActive && !atLineStart) {
      process.stdout.write("\n");
    }
    assistantActive = false;
    atLineStart = true;
  };

  const writeAssistantChunk = (text: string): void => {
    if (!text) return;

    assistantActive = true;
    sawAssistantText = true;

    for (const char of text) {
      if (atLineStart) {
        process.stdout.write(prefix);
        atLineStart = false;
      }
      process.stdout.write(char);
      if (char === "\n") {
        atLineStart = true;
      }
    }
  };

  return {
    onEvent(event: InitAgentStreamEvent): void {
      if (event.kind === "assistant_delta") {
        writeAssistantChunk(event.text);
        return;
      }

      if (event.kind === "assistant_done") {
        closeAssistantLine();
        return;
      }

      closeAssistantLine();
      const tag = event.kind === "warning" ? "warning" : "status";
      console.log(`  ${label} ${tag}: ${event.text}`);
    },
    finish(): void {
      closeAssistantLine();
    },
    sawAssistantText(): boolean {
      return sawAssistantText;
    },
  };
}

// ── Main ─────────────────────────────────────────────────────────────────────

p.intro("webmux init");

// Step 1 — Git repo
const gitRoot = getGitRoot();
if (!gitRoot) {
  p.log.error("Not inside a git repository. Run this from within a project.");
  p.outro("Aborted.");
  process.exit(1);
}
p.log.success(`Git root: ${gitRoot}`);

// Step 2 — Dependency checks
p.log.step("Checking dependencies...");

if (!printDependencyReport(checkDependencies(), { warn: p.log.warning, error: p.log.error })) {
  p.outro("Setup incomplete. Fix the problems above, then re-run webmux init.");
  process.exit(1);
}

// Step 4 — .webmux.yaml
p.log.step("Checking config files...");

const webmuxYaml = join(gitRoot, ".webmux.yaml");
if (existsSync(webmuxYaml)) {
  p.log.info(".webmux.yaml already exists, skipping");
} else {
  const installedAgents = AGENT_KINDS.filter(isAgentInstalled);

  const choice = await p.select<InitAuthoringChoice>({
    message: "No .webmux.yaml found. How should webmux create it?",
    initialValue: installedAgents[0] ?? "manual",
    options: [
      ...AGENT_KINDS.map((agent) => {
        const label = agentLabel(agent);
        const installed = installedAgents.includes(agent);
        return {
          value: agent,
          label,
          hint: installed ? `${label} inspects the repo and adapts the starter .webmux.yaml` : `${label} CLI not found`,
          disabled: !installed,
        };
      }),
      {
        value: "manual",
        label: "I'll do it myself",
        hint: "Create the starter template now so you can edit it manually",
      },
    ],
  });

  if (p.isCancel(choice)) {
    p.outro("Aborted.");
    process.exit(1);
  }

  const selectedAgent: AgentKind = choice === "manual" ? detectDefaultAgent() : choice;
  const context = detectProjectConfigContext(gitRoot, selectedAgent);

  if (choice === "manual") {
    await Bun.write(
      webmuxYaml,
      buildStarterTemplate({
        projectName: context.projectName,
        mainBranch: context.mainBranch,
        defaultAgent: context.defaultAgent,
        packageManager: context.packageManager,
      }),
    );
    p.log.success(".webmux.yaml starter template created");
  } else {
    const label = agentLabel(choice);
    const starterTemplate = buildStarterTemplate({
      projectName: context.projectName,
      mainBranch: context.mainBranch,
      defaultAgent: choice,
      packageManager: context.packageManager,
    });

    await Bun.write(webmuxYaml, starterTemplate);

    const prompt = buildInitPromptSpec({ ...context, defaultAgent: choice });
    const command = buildInitAgentCommand(choice, prompt);
    const streamPrinter = createAgentStreamPrinter(label);

    p.log.step(`Running ${label} to adapt the starter .webmux.yaml...`);
    const result = await runInitAgentCommand(command, gitRoot, { onEvent: streamPrinter.onEvent });
    streamPrinter.finish();

    if (!existsSync(webmuxYaml)) {
      p.log.error(`${label} removed .webmux.yaml`);

      const details = [
        result.summary ? `Summary:\n${result.summary}` : "",
        result.stderr.trim() ? `stderr:\n${result.stderr.trim()}` : "",
      ].filter((entry) => entry.length > 0).join("\n\n");

      if (details) {
        p.note(details, `${label} output`);
      }
      p.outro("Setup incomplete.");
      process.exit(1);
    }

    const finalYaml = await Bun.file(webmuxYaml).text();
    const changedTemplate = finalYaml !== starterTemplate;

    if (result.exitCode === 0 && changedTemplate) {
      p.log.success(`${label} adapted .webmux.yaml`);
    } else if (result.exitCode === 0) {
      p.log.warning(`${label} left the starter template unchanged`);
      p.log.warning(`${label} did not change the starter template. Review .webmux.yaml manually.`);
    } else if (changedTemplate) {
      p.log.warning(`${label} updated .webmux.yaml`);
      p.log.warning(`${label} exited with code ${result.exitCode}. Review the generated file before using it.`);
    } else {
      p.log.warning(`${label} left the starter template in place`);
      p.log.warning(`${label} exited with code ${result.exitCode}. The starter template is still there for manual editing.`);
    }

    if (result.summary && !streamPrinter.sawAssistantText()) {
      p.note(result.summary, `${label} summary`);
    }

    const trimmedStderr = result.stderr.trim();
    if (trimmedStderr) {
      p.note(trimmedStderr, `${label} stderr`);
    }
  }
}

// Step 5 — Summary
p.outro("You're all set! Next steps:");
console.log();
console.log("  1. Review .webmux.yaml and adjust panes, ports, and profiles if needed");
console.log("  2. Run: webmux");
console.log('  3. Enable tab completion: eval "$(webmux completion zsh)"  (or bash)');
console.log();
