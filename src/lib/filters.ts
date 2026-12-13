import { z } from "zod";
import { ancestors, canonicalLocation, resolvePlace } from "@/lib/geo";
import { canonicalIndustry } from "@/lib/industries";
import { independentRoleParts } from "@/lib/roles";
import { DEPARTMENTS, SENIORITIES, type Department, type Seniority } from "@/lib/taxonomy";

/**
 * Structured search filters derived from a natural-language ICP.
 *
 * This module is the single source of truth for what a valid filter set looks
 * like. Anything produced by the LLM, the rule-based parser or the editable
 * filter UI passes through `sanitizeFilters` before it is used, so downstream
 * code never sees unvalidated input.
 *
 * Every stated criterion is a hard requirement unless its dimension is listed
 * in `preferred` (the parser marks inferred criteria as preferred; users can
 * toggle either way). `niceToHave` holds individual preferred values next to
 * required ones ("in India, ideally Bangalore": India required, Bangalore a
 * bonus). Exclusions are always hard and are never relaxed.
 */

export { SENIORITIES, DEPARTMENTS } from "@/lib/taxonomy";
export type { Seniority, Department } from "@/lib/taxonomy";

export const COMPANY_SIZES = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001+"] as const;
export type CompanySize = (typeof COMPANY_SIZES)[number];

/** Numeric bounds for each vendor company-size band. */
export const COMPANY_SIZE_BOUNDS: Record<CompanySize, [number, number]> = {
  "1-10": [1, 10],
  "11-50": [11, 50],
  "51-200": [51, 200],
  "201-500": [201, 500],
  "501-1000": [501, 1000],
  "1001-5000": [1001, 5000],
  "5001+": [5001, Number.POSITIVE_INFINITY],
};

/** Criteria dimensions that can be required or preferred. */
export const DIMENSIONS = ["role", "industry", "location", "companySize", "keywords"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const LIMITS = {
  maxItemsPerList: 10,
  maxItemLength: 60,
  maxSummaryLength: 200,
  maxAssumptions: 5,
  maxAssumptionLength: 160,
  maxEmployees: 10_000_000,
} as const;

const list = z.array(z.string()).max(LIMITS.maxItemsPerList);

export const ExclusionsSchema = z.object({
  titles: list,
  industries: list,
  locations: list,
  companies: list,
  keywords: list,
});
export type Exclusions = z.infer<typeof ExclusionsSchema>;

export const EmployeeRangeSchema = z
  .object({
    min: z.number().int().min(1).max(LIMITS.maxEmployees).nullable(),
    max: z.number().int().min(1).max(LIMITS.maxEmployees).nullable(),
  })
  .refine((r) => r.min !== null || r.max !== null, "Range needs a min or a max")
  .refine((r) => r.min === null || r.max === null || r.min <= r.max, "min must be ≤ max");
export type EmployeeRange = z.infer<typeof EmployeeRangeSchema>;

/** The strict, post-validation shape used everywhere in the app. */
export const SearchFiltersSchema = z.object({
  jobTitles: list,
  seniorities: z.array(z.enum(SENIORITIES)),
  departments: z.array(z.enum(DEPARTMENTS)),
  industries: list,
  locations: list,
  employeeRange: EmployeeRangeSchema.nullable(),
  /** Vendor bands derived from employeeRange (for providers that only accept bands). */
  companySizes: z.array(z.enum(COMPANY_SIZES)),
  /** Signals such as technologies; only scored when the data source has evidence for them. */
  keywords: list,
  exclusions: ExclusionsSchema,
  preferred: z.array(z.enum(DIMENSIONS)),
  /** Preferred values alongside required ones in the same dimension. Add score, never disqualify. */
  niceToHave: z.object({ locations: list, industries: list }),
  summary: z.string().max(LIMITS.maxSummaryLength),
});
export type SearchFilters = z.infer<typeof SearchFiltersSchema>;

/**
 * Loose input shape accepted from the LLM, the rule-based parser and the
 * filter editor. Enum-like fields are plain strings so that one bad value
 * does not discard the whole payload; unknown values become warnings.
 */
const looseList = z.array(z.string()).max(50);
export const RawFiltersSchema = z.object({
  jobTitles: looseList,
  seniorities: looseList,
  departments: looseList,
  industries: looseList,
  locations: looseList,
  employeeMin: z.number().nullable(),
  employeeMax: z.number().nullable(),
  companySizes: looseList,
  keywords: looseList,
  excludeTitles: looseList,
  excludeIndustries: looseList,
  excludeLocations: looseList,
  excludeCompanies: looseList,
  excludeKeywords: looseList,
  preferred: looseList,
  preferLocations: looseList.optional(),
  preferIndustries: looseList.optional(),
  summary: z.string().max(2000),
  assumptions: looseList,
});
export type RawFilters = z.infer<typeof RawFiltersSchema>;

export interface SanitizeResult {
  filters: SearchFilters;
  assumptions: string[];
  warnings: string[];
}

export class EmptyFiltersError extends Error {
  constructor() {
    super(
      "The ICP description did not contain any usable targeting criteria. Try naming a job title, industry, company size or location.",
    );
    this.name = "EmptyFiltersError";
  }
}

export class InvalidFiltersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidFiltersError";
  }
}

// Strip control characters and collapse whitespace.
function cleanText(value: string, maxLength: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function cleanList(values: readonly string[], maxLength: number = LIMITS.maxItemLength, map?: (v: string) => string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    let v = cleanText(raw, maxLength);
    if (!v) continue;
    if (map) v = cleanText(map(v), maxLength);
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= LIMITS.maxItemsPerList) break;
  }
  return out;
}

function normaliseEnumValue(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_+]/g, "");
}

const SENIORITY_ALIASES: Record<string, Seniority> = {
  c_level: "c_suite",
  csuite: "c_suite",
  cxo: "c_suite",
  executive: "c_suite",
  vice_president: "vp",
  head: "director",
  senior_individual_contributor: "senior",
  junior: "entry",
};

const DEPARTMENT_ALIASES: Record<string, Department> = {
  revenue: "sales",
  business_development: "sales",
  growth: "marketing",
  r_and_d: "engineering",
  rnd: "engineering",
  technology: "engineering",
  people: "hr",
  human_resources: "hr",
  support: "customer_success",
  information_technology: "it",
};

function cleanEnumList<T extends string>(
  values: readonly string[],
  allowed: readonly T[],
  aliases: Record<string, T>,
  field: string,
  warnings: string[],
): T[] {
  const out: T[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const norm = normaliseEnumValue(raw);
    const match = (allowed as readonly string[]).includes(norm) ? (norm as T) : aliases[norm];
    if (match) {
      if (!out.includes(match)) out.push(match);
    } else if (norm) {
      warnings.push(`Ignored unrecognised ${field} value "${cleanText(raw, 40)}".`);
    }
  }
  return out;
}

/** Bands that overlap an inclusive employee range. */
export function bandsForRange(range: EmployeeRange): CompanySize[] {
  const min = range.min ?? 1;
  const max = range.max ?? Number.POSITIVE_INFINITY;
  return COMPANY_SIZES.filter((s) => {
    const [lo, hi] = COMPANY_SIZE_BOUNDS[s];
    return hi >= min && lo <= max;
  });
}

function cleanEmployeeBound(value: number | null | undefined, name: string, warnings: string[]): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 1 || value > LIMITS.maxEmployees) {
    warnings.push(`Ignored invalid ${name} "${value}".`);
    return null;
  }
  return Math.round(value);
}

function rangeFromBands(sizes: CompanySize[]): EmployeeRange | null {
  if (!sizes.length) return null;
  const lo = Math.min(...sizes.map((s) => COMPANY_SIZE_BOUNDS[s][0]));
  const hiRaw = Math.max(...sizes.map((s) => COMPANY_SIZE_BOUNDS[s][1]));
  return { min: lo, max: Number.isFinite(hiRaw) ? hiRaw : null };
}

export function hasTargetingCriteria(f: SearchFilters): boolean {
  return (
    f.jobTitles.length +
      f.seniorities.length +
      f.departments.length +
      f.industries.length +
      f.locations.length +
      f.keywords.length >
      0 || f.employeeRange !== null
  );
}

export function hasRoleCriteria(f: Pick<SearchFilters, "jobTitles" | "seniorities" | "departments">): boolean {
  return f.jobTitles.length + f.seniorities.length + f.departments.length > 0;
}

/**
 * Validate and normalise filters from any source.
 * Throws EmptyFiltersError if nothing usable remains, InvalidFiltersError for
 * structurally invalid payloads.
 */
export function sanitizeFilters(input: unknown): SanitizeResult {
  const parsed = RawFiltersSchema.partial().safeParse(input);
  if (!parsed.success) {
    throw new InvalidFiltersError("Filter payload did not match the expected structure.");
  }
  const raw = parsed.data;
  const warnings: string[] = [];

  let min = cleanEmployeeBound(raw.employeeMin, "minimum employees", warnings);
  let max = cleanEmployeeBound(raw.employeeMax, "maximum employees", warnings);
  if (min !== null && max !== null && min > max) {
    warnings.push("Swapped employee minimum and maximum.");
    [min, max] = [max, min];
  }
  const bands: CompanySize[] = [];
  for (const v of raw.companySizes ?? []) {
    if (typeof v !== "string") continue;
    const compact = v.replace(/\s+/g, "").replace(/[–—]/g, "-");
    const band = (COMPANY_SIZES as readonly string[]).includes(compact)
      ? (compact as CompanySize)
      : ({ "5000+": "5001+", "10000+": "5001+" } as Record<string, CompanySize>)[compact];
    if (band) {
      if (!bands.includes(band)) bands.push(band);
    } else if (compact) {
      warnings.push(`Ignored unrecognised company size value "${cleanText(v, 40)}".`);
    }
  }
  const employeeRange: EmployeeRange | null =
    min !== null || max !== null ? { min, max } : rangeFromBands(bands);

  const jobTitles = cleanList(raw.jobTitles ?? []);
  // Seniority/department values implied by a title are derived, not separate criteria.
  const roleParts = independentRoleParts(
    jobTitles,
    cleanEnumList(raw.seniorities ?? [], SENIORITIES, SENIORITY_ALIASES, "seniority", warnings),
    cleanEnumList(raw.departments ?? [], DEPARTMENTS, DEPARTMENT_ALIASES, "department", warnings),
  );
  const filters: SearchFilters = {
    jobTitles,
    seniorities: roleParts.seniorities,
    departments: roleParts.departments,
    industries: cleanList(raw.industries ?? [], LIMITS.maxItemLength, canonicalIndustry),
    locations: cleanList(raw.locations ?? [], LIMITS.maxItemLength, canonicalLocation),
    employeeRange,
    companySizes: employeeRange ? bandsForRange(employeeRange) : [],
    keywords: cleanList(raw.keywords ?? []),
    exclusions: {
      titles: cleanList(raw.excludeTitles ?? []),
      industries: cleanList(raw.excludeIndustries ?? [], LIMITS.maxItemLength, canonicalIndustry),
      locations: cleanList(raw.excludeLocations ?? [], LIMITS.maxItemLength, canonicalLocation),
      companies: cleanList(raw.excludeCompanies ?? []),
      keywords: cleanList(raw.excludeKeywords ?? []),
    },
    preferred: cleanEnumList(
      raw.preferred ?? [],
      DIMENSIONS,
      {
        size: "companySize",
        company_size: "companySize",
        companysize: "companySize",
        title: "role",
        seniority: "role",
        department: "role",
        keyword: "keywords",
        signals: "keywords",
        signal: "keywords",
        technologies: "keywords",
      },
      "preference",
      warnings,
    ),
    niceToHave: {
      locations: cleanList(raw.preferLocations ?? [], LIMITS.maxItemLength, canonicalLocation),
      industries: cleanList(raw.preferIndustries ?? [], LIMITS.maxItemLength, canonicalIndustry),
    },
    summary: cleanText(raw.summary ?? "", LIMITS.maxSummaryLength),
  };

  // A location can't be both wanted and excluded; the exclusion wins.
  const excludedLoc = new Set(filters.exclusions.locations.map((l) => l.toLowerCase()));
  filters.locations = filters.locations.filter((l) => !excludedLoc.has(l.toLowerCase()));
  filters.niceToHave.locations = filters.niceToHave.locations.filter((l) => !excludedLoc.has(l.toLowerCase()));

  // Preferred values with nothing required in their dimension make the whole dimension a preference.
  const promote = (key: "locations" | "industries", dim: Dimension) => {
    const nice = filters.niceToHave[key];
    const extra = nice.filter((v) => !filters[key].some((x) => x.toLowerCase() === v.toLowerCase()));
    if (!filters[key].length && extra.length) {
      filters[key] = extra;
      filters.niceToHave[key] = [];
      if (!filters.preferred.includes(dim)) filters.preferred.push(dim);
    } else {
      filters.niceToHave[key] = extra;
    }
  };
  promote("locations", "location");
  promote("industries", "industry");

  // Wanted locations are alternatives (any one qualifies). If one contains
  // another ("Berlin" and "Germany"), the narrower one adds nothing: say so.
  for (const loc of filters.locations) {
    const place = resolvePlace(loc);
    if (!place) continue;
    const wider = filters.locations.find((other) => other !== loc && ancestors(place).has(resolvePlace(other)?.name ?? ""));
    if (wider) {
      warnings.push(
        `Locations are alternatives, and ${wider} already includes ${loc}, so anyone in ${wider} qualifies. Remove ${wider} under Edit filters to target only ${loc}.`,
      );
    }
  }

  // Final strict check: guarantees the output type at runtime as well.
  const strict = SearchFiltersSchema.safeParse(filters);
  if (!strict.success) throw new InvalidFiltersError(strict.error.issues[0]?.message ?? "Invalid filters.");
  const result = strict.data;
  if (!hasTargetingCriteria(result)) throw new EmptyFiltersError();
  if (!result.summary) result.summary = describeFilters(result);

  const assumptions = cleanList(raw.assumptions ?? [], LIMITS.maxAssumptionLength).slice(0, LIMITS.maxAssumptions);
  return { filters: result, assumptions, warnings };
}

/** Convert strict filters back to the loose input shape (used by the filter editor and tests). */
export function toRawFilters(f: SearchFilters): RawFilters {
  return {
    jobTitles: f.jobTitles,
    seniorities: f.seniorities,
    departments: f.departments,
    industries: f.industries,
    locations: f.locations,
    employeeMin: f.employeeRange?.min ?? null,
    employeeMax: f.employeeRange?.max ?? null,
    companySizes: [],
    keywords: f.keywords,
    excludeTitles: f.exclusions.titles,
    excludeIndustries: f.exclusions.industries,
    excludeLocations: f.exclusions.locations,
    excludeCompanies: f.exclusions.companies,
    excludeKeywords: f.exclusions.keywords,
    preferred: f.preferred,
    preferLocations: f.niceToHave.locations,
    preferIndustries: f.niceToHave.industries,
    summary: "",
    assumptions: [],
  };
}

const LABELS: Record<string, string> = {
  c_suite: "C-suite",
  vp: "VP",
  director: "Director",
  manager: "Manager",
  senior: "Senior IC",
  entry: "Entry level",
  customer_success: "Customer success",
  hr: "HR",
  it: "IT",
  companySize: "Company size",
  keywords: "Signals",
};

export function labelFor(value: string): string {
  return LABELS[value] ?? value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, " ");
}

export function formatRange(r: EmployeeRange): string {
  if (r.min !== null && r.max !== null) return `${r.min.toLocaleString("en-US")}–${r.max.toLocaleString("en-US")} employees`;
  if (r.min !== null) return `${r.min.toLocaleString("en-US")}+ employees`;
  return `up to ${r.max!.toLocaleString("en-US")} employees`;
}

/** A deterministic one-line summary used when the parser did not supply one. */
export function describeFilters(f: SearchFilters): string {
  const parts: string[] = [];
  const who = f.jobTitles.length ? f.jobTitles.slice(0, 3).join(" / ") : f.seniorities.map(labelFor).join(" / ");
  if (who) parts.push(who);
  if (f.departments.length && !f.jobTitles.length) parts.push(`in ${f.departments.map(labelFor).join(", ")}`);
  if (f.industries.length) parts.push(`at ${f.industries.slice(0, 3).join(", ")} companies`);
  if (f.employeeRange) parts.push(`(${formatRange(f.employeeRange)})`);
  if (f.locations.length) parts.push(`in ${f.locations.slice(0, 3).join(", ")}`);
  const nice = [...f.niceToHave.locations, ...f.niceToHave.industries];
  if (nice.length) parts.push(`(ideally ${nice.slice(0, 3).join(", ")})`);
  const ex = [...f.exclusions.titles, ...f.exclusions.industries, ...f.exclusions.locations, ...f.exclusions.companies];
  if (ex.length) parts.push(`excluding ${ex.slice(0, 3).join(", ")}`);
  return cleanText(parts.join(" ") || "Custom prospect search", LIMITS.maxSummaryLength);
}
