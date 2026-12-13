import { sanitizeFilters, type SearchFilters } from "@/lib/filters";
import { findPlaces } from "@/lib/geo";
import { parseIcpHeuristically } from "@/lib/icp/heuristic";
import { LlmParseError, type IcpExtractor } from "@/lib/icp/llm";

export type ParseSource = "llm" | "heuristic" | "edited";

export interface ParsedIcp {
  filters: SearchFilters;
  assumptions: string[];
  warnings: string[];
  source: ParseSource;
}

export const ICP_MIN_LENGTH = 10;
export const ICP_MAX_LENGTH = 1000;

const USER_FACING_LLM_FAILURE: Record<LlmParseError["kind"], string> = {
  not_configured: "AI parsing is not configured.",
  auth: "AI parsing is unavailable (credentials rejected).",
  rate_limited: "AI parsing is busy right now.",
  api_error: "AI parsing returned an error.",
  network: "AI parsing could not be reached.",
  timeout: "AI parsing timed out.",
  refusal: "AI parsing declined this description.",
  truncated: "AI parsing returned an incomplete answer.",
  invalid_output: "AI parsing returned output that failed validation.",
};

/**
 * Parse a natural-language ICP into validated filters.
 *
 * Strategy: try the LLM extractor when one is supplied; if it fails for any
 * reason (API error, refusal, output that fails validation) fall back to the
 * rule-based parser and say so in `warnings`. The returned filters have
 * always been through `sanitizeFilters`.
 */
export async function parseIcp(
  icpText: string,
  options: { extractor?: IcpExtractor; logger?: Pick<Console, "warn">; signal?: AbortSignal } = {},
): Promise<ParsedIcp> {
  const logger = options.logger ?? console;

  if (options.extractor) {
    try {
      const raw = await options.extractor(icpText, { signal: options.signal });
      const result = sanitizeFilters(raw);
      return { ...result, source: "llm" };
    } catch (error) {
      const kind = error instanceof LlmParseError ? error.kind : "invalid_output";
      logger.warn(
        JSON.stringify({ level: "warn", msg: "icp_llm_parse_failed", kind, error: String(error) }),
      );
      const heuristic = sanitizeFilters(parseIcpHeuristically(icpText));
      return {
        ...heuristic,
        warnings: [
          `${USER_FACING_LLM_FAILURE[kind]} Used the rule-based parser instead.`,
          ...heuristic.warnings,
        ],
        source: "heuristic",
      };
    }
  }

  const heuristic = sanitizeFilters(parseIcpHeuristically(icpText));
  return { ...heuristic, source: "heuristic" };
}

const LOCATION_HINT = /\b(?:in|based in|located in|from)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/g;
const NOT_PLACES = new Set(["Sales", "Marketing", "Engineering", "Product", "Finance", "Operations", "HR", "IT", "SaaS", "Fintech", "Healthcare", "The", "B2B", "B2C"]);

/**
 * Words that look like a place ("in Xyzville") but did not become a location
 * filter. Shown as a warning so a dropped hard constraint is visible.
 */
export function unresolvedLocations(icpText: string, filters: SearchFilters): string[] {
  const known = [...filters.locations, ...filters.exclusions.locations].map((l) => l.toLowerCase());
  const out: string[] = [];
  for (const m of icpText.matchAll(LOCATION_HINT)) {
    const candidate = m[1].trim();
    if (NOT_PLACES.has(candidate.split(" ")[0])) continue;
    if (filters.industries.some((i) => i.toLowerCase() === candidate.toLowerCase())) continue;
    if (findPlaces(candidate).length) continue;
    if (!known.includes(candidate.toLowerCase()) && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}
