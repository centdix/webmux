export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function errorResponse(message: string, status = 500): Response {
  return jsonResponse({ error: message }, status);
}

/** A service Result as a response: the (optionally mapped) data as JSON, or the error at its status. */
export function resultResponse<T>(
  result: { ok: true; data: T } | { ok: false; error: string; status: number },
  toBody: (data: T) => unknown = (data) => data,
): Response {
  return result.ok ? jsonResponse(toBody(result.data)) : errorResponse(result.error, result.status);
}

/** Origin the client reached, honouring the X-Forwarded-* headers a TLS-terminating proxy
 *  (tailscale serve, Caddy) adds, since the server itself only ever sees plain http. */
export function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return `${proto ? `${proto}:` : url.protocol}//${host || url.host}`;
}
