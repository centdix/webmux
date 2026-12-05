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
