import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ArchivedWorktreeEntry,
  ClaudeWorktreeConversationMeta,
  CiCheck,
  CodexWorktreeConversationMeta,
  ControlEnvMap,
  OpenSessionsState,
  PrComment,
  PrEntry,
  PrStack,
  WorktreeConversationMeta,
  WorktreeArchiveState,
  WorktreeMeta,
  WorktreeStoragePaths,
  WorktreeTab,
} from "../domain/model";
import type { WorktreeArtifactRecord } from "@webmux/api-contract";
import { parseArtifacts } from "../domain/artifacts";
import { createKeyedSerializer } from "../lib/async";
import { writeFileAtomic } from "../lib/file-atomic";
import {
  conversationSessionId,
  OPEN_SESSIONS_STATE_VERSION,
  ROOT_TAB_ID,
  WORKTREE_ARCHIVE_STATE_VERSION,
} from "../domain/model";

const SAFE_ENV_VALUE_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const DOTENV_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)/;

function quoteEnvValue(value: string): string {
  if (value.length > 0 && SAFE_ENV_VALUE_RE.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function parseDotenv(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of content.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const match = DOTENV_LINE_RE.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = match[2];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.trimEnd();
    }
    env[key] = value;
  }
  return env;
}

export async function loadDotenvLocal(worktreePath: string): Promise<Record<string, string>> {
  try {
    const content = await Bun.file(join(worktreePath, ".env.local")).text();
    return parseDotenv(content);
  } catch {
    return {};
  }
}

export function getWorktreeStoragePaths(gitDir: string): WorktreeStoragePaths {
  const webmuxDir = join(gitDir, "webmux");
  return {
    gitDir,
    webmuxDir,
    metaPath: join(webmuxDir, "meta.json"),
    runtimeEnvPath: join(webmuxDir, "runtime.env"),
    controlEnvPath: join(webmuxDir, "control.env"),
    prsPath: join(webmuxDir, "prs.json"),
    artifactsPath: join(webmuxDir, "artifacts.json"),
    systemPromptPath: join(webmuxDir, "system-prompt.md"),
    acpTurnPath: join(webmuxDir, "acp-turn.json"),
    acpSystemPromptPath: join(webmuxDir, "acp-system-prompt.md"),
    acpConfigPath: join(webmuxDir, "acp-config.json"),
  };
}

export function getProjectArchiveStatePath(gitDir: string): string {
  return join(gitDir, "webmux", "archive.json");
}

export function getProjectOpenSessionsStatePath(gitDir: string): string {
  return join(gitDir, "webmux", "open-sessions.json");
}

export async function ensureWorktreeStorageDirs(gitDir: string): Promise<WorktreeStoragePaths> {
  const paths = getWorktreeStoragePaths(gitDir);
  await mkdir(paths.webmuxDir, { recursive: true });
  return paths;
}

export async function readWorktreeMeta(gitDir: string): Promise<WorktreeMeta | null> {
  const { metaPath } = getWorktreeStoragePaths(gitDir);
  try {
    const raw = (await Bun.file(metaPath).json()) as WorktreeMeta & { allocatedPorts?: unknown };
    // Left over from the removed `services` config; dropped so it is not written back.
    delete raw.allocatedPorts;
    return normalizeWorktreeMeta(raw);
  } catch {
    return null;
  }
}

export async function writeWorktreeMeta(gitDir: string, meta: WorktreeMeta): Promise<void> {
  const { metaPath } = await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(metaPath, JSON.stringify(meta, null, 2) + "\n");
}

function isArchivedWorktreeEntry(raw: unknown): raw is ArchivedWorktreeEntry {
  return isRecord(raw) && typeof raw.path === "string" && typeof raw.archivedAt === "string";
}

function emptyWorktreeArchiveState(): WorktreeArchiveState {
  return {
    schemaVersion: WORKTREE_ARCHIVE_STATE_VERSION,
    entries: [],
  };
}

function isWorktreeArchiveState(raw: unknown): raw is WorktreeArchiveState {
  return (
    isRecord(raw) &&
    typeof raw.schemaVersion === "number" &&
    Array.isArray(raw.entries) &&
    raw.entries.every((entry) => isArchivedWorktreeEntry(entry))
  );
}

export async function readWorktreeArchiveState(gitDir: string): Promise<WorktreeArchiveState> {
  const archivePath = getProjectArchiveStatePath(gitDir);
  try {
    const raw: unknown = await Bun.file(archivePath).json();
    return isWorktreeArchiveState(raw)
      ? {
          schemaVersion: raw.schemaVersion,
          entries: raw.entries.map((entry) => ({ ...entry })),
        }
      : emptyWorktreeArchiveState();
  } catch {
    return emptyWorktreeArchiveState();
  }
}

export async function writeWorktreeArchiveState(gitDir: string, state: WorktreeArchiveState): Promise<void> {
  const archivePath = getProjectArchiveStatePath(gitDir);
  await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(archivePath, JSON.stringify(state, null, 2) + "\n");
}

function emptyOpenSessionsState(): OpenSessionsState {
  return {
    schemaVersion: OPEN_SESSIONS_STATE_VERSION,
    savedAt: "",
    branches: [],
  };
}

function isOpenSessionsState(raw: unknown): raw is OpenSessionsState {
  return (
    isRecord(raw) &&
    typeof raw.schemaVersion === "number" &&
    typeof raw.savedAt === "string" &&
    Array.isArray(raw.branches) &&
    raw.branches.every((branch) => typeof branch === "string")
  );
}

export async function readOpenSessionsState(gitDir: string): Promise<OpenSessionsState> {
  const statePath = getProjectOpenSessionsStatePath(gitDir);
  try {
    const raw: unknown = await Bun.file(statePath).json();
    return isOpenSessionsState(raw)
      ? {
          schemaVersion: raw.schemaVersion,
          savedAt: raw.savedAt,
          branches: [...raw.branches],
        }
      : emptyOpenSessionsState();
  } catch {
    return emptyOpenSessionsState();
  }
}

export async function writeOpenSessionsState(gitDir: string, state: OpenSessionsState): Promise<void> {
  const statePath = getProjectOpenSessionsStatePath(gitDir);
  await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(statePath, JSON.stringify(state, null, 2) + "\n");
}

export function buildRuntimeEnvMap(
  meta: WorktreeMeta,
  extraEnv: Record<string, string> = {},
  dotenvValues: Record<string, string> = {},
): Record<string, string> {
  return {
    ...dotenvValues,
    ...meta.startupEnvValues,
    ...extraEnv,
    WEBMUX_WORKTREE_ID: meta.worktreeId,
    WEBMUX_BRANCH: meta.branch,
    WEBMUX_PROFILE: meta.profile,
    WEBMUX_AGENT: meta.agent,
    WEBMUX_RUNTIME: meta.runtime,
  };
}

export function buildControlEnvMap(input: {
  controlUrl: string;
  controlToken: string;
  worktreeId: string;
  branch: string;
}): ControlEnvMap {
  return {
    WEBMUX_CONTROL_URL: input.controlUrl,
    WEBMUX_CONTROL_TOKEN: input.controlToken,
    WEBMUX_WORKTREE_ID: input.worktreeId,
    WEBMUX_BRANCH: input.branch,
  };
}

export function renderEnvFile(env: Record<string, string>): string {
  const lines = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${quoteEnvValue(value)}`);
  return lines.join("\n") + "\n";
}

export async function writeRuntimeEnv(gitDir: string, env: Record<string, string>): Promise<void> {
  const { runtimeEnvPath } = await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(runtimeEnvPath, renderEnvFile(env));
}

export async function writeControlEnv(gitDir: string, env: ControlEnvMap): Promise<void> {
  const { controlEnvPath } = await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(controlEnvPath, renderEnvFile(env));
}

/** Writes the agent's system prompt and returns its path, which the launch command reads. */
export async function writeSystemPrompt(gitDir: string, systemPrompt: string): Promise<string> {
  const { systemPromptPath } = await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(systemPromptPath, systemPrompt);
  return systemPromptPath;
}

/** Writes the chat's system prompt apart from the TUI's, whose copy has the profile env expanded. */
export async function writeAcpSystemPrompt(gitDir: string, systemPrompt: string): Promise<string> {
  const { acpSystemPromptPath } = await ensureWorktreeStorageDirs(gitDir);
  await Bun.write(acpSystemPromptPath, systemPrompt);
  return acpSystemPromptPath;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function normalizeConversationMeta(
  raw: WorktreeConversationMeta | null | undefined,
): WorktreeConversationMeta | null | undefined {
  if (!raw) return raw;

  if (raw.provider === "codexAppServer") {
    const conversationId = raw.conversationId || raw.threadId;
    const threadId = raw.threadId || raw.conversationId;
    if (!conversationId || !threadId) return undefined;
    const normalized: CodexWorktreeConversationMeta = {
      provider: "codexAppServer",
      conversationId,
      threadId,
      cwd: raw.cwd,
      lastSeenAt: raw.lastSeenAt,
    };
    return normalized;
  }

  const conversationId = raw.conversationId || raw.sessionId;
  const sessionId = raw.sessionId || raw.conversationId;
  if (!conversationId || !sessionId) return undefined;
  if (raw.provider === "opencode" || raw.provider === "pi") {
    return { provider: raw.provider, conversationId, sessionId, cwd: raw.cwd, lastSeenAt: raw.lastSeenAt };
  }
  const normalized: ClaudeWorktreeConversationMeta = {
    provider: "claudeCode",
    conversationId,
    sessionId,
    cwd: raw.cwd,
    lastSeenAt: raw.lastSeenAt,
  };
  return normalized;
}

function normalizeOptionalString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

/** Backfill a single root tab for worktrees created before tabs existed. Returns
 *  null when the meta already carries tabs so normalization can no-op. */
function backfillTabs(meta: WorktreeMeta): Pick<WorktreeMeta, "tabs" | "activeTabId" | "forkCounter"> | null {
  if (meta.tabs && meta.tabs.length > 0) return null;
  const rootTab: WorktreeTab = {
    tabId: ROOT_TAB_ID,
    kind: "root",
    label: "Root",
    seq: null,
    sessionId: conversationSessionId(meta.conversation),
    createdAt: meta.createdAt,
  };
  return {
    tabs: [rootTab],
    activeTabId: ROOT_TAB_ID,
    forkCounter: meta.forkCounter ?? 0,
  };
}

function normalizeWorktreeMeta(meta: WorktreeMeta): WorktreeMeta {
  const conversation = normalizeConversationMeta(meta.conversation);
  const normalizedLabel = normalizeOptionalString(meta.label);
  const tabBackfill = backfillTabs(meta);
  if (conversation === meta.conversation && normalizedLabel === meta.label && tabBackfill === null) {
    return meta;
  }

  const rest: WorktreeMeta = { ...meta };
  delete rest.label;
  delete rest.conversation;
  return {
    ...rest,
    ...(normalizedLabel ? { label: normalizedLabel } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(tabBackfill ?? {}),
  };
}

function isPrComment(raw: unknown): raw is PrComment {
  if (!isRecord(raw)) return false;
  return (
    (raw.type === "comment" || raw.type === "inline") &&
    typeof raw.author === "string" &&
    typeof raw.body === "string" &&
    typeof raw.createdAt === "string" &&
    (raw.path === undefined || typeof raw.path === "string") &&
    (raw.line === undefined || raw.line === null || typeof raw.line === "number") &&
    (raw.diffHunk === undefined || typeof raw.diffHunk === "string") &&
    (raw.isReply === undefined || typeof raw.isReply === "boolean")
  );
}

/** `jobId` is absent in checks written before it replaced the run id; the read path defaults it to null. */
function isCiCheck(raw: unknown): raw is Omit<CiCheck, "jobId"> & { jobId?: number | null } {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.name === "string" &&
    (raw.status === "pending" || raw.status === "success" || raw.status === "failed" || raw.status === "skipped") &&
    (raw.url === null || typeof raw.url === "string") &&
    (raw.jobId === undefined || raw.jobId === null || typeof raw.jobId === "number")
  );
}

function isPrStack(raw: unknown): raw is PrStack {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.number === "number" &&
    Array.isArray(raw.layers) &&
    raw.layers.every(
      (layer) =>
        isRecord(layer) &&
        typeof layer.branch === "string" &&
        typeof layer.number === "number" &&
        typeof layer.url === "string" &&
        typeof layer.state === "string" &&
        typeof layer.isDraft === "boolean" &&
        typeof layer.reviewDecision === "string" &&
        typeof layer.ciStatus === "string",
    )
  );
}

/** `isDraft` is absent in entries written before draft tracking existed; the read
 *  path defaults it to false rather than discarding the stored PR. */
function isPrEntry(raw: unknown): raw is Omit<PrEntry, "isDraft" | "reviewDecision" | "ciChecks"> & {
  isDraft?: boolean;
  ciChecks: (Omit<CiCheck, "jobId"> & { jobId?: number | null })[];
  reviewDecision?: PrEntry["reviewDecision"];
} {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.repo === "string" &&
    typeof raw.number === "number" &&
    (raw.branch === undefined || typeof raw.branch === "string") &&
    (raw.state === "open" || raw.state === "closed" || raw.state === "merged") &&
    (raw.isDraft === undefined || typeof raw.isDraft === "boolean") &&
    (raw.reviewDecision === undefined || typeof raw.reviewDecision === "string") &&
    typeof raw.url === "string" &&
    typeof raw.updatedAt === "string" &&
    (raw.ciStatus === "none" ||
      raw.ciStatus === "pending" ||
      raw.ciStatus === "success" ||
      raw.ciStatus === "failed") &&
    Array.isArray(raw.ciChecks) &&
    raw.ciChecks.every((check) => isCiCheck(check)) &&
    Array.isArray(raw.comments) &&
    raw.comments.every((comment) => isPrComment(comment)) &&
    (raw.stack === undefined || isPrStack(raw.stack))
  );
}

/** The repository's shared git dir for a worktree's git dir (itself for the main worktree). */
export async function resolveGitCommonDir(gitDir: string): Promise<string> {
  try {
    const commonDir = (await Bun.file(join(gitDir, "commondir")).text()).trim();
    if (!commonDir) return gitDir;
    return commonDir.startsWith("/") ? commonDir : resolve(gitDir, commonDir);
  } catch {
    return gitDir;
  }
}

export async function readWorktreePrs(gitDir: string): Promise<PrEntry[]> {
  const { prsPath } = getWorktreeStoragePaths(gitDir);
  try {
    const raw: unknown = await Bun.file(prsPath).json();
    if (!Array.isArray(raw) || !raw.every((entry) => isPrEntry(entry))) return [];
    return raw.map((entry) => ({
      ...entry,
      isDraft: entry.isDraft ?? false,
      reviewDecision: entry.reviewDecision ?? "none",
      ciChecks: entry.ciChecks.map((check) => ({ ...check, jobId: check.jobId ?? null })),
    }));
  } catch {
    return [];
  }
}

const serializePrUpdate = createKeyedSerializer();

/** Change the stored PRs, one update at a time per worktree. `update` gets the latest list and is
 *  synchronous, so no change can be lost to one made meanwhile; returning an equal list writes nothing.
 *  Resolves to whether the list changed. */
export async function updateWorktreePrs(gitDir: string, update: (current: PrEntry[]) => PrEntry[]): Promise<boolean> {
  return await serializePrUpdate(gitDir, async () => {
    const current = await readWorktreePrs(gitDir);
    const next = update(current);
    if (Bun.deepEquals(next, current)) return false;
    const { prsPath } = await ensureWorktreeStorageDirs(gitDir);
    await writeFileAtomic(prsPath, JSON.stringify(next, null, 2) + "\n");
    return true;
  });
}

export async function readWorktreeArtifacts(gitDir: string): Promise<WorktreeArtifactRecord[]> {
  const { artifactsPath } = getWorktreeStoragePaths(gitDir);
  try {
    return parseArtifacts(await Bun.file(artifactsPath).json());
  } catch {
    return [];
  }
}

export async function writeWorktreeArtifacts(gitDir: string, artifacts: WorktreeArtifactRecord[]): Promise<void> {
  const { artifactsPath } = await ensureWorktreeStorageDirs(gitDir);
  await writeFileAtomic(artifactsPath, JSON.stringify(artifacts, null, 2) + "\n");
}
