import { z } from "zod";
import type { SearchFilters } from "@/lib/filters";
import { ProviderError, type ContactProvider, type ProviderSearchOptions } from "@/lib/providers/types";

/**
 * Generic HTTP contact-data provider adapter.
 *
 * This is NOT an integration with any specific vendor. It defines a small,
 * documented JSON contract (see README → "Connecting a real data provider")
 * that a thin proxy in front of a real contact-data API (AeroLeads or any
 * other) can implement:
 *
 *   POST <CONTACT_PROVIDER_URL>
 *   Authorization: Bearer <CONTACT_PROVIDER_API_KEY>
 *   { "filters": SearchFilters, "limit": number }
 *   → 200 { "prospects": Prospect[] }
 *
 * The adapter only checks the envelope. Every record is then validated and
 * cross-checked by `cleanProspects` in the search pipeline (dropped records are
 * counted and reported, never silently repaired).
 *
 * Response limits: at most 5 MB and 500 records are read.
 */

const ResponseSchema = z.object({ prospects: z.array(z.unknown()).max(500), hasTechnologyData: z.boolean().optional() });
const MAX_RESPONSE_BYTES = 5_000_000;

export interface HttpProviderConfig {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  /** Set when the upstream returns `technologies` for each record. */
  hasTechnologyData?: boolean;
  fetchImpl?: typeof fetch;
}

export function validateProviderUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("CONTACT_PROVIDER_URL is not a valid URL.");
  }
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
    // Never send the provider API key over plaintext HTTP to a remote host.
    throw new Error("CONTACT_PROVIDER_URL must use https:// (http:// is allowed for localhost only).");
  }
  return url;
}

export function createHttpProvider(config: HttpProviderConfig): ContactProvider {
  const url = validateProviderUrl(config.url);
  const timeoutMs = config.timeoutMs ?? 8_000;
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    id: "http",
    label: `Contact data API (${url.hostname})`,
    isSynthetic: false,
    hasTechnologyData: config.hasTechnologyData ?? false,
    async search(filters: SearchFilters, options: ProviderSearchOptions): Promise<unknown[]> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signals = [timeout];
      if (options.signal) signals.push(options.signal);

      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({ filters, limit: options.limit }),
          signal: AbortSignal.any(signals),
          cache: "no-store",
        });
      } catch {
        if (options.signal?.aborted) throw new ProviderError("Search deadline reached before the contact provider answered.", "http", "aborted");
        if (timeout.aborted) throw new ProviderError(`Contact provider timed out after ${timeoutMs} ms.`, "http", "timeout");
        throw new ProviderError("Could not reach the contact provider.", "http", "network");
      }

      if (!res.ok) {
        throw new ProviderError(`Contact provider responded with HTTP ${res.status}.`, "http", "http");
      }
      const length = Number(res.headers.get("content-length") ?? "0");
      if (length > MAX_RESPONSE_BYTES) {
        throw new ProviderError("Contact provider response was too large.", "http", "invalid_response");
      }

      let body: unknown;
      try {
        const text = await res.text();
        if (text.length > MAX_RESPONSE_BYTES) throw new Error("too large");
        body = JSON.parse(text);
      } catch {
        throw new ProviderError("Contact provider returned invalid or oversized JSON.", "http", "invalid_response");
      }

      const parsed = ResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new ProviderError("Contact provider response did not match the expected contract.", "http", "invalid_response");
      }
      return parsed.data.prospects.slice(0, options.limit);
    },
  };
}
