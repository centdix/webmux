import { WorktreeIdParamsSchema } from "@webmux/api-contract";
import type { RouteHandler } from "../api-route";
import { parseParams } from "../api-validation";
import type { WsData } from "./protocol";

/** The upgrade route of a socket keyed by a worktree `:id`. */
export function worktreeSocketUpgrade(buildData: (worktreeId: string) => WsData): RouteHandler {
  return (req, server) => {
    const parsed = parseParams(req.params, WorktreeIdParamsSchema);
    if (!parsed.ok) return parsed.response;
    return server.upgrade(req, { data: buildData(parsed.data.id) })
      ? undefined
      : new Response("WebSocket upgrade failed", { status: 400 });
  };
}
