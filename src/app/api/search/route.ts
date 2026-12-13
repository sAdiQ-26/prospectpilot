import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { EmptyFiltersError, InvalidFiltersError } from "@/lib/filters";
import { eventStore } from "@/lib/events";
import { NO_STORE, bodyError, jsonError, readJsonBody, sessionIdFrom } from "@/lib/http";
import { ICP_MAX_LENGTH, ICP_MIN_LENGTH } from "@/lib/icp/parse";
import { createClaudeExtractor, isLlmConfigured } from "@/lib/icp/llm";
import { selectProvider } from "@/lib/providers";
import { clientKey, sharedLimiter } from "@/lib/rate-limit";
import { ProviderUnavailableError, runSearch } from "@/lib/search";

const MAX_BODY_BYTES = 16_384;

const BodySchema = z
  .object({
    icp: z
      .string()
      .trim()
      .min(ICP_MIN_LENGTH, `Describe your ideal customer in at least ${ICP_MIN_LENGTH} characters.`)
      .max(ICP_MAX_LENGTH, `Keep the description under ${ICP_MAX_LENGTH} characters.`),
    /** Filters edited in the UI. Validated by sanitizeFilters. */
    filters: z.record(z.string(), z.unknown()).optional(),
    allowDemoFallback: z.boolean().optional(),
  })
  .strict();

export async function POST(request: Request) {
  const config = getConfig();
  const requestId = randomUUID();
  const sessionId = sessionIdFrom(request);

  const rl = sharedLimiter("search").check(clientKey(request.headers, config.trustProxyHeaders), config.searchRateLimitPerMinute);
  if (!rl.allowed) {
    return jsonError(429, "rate_limited", "Too many searches. Please wait a moment and try again.", {
      "Retry-After": String(rl.retryAfterSeconds),
    });
  }

  const body = await readJsonBody(request, MAX_BODY_BYTES);
  if (!body.ok) return bodyError(body.reason, MAX_BODY_BYTES, '{"icp": "..."}');
  const parsed = BodySchema.safeParse(body.value);
  if (!parsed.success) {
    return jsonError(400, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid request body.");
  }

  const fail = (reason: string) =>
    eventStore.record({ name: "search_failed", sessionId, props: { reason, request_id: requestId } }, "server");

  try {
    const result = await runSearch(parsed.data, {
      extractor: isLlmConfigured() ? createClaudeExtractor() : undefined,
      selection: selectProvider(),
      freeRevealLimit: config.freeRevealLimit,
      candidateLimit: config.candidateLimit,
      deadlineMs: config.searchDeadlineMs,
      requestId,
    });

    eventStore.recordSearch(
      requestId,
      {
        sessionId,
        cohort: result.dataSource.isSynthetic ? "demo" : "live",
        outcome: result.outcome,
        resultIds: result.prospects.map((p) => p.id),
        revealedIds: result.prospects.filter((p) => p.email !== null && !p.emailLocked).map((p) => p.id),
      },
      {
        outcome: result.outcome,
        data_source: result.dataSource.kind,
        parse_source: result.parseSource,
        provider: result.dataSource.providerId,
        results: result.prospects.length,
        eligible: result.stats.eligible,
        ineligible: result.stats.ineligible,
        discarded: result.stats.discardedRecords,
        revealed: result.credits.revealed,
        locked: result.credits.locked,
        previews_held: result.credits.heldReason !== null,
        parse_ms: result.timings.parseMs,
        provider_ms: result.timings.providerMs,
        duration_ms: result.timings.totalMs,
      },
    );

    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof EmptyFiltersError) {
      fail("empty_filters");
      return jsonError(422, "no_criteria", error.message);
    }
    if (error instanceof InvalidFiltersError) {
      fail("invalid_filters");
      return jsonError(400, "invalid_filters", error.message);
    }
    if (error instanceof ProviderUnavailableError) {
      fail(`provider_${error.kind}`);
      return jsonError(
        503,
        "provider_unavailable",
        `Live contact data is unavailable right now (${error.message}). No demo data was substituted.`,
        undefined,
        { canUseDemo: true },
      );
    }
    fail("internal");
    console.error(JSON.stringify({ level: "error", msg: "search_failed", requestId, error: String(error) }));
    return jsonError(500, "internal_error", `Something went wrong. Reference: ${requestId}`);
  }
}
