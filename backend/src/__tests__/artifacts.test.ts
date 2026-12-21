import { describe, expect, it } from "bun:test";
import {
  artifactKindFromPath,
  parseArtifacts,
  removeArtifact,
  uniqueArtifactId,
  upsertArtifact,
} from "../domain/artifacts";
import type { WorktreeArtifactRecord } from "@webmux/api-contract";

const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";

function artifact(overrides: Partial<WorktreeArtifactRecord> = {}): WorktreeArtifactRecord {
  return {
    id: "plan",
    path: "/w/plan.md",
    title: "plan.md",
    kind: "markdown",
    createdAt: T1,
    updatedAt: T1,
    ...overrides,
  };
}

describe("artifactKindFromPath", () => {
  it("maps extensions case-insensitively, defaulting to text", () => {
    expect(artifactKindFromPath("/a/x.md")).toBe("markdown");
    expect(artifactKindFromPath("/a/x.markdown")).toBe("markdown");
    expect(artifactKindFromPath("/a/x.MD")).toBe("markdown");
    expect(artifactKindFromPath("/a/x.html")).toBe("html");
    expect(artifactKindFromPath("/a/x.htm")).toBe("html");
    for (const extension of ["PNG", "jpg", "jpeg", "webp", "gif"]) {
      expect(artifactKindFromPath(`/a/x.${extension}`)).toBe("image");
    }
    expect(artifactKindFromPath("/a/x.svg")).toBe("text");
    expect(artifactKindFromPath("/a/x.log")).toBe("text");
    expect(artifactKindFromPath("/a/Makefile")).toBe("text");
  });
});

describe("uniqueArtifactId", () => {
  it("slugs the basename and dedups with numeric suffixes", () => {
    const taken = new Set<string>();
    expect(uniqueArtifactId("/a/plan.md", taken)).toBe("plan");
    taken.add("plan");
    expect(uniqueArtifactId("/b/plan.html", taken)).toBe("plan-2");
    taken.add("plan-2");
    expect(uniqueArtifactId("/c/plan.txt", taken)).toBe("plan-3");
  });

  it("normalizes non-alphanumeric names and falls back to artifact", () => {
    expect(uniqueArtifactId("/a/My Design_Doc (v2).md", new Set())).toBe("my-design-doc-v2");
    expect(uniqueArtifactId("/a/___.md", new Set())).toBe("artifact");
    expect(uniqueArtifactId("/a/___.md", new Set(["artifact"]))).toBe("artifact-2");
  });
});

describe("upsertArtifact", () => {
  it("adds a new artifact with defaults", () => {
    const { artifacts, artifact: created } = upsertArtifact([], { path: "/w/plan.md" }, T1);
    expect(created).toEqual(artifact());
    expect(artifacts).toEqual([created]);
  });

  it("uses the given title for a new artifact", () => {
    expect(upsertArtifact([], { path: "/w/a.html", title: "Mock" }, T1).artifact).toMatchObject({
      title: "Mock",
      kind: "html",
    });
  });

  it("refreshes an existing path without duplicating", () => {
    const existing = artifact({ title: "Custom" });
    const kept = upsertArtifact([existing], { path: existing.path }, T2);
    expect(kept.artifacts).toHaveLength(1);
    expect(kept.artifact).toEqual({ ...existing, updatedAt: T2 });

    const renamed = upsertArtifact(kept.artifacts, { path: existing.path, title: "New" }, T2);
    expect(renamed.artifacts).toHaveLength(1);
    expect(renamed.artifact).toMatchObject({ id: "plan", createdAt: T1, updatedAt: T2, title: "New" });
  });

  it("gives a distinct id to a different path with the same basename", () => {
    const first = upsertArtifact([], { path: "/a/plan.md" }, T1);
    const second = upsertArtifact(first.artifacts, { path: "/b/plan.md" }, T1);
    expect(second.artifacts.map((entry) => entry.id)).toEqual(["plan", "plan-2"]);
  });
});

describe("removeArtifact", () => {
  it("removes by id and returns null for an unknown id", () => {
    const list = [artifact(), artifact({ id: "other", path: "/w/other.md" })];
    expect(removeArtifact(list, "plan")?.map((entry) => entry.id)).toEqual(["other"]);
    expect(removeArtifact(list, "nope")).toBeNull();
  });
});

describe("parseArtifacts", () => {
  it("keeps valid entries and drops invalid ones", () => {
    const valid = artifact();
    expect(parseArtifacts([valid, { id: "x" }, null, "str", { ...valid, kind: "pdf" }, { ...valid, id: 3 }])).toEqual([
      valid,
    ]);
  });

  it("recognizes previously registered images without changing their IDs", () => {
    const legacy = artifact({ id: "screenshot-2", path: "/w/screenshot.png", kind: "text" });
    expect(parseArtifacts([legacy])).toEqual([{ ...legacy, kind: "image" }]);
  });

  it("returns an empty list for non-arrays", () => {
    expect(parseArtifacts({})).toEqual([]);
    expect(parseArtifacts(null)).toEqual([]);
    expect(parseArtifacts("x")).toEqual([]);
  });
});
