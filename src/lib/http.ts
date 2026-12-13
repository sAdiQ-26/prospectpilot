/** Small helpers shared by route handlers. */

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export function jsonError(status: number, code: string, message: string, extraHeaders?: HeadersInit, extra?: object) {
  return Response.json(
    { error: { code, message, ...extra } },
    { status, headers: { ...NO_STORE, ...extraHeaders } },
  );
}

export type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "too_large" | "invalid_json" | "unsupported_media_type" };

/**
 * Read a JSON body, enforcing the byte cap WHILE streaming (a missing or
 * false Content-Length can't be used to make the server buffer a huge body).
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<BodyResult> {
  const type = request.headers.get("content-type") ?? "";
  if (type && !/^application\/json\b/i.test(type) && !/^text\/plain\b/i.test(type)) {
    return { ok: false, reason: "unsupported_media_type" };
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: "too_large" };
  if (!request.body) return { ok: false, reason: "invalid_json" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: "too_large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

export function bodyError(reason: Exclude<BodyResult, { ok: true }>["reason"], maxBytes: number, example: string) {
  if (reason === "too_large") return jsonError(413, "payload_too_large", `Request body must be under ${Math.round(maxBytes / 1024)} KB.`);
  if (reason === "unsupported_media_type") return jsonError(415, "unsupported_media_type", "Send the body as application/json.");
  return jsonError(400, "invalid_request", `Send a JSON body like ${example}.`);
}

const SESSION_RE = /^[a-zA-Z0-9_-]{8,64}$/;
export function sessionIdFrom(request: Request): string {
  const id = request.headers.get("x-session-id") ?? "";
  return SESSION_RE.test(id) ? id : "anonymous-session";
}
