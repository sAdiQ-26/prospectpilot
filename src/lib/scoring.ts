import {
  COMPANY_SIZE_BOUNDS,
  formatRange,
  labelFor,
  type Department,
  type Dimension,
  type EmployeeRange,
  type SearchFilters,
  type Seniority,
} from "@/lib/filters";
import { matchLocation, type GeoEvidence } from "@/lib/geo";
import { canonicalIndustry, matchIndustry } from "@/lib/industries";
import { compareRoles, independentRoleParts, parseRole, type Role, type RoleEvidence } from "@/lib/roles";
import { containsPhrase, normalize, tokensCover } from "@/lib/text";
import { isValidEmail, type Prospect } from "@/lib/providers/types";

/**
 * Explainable lead prioritisation.
 *
 * Two separate questions are answered for every record:
 *
 *  1. ICP fit (0–100): how well the person and company match the criteria
 *     the user stated. Only stated dimensions count, so a blank dimension is
 *     never a penalty. Role (title + seniority + function) is ONE dimension,
 *     so a matching title is not counted two or three times.
 *  2. Contact availability: whether there is a usable email. This is shown
 *     next to the fit score and used as a tie-breaker, but never mixed into
 *     it, so "has an email" can't make a poor-fit lead look relevant.
 *
 * Criteria are required unless the user marked their dimension as preferred.
 * A failed required criterion or any exclusion disqualifies the record
 * (it is not ranked and never gets a free email preview). Missing evidence
 * on a required criterion is shown as "unverified", and a near miss (e.g. a
 * Director when a VP is required) as "partial": both stay visible, ranked
 * after fully qualified leads, and neither receives a free preview.
 */

export const WEIGHTS = {
  role: 40,
  industry: 20,
  location: 15,
  companySize: 15,
  keywords: 10,
} as const;

/** Bonus weight for each matched nice-to-have value group (preferred city, preferred industry). */
export const NICE_TO_HAVE_WEIGHT = 5;

export type Evidence = "match" | "near" | "unknown" | "mismatch" | "unsupported";
export type Eligibility = "eligible" | "partial" | "unverified" | "ineligible" | "excluded";
export type Tier = "hot" | "warm" | "cold" | "ineligible" | "excluded";
export type ContactAvailability = "verified" | "unverified" | "none";

export interface ScoreReason {
  factor: string;
  dimension: Dimension;
  earned: number;
  max: number;
  evidence: Evidence;
  required: boolean;
  detail: string;
}

export interface ScoredProspect extends Prospect {
  /** ICP fit, 0–100. Independent of contact availability. */
  score: number;
  tier: Tier;
  eligibility: Eligibility;
  reasons: ScoreReason[];
  /** Required criteria with no evidence on the record. */
  unverified: string[];
  /** Required criteria met only approximately (e.g. one seniority level off). */
  partial: string[];
  /** Why the record was disqualified (failed required criteria or exclusions). */
  disqualifiedBy: string[];
  contact: ContactAvailability;
}

export function tierFor(score: number): "hot" | "warm" | "cold" {
  if (score >= 75) return "hot";
  if (score >= 50) return "warm";
  return "cold";
}

const EVIDENCE_CREDIT: Record<Evidence, number> = { match: 1, near: 0.5, unknown: 0, mismatch: 0, unsupported: 0 };

// ------------------------------------------------------------------ roles

/**
 * The roles the user asked for. Each title keeps its own seniority and
 * function ("VP of Sales and Marketing Managers" means exactly those two
 * roles, not VP of Marketing). Seniority/department criteria only combine
 * when they were given independently of any title ("VP-level sales or
 * marketing people").
 */
export function wantedRoles(f: Pick<SearchFilters, "jobTitles" | "seniorities" | "departments">): Role[] {
  const roles: Role[] = f.jobTitles.map(parseRole).filter((r) => r.seniority || r.function);
  const parts = independentRoleParts(f.jobTitles, f.seniorities, f.departments);
  const seniorities: (Seniority | null)[] = parts.seniorities.length ? parts.seniorities : [null];
  const departments: (Department | null)[] = parts.departments.length ? parts.departments : [null];
  for (const s of seniorities) {
    for (const d of departments) {
      if (s || d) roles.push({ seniority: s, function: d });
    }
  }
  return roles;
}

function prospectRole(p: Prospect): Role {
  const fromTitle = parseRole(p.title);
  return {
    ...fromTitle,
    seniority: fromTitle.seniority ?? p.seniority,
    function: fromTitle.function ?? p.department,
  };
}

const ROLE_RANK: Record<RoleEvidence, number> = { match: 3, near: 2, unknown: 1, mismatch: 0 };

function scoreRole(p: Prospect, f: SearchFilters): { evidence: Evidence; detail: string } {
  const actual = prospectRole(p);
  // A title phrase found in the record's title ("Head of Sales" in "Global Head
  // of Sales") only counts when the parsed roles agree, so "Executive Assistant
  // to the VP of Sales" or "Head of Sales Operations" can't match on words alone.
  // Titles we can't parse ("Bookkeeper") can only match by phrase.
  const exact = f.jobTitles.find((t) => {
    if (!tokensCover(p.title, t)) return false;
    const w = parseRole(t);
    return (!w.seniority && !w.function) || compareRoles(w, actual) === "match";
  });
  if (exact) return { evidence: "match", detail: `"${p.title}" matches "${exact}".` };

  let best: { e: RoleEvidence; wanted: Role } | null = null;
  for (const w of wantedRoles(f)) {
    const e = compareRoles(w, actual);
    if (!best || ROLE_RANK[e] > ROLE_RANK[best.e]) best = { e, wanted: w };
  }
  if (!best) return { evidence: "unknown", detail: "No role criteria could be compared." };
  const wantedLabel = describeRole(best.wanted);
  const actualLabel = p.title || "No title";
  switch (best.e) {
    case "match":
      return { evidence: "match", detail: `"${actualLabel}" is a ${wantedLabel} role.` };
    case "near":
      return {
        evidence: "near",
        detail: actual.indirect
          ? `"${actualLabel}" supports or formerly held a ${wantedLabel} role.`
          : `"${actualLabel}" is close to, but not, ${wantedLabel}.`,
      };
    case "unknown":
      return { evidence: "unknown", detail: `Can't tell whether "${actualLabel}" is a ${wantedLabel} role.` };
    default:
      return {
        evidence: "mismatch",
        detail: actual.indirect
          ? `"${actualLabel}" works for or formerly held that role, but isn't a ${wantedLabel} now.`
          : `"${actualLabel}" is not a ${wantedLabel} role.`,
      };
  }
}

function describeRole(r: Role): string {
  const parts = [r.seniority ? labelFor(r.seniority) : null, r.function ? labelFor(r.function) : null].filter(Boolean);
  return parts.join(" ") || "target";
}

// ------------------------------------------------------------------- size

export function matchEmployeeRange(range: EmployeeRange, p: Prospect): { evidence: Evidence; detail: string } {
  const min = range.min ?? 1;
  const max = range.max ?? Number.POSITIVE_INFINITY;
  const want = formatRange(range);
  if (p.employeeCount != null) {
    const n = p.employeeCount;
    if (n >= min && n <= max) return { evidence: "match", detail: `${n.toLocaleString("en-US")} employees is within ${want}.` };
    return { evidence: "mismatch", detail: `${n.toLocaleString("en-US")} employees is outside ${want}.` };
  }
  if (!p.companySize) return { evidence: "unknown", detail: "Company size unknown." };
  const [lo, hi] = COMPANY_SIZE_BOUNDS[p.companySize];
  if (lo >= min && hi <= max) return { evidence: "match", detail: `${p.companySize} employees is within ${want}.` };
  if (hi < min || lo > max) return { evidence: "mismatch", detail: `${p.companySize} employees is outside ${want}.` };
  // Band straddles a bound: can't confirm from a band alone.
  return {
    evidence: "unknown",
    detail: `${p.companySize} employees only partly overlaps ${want}; exact headcount unknown.`,
  };
}

// ------------------------------------------------------------- exclusions

export function exclusionHits(p: Prospect, f: SearchFilters): string[] {
  const ex = f.exclusions;
  const hits: string[] = [];
  for (const t of ex.titles) {
    if (tokensCover(p.title, t)) hits.push(`title "${t}"`);
  }
  for (const i of ex.industries) {
    if (p.industry && matchIndustry(i, p.industry) === "match") hits.push(`industry "${i}"`);
    else if (tokensCover(p.company, i) || tokensCover(p.company, canonicalIndustry(i))) hits.push(`industry "${i}"`);
  }
  for (const l of ex.locations) {
    if (matchLocation(l, p.location) === "match") hits.push(`location "${l}"`);
  }
  for (const c of ex.companies) {
    if (containsPhrase(p.company, c) || (p.companyDomain && containsPhrase(p.companyDomain, c))) hits.push(`company "${c}"`);
  }
  const haystack = [p.title, p.company, p.industry ?? "", p.companyDomain ?? "", ...(p.technologies ?? [])].join(" ");
  for (const k of ex.keywords) {
    if (tokensCover(haystack, k)) hits.push(`"${k}"`);
  }
  return hits;
}

// ------------------------------------------------------------------ score

export interface ScoreOptions {
  /** Whether the data source returns technology data that keyword criteria can be checked against. */
  hasTechnologyData?: boolean;
}

export function contactAvailability(p: Prospect): ContactAvailability {
  if (!isValidEmail(p.email)) return "none";
  return p.emailStatus === "verified" ? "verified" : "unverified";
}

export function scoreProspect(p: Prospect, f: SearchFilters, options: ScoreOptions = {}): ScoredProspect {
  const contact = contactAvailability(p);
  const excludedBy = exclusionHits(p, f);
  if (excludedBy.length) {
    return {
      ...p,
      score: 0,
      tier: "excluded",
      eligibility: "excluded",
      reasons: [],
      unverified: [],
      partial: [],
      disqualifiedBy: excludedBy.map((h) => `Excluded ${h}`),
      contact,
    };
  }

  const reasons: ScoreReason[] = [];
  const isRequired = (d: Dimension) => !f.preferred.includes(d);
  const add = (dimension: Dimension, factor: string, evidence: Evidence, detail: string, required: boolean, weight?: number) => {
    const max = weight ?? WEIGHTS[dimension];
    reasons.push({ factor, dimension, evidence, detail, required, max, earned: Math.round(max * EVIDENCE_CREDIT[evidence]) });
  };

  if (f.jobTitles.length || f.seniorities.length || f.departments.length) {
    const r = scoreRole(p, f);
    add("role", "Role", r.evidence, r.detail, isRequired("role"));
  }

  if (f.industries.length) {
    let evidence: Evidence = "mismatch";
    let hit: string | undefined;
    for (const i of f.industries) {
      const e = matchIndustry(i, p.industry);
      if (e === "match") {
        evidence = "match";
        hit = i;
        break;
      }
      if (e === "unknown") evidence = "unknown";
    }
    add(
      "industry",
      "Industry",
      evidence,
      evidence === "match"
        ? `${p.company} is in ${p.industry} (${hit}).`
        : evidence === "unknown"
          ? "Industry unknown."
          : `${p.industry} is not ${f.industries.join(" / ")}.`,
      isRequired("industry"),
    );
  }

  if (f.locations.length) {
    const order: GeoEvidence[] = ["match", "unconfirmed", "unknown", "mismatch"];
    let best: { e: GeoEvidence; l: string } = { e: "mismatch", l: f.locations[0] };
    for (const l of f.locations) {
      const e = matchLocation(l, p.location);
      if (order.indexOf(e) < order.indexOf(best.e)) best = { e, l };
    }
    const evidence: Evidence = best.e === "unconfirmed" ? "unknown" : best.e;
    const detail =
      best.e === "match"
        ? `${p.location} is in ${best.l}.`
        : best.e === "unconfirmed"
          ? `${p.location} may include ${best.l}, but the record isn't specific enough to confirm.`
          : best.e === "unknown"
            ? p.location
              ? `Couldn't place "${p.location}".`
              : "Location unknown."
            : `${p.location} is outside ${f.locations.join(" / ")}.`;
    add("location", "Location", evidence, detail, isRequired("location"));
  }

  if (f.employeeRange) {
    const r = matchEmployeeRange(f.employeeRange, p);
    add("companySize", "Company size", r.evidence, r.detail, isRequired("companySize"));
  }

  if (f.keywords.length) {
    const required = isRequired("keywords");
    const text = [p.title, p.company, p.industry ?? ""].join(" ");
    const tech = p.technologies ?? null;
    const hits = f.keywords.filter((k) => tokensCover(text, k) || (tech?.some((t) => normalize(t) === normalize(k)) ?? false));
    const list = f.keywords.map((k) => `"${k}"`).join(", ");
    if (hits.length) {
      add("keywords", "Signals", "match", `Evidence for ${hits.map((h) => `"${h}"`).join(", ")}.`, required);
    } else if (tech !== null) {
      // The record lists its technologies and none of the signals is among them.
      add("keywords", "Signals", "mismatch", `No evidence for ${list} in this record's data.`, required);
    } else if (required) {
      add(
        "keywords",
        "Signals",
        "unknown",
        options.hasTechnologyData ? `No technology data on this record for ${list}.` : `This data source can't verify ${list}.`,
        true,
      );
    } else {
      // A preference we have no data for: say so instead of scoring.
      reasons.push({
        factor: "Signals",
        dimension: "keywords",
        earned: 0,
        max: 0,
        evidence: "unsupported",
        required: false,
        detail: `No data to verify ${list}; not scored.`,
      });
    }
  }

  // Nice-to-have values next to required ones: a bonus, never a requirement.
  if (f.niceToHave.locations.length) {
    const hit = f.niceToHave.locations.find((l) => matchLocation(l, p.location) === "match");
    add(
      "location",
      "Preferred location",
      hit ? "match" : "mismatch",
      hit ? `${p.location} is in preferred ${hit}.` : `Not in preferred ${f.niceToHave.locations.join(" / ")}.`,
      false,
      NICE_TO_HAVE_WEIGHT,
    );
  }
  if (f.niceToHave.industries.length) {
    const hit = f.niceToHave.industries.find((i) => matchIndustry(i, p.industry) === "match");
    add(
      "industry",
      "Preferred industry",
      hit ? "match" : "mismatch",
      hit ? `${p.industry} is preferred ${hit}.` : `Not in preferred ${f.niceToHave.industries.join(" / ")}.`,
      false,
      NICE_TO_HAVE_WEIGHT,
    );
  }

  const disqualifiedBy = reasons
    .filter((r) => r.required && r.evidence === "mismatch")
    .map((r) => `Required ${r.factor.toLowerCase()} not met: ${r.detail}`);
  const unverified = reasons.filter((r) => r.required && r.evidence === "unknown").map((r) => r.factor);
  const partial = reasons.filter((r) => r.required && r.evidence === "near").map((r) => r.factor);

  const earned = reasons.reduce((s, r) => s + r.earned, 0);
  const possible = reasons.reduce((s, r) => s + r.max, 0);
  const score = possible > 0 ? Math.round((100 * earned) / possible) : 0;

  const eligibility: Eligibility = disqualifiedBy.length
    ? "ineligible"
    : unverified.length
      ? "unverified"
      : partial.length
        ? "partial"
        : "eligible";
  return {
    ...p,
    score,
    tier: eligibility === "ineligible" ? "ineligible" : tierFor(score),
    eligibility,
    reasons,
    unverified,
    partial,
    disqualifiedBy,
    contact,
  };
}

const CONTACT_RANK: Record<ContactAvailability, number> = { verified: 2, unverified: 1, none: 0 };
const ELIGIBILITY_RANK: Record<Eligibility, number> = { eligible: 2, partial: 1, unverified: 1, ineligible: 0, excluded: 0 };

export interface RankResult {
  /** Eligible, partial and unverified records, best first. */
  ranked: ScoredProspect[];
  /** Records that failed a required criterion. */
  ineligible: ScoredProspect[];
  excluded: ScoredProspect[];
}

/**
 * Score and order records. Eligible (fully evidenced) leads come before
 * partial and unverified ones; then ICP fit; then contact availability as a tie-breaker;
 * then provider order.
 */
export function rankProspects(prospects: Prospect[], filters: SearchFilters, options: ScoreOptions = {}): RankResult {
  const scored = prospects.map((p, i) => ({ s: scoreProspect(p, filters, options), i }));
  const ranked = scored
    .filter(({ s }) => ELIGIBILITY_RANK[s.eligibility] > 0)
    .sort(
      (a, b) =>
        ELIGIBILITY_RANK[b.s.eligibility] - ELIGIBILITY_RANK[a.s.eligibility] ||
        b.s.score - a.s.score ||
        CONTACT_RANK[b.s.contact] - CONTACT_RANK[a.s.contact] ||
        a.i - b.i,
    )
    .map(({ s }) => s);
  return {
    ranked,
    ineligible: scored.filter(({ s }) => s.eligibility === "ineligible").map(({ s }) => s),
    excluded: scored.filter(({ s }) => s.eligibility === "excluded").map(({ s }) => s),
  };
}
