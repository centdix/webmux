import { basename, extname } from "node:path";

export type ArtifactKind = "markdown" | "html" | "text";

/** A file an agent registered for a worktree with `webmux artifact <path>`,
 *  persisted in the worktree's `artifacts.json`. The path is the key. */
export interface WorktreeArtifact {
  id: string;
  path: string;
  title: string;
  kind: ArtifactKind;
  createdAt: string;
  updatedAt: string;
}

/** An artifact as served by the API, with a stat of its file taken at read time. */
export interface WorktreeArtifactView extends WorktreeArtifact {
  exists: boolean;
  mtimeMs: number | null;
  size: number | null;
}

export const MAX_ARTIFACT_CONTENT_BYTES = 5 * 1024 * 1024;

const ARTIFACT_KINDS: Record<string, ArtifactKind> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".html": "html",
  ".htm": "html",
};

export function artifactKindFromPath(path: string): ArtifactKind {
  return ARTIFACT_KINDS[extname(path).toLowerCase()] ?? "text";
}

function artifactSlugBase(path: string): string {
  const name = basename(path, extname(path));
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "artifact";
}

/** Slug from the basename, suffixed (`plan-2`, `plan-3`…) when already taken. */
export function uniqueArtifactId(path: string, taken: ReadonlySet<string>): string {
  const base = artifactSlugBase(path);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** Register `path`, or refresh it when already registered: `updatedAt` moves, and the
 *  title changes only when one is given. */
export function upsertArtifact(
  artifacts: readonly WorktreeArtifact[],
  input: { path: string; title?: string },
  now: string,
): { artifacts: WorktreeArtifact[]; artifact: WorktreeArtifact } {
  const existing = artifacts.find((artifact) => artifact.path === input.path);
  if (existing) {
    const artifact = { ...existing, title: input.title ?? existing.title, updatedAt: now };
    return { artifacts: artifacts.map((entry) => (entry === existing ? artifact : entry)), artifact };
  }
  const artifact: WorktreeArtifact = {
    id: uniqueArtifactId(input.path, new Set(artifacts.map((entry) => entry.id))),
    path: input.path,
    title: input.title ?? basename(input.path),
    kind: artifactKindFromPath(input.path),
    createdAt: now,
    updatedAt: now,
  };
  return { artifacts: [...artifacts, artifact], artifact };
}

/** The list without artifact `id`, or null when no artifact has that id. */
export function removeArtifact(artifacts: readonly WorktreeArtifact[], id: string): WorktreeArtifact[] | null {
  const remaining = artifacts.filter((artifact) => artifact.id !== id);
  return remaining.length === artifacts.length ? null : remaining;
}

function isWorktreeArtifact(value: unknown): value is WorktreeArtifact {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string"
    && typeof v.path === "string"
    && typeof v.title === "string"
    && (v.kind === "markdown" || v.kind === "html" || v.kind === "text")
    && typeof v.createdAt === "string"
    && typeof v.updatedAt === "string";
}

/** Valid entries of a persisted `artifacts.json`; anything else is dropped. */
export function parseArtifacts(raw: unknown): WorktreeArtifact[] {
  return Array.isArray(raw) ? raw.filter(isWorktreeArtifact) : [];
}
