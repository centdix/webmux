import { basename, extname } from "node:path";
import { WorktreeArtifactRecordSchema, type ArtifactKind, type WorktreeArtifactRecord } from "@webmux/api-contract";

export const MAX_ARTIFACT_CONTENT_BYTES = 5 * 1024 * 1024;

const ARTIFACT_KINDS: Record<string, ArtifactKind> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".html": "html",
  ".htm": "html",
};

const ARTIFACT_IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function artifactImageTypeFromPath(path: string): string | undefined {
  return ARTIFACT_IMAGE_TYPES[extname(path).toLowerCase()];
}

export function artifactKindFromPath(path: string): ArtifactKind {
  if (artifactImageTypeFromPath(path)) return "image";
  return ARTIFACT_KINDS[extname(path).toLowerCase()] ?? "text";
}

function artifactSlugBase(path: string): string {
  const name = basename(path, extname(path));
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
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
 *  title changes only when one is given. `created` tells the two apart. */
export function upsertArtifact(
  artifacts: readonly WorktreeArtifactRecord[],
  input: { path: string; title?: string },
  now: string,
): { artifacts: WorktreeArtifactRecord[]; artifact: WorktreeArtifactRecord; created: boolean } {
  const existing = artifacts.find((artifact) => artifact.path === input.path);
  if (existing) {
    const artifact = { ...existing, title: input.title ?? existing.title, updatedAt: now };
    return { artifacts: artifacts.map((entry) => (entry === existing ? artifact : entry)), artifact, created: false };
  }
  const artifact: WorktreeArtifactRecord = {
    id: uniqueArtifactId(input.path, new Set(artifacts.map((entry) => entry.id))),
    path: input.path,
    title: input.title ?? basename(input.path),
    kind: artifactKindFromPath(input.path),
    createdAt: now,
    updatedAt: now,
  };
  return { artifacts: [...artifacts, artifact], artifact, created: true };
}

/** The list without artifact `id`, or null when no artifact has that id. */
export function removeArtifact(
  artifacts: readonly WorktreeArtifactRecord[],
  id: string,
): WorktreeArtifactRecord[] | null {
  const remaining = artifacts.filter((artifact) => artifact.id !== id);
  return remaining.length === artifacts.length ? null : remaining;
}

/** Valid entries of a persisted `artifacts.json`; anything else is dropped. */
export function parseArtifacts(raw: unknown): WorktreeArtifactRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap<WorktreeArtifactRecord>((entry) => {
    const parsed = WorktreeArtifactRecordSchema.safeParse(entry);
    if (!parsed.success) return [];
    const artifact = parsed.data;
    // Older versions registered raster images as text.
    if (artifact.kind === "text" && artifactImageTypeFromPath(artifact.path)) {
      return [{ ...artifact, kind: "image" }];
    }
    return [artifact];
  });
}
