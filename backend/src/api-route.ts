import type { BunRequest, Server } from "bun";
import type { z } from "zod";
import { hubApiPaths, WorktreeIdParamsSchema } from "@webmux/api-contract";
import { parseParams } from "./api-validation";
import { checkAccess, type AccessCaller } from "./domain/access-policy";
import { errorResponse } from "./lib/http";
import { log } from "./lib/log";
import { LifecycleError } from "./services/lifecycle-service";
import type { WsData } from "./sockets/protocol";

type ApiHandler = (req: BunRequest) => Response | Promise<Response>;

// --- Per-project route types ---
export type RouteHandler = (
  req: BunRequest,
  server: Server<WsData>,
) => Response | Promise<Response | undefined> | undefined;
type RouteEntry = RouteHandler | { [method: string]: RouteHandler };
export type ProjectRoutes = Record<string, RouteEntry>;

/** Merge route tables. Method maps on the same path combine; a path+method
 *  defined twice, or a bare handler (e.g. a WebSocket upgrade) sharing its path,
 *  throws so a clash fails at startup instead of silently shadowing a route. */
export function mergeRoutes(...tables: ProjectRoutes[]): ProjectRoutes {
  const merged: ProjectRoutes = {};
  for (const table of tables) {
    for (const [path, entry] of Object.entries(table)) {
      const existing = merged[path];
      if (existing === undefined) {
        merged[path] = entry;
        continue;
      }
      if (typeof existing === "function" || typeof entry === "function") {
        throw new Error(`Duplicate route: ${path}`);
      }
      for (const method of Object.keys(entry)) {
        if (Object.hasOwn(existing, method)) throw new Error(`Duplicate route: ${method} ${path}`);
      }
      merged[path] = { ...existing, ...entry };
    }
  }
  return merged;
}

/** The 403 for a request `checkAccess` refuses, or null when it may proceed. */
export function rejectUntrustedRequest(
  req: Request,
  allowedHosts: ReadonlySet<string>,
  caller?: AccessCaller,
): Response | null {
  const decision = checkAccess(
    {
      host: req.headers.get("host"),
      origin: req.headers.get("origin"),
      forwardedHost: req.headers.get("x-forwarded-host"),
    },
    allowedHosts,
    caller,
  );
  if (decision.ok) return null;
  log.warn(`[access] ${req.method} ${new URL(req.url).pathname}: ${decision.error}`);
  return errorResponse(decision.error, 403);
}

/** Put `rejectUntrustedRequest` in front of every handler of a route table, WebSocket upgrades included. */
export function guardRoutes(routes: ProjectRoutes, allowedHosts: ReadonlySet<string>): ProjectRoutes {
  const guard =
    (handler: RouteHandler, caller: AccessCaller): RouteHandler =>
    (req, server) =>
      rejectUntrustedRequest(req, allowedHosts, caller) ?? handler(req, server);
  return Object.fromEntries(
    Object.entries(routes).map(([path, entry]) => {
      const caller = path === hubApiPaths.browserExtensionSocket ? "browserExtension" : "dashboard";
      return [
        path,
        typeof entry === "function"
          ? guard(entry, caller)
          : Object.fromEntries(Object.entries(entry).map(([method, handler]) => [method, guard(handler, caller)])),
      ];
    }),
  );
}

/** Log label for an API route: `METHOD /path` with the given params filled in. */
export function routeLabel(method: string, path: string, params: Record<string, string | number> = {}): string {
  return `${method} ${path.replace(/:(\w+)/g, (placeholder: string, key: string) => String(params[key] ?? placeholder))}`;
}

/** Wrap an async API handler to catch and log unhandled errors, including
 *  ones thrown synchronously before its first await. */
export async function catching(label: string, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err: unknown) {
    if (err instanceof LifecycleError) {
      log.warn(`[api:${err.status}] ${label}: ${err.message}`);
      return errorResponse(err.message, err.status);
    }

    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[api:error] ${label}: ${msg}`);
    return errorResponse(msg);
  }
}

/** Route handler that runs `fn` under `catching`, labelled `METHOD path`. */
export function route(method: string, path: string, fn: (req: BunRequest) => Promise<Response>): ApiHandler {
  return (req) => catching(routeLabel(method, path), () => fn(req));
}

/** Route handler that validates path params against `schema` (400 on failure),
 *  then runs `fn` under `catching` with the params filled into the label. */
export function paramsRoute<TSchema extends z.ZodType<Record<string, string | number>>>(
  method: string,
  path: string,
  schema: TSchema,
  fn: (params: z.infer<TSchema>, req: BunRequest) => Promise<Response>,
): ApiHandler {
  return (req) => {
    const parsed = parseParams(req.params, schema);
    if (!parsed.ok) return parsed.response;
    const params = parsed.data;
    return catching(routeLabel(method, path, params), () => fn(params, req));
  };
}

/** `paramsRoute` for routes keyed by a worktree `:id`. */
export function worktreeRoute(
  method: string,
  path: string,
  fn: (id: string, req: BunRequest) => Promise<Response>,
): ApiHandler {
  return paramsRoute(method, path, WorktreeIdParamsSchema, ({ id }, req) => fn(id, req));
}
