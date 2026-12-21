import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorktreeArtifact } from "@webmux/api-contract";
import { MAX_ARTIFACT_CONTENT_BYTES } from "../domain/artifacts";
import { readWorktreeArtifacts } from "../adapters/fs";
import { NotificationService } from "../services/notification-service";
import {
  deleteWorktreeArtifact,
  fetchWorktreeArtifactContent,
  listWorktreeArtifacts,
  registerWorktreeArtifact,
  type ArtifactWorktree,
  type WorktreeArtifactApiDeps,
} from "../services/worktree-artifact-api";

const worktree: ArtifactWorktree = { worktreeId: "wt_search", branch: "feature/search", path: "/unused" };

let dir: string;
let deps: WorktreeArtifactApiDeps;
let notifications: NotificationService;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "webmux-artifacts-"));
  const gitDir = join(dir, "gitdir");
  await mkdir(gitDir);
  notifications = new NotificationService("proj");
  deps = {
    resolveGitDir: async () => gitDir,
    notifications,
    project: "proj",
    dashboardOrigin: () => "http://dash.test:5111",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeFile(name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await Bun.write(path, content);
  return path;
}

async function view(response: Response): Promise<WorktreeArtifact> {
  return (await response.json()) as WorktreeArtifact;
}

async function listed(): Promise<WorktreeArtifact[]> {
  const response = await listWorktreeArtifacts(deps, worktree);
  return ((await response.json()) as { artifacts: WorktreeArtifact[] }).artifacts;
}

describe("worktree artifact API", () => {
  it("registers a symlinked path under its real path, once", async () => {
    const real = await writeFile("plan.md", "# Plan");
    const link = join(dir, "link.md");
    await symlink(real, link);
    await registerWorktreeArtifact(deps, worktree, { path: link });
    await registerWorktreeArtifact(deps, worktree, { path: real });
    expect((await listed()).map((artifact) => artifact.path)).toEqual([real]);
  });

  it("reports stat errors other than a missing file without the sandbox hint", async () => {
    const file = await writeFile("plan.md", "# Plan");
    const response = await registerWorktreeArtifact(deps, worktree, { path: join(file, "child.md") });
    expect(response.status).toBe(400);
    const error = ((await response.json()) as { error: string }).error;
    expect(error).toContain("ENOTDIR");
    expect(error).not.toContain("sandbox");
  });

  it("registers a file and returns a stat-ed view", async () => {
    const path = await writeFile("plan.md", "# Plan");
    const response = await registerWorktreeArtifact(deps, worktree, { path });
    expect(response.status).toBe(200);
    const body = await view(response);
    expect(body).toMatchObject({
      id: "plan",
      path,
      title: "plan.md",
      kind: "markdown",
      url: "http://dash.test:5111/?artifact=plan#proj/feature/search",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      exists: true,
      size: 6,
    });
    expect(typeof body.mtimeMs).toBe("number");
  });

  it("rejects relative paths, missing files and directories", async () => {
    expect((await registerWorktreeArtifact(deps, worktree, { path: "plan.md" })).status).toBe(400);

    const missing = await registerWorktreeArtifact(deps, worktree, { path: join(dir, "nope.md") });
    expect(missing.status).toBe(404);
    const error = ((await missing.json()) as { error: string }).error;
    expect(error).toContain("host");
    expect(error).toContain("sandbox");

    expect((await registerWorktreeArtifact(deps, worktree, { path: dir })).status).toBe(400);
    expect(await listed()).toEqual([]);
  });

  it("notifies on the first registration of a file only", async () => {
    const path = await writeFile("plan.md", "x");
    await registerWorktreeArtifact(deps, worktree, { path, title: "The plan" });
    await registerWorktreeArtifact(deps, worktree, { path, title: "Renamed" });
    await registerWorktreeArtifact(deps, worktree, { path: join(dir, "nope.md") });
    expect(notifications.list()).toMatchObject([
      {
        worktreeId: "wt_search",
        branch: "feature/search",
        type: "artifact_added",
        message: "New artifact on feature/search: The plan",
      },
    ]);
  });

  it("does not duplicate when the same path is registered again", async () => {
    const path = await writeFile("plan.md", "x");
    await registerWorktreeArtifact(deps, worktree, { path });
    await registerWorktreeArtifact(deps, worktree, { path, title: "Renamed" });
    const artifacts = await listed();
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({ id: "plan", title: "Renamed" });
  });

  it("lists exists:false with null stats once the file is deleted", async () => {
    const path = await writeFile("plan.md", "x");
    await registerWorktreeArtifact(deps, worktree, { path });
    expect((await listed())[0]).toMatchObject({ exists: true, size: 1 });
    await rm(path);
    expect((await listed())[0]).toMatchObject({ exists: false, mtimeMs: null, size: null });
  });

  it("deletes the registration but never the file", async () => {
    const path = await writeFile("plan.md", "x");
    await registerWorktreeArtifact(deps, worktree, { path });

    const removed = await deleteWorktreeArtifact(deps, worktree, "plan");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect(await listed()).toEqual([]);
    expect((await stat(path)).isFile()).toBe(true);

    expect((await deleteWorktreeArtifact(deps, worktree, "plan")).status).toBe(404);
  });

  it("serves raw bytes as text/plain with hardening headers, even for html", async () => {
    const html = "<script>alert(1)</script>";
    const md = await writeFile("plan.md", "# Plan\n");
    const page = await writeFile("page.html", html);
    await registerWorktreeArtifact(deps, worktree, { path: md });
    await registerWorktreeArtifact(deps, worktree, { path: page });

    const mdResponse = await fetchWorktreeArtifactContent(deps, worktree, "plan");
    expect(mdResponse.status).toBe(200);
    expect(await mdResponse.text()).toBe("# Plan\n");
    expect(mdResponse.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(mdResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(Number(mdResponse.headers.get("X-Artifact-Mtime"))).toBe((await stat(md)).mtimeMs);

    const htmlResponse = await fetchWorktreeArtifactContent(deps, worktree, "page");
    expect(await htmlResponse.text()).toBe(html);
    expect(htmlResponse.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(htmlResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(htmlResponse.headers.get("X-Artifact-Mtime")).not.toBeNull();
  });

  it("serves raster image bytes with their media type and keeps SVG as text", async () => {
    const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    const png = join(dir, "screenshot.PNG");
    await Bun.write(png, bytes);
    expect(await view(await registerWorktreeArtifact(deps, worktree, { path: png }))).toMatchObject({ kind: "image" });

    const response = await fetchWorktreeArtifactContent(deps, worktree, "screenshot");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(Number(response.headers.get("X-Artifact-Mtime"))).toBe((await stat(png)).mtimeMs);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

    const svg = await writeFile("drawing.svg", "<svg/>");
    await registerWorktreeArtifact(deps, worktree, { path: svg });
    const svgResponse = await fetchWorktreeArtifactContent(deps, worktree, "drawing");
    expect(svgResponse.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  });

  it("returns 404 for content of an unknown id or a missing file", async () => {
    expect((await fetchWorktreeArtifactContent(deps, worktree, "nope")).status).toBe(404);
    const path = await writeFile("plan.md", "x");
    await registerWorktreeArtifact(deps, worktree, { path });
    await rm(path);
    expect((await fetchWorktreeArtifactContent(deps, worktree, "plan")).status).toBe(404);
  });

  it("returns 413 for content over the size limit", async () => {
    const path = await writeFile("big.log", "");
    await registerWorktreeArtifact(deps, worktree, { path });
    await truncate(path, MAX_ARTIFACT_CONTENT_BYTES + 1);
    expect((await fetchWorktreeArtifactContent(deps, worktree, "big")).status).toBe(413);
    await truncate(path, MAX_ARTIFACT_CONTENT_BYTES);
    expect((await fetchWorktreeArtifactContent(deps, worktree, "big")).status).toBe(200);
  });

  it("persists concurrent registrations of different paths", async () => {
    const a = await writeFile("a.md", "a");
    const b = await writeFile("b.md", "b");
    const responses = await Promise.all([
      registerWorktreeArtifact(deps, worktree, { path: a }),
      registerWorktreeArtifact(deps, worktree, { path: b }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const stored = await readWorktreeArtifacts(await deps.resolveGitDir(worktree.path));
    expect(stored.map((entry) => entry.id).sort()).toEqual(["a", "b"]);
  });
});
