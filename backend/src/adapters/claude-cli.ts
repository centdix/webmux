import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { log } from "../lib/log";

export type ClaudeCliConversationMessageKind = "text" | "thinking" | "toolUse" | "toolResult";

export interface ClaudeCliConversationMessage {
  id: string;
  turnId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string | null;
  kind?: ClaudeCliConversationMessageKind;
  toolName?: string;
  toolCallId?: string;
}

export interface ClaudeCliSession {
  sessionId: string;
  cwd: string;
  path: string;
  gitBranch: string | null;
  createdAt: string | null;
  lastSeenAt: string | null;
  messages: ClaudeCliConversationMessage[];
}

export interface ClaudeCliSessionSummary {
  sessionId: string;
  cwd: string;
  path: string;
  lastSeenAt: string;
}

export interface ClaudeCliGateway {
  listSessions(cwd: string): Promise<ClaudeCliSessionSummary[]>;
  readSession(sessionId: string, cwd: string): Promise<ClaudeCliSession | null>;
}

interface ClaudeStoredRecord {
  cwd?: unknown;
  gitBranch?: unknown;
  message?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  type?: unknown;
  uuid?: unknown;
}

interface ClaudeStoredMessage {
  content?: unknown;
  id?: unknown;
  role?: unknown;
  stop_reason?: unknown;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function readString(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

const TOOL_PAYLOAD_TRUNCATE_LIMIT = 2000;

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string, limit = TOOL_PAYLOAD_TRUNCATE_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… (truncated, ${text.length - limit} more chars)`;
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return truncate(content.trim());
  if (!Array.isArray(content)) return truncate(compactJson(content));
  const text = content
    .map((entry) => {
      if (!isRecord(entry)) return "";
      if (entry.type === "text" && typeof entry.text === "string") return entry.text;
      return compactJson(entry);
    })
    .join("")
    .trim();
  return truncate(text);
}

// Summarized thinking text (`--thinking-display summarized`); null when the
// block is not thinking or carries only a signature.
function readThinkingText(block: Record<string, unknown>): string | null {
  if (block.type !== "thinking" || typeof block.thinking !== "string") return null;
  const text = block.thinking.trim();
  return text.length > 0 ? text : null;
}

function isTopLevelClaudeUserPrompt(raw: ClaudeStoredRecord): raw is ClaudeStoredRecord & {
  message: ClaudeStoredMessage & { content: string; role: "user" };
  type: "user";
  uuid: string;
} {
  if (raw.type !== "user" || !isRecord(raw.message)) return false;
  return (
    raw.message.role === "user" &&
    typeof raw.message.content === "string" &&
    typeof raw.uuid === "string" &&
    raw.message.content.trim().length > 0
  );
}

function isClaudeUserToolResultRecord(raw: ClaudeStoredRecord): raw is ClaudeStoredRecord & {
  message: ClaudeStoredMessage & { content: unknown[]; role: "user" };
  type: "user";
  uuid: string;
} {
  if (raw.type !== "user" || !isRecord(raw.message)) return false;
  return raw.message.role === "user" && Array.isArray(raw.message.content) && typeof raw.uuid === "string";
}

function isClaudeAssistantRecord(raw: ClaudeStoredRecord): raw is ClaudeStoredRecord & {
  message: ClaudeStoredMessage & { role: "assistant" };
  type: "assistant";
  uuid: string;
} {
  if (raw.type !== "assistant" || !isRecord(raw.message)) return false;
  return raw.message.role === "assistant" && typeof raw.uuid === "string";
}

export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function readClaudeProjectsRoot(): string {
  const home = Bun.env.HOME;
  if (!home) {
    throw new Error("HOME is required to resolve Claude sessions");
  }

  return join(home, ".claude", "projects");
}

async function listJsonlFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

async function findClaudeSessionPath(sessionId: string, cwd: string): Promise<string | null> {
  const projectsRoot = readClaudeProjectsRoot();
  const primaryPath = join(projectsRoot, encodeClaudeProjectDir(cwd), `${sessionId}.jsonl`);
  try {
    await stat(primaryPath);
    return primaryPath;
  } catch {
    // Fall through to a broader scan.
  }

  const projectDirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsRoot, entry.name, `${sessionId}.jsonl`);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      continue;
    }
  }

  return null;
}

function parseClaudeSessionRecords(text: string): ClaudeStoredRecord[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith("{"))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as ClaudeStoredRecord];
      } catch {
        // The prefix filter already drops obvious non-JSON noise, so anything
        // reaching this catch is a corrupt JSON record — warn so a regression
        // (e.g. partial write, truncated session file) is visible.
        log.warn(`[agents] failed to parse Claude session line: ${line.slice(0, 120)}`);
        return [];
      }
    });
}

export function buildClaudeSessionFromText(input: { path: string; sessionId: string; text: string }): ClaudeCliSession {
  const records = parseClaudeSessionRecords(input.text);
  const messages: ClaudeCliConversationMessage[] = [];
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let createdAt: string | null = null;
  let lastSeenAt: string | null = null;
  let currentTurnId: string | null = null;

  // Content-block index per Anthropic message id, mirroring the live stream's
  // `content_block.index`. Every block of a message advances the counter (even
  // skipped thinking/empty blocks) so persisted ids line up with live ids.
  const blockIndexByMessage = new Map<string, number>();
  const nextBlockIndex = (messageId: string): number => {
    const index = blockIndexByMessage.get(messageId) ?? 0;
    blockIndexByMessage.set(messageId, index + 1);
    return index;
  };

  for (const record of records) {
    cwd ??= readString(record.cwd);
    gitBranch ??= readString(record.gitBranch);
    if (!createdAt) {
      createdAt = readString(record.timestamp);
    }
    lastSeenAt = readString(record.timestamp) ?? lastSeenAt;

    if (isTopLevelClaudeUserPrompt(record)) {
      currentTurnId = record.uuid;
      messages.push({
        id: record.uuid,
        turnId: record.uuid,
        role: "user",
        kind: "text",
        text: record.message.content.trim(),
        createdAt: readString(record.timestamp),
      });
      continue;
    }

    if (!currentTurnId) continue;

    if (isClaudeUserToolResultRecord(record)) {
      for (const entry of record.message.content) {
        if (!isRecord(entry) || entry.type !== "tool_result") continue;
        const text = extractToolResultText(entry.content);
        if (text.length === 0) continue;
        const toolCallId = readString(entry.tool_use_id);
        messages.push({
          id: `tool_result:${toolCallId ?? `${record.uuid}`}`,
          turnId: currentTurnId,
          role: "user",
          kind: "toolResult",
          ...(toolCallId ? { toolCallId } : {}),
          text,
          createdAt: readString(record.timestamp),
        });
      }
      continue;
    }

    if (!isClaudeAssistantRecord(record)) continue;
    if (!Array.isArray(record.message.content)) continue;
    const messageId = readString(record.message.id) ?? record.uuid;

    for (const block of record.message.content) {
      if (!isRecord(block)) continue;
      const index = nextBlockIndex(messageId);
      const thinking = readThinkingText(block);
      if (thinking) {
        messages.push({
          id: `${messageId}:${index}`,
          turnId: currentTurnId,
          role: "assistant",
          kind: "thinking",
          text: thinking,
          createdAt: readString(record.timestamp),
        });
        continue;
      }
      if (block.type === "text" && typeof block.text === "string") {
        const text = block.text.trim();
        if (text.length === 0) continue;
        messages.push({
          id: `${messageId}:${index}`,
          turnId: currentTurnId,
          role: "assistant",
          kind: "text",
          text,
          createdAt: readString(record.timestamp),
        });
        continue;
      }
      if (block.type === "tool_use") {
        const toolName = typeof block.name === "string" ? block.name : "tool";
        const toolCallId = readString(block.id);
        const text = truncate(compactJson(block.input ?? {}));
        messages.push({
          id: `${messageId}:${index}`,
          turnId: currentTurnId,
          role: "assistant",
          kind: "toolUse",
          toolName,
          ...(toolCallId ? { toolCallId } : {}),
          text,
          createdAt: readString(record.timestamp),
        });
        continue;
      }
    }
  }

  return {
    sessionId: input.sessionId,
    cwd: cwd ?? "",
    path: input.path,
    gitBranch,
    createdAt,
    lastSeenAt,
    messages,
  };
}

export class ClaudeCliClient implements ClaudeCliGateway {
  async listSessions(cwd: string): Promise<ClaudeCliSessionSummary[]> {
    const projectsRoot = readClaudeProjectsRoot();
    const primaryDir = join(projectsRoot, encodeClaudeProjectDir(cwd));
    const primaryFiles = await listJsonlFiles(primaryDir);
    if (primaryFiles.length > 0) {
      return await this.summarizeSessionFiles(primaryFiles, cwd);
    }

    const projectDirs = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    const matchedFiles: string[] = [];
    for (const entry of projectDirs) {
      if (!entry.isDirectory()) continue;
      const files = await listJsonlFiles(join(projectsRoot, entry.name));
      for (const filePath of files) {
        const session = await this.readSessionFile(filePath);
        if (session?.cwd === cwd) {
          matchedFiles.push(filePath);
        }
      }
    }

    return await this.summarizeSessionFiles(matchedFiles, cwd);
  }

  async readSession(sessionId: string, cwd: string): Promise<ClaudeCliSession | null> {
    const filePath = await findClaudeSessionPath(sessionId, cwd);
    if (!filePath) return null;
    return await this.readSessionFile(filePath);
  }

  private async summarizeSessionFiles(filePaths: string[], cwd: string): Promise<ClaudeCliSessionSummary[]> {
    const items = await Promise.all(
      filePaths.map(async (filePath) => {
        const info = await stat(filePath).catch(() => null);
        if (!info) return null;
        return {
          sessionId: basename(filePath, ".jsonl"),
          cwd,
          path: filePath,
          lastSeenAt: info.mtime.toISOString(),
        };
      }),
    );

    return items
      .filter((item): item is ClaudeCliSessionSummary => item !== null)
      .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));
  }

  private async readSessionFile(filePath: string): Promise<ClaudeCliSession | null> {
    try {
      const text = await Bun.file(filePath).text();
      return buildClaudeSessionFromText({
        path: filePath,
        sessionId: basename(filePath, ".jsonl"),
        text,
      });
    } catch {
      return null;
    }
  }
}
