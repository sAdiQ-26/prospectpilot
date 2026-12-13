import { getConfig } from "@/lib/config";
import { ClientEventSchema, eventStore, type Props } from "@/lib/events";
import { NO_STORE, bodyError, jsonError, readJsonBody } from "@/lib/http";
import { clientKey, sharedLimiter } from "@/lib/rate-limit";

// Room for a shortlist export of up to 100 provider IDs.
const MAX_BODY_BYTES = 12_288;

export async function POST(request: Request) {
  const config = getConfig();
  const rl = sharedLimiter("events").check(clientKey(request.headers, config.trustProxyHeaders), config.eventsRateLimitPerMinute);
  if (!rl.allowed) {
    return jsonError(429, "rate_limited", "Too many events.", { "Retry-After": String(rl.retryAfterSeconds) });
  }
  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (!body.ok) return bodyError(body.reason, MAX_BODY_BYTES, '{"name": "...", "sessionId": "..."}');
  const parsed = ClientEventSchema.safeParse(body.value);
  if (!parsed.success) {
    return jsonError(400, "invalid_event", parsed.error.issues[0]?.message ?? "Invalid event.");
  }
  // Props were validated against the per-event allowlist above.
  eventStore.record({ ...parsed.data, props: (parsed.data.props ?? {}) as Props }, "client");
  return new Response(null, { status: 204, headers: NO_STORE });
}
