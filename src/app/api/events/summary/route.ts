import { connection } from "next/server";
import { getConfig } from "@/lib/config";
import { eventStore } from "@/lib/events";
import { NO_STORE, jsonError } from "@/lib/http";

/**
 * Aggregated funnel counts for this server instance (no per-user data).
 *
 *  - development: open, so the on-page funnel works out of the box
 *  - production without METRICS_TOKEN: disabled (404)
 *  - METRICS_TOKEN set: requires `Authorization: Bearer <token>`
 */
export async function GET(request: Request) {
  await connection();
  const config = getConfig();
  if (config.metricsToken) {
    if (request.headers.get("authorization") !== `Bearer ${config.metricsToken}`) {
      return jsonError(401, "unauthorized", "Metrics require a valid token.");
    }
  } else if (config.isProduction) {
    return jsonError(404, "metrics_disabled", "Metrics are disabled. Set METRICS_TOKEN to enable them.");
  }
  return Response.json(eventStore.summary(), { headers: NO_STORE });
}
