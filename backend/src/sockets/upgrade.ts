import type { BunRequest, Server } from "bun";
import { WorktreeIdParamsSchema } from "@webmux/api-contract";
import type { RouteHandler } from "../api-route";
import { parseParams } from "../api-validation";
import type { WsData } from "./protocol";

/** Turn the request into a WebSocket; a response only when that fails. */
export function upgradeSocket(req: BunRequest, server: Server<WsData>, data: WsData): Response | undefined {
  return server.upgrade(req, { data }) ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
}

/** The upgrade route of a socket keyed by a worktree `:id`. */
export function worktreeSocketUpgrade(buildData: (worktreeId: string) => WsData): RouteHandler {
  return (req, server) => {
    const parsed = parseParams(req.params, WorktreeIdParamsSchema);
    if (!parsed.ok) return parsed.response;
    return upgradeSocket(req, server, buildData(parsed.data.id));
  };
}
