import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { projectApiPaths } from "@webmux/api-contract";
import { worktreeRoute, type ProjectRoutes } from "../api-route";
import { errorResponse, jsonResponse } from "../lib/http";
import { log } from "../lib/log";
import { resolveRouteWorktree, type ProjectContext } from "../project-context";
import { disarmOneshotIfArmed } from "../services/oneshot-watcher-service";

const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/** The file's base name with every character outside `[a-zA-Z0-9._-]` replaced, so it cannot escape the upload dir. */
export function sanitizeFilename(name: string): string {
  const base = name.split("/").pop()?.split("\\").pop() ?? "upload";
  return base.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload";
}

/** Where an uploaded file lands in `uploadDir`: the sanitized name behind a prefix unique to this upload. */
export function uploadDestPath(uploadDir: string, name: string): string {
  return join(uploadDir, `${randomUUID()}_${sanitizeFilename(name)}`);
}

export function createUploadRoutes(ctx: ProjectContext): ProjectRoutes {
  async function apiUploadFiles(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "upload-files");

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return errorResponse("Invalid multipart form data", 400);
    }

    const entries = formData.getAll("files");
    if (entries.length === 0) return errorResponse("No files provided", 400);

    const files = entries.filter((entry) => entry instanceof File);
    for (const file of files) {
      if (!ALLOWED_IMAGE_TYPES.has(file.type)) return errorResponse(`Unsupported file type: ${file.type}`, 400);
      if (file.size > MAX_FILE_SIZE) return errorResponse(`File too large: ${file.name} (max 10MB)`, 400);
    }

    const uploadDir = `/tmp/webmux-uploads/${worktreeId}`;
    const results: Array<{ path: string }> = [];
    for (const file of files) {
      // Bun.write creates the missing upload dir.
      const destPath = uploadDestPath(uploadDir, file.name);
      await Bun.write(destPath, file);
      results.push({ path: destPath });
    }

    log.info(`[upload] branch=${branch} files=${results.length}`);
    return jsonResponse({ files: results });
  }

  return {
    [projectApiPaths.uploadWorktreeFiles]: {
      POST: worktreeRoute("POST", projectApiPaths.uploadWorktreeFiles, apiUploadFiles),
    },
  };
}
