import { readFileSync } from "node:fs";
import { sanitizeFilters, type RawFilters, type SearchFilters } from "@/lib/filters";
import type { ContactProvider, Prospect } from "@/lib/providers/types";
import { scoreProspect } from "@/lib/scoring";
import { allocatePreviews, runSearch } from "@/lib/search";

/**
 * ICP benchmark harness.
 *
 * Relevance labels come ONLY from each row's `truth` attributes and the case's
 * `relevance` spec, using the small exact-match functions below. They do not
 * call ProspectPilot's parser, gazetteer, role normaliser or scorer, so the
 * ranker is not graded against itself. Everything that is MEASURED runs
 * through the production pipeline (`runSearch`), including preview allocation.
 */

export interface Truth {
  role: string;
  country: string;
  city: string | null;
  regions: string[];
  industry: string;
  employees: number;
}
export interface PoolRow extends Prospect {
  truth: Truth;
}
export interface Relevance {
  roles?: string[];
  places?: string[];
  industries?: string[];
  employees?: [number | null, number | null];
  excludeRoles?: string[];
  excludeIndustries?: string[];
  excludePlaces?: string[];
  unverifiable?: string[];
}
export interface Expected {
  jobTitles?: string[];
  industries?: string[];
  locations?: string[];
  employeeMin?: number;
  employeeMax?: number;
  keywords?: string[];
  excludeTitles?: string[];
  excludeIndustries?: string[];
  excludeLocations?: string[];
  preferred?: string[];
}
export interface Case {
  id: string;
  icp: string;
  expected: Expected;
  relevance: Relevance;
}

export function loadFixtures(): { cases: Case[]; rows: PoolRow[] } {
  const cases = JSON.parse(readFileSync("tests/fixtures/icp-eval.json", "utf8")).cases as Case[];
  const rows = JSON.parse(readFileSync("tests/fixtures/candidate-pool.json", "utf8")).rows as PoolRow[];
  return { cases, rows };
}

// ----------------------------------------------------------- labelling

const placeHit = (t: Truth, place: string) => place === t.country || place === t.city || t.regions.includes(place);

export function isRelevant(t: Truth, r: Relevance): boolean {
  if (r.roles?.length && !r.roles.includes(t.role)) return false;
  if (r.places?.length && !r.places.some((p) => placeHit(t, p))) return false;
  if (r.industries?.length && !r.industries.includes(t.industry)) return false;
  if (r.employees) {
    const [min, max] = r.employees;
    if (min !== null && t.employees < min) return false;
    if (max !== null && t.employees > max) return false;
  }
  if (r.excludeRoles?.includes(t.role)) return false;
  if (r.excludeIndustries?.includes(t.industry)) return false;
  if (r.excludePlaces?.some((p) => placeHit(t, p))) return false;
  return true;
}

/** Coarse provider simulation: rows sharing at least one targeted attribute, in pool order. */
export function candidateRows(rows: PoolRow[], r: Relevance): PoolRow[] {
  return rows.filter(
    (row) =>
      (r.roles?.includes(row.truth.role) ?? false) ||
      (r.places?.some((p) => placeHit(row.truth, p)) ?? false) ||
      (r.industries?.includes(row.truth.industry) ?? false),
  );
}

// ---------------------------------------------------------- extraction

export function expectedToRaw(e: Expected): RawFilters {
  return {
    jobTitles: e.jobTitles ?? [],
    seniorities: [],
    departments: [],
    industries: e.industries ?? [],
    locations: e.locations ?? [],
    employeeMin: e.employeeMin ?? null,
    employeeMax: e.employeeMax ?? null,
    companySizes: [],
    keywords: e.keywords ?? [],
    excludeTitles: e.excludeTitles ?? [],
    excludeIndustries: e.excludeIndustries ?? [],
    excludeLocations: e.excludeLocations ?? [],
    excludeCompanies: [],
    excludeKeywords: [],
    preferred: e.preferred ?? [],
    summary: "",
    assumptions: [],
  };
}

const LIST_FIELDS = [
  ["jobTitles", (f: SearchFilters) => f.jobTitles],
  ["industries", (f: SearchFilters) => f.industries],
  ["locations", (f: SearchFilters) => f.locations],
  ["keywords", (f: SearchFilters) => f.keywords],
  ["excludeTitles", (f: SearchFilters) => f.exclusions.titles],
  ["excludeIndustries", (f: SearchFilters) => f.exclusions.industries],
  ["excludeLocations", (f: SearchFilters) => f.exclusions.locations],
  ["preferred", (f: SearchFilters) => f.preferred as string[]],
] as const;

export interface FieldCounts {
  tp: number;
  fp: number;
  fn: number;
}

export interface ExtractionResult {
  fields: Record<string, FieldCounts>;
  violations: string[];
}

export function scoreExtraction(parsed: SearchFilters, expected: Expected): ExtractionResult {
  const exp = sanitizeFilters(expectedToRaw(expected)).filters;
  const fields: Record<string, FieldCounts> = {};
  for (const [name, get] of LIST_FIELDS) {
    const want = new Set(get(exp).map((x) => x.toLowerCase()));
    const got = new Set(get(parsed).map((x) => x.toLowerCase()));
    fields[name] = {
      tp: [...got].filter((x) => want.has(x)).length,
      fp: [...got].filter((x) => !want.has(x)).length,
      fn: [...want].filter((x) => !got.has(x)).length,
    };
  }
  const bound = (a: number | null | undefined, b: number | null | undefined): FieldCounts => {
    const x = a ?? null;
    const y = b ?? null;
    if (x === null && y === null) return { tp: 0, fp: 0, fn: 0 };
    if (x === y) return { tp: 1, fp: 0, fn: 0 };
    return { tp: 0, fp: y !== null ? 1 : 0, fn: x !== null ? 1 : 0 };
  };
  const minC = bound(exp.employeeRange?.min, parsed.employeeRange?.min);
  const maxC = bound(exp.employeeRange?.max, parsed.employeeRange?.max);
  fields.employeeBounds = { tp: minC.tp + maxC.tp, fp: minC.fp + maxC.fp, fn: minC.fn + maxC.fn };

  // Hard-constraint violations: dropped requirements, wrong bounds, inverted or lost exclusions.
  const violations: string[] = [];
  const lc = (xs: string[]) => xs.map((x) => x.toLowerCase());
  const requiredLocs = exp.preferred.includes("location") ? [] : exp.locations;
  for (const l of requiredLocs) if (!lc(parsed.locations).includes(l.toLowerCase())) violations.push(`missing location ${l}`);
  if (exp.jobTitles.length && parsed.jobTitles.length + parsed.seniorities.length + parsed.departments.length === 0) {
    violations.push("no role criteria");
  }
  for (const t of exp.jobTitles) if (!lc(parsed.jobTitles).includes(t.toLowerCase())) violations.push(`missing title ${t}`);
  if (!exp.preferred.includes("companySize")) {
    if ((exp.employeeRange?.min ?? null) !== (parsed.employeeRange?.min ?? null) || (exp.employeeRange?.max ?? null) !== (parsed.employeeRange?.max ?? null)) {
      if (exp.employeeRange || parsed.employeeRange) violations.push("employee bounds differ");
    }
  }
  const parsedEx = lc([...parsed.exclusions.titles, ...parsed.exclusions.industries, ...parsed.exclusions.locations, ...parsed.exclusions.keywords]);
  const wanted = lc([...parsed.jobTitles, ...parsed.industries, ...parsed.locations]);
  for (const x of [...exp.exclusions.titles, ...exp.exclusions.industries, ...exp.exclusions.locations]) {
    if (!parsedEx.includes(x.toLowerCase())) violations.push(`exclusion lost: ${x}`);
    if (wanted.includes(x.toLowerCase())) violations.push(`exclusion inverted: ${x}`);
  }
  return { fields, violations };
}

// ------------------------------------------------- production pipeline runs

/** Provider-shaped copy of a pool row: ground truth removed. */
function withoutTruth(row: PoolRow): Prospect {
  const copy: Partial<PoolRow> = { ...row };
  delete copy.truth;
  return copy as Prospect;
}

/**
 * A stand-in contact provider that returns the case's candidate rows in pool
 * order, up to the requested limit, exactly as a live provider's first page.
 * No technology data, like the default HTTP contract.
 */
export function poolProvider(candidates: PoolRow[]): ContactProvider {
  return {
    id: "benchmark-pool",
    label: "Benchmark pool",
    isSynthetic: false,
    hasTechnologyData: false,
    async search(_filters, { limit }) {
      return candidates.slice(0, limit).map(withoutTruth);
    },
  };
}

export interface ListMetrics {
  /** Rows shown (≤ 10). */
  shown: number;
  relevant: number;
}

export interface PipelineRun {
  /** Candidate rows the provider returned under this budget. */
  retrieved: number;
  /** Relevant rows among the case's full candidate set (independent of budget). */
  relevantTotal: number;
  /** Relevant rows among the retrieved rows. */
  relevantRetrieved: number;
  unranked: ListMetrics;
  filterOnly: ListMetrics;
  ranked: ListMetrics;
  previewsFilterOnly: ListMetrics;
  previewsRanked: ListMetrics;
  /** Relevant retrieved rows the pipeline disqualified (ineligible or excluded). */
  relevantDisqualified: number;
  filters: SearchFilters;
}

const K = 10;

function metrics(list: PoolRow[], rel: Relevance): ListMetrics {
  const top = list.slice(0, K);
  return { shown: top.length, relevant: top.filter((r) => isRelevant(r.truth, rel)).length };
}

/**
 * Run one case through the production search pipeline (runSearch: parser →
 * sanitizeFilters → provider → cleanProspects → rankProspects →
 * allocatePreviews) and measure, on the SAME retrieved rows:
 *  - unranked:    provider order, no filtering
 *  - filterOnly:  production eligibility applied, provider order kept
 *  - ranked:      the app's actual order
 *  - previews*:   the app's preview-allocation routine applied to the
 *                 filter-only order and to the ranked order
 */
export async function runCase(c: Case, all: PoolRow[], budget: number, filters?: RawFilters): Promise<PipelineRun> {
  const candidates = candidateRows(all, c.relevance);
  const retrieved = candidates.slice(0, budget);
  const byId = new Map(retrieved.map((r) => [r.id, r]));
  const res = await runSearch(filters ? { icp: c.icp, filters } : c.icp, {
    selection: { provider: poolProvider(candidates) },
    candidateLimit: budget,
    freeRevealLimit: K,
    logger: { warn: () => {} },
  });

  const rankedRows = res.prospects.map((p) => byId.get(p.id)!);
  const previewRows = res.prospects.filter((p) => p.email !== null && !p.emailLocked).map((p) => byId.get(p.id)!);

  // Filtering only: the same eligibility decisions, in provider order.
  const scored = retrieved.map((r) => scoreProspect(withoutTruth(r), res.filters, { hasTechnologyData: false }));
  const kept = scored.filter((s) => s.eligibility === "eligible" || s.eligibility === "partial" || s.eligibility === "unverified");
  const filterOnlyRows = kept.map((s) => byId.get(s.id)!);
  const roleGiven = res.clarification === null;
  const filterOnlyPreviews = allocatePreviews(kept, roleGiven ? K : 0)
    .prospects.filter((p) => p.email !== null && !p.emailLocked)
    .map((p) => byId.get(p.id)!);

  const shownIds = new Set(res.prospects.map((p) => p.id));
  return {
    retrieved: retrieved.length,
    relevantTotal: candidates.filter((r) => isRelevant(r.truth, c.relevance)).length,
    relevantRetrieved: retrieved.filter((r) => isRelevant(r.truth, c.relevance)).length,
    unranked: metrics(retrieved, c.relevance),
    filterOnly: metrics(filterOnlyRows, c.relevance),
    ranked: metrics(rankedRows, c.relevance),
    previewsFilterOnly: metrics(filterOnlyPreviews, c.relevance),
    previewsRanked: metrics(previewRows, c.relevance),
    relevantDisqualified: retrieved.filter((r) => isRelevant(r.truth, c.relevance) && !shownIds.has(r.id)).length,
    filters: res.filters,
  };
}
