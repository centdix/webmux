import { errorResponse } from "./lib/http";
import { log } from "./lib/log";
import { LifecycleError } from "./services/lifecycle-service";

/** Log label for an API route: `METHOD /path` with the given params filled in. */
export function routeLabel(method: string, path: string, params: Record<string, string> = {}): string {
  return `${method} ${path.replace(/:(\w+)/g, (placeholder: string, key: string) => params[key] ?? placeholder)}`;
}

/** Wrap an async API handler to catch and log unhandled errors. */
export function catching(label: string, fn: () => Promise<Response>): Promise<Response> {
  return fn().catch((err: unknown) => {
    if (err instanceof LifecycleError) {
      log.warn(`[api:${err.status}] ${label}: ${err.message}`);
      return errorResponse(err.message, err.status);
    }

    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[api:error] ${label}: ${msg}`);
    return errorResponse(msg);
  });
}
