import { randomUUID } from "node:crypto";
import {
  DIMENSIONS,
  hasRoleCriteria,
  labelFor,
  sanitizeFilters,
  type Dimension,
  type SearchFilters,
} from "@/lib/filters";
import type { IcpExtractor } from "@/lib/icp/llm";
import { parseIcp, unresolvedLocations, type ParseSource } from "@/lib/icp/parse";
import { syntheticProvider, type ProviderSelection } from "@/lib/providers";
import { cleanProspects, ProviderError, type CleanProspectsResult, type ContactProvider, type DiscardReason } from "@/lib/providers/types";
import { rankProspects, scoreProspect, type ScoredProspect } from "@/lib/scoring";

/**
 * End-to-end search pipeline: ICP text (or edited filters) → validated
 * filters → provider search → record validation → eligibility + ICP-fit
 * ranking → free-preview allocation.
 *
 * Kept free of HTTP concerns so it can be unit-tested directly.
 */

export interface ProspectResult extends ScoredProspect {
  /** True when the email exists but is withheld until the user buys credits. */
  emailLocked: boolean;
}

export type DataSourceKind = "live" | "demo" | "demo_fallback";
export type SearchOutcome = "results" | "no_eligible" | "empty";

export interface RelaxationSuggestion {
  dimension: Dimension;
  label: string;
  /** Fully qualified (eligible) leads now. */
  current: number;
  /** Fully qualified leads among the same candidates if the dimension were a preference. */
  projected: number;
}

export interface SearchResponse {
  requestId: string;
  filters: SearchFilters;
  assumptions: string[];
  warnings: string[];
  parseSource: ParseSource;
  /** Set when no role was given. Free previews are held until the user picks one. */
  clarification: { question: string; suggestions: string[] } | null;
  dataSource: {
    kind: DataSourceKind;
    providerId: string;
    label: string;
    isSynthetic: boolean;
    /** Why demo data is shown, when it is. */
    notice: string | null;
  };
  outcome: SearchOutcome;
  prospects: ProspectResult[];
  disqualified: { reason: string; count: number }[];
  relaxation: RelaxationSuggestion | null;
  stats: {
    candidates: number;
    discardedRecords: number;
    discardedByReason: Partial<Record<DiscardReason, number>>;
    eligible: number;
    partial: number;
    unverified: number;
    ineligible: number;
    excluded: number;
    hot: number;
    warm: number;
    cold: number;
    withEmail: number;
  };
  credits: {
    freeRevealLimit: number;
    revealed: number;
    locked: number;
    /**
     * Hidden emails on fully qualified leads: the only ones credits are ever
     * offered for. Zero when previews were held (no role given).
     */
    purchasable: number;
    /** Why previews were withheld for this search, if they were. */
    heldReason: string | null;
  };
  timings: { parseMs: number; providerMs: number; totalMs: number };
}

export interface SearchInput {
  icp: string;
  /** Filters edited by the user; when present the ICP text is not re-parsed. */
  filters?: unknown;
  /** User explicitly asked to see demo data when the live provider fails. */
  allowDemoFallback?: boolean;
}

export interface SearchDeps {
  extractor?: IcpExtractor;
  selection: ProviderSelection;
  candidateLimit?: number;
  freeRevealLimit?: number;
  deadlineMs?: number;
  logger?: Pick<Console, "warn">;
  now?: () => number;
  requestId?: string;
}

export const DEFAULT_CANDIDATE_LIMIT = 40;
export const DEFAULT_FREE_REVEAL_LIMIT = 10;
export const DEFAULT_DEADLINE_MS = 25_000;
export const RELAXATION_THRESHOLD = 5;

/** The live provider failed and the user has not opted in to demo data. */
export class ProviderUnavailableError extends Error {
  constructor(
    message: string,
    public readonly kind: ProviderError["kind"],
  ) {
    super(message);
    this.name = "ProviderUnavailableError";
  }
}

const ROLE_SUGGESTIONS = ["Founder", "CEO", "VP of Sales", "Head of Marketing", "CTO", "Head of Operations"];

export async function runSearch(input: SearchInput | string, deps: SearchDeps): Promise<SearchResponse> {
  const req: SearchInput = typeof input === "string" ? { icp: input } : input;
  const now = deps.now ?? Date.now;
  const started = now();
  const logger = deps.logger ?? console;
  const candidateLimit = deps.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;
  const freeRevealLimit = Math.max(0, Math.floor(deps.freeRevealLimit ?? DEFAULT_FREE_REVEAL_LIMIT));
  const requestId = deps.requestId ?? randomUUID();

  // One deadline for the whole search, passed to every downstream call.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.deadlineMs ?? DEFAULT_DEADLINE_MS);
  try {
    // 1. Filters
    let parsed;
    if (req.filters !== undefined) {
      parsed = { ...sanitizeFilters(req.filters), source: "edited" as const };
    } else {
      parsed = await parseIcp(req.icp, { extractor: deps.extractor, logger, signal: controller.signal });
    }
    const filters = parsed.filters;
    const warnings = [...parsed.warnings];
    const parseDone = now();

    if (parsed.source !== "edited") {
      for (const loc of unresolvedLocations(req.icp, filters)) {
        warnings.push(`Couldn't recognise the location "${loc}", so results are not filtered by it. Add it under Edit filters if it matters.`);
      }
    }

    // 2. Candidates
    let provider = deps.selection.provider;
    let kind: DataSourceKind = provider.isSynthetic ? "demo" : "live";
    let notice: string | null = provider.isSynthetic
      ? deps.selection.configWarning
        ? `Demo data: the live provider is not configured (${deps.selection.configWarning})`
        : "Demo data: no live contact provider is configured. These people are fictional."
      : null;

    // Fetch and validate together, so "every record was invalid" takes the
    // same recovery path as a timeout or HTTP error.
    const fetchCandidates = async (p: ContactProvider, signal?: AbortSignal): Promise<CleanProspectsResult> => {
      const raw = await p.search(filters, { limit: candidateLimit, signal });
      const cleaned = cleanProspects(raw);
      if (raw.length > 0 && cleaned.prospects.length === 0 && !p.isSynthetic) {
        throw new ProviderError("the provider returned records, but none passed validation", p.id, "invalid_response");
      }
      return cleaned;
    };

    let cleaned: CleanProspectsResult;
    try {
      cleaned = await fetchCandidates(provider, controller.signal);
    } catch (error) {
      if (provider.isSynthetic) throw error;
      const reason = error instanceof ProviderError ? error.message : "Contact provider failed.";
      const errKind = error instanceof ProviderError ? error.kind : "http";
      logger.warn(JSON.stringify({ level: "warn", msg: "provider_failed", provider: provider.id, kind: errKind, reason, requestId }));
      if (!req.allowDemoFallback) throw new ProviderUnavailableError(reason, errKind);
      provider = syntheticProvider;
      kind = "demo_fallback";
      notice = `Demo data shown at your request: the live provider failed (${reason}). These people are fictional.`;
      cleaned = await fetchCandidates(provider);
    }
    const providerDone = now();

    if (cleaned.discardedTotal > 0) {
      logger.warn(JSON.stringify({ level: "warn", msg: "provider_records_discarded", discarded: cleaned.discarded, requestId }));
      warnings.push(`${cleaned.discardedTotal} record(s) from the data source failed validation and were dropped.`);
    }

    const scoreOptions = { hasTechnologyData: provider.hasTechnologyData ?? false };
    if (filters.keywords.length && !scoreOptions.hasTechnologyData) {
      const list = filters.keywords.map((k) => `"${k}"`).join(", ");
      warnings.push(
        filters.preferred.includes("keywords")
          ? `This data source has no technology or intent data, so ${list} can't be verified and is not scored.`
          : `This data source has no technology or intent data, so ${list} can't be verified. Leads stay unverified and get no free previews until you remove the signal or make it a preference.`,
      );
    }

    // 3. Rank
    const { ranked, ineligible, excluded } = rankProspects(cleaned.prospects, filters, scoreOptions);

    // 4. Free previews.
    const roleGiven = hasRoleCriteria(filters);
    const heldReason = roleGiven ? null : "Choose a role first: without one, any job title would count as a match.";
    const { prospects, revealed, locked } = allocatePreviews(ranked, roleGiven ? freeRevealLimit : 0);

    const count = (pred: (p: ProspectResult) => boolean) => prospects.filter(pred).length;
    const eligible = count((p) => p.eligibility === "eligible");

    return {
      requestId,
      filters,
      assumptions: parsed.assumptions,
      warnings,
      parseSource: parsed.source,
      clarification: roleGiven
        ? null
        : {
            question: "Which role should we prioritise? Without one, any job title counts as a match, so free email previews are held.",
            suggestions: ROLE_SUGGESTIONS,
          },
      dataSource: { kind, providerId: provider.id, label: provider.label, isSynthetic: provider.isSynthetic, notice },
      outcome: cleaned.prospects.length === 0 ? "empty" : prospects.length === 0 ? "no_eligible" : "results",
      prospects,
      disqualified: summariseDisqualifications([...ineligible, ...excluded]),
      relaxation: suggestRelaxation(cleaned.prospects, filters, eligible, scoreOptions),
      stats: {
        candidates: cleaned.prospects.length,
        discardedRecords: cleaned.discardedTotal,
        discardedByReason: cleaned.discarded,
        eligible,
        partial: count((p) => p.eligibility === "partial"),
        unverified: count((p) => p.eligibility === "unverified"),
        ineligible: ineligible.length,
        excluded: excluded.length,
        hot: count((p) => p.tier === "hot"),
        warm: count((p) => p.tier === "warm"),
        cold: count((p) => p.tier === "cold"),
        withEmail: count((p) => p.contact !== "none"),
      },
      credits: {
        freeRevealLimit,
        revealed,
        locked,
        purchasable: roleGiven ? prospects.filter((p) => p.emailLocked && p.eligibility === "eligible").length : 0,
        heldReason,
      },
      timings: { parseMs: parseDone - started, providerMs: providerDone - parseDone, totalMs: now() - started },
    };
  } finally {
    clearTimeout(timer);
  }
}

function summariseDisqualifications(rows: ScoredProspect[]): { reason: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const key =
      r.eligibility === "excluded"
        ? "Matched an exclusion"
        : `Outside required ${r.reasons
            .filter((x) => x.required && x.evidence === "mismatch")
            .map((x) => x.factor.toLowerCase())
            .join(" + ")}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

/**
 * Free-preview allocation, shared by the app and the benchmark. Previews go
 * only to fully qualified (eligible) leads with a valid email, in ranked
 * order, up to the limit. Partial and unverified leads never use a preview;
 * other emails are removed from the response, not just hidden.
 */
export function allocatePreviews(
  ranked: ScoredProspect[],
  limit: number,
): { prospects: ProspectResult[]; revealed: number; locked: number } {
  let revealed = 0;
  let locked = 0;
  const prospects: ProspectResult[] = ranked.map((p) => {
    if (p.contact === "none") return { ...p, email: null, emailLocked: false };
    if (p.eligibility === "eligible" && revealed < limit) {
      revealed++;
      return { ...p, emailLocked: false };
    }
    locked++;
    return { ...p, email: null, emailLocked: true };
  });
  return { prospects, revealed, locked };
}

const countEligible = (rows: ScoredProspect[]) => rows.filter((r) => r.eligibility === "eligible").length;

/**
 * When fewer than RELAXATION_THRESHOLD leads fully qualify, find the ONE
 * required dimension whose softening would add the most fully qualified
 * leads from the same candidates. Projections count only eligible leads, the
 * same ones that can receive previews. Exclusions are never relaxed. Nothing
 * changes until the user approves.
 */
export function suggestRelaxation(
  candidates: Parameters<typeof rankProspects>[0],
  filters: SearchFilters,
  currentEligible: number,
  options: Parameters<typeof scoreProspect>[2],
): RelaxationSuggestion | null {
  if (currentEligible >= RELAXATION_THRESHOLD || candidates.length === 0) return null;
  let best: RelaxationSuggestion | null = null;
  for (const dimension of DIMENSIONS) {
    if (filters.preferred.includes(dimension)) continue;
    const relaxed: SearchFilters = { ...filters, preferred: [...filters.preferred, dimension] };
    const projected = countEligible(rankProspects(candidates, relaxed, options).ranked);
    if (projected > currentEligible && (!best || projected > best.projected)) {
      best = { dimension, label: labelFor(dimension), current: currentEligible, projected };
    }
  }
  return best;
}
