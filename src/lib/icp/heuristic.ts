import type { Dimension, RawFilters } from "@/lib/filters";
import { findPlaces, findTargetPlaces } from "@/lib/geo";
import { findIndustries } from "@/lib/industries";
import { parseRole } from "@/lib/roles";
import { normalize, singular } from "@/lib/text";

/**
 * Rule-based ICP parser.
 *
 * Used when no LLM is configured, or when the LLM call fails or returns
 * invalid output. It is deterministic and conservative: exclusion clauses are
 * removed before anything else is read, so an excluded role can never become
 * a wanted one, and only explicitly stated criteria become requirements.
 * Inferred criteria (e.g. "startup" → a size range) are marked preferred.
 */

// ---------------------------------------------------------------- vocabulary

const FUNCTIONS: Record<string, string> = {
  sales: "Sales",
  marketing: "Marketing",
  engineering: "Engineering",
  product: "Product",
  operations: "Operations",
  ops: "Operations",
  finance: "Finance",
  hr: "HR",
  people: "People",
  growth: "Growth",
  revenue: "Revenue",
  "customer success": "Customer Success",
  "customer support": "Customer Support",
  talent: "Talent",
  "talent acquisition": "Talent Acquisition",
  recruiting: "Recruiting",
  data: "Data",
  security: "Security",
  "demand generation": "Demand Generation",
  "business development": "Business Development",
  partnerships: "Partnerships",
  it: "IT",
  technology: "Technology",
};
const FUNCTION_ALT = Object.keys(FUNCTIONS)
  .sort((a, b) => b.length - a.length)
  .map((f) => f.replace(/ /g, "\\s+"))
  .join("|");

const SENIOR_WORDS: Record<string, string> = {
  vp: "VP",
  vps: "VP",
  "vice president": "VP",
  "vice presidents": "VP",
  svp: "SVP",
  head: "Head",
  heads: "Head",
  director: "Director",
  directors: "Director",
  manager: "Manager",
  managers: "Manager",
  lead: "Lead",
  leads: "Lead",
  leader: "Leader",
  leaders: "Leader",
};
const SENIOR_ALT = Object.keys(SENIOR_WORDS)
  .sort((a, b) => b.length - a.length)
  .map((s) => s.replace(/ /g, "\\s+"))
  .join("|");

const C_LEVEL: [RegExp, string][] = [
  [/\b(ceos?|chief executive officers?)\b/i, "CEO"],
  [/\b(ctos?|chief technology officers?|chief technical officers?)\b/i, "CTO"],
  [/\b(cfos?|chief financial officers?|chief finance officers?)\b/i, "CFO"],
  [/\b(cmos?|chief marketing officers?)\b/i, "CMO"],
  [/\b(coos?|chief operating officers?)\b/i, "COO"],
  [/\b(cros?|chief revenue officers?)\b/i, "CRO"],
  [/\b(cios?|chief information officers?)\b/i, "CIO"],
  [/\b(cisos?|chief information security officers?)\b/i, "CISO"],
  [/\b(cpos?|chief product officers?)\b/i, "CPO"],
  [/\b(chros?|chief people officers?|chief human resources officers?)\b/i, "CHRO"],
  [/\b(co-?\s?founders?|founders?)\b/i, "Founder"],
];

const IC_TITLES: [RegExp, string][] = [
  [/\baccount executives?\b/i, "Account Executive"],
  [/\b(sdrs?|sales development reps?(resentatives?)?)\b/i, "SDR"],
  [/\b(bdrs?|business development reps?(resentatives?)?)\b/i, "BDR"],
  [/\b(technical\s+)?recruiters?\b/i, "Recruiter"],
  [/\bproduct managers?\b/i, "Product Manager"],
  [/\bengineering managers?\b/i, "Engineering Manager"],
  [/\bsoftware engineers?\b/i, "Software Engineer"],
  [/\bcustomer success managers?\b/i, "Customer Success Manager"],
  [/\baccount managers?\b/i, "Account Manager"],
  [/\b(revops|revenue operations) (managers?|leads?)\b/i, "RevOps Manager"],
  [/\bcontrollers?\b/i, "Controller"],
];

// ------------------------------------------------------------- size bounds

const NUM = "(\\d[\\d,]*(?:\\.\\d+)?\\s*k?)";
const UNIT = "(?:-|\\s)*(?:employees?|people|persons?|staff|headcount|ftes?|workers|members?)";

function toNumber(token: string): number {
  const t = token.toLowerCase().replace(/[,\s]/g, "");
  return t.endsWith("k") ? Math.round(parseFloat(t) * 1000) : Math.round(parseFloat(t));
}

export interface SizeExtraction {
  min: number | null;
  max: number | null;
  inferred: boolean;
  /** An exact headcount was given ("with 50 employees"); worth telling the user it can be widened. */
  exact: boolean;
  /** Text with the size phrases removed. */
  rest: string;
}

const DESCRIPTIVE_SIZES: [RegExp, number | null, number | null, string][] = [
  [/\b(early[- ]stage|seed[- ]stage|pre[- ]seed)\b/i, 1, 50, "early-stage"],
  [/\b(scale[- ]?ups?|series [bc])\b/i, 51, 500, "scale-up"],
  [/\b(mid[- ]?market|mid[- ]sized?|medium[- ]sized)\b/i, 201, 1000, "mid-market"],
  [/\b(smbs?|small (and|&) medium|small businesses|small companies)\b/i, 1, 500, "SMB"],
  [/\b(enterprises?|large companies|fortune 500)\b/i, 1001, null, "enterprise"],
  [/\bstartups?\b/i, 1, 200, "startup"],
];

/**
 * Comparator phrases → how they bound N. Matched longest-first as ONE
 * alternation, so a negated or compound phrase ("no more than", "not fewer
 * than") is always consumed before the shorter phrase inside it ("more than").
 */
const COMPARATORS: [string, "le" | "lt" | "ge" | "gt" | "eq"][] = [
  ["no more than", "le"], ["not more than", "le"], ["no larger than", "le"], ["no bigger than", "le"],
  ["not exceeding", "le"], ["up to and including", "le"], ["up to", "le"], ["at most", "le"],
  ["a maximum of", "le"], ["maximum of", "le"], ["maximum", "le"], ["max", "le"], ["<=", "le"], ["≤", "le"],
  ["fewer than", "lt"], ["less than", "lt"], ["smaller than", "lt"], ["under", "lt"], ["below", "lt"], ["<", "lt"],
  ["no fewer than", "ge"], ["not fewer than", "ge"], ["no less than", "ge"], ["not less than", "ge"],
  ["no smaller than", "ge"], ["at least", "ge"], ["a minimum of", "ge"], ["minimum of", "ge"], ["minimum", "ge"],
  ["min", "ge"], [">=", "ge"], ["≥", "ge"],
  ["more than", "gt"], ["greater than", "gt"], ["larger than", "gt"], ["bigger than", "gt"], ["over", "gt"],
  ["above", "gt"], [">", "gt"],
  ["exactly", "eq"], ["precisely", "eq"],
];
const CMP_INDEX = new Map(COMPARATORS.map(([p, k]) => [p, k]));
const CMP_ALT = COMPARATORS.map(([p]) => p)
  .sort((a, b) => b.length - a.length)
  .map((p) => p.replace(/[.*+?^${}()|[\]\\<>=≤≥]/g, (c) => (/[<>=≤≥]/.test(c) ? c : `\\${c}`)).replace(/ /g, "\\s+"))
  .join("|");
// "250 or fewer", "500 and up", "50 employees or less"
const POSTFIX: [RegExp, "le" | "ge"][] = [
  [/^(?:or|and)\s+(?:fewer|less|under|below|smaller)$/i, "le"],
  [/^(?:or|and)\s+(?:more|up|above|over|greater|larger|bigger)$/i, "ge"],
];
const POSTFIX_ALT = "(?:or|and)\\s+(?:fewer|less|under|below|smaller|more|up|above|over|greater|larger|bigger)";

type Bound = { min: number | null; max: number | null };

function boundFor(kind: "le" | "lt" | "ge" | "gt" | "eq", n: number): Bound {
  switch (kind) {
    case "le":
      return { min: null, max: n };
    case "lt":
      return { min: null, max: n - 1 };
    case "ge":
      return { min: n, max: null };
    case "gt":
      return { min: n + 1, max: null };
    default:
      return { min: n, max: n };
  }
}

function cmpKind(phrase: string) {
  return CMP_INDEX.get(phrase.toLowerCase().replace(/\s+/g, " "))!;
}

export function extractEmployeeRange(text: string): SizeExtraction {
  let rest = text;
  let min: number | null = null;
  let max: number | null = null;
  let exact = false;
  const apply = (b: Bound) => {
    if (b.min !== null) min = min === null ? b.min : Math.max(min, b.min);
    if (b.max !== null) max = max === null ? b.max : Math.min(max, b.max);
  };
  const take = (re: RegExp, fn: (m: RegExpMatchArray) => void) => {
    let found = false;
    for (;;) {
      const m = rest.match(re);
      if (!m) return found;
      fn(m);
      rest = rest.replace(m[0], " ");
      found = true;
    }
  };

  // Ranges: "between 50 and 500 employees", "50-500 employees", "headcount 50 to 500".
  take(new RegExp(`between\\s+${NUM}\\s+and\\s+${NUM}${UNIT}`, "i"), (m) => apply({ min: toNumber(m[1]), max: toNumber(m[2]) }));
  take(new RegExp(`${NUM}\\s*(?:-|–|—|to)\\s*${NUM}${UNIT}`, "i"), (m) => apply({ min: toNumber(m[1]), max: toNumber(m[2]) }));
  take(new RegExp(`(?:headcount|team size|employees)\\s*(?:of|:)?\\s*${NUM}\\s*(?:-|–|to)\\s*${NUM}`, "i"), (m) =>
    apply({ min: toNumber(m[1]), max: toNumber(m[2]) }),
  );
  // Two comparators sharing one unit: "more than 50 and fewer than 500 employees".
  take(new RegExp(`(?<![a-z])(${CMP_ALT})\\s*${NUM}\\s*(?:and|but|,)\\s*(${CMP_ALT})\\s*${NUM}${UNIT}`, "i"), (m) => {
    apply(boundFor(cmpKind(m[1]), toNumber(m[2])));
    apply(boundFor(cmpKind(m[3]), toNumber(m[4])));
  });
  // Prefix comparator: "no more than 50 employees", "under 1k staff".
  take(new RegExp(`(?<![a-z])(${CMP_ALT})\\s*${NUM}${UNIT}`, "i"), (m) => {
    const kind = cmpKind(m[1]);
    if (kind === "eq") exact = true;
    apply(boundFor(kind, toNumber(m[2])));
  });
  // Unit first: "headcount under 200", "employees: at least 20".
  take(new RegExp(`(?:headcount|team size|employees|staff)\\s*(?:of|:)?\\s*(${CMP_ALT})\\s*${NUM}`, "i"), (m) =>
    apply(boundFor(cmpKind(m[1]), toNumber(m[2]))),
  );
  // Postfix: "250 employees or fewer", "100 or more employees", "500+ employees".
  take(new RegExp(`${NUM}(${UNIT})?\\s*(${POSTFIX_ALT})\\b(${UNIT})?`, "i"), (m) => {
    if (!m[2] && !m[4]) return; // no unit anywhere: not a headcount
    const kind = POSTFIX.find(([re]) => re.test(m[3].replace(/\s+/g, " ")))![1];
    apply(boundFor(kind, toNumber(m[1])));
  });
  take(new RegExp(`${NUM}\\s*(?:\\+|plus)${UNIT}`, "i"), (m) => apply({ min: toNumber(m[1]), max: null }));
  // Bare count: "companies with 50 employees", "a 300-person company". Read as exact; the user can widen it.
  if (min === null && max === null) {
    take(new RegExp(`(?:with|of|having|has|a|an)\\s+${NUM}${UNIT}`, "i"), (m) => {
      exact = true;
      apply({ min: toNumber(m[1]), max: toNumber(m[1]) });
    });
  }

  if (min !== null || max !== null) {
    let lo: number | null = min;
    let hi: number | null = max;
    if (lo !== null && hi !== null && lo > hi) [lo, hi] = [hi, lo];
    return {
      min: lo !== null ? Math.max(1, lo) : null,
      max: hi !== null ? Math.max(1, hi) : null,
      inferred: false,
      exact,
      rest,
    };
  }

  for (const [re, lo, hi] of DESCRIPTIVE_SIZES) {
    if (re.test(rest)) return { min: lo, max: hi, inferred: true, exact: false, rest };
  }
  return { min: null, max: null, inferred: false, exact: false, rest };
}

// -------------------------------------------------------------- exclusions

// "no" / "not" only start an exclusion when they don't start a comparator ("no more than 50").
const NOT_COMPARATOR = "(?!\\s+(?:more|fewer|less|greater|larger|smaller|bigger|exceeding)\\b)";
const EXCLUSION_TRIGGER = new RegExp(
  `\\b(?:excluding|exclude|excludes|excl\\.?|except(?:\\s+for)?|other than|not including|without|but not|aside from|apart from|avoid(?:ing)?|minus|no${NOT_COMPARATOR})\\b|(?:^|[,;(])\\s*(?:and\\s+)?not\\b${NOT_COMPARATOR}`,
  "gi",
);
const CLAUSE_END = /[.;]|\b(?:in|at|with|who|that|which|based|located|from|using|across|having)\b/i;
// Leading negation words left on an item ("agencies and no recruiters" → "no recruiters").
const ITEM_PREFIX = /^(?:no|not|nor|excluding|except|without|any|all)\s+/i;
// Words that name the target generically and carry no criterion of their own.
const GENERIC_NOUNS = new Set(["company", "companies", "firm", "firms", "business", "businesses", "organization", "organizations", "organisation", "organisations", "org", "orgs", "one", "ones", "those", "anyone", "people"]);

interface ExclusionResult {
  titles: string[];
  industries: string[];
  locations: string[];
  keywords: string[];
  /** Size limit implied by an excluded size ("excluding companies with over 1000 employees" → max 1000). */
  size: { min: number | null; max: number | null } | null;
  notes: string[];
  rest: string;
}

function titleCase(s: string): string {
  return s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** The complement of a one-sided excluded size range. */
function invertSize(r: { min: number | null; max: number | null }): { min: number | null; max: number | null } | null {
  if (r.min !== null && r.max === null) return r.min > 1 ? { min: null, max: r.min - 1 } : null;
  if (r.max !== null && r.min === null) return { min: r.max + 1, max: null };
  return null;
}

export function extractExclusions(text: string): ExclusionResult {
  const out: ExclusionResult = { titles: [], industries: [], locations: [], keywords: [], size: null, notes: [], rest: "" };
  let rest = "";
  let cursor = 0;
  for (const m of text.matchAll(EXCLUSION_TRIGGER)) {
    const start = m.index ?? 0;
    if (start < cursor) continue;
    rest += text.slice(cursor, start) + " ";
    const after = text.slice(start + m[0].length);
    const end = after.search(CLAUSE_END);
    let clause = end === -1 ? after : after.slice(0, end);
    let consumed = clause.length;

    // "excluding companies with over 1000 employees": the size belongs to the exclusion.
    const clauseWords = normalize(clause).split(" ").filter(Boolean);
    if (clauseWords.length > 0 && clauseWords.every((w) => GENERIC_NOUNS.has(w)) && end !== -1) {
      const tail = after.slice(end);
      const seg = tail.match(/^\s*(?:with|having|of|that have)\s+[^.;,]*/i)?.[0] ?? "";
      const r = seg ? extractEmployeeRange(seg) : null;
      if (r && (r.min !== null || r.max !== null) && !r.inferred) {
        const inv = invertSize(r);
        if (inv) out.size = inv;
        else out.notes.push(`Couldn't express the excluded company size "${seg.trim()}" as one range; it was not applied.`);
        clause = "";
        consumed = end + seg.length;
      }
    }
    cursor = start + m[0].length + consumed;

    const items = clause
      .split(/,|\band\b|\bor\b|\bnor\b|\/|&/i)
      .map((x) => x.trim().replace(ITEM_PREFIX, "").trim())
      .filter(Boolean);
    for (const item of items) {
      const places = findPlaces(item);
      const industries = findIndustries(item);
      if (places.length) {
        out.locations.push(...places);
        // Words after a place name belong to the main request ("Europe excluding Germany marketing managers").
        let leftover = normalize(item);
        for (const p of places) leftover = leftover.replace(normalize(p), " ");
        rest += ` ${leftover} `;
        continue;
      }
      if (industries.length) {
        out.industries.push(...industries);
        continue;
      }
      const role = parseRole(item);
      const words = normalize(item).split(" ").map(singular).filter((w) => w && !GENERIC_NOUNS.has(w));
      if (!words.length) continue;
      const phrase = titleCase(words.join(" "));
      if (role.function || role.seniority) out.titles.push(phrase);
      else out.keywords.push(phrase);
    }
  }
  rest += text.slice(cursor);
  out.rest = rest;
  return out;
}

// ------------------------------------------------------------------- roles

function addTitle(list: string[], title: string) {
  if (!list.some((t) => t.toLowerCase() === title.toLowerCase())) list.push(title);
}

function seniorLabel(word: string): string {
  return SENIOR_WORDS[normalize(word)] ?? titleCase(word);
}

function functionLabel(word: string): string {
  return FUNCTIONS[normalize(word)] ?? titleCase(word);
}

export interface RoleExtraction {
  titles: string[];
  leaderInferred: boolean;
}

export function extractTitles(text: string): RoleExtraction {
  const titles: string[] = [];
  let leaderInferred = false;
  let t = text;

  const push = (sen: string, fn: string, ofForm: boolean) => {
    const s = seniorLabel(sen);
    const f = functionLabel(fn);
    if (s === "Leader") {
      leaderInferred = true;
      addTitle(titles, `VP of ${f}`);
      addTitle(titles, `Head of ${f}`);
      return;
    }
    if (s === "Lead") return addTitle(titles, `${f} Lead`);
    addTitle(titles, ofForm || s === "VP" || s === "SVP" || s === "Head" ? `${s} of ${f}` : `${f} ${s}`);
  };

  // "VPs and Heads of Sales" → VP of Sales + Head of Sales
  const distributive = new RegExp(`\\b(${SENIOR_ALT})\\s+(?:and|&|or|/)\\s+(${SENIOR_ALT})\\s+of\\s+(${FUNCTION_ALT})\\b`, "gi");
  t = t.replace(distributive, (_m, a: string, b: string, f: string) => {
    push(a, f, true);
    push(b, f, true);
    return " ";
  });
  // "Head of Sales", "VP of Marketing"
  t = t.replace(new RegExp(`\\b(${SENIOR_ALT})\\s+(?:of|for)\\s+(${FUNCTION_ALT})\\b`, "gi"), (_m, s: string, f: string) => {
    push(s, f, true);
    return " ";
  });
  // "VP Sales"
  t = t.replace(new RegExp(`\\b(vps?|svp|vice\\s+presidents?|heads?)\\s+(${FUNCTION_ALT})\\b`, "gi"), (_m, s: string, f: string) => {
    push(s, f, true);
    return " ";
  });
  // IC titles before "<function> <seniority>" so "Product Manager" stays one title.
  for (const [re, title] of IC_TITLES) {
    const g = new RegExp(re.source, "gi");
    if (g.test(t)) {
      addTitle(titles, title);
      t = t.replace(g, " ");
    }
  }
  // "Sales Directors", "marketing managers", "IT directors" (IT only in capitals)
  t = t.replace(
    new RegExp(`\\b(${FUNCTION_ALT})\\s+(${SENIOR_ALT})\\b`, "gi"),
    (m: string, f: string, s: string) => {
      if (normalize(f) === "it" && !/^IT\b/.test(m)) return m;
      push(s, f, false);
      return " ";
    },
  );
  for (const [re, title] of C_LEVEL) {
    const g = new RegExp(re.source, "gi");
    if (g.test(t)) {
      addTitle(titles, title);
      t = t.replace(g, " ");
    }
  }
  return { titles, leaderInferred };
}

// ------------------------------------------------------------ preferences

const PREFERENCE = /\b(?:ideally|preferably|preferred|bonus(?:\s+points)?\s+if|nice to have|if possible)\b([^.;]*)/gi;
/** Words that start a new criterion, ending the list a preference word applies to. */
const SCOPE_END = /\b(?:with|who|whose|that|having|at|excluding|except|without|but)\b/i;
const NEGATION_START = /^(?:no|not|excluding|except|without|avoid(?:ing)?)\b/i;

/**
 * The part of a preference clause the preference word applies to: its first
 * comma-separated item plus following items that only continue the list of
 * places or industries ("ideally Berlin, Munich or Hamburg"). Anything after
 * that ("…, with under 200 employees, no recruiters") is returned as `rest`
 * and parsed as ordinary (required) criteria.
 */
function preferenceScope(clause: string): { scope: string; rest: string } {
  const parts = clause.split(",");
  let n = 1;
  while (n < parts.length) {
    const seg = parts[n].trim();
    const listItem =
      !/\d/.test(seg) &&
      !SCOPE_END.test(seg) &&
      !NEGATION_START.test(seg) &&
      (/^(?:or|and)\b/i.test(seg) || findTargetPlaces(seg).length > 0 || findIndustries(seg).length > 0);
    if (!listItem) break;
    n++;
  }
  let scope = parts.slice(0, n).join(",");
  let rest = parts.slice(n).join(",");
  const cut = scope.search(SCOPE_END);
  if (cut > 0 && scope.slice(0, cut).trim()) {
    rest = `${scope.slice(cut)}${rest ? `,${rest}` : ""}`;
    scope = scope.slice(0, cut);
  }
  return { scope, rest };
}

// ------------------------------------------------------------------- main

export function parseIcpHeuristically(input: string): RawFilters {
  const ex = extractExclusions(input);
  let text = ex.rest;

  // Preference clauses: values found there are soft. When the same dimension
  // also has a required value ("in India, ideally Bangalore"), the preference
  // is kept per value so the requirement is not weakened.
  const prefLocations: string[] = [];
  const prefIndustries: string[] = [];
  let preferredSize: { min: number | null; max: number | null } | null = null;
  text = text.replace(PREFERENCE, (_m, clause: string) => {
    const { scope, rest } = preferenceScope(clause);
    const scopeSize = extractEmployeeRange(scope);
    if (scopeSize.min !== null || scopeSize.max !== null) preferredSize = { min: scopeSize.min, max: scopeSize.max };
    const places = findTargetPlaces(scopeSize.rest);
    const inds = findIndustries(scopeSize.rest);
    prefLocations.push(...places);
    prefIndustries.push(...inds);
    const kept = places.length || inds.length ? " " : scopeSize.rest;
    return ` ${kept} , ${rest} `;
  });

  const preferred = new Set<Dimension>();
  const size = extractEmployeeRange(text);
  text = size.rest;
  if (size.inferred) preferred.add("companySize");
  let employeeMin = size.min;
  let employeeMax = size.max;
  // A size stated only as a preference ("ideally under 200 employees") is a soft criterion.
  const softSize = preferredSize as { min: number | null; max: number | null } | null;
  if (softSize && employeeMin === null && employeeMax === null) {
    employeeMin = softSize.min;
    employeeMax = softSize.max;
    preferred.add("companySize");
  }
  if (ex.size) {
    if (ex.size.min !== null) employeeMin = employeeMin === null ? ex.size.min : Math.max(employeeMin, ex.size.min);
    if (ex.size.max !== null) employeeMax = employeeMax === null ? ex.size.max : Math.min(employeeMax, ex.size.max);
    preferred.delete("companySize");
  }

  const roles = extractTitles(text);
  // Seniority and department are only separate criteria when no title states them.
  const seniorities = new Set<string>();
  const departments = new Set<string>();
  if (!roles.titles.length) {
    if (/\b(c-?suite|c-?level|executives|cxos?)\b/i.test(text)) seniorities.add("c_suite");
    if (/\b(decision[- ]makers)\b/i.test(text)) {
      seniorities.add("c_suite");
      seniorities.add("vp");
      seniorities.add("director");
      preferred.add("role");
    }
  }

  const locations = findTargetPlaces(text);
  const industries = findIndustries(text);

  const keywords: string[] = [];
  for (const m of text.matchAll(/"([^"]{2,40})"/g)) keywords.push(m[1]);
  for (const m of text.matchAll(/\b(?:using|uses|use|running|built on)\s+([A-Z][\w.+-]{1,30})/g)) keywords.push(m[1]);
  for (const m of text.matchAll(/\bhiring\s+([a-z][a-z ]{2,30}?)(?=[,.;]|$)/gi)) keywords.push(`hiring ${m[1].trim()}`);

  const assumptions: string[] = ["Parsed with the rule-based parser; nuanced criteria may be missed. Review the filters below."];
  if (size.inferred && !ex.size) {
    assumptions.push("Company size was inferred from a descriptive word, so it is treated as a preference.");
  }
  if (size.exact) assumptions.push("A single headcount was read as an exact size; widen the bounds under Edit filters if you meant roughly.");
  if (roles.leaderInferred) assumptions.push("'Leaders' was read as VP and Head-level roles.");
  assumptions.push(...ex.notes);

  return {
    jobTitles: roles.titles,
    seniorities: [...seniorities],
    departments: [...departments],
    industries,
    locations,
    employeeMin,
    employeeMax,
    companySizes: [],
    keywords,
    excludeTitles: ex.titles,
    excludeIndustries: ex.industries,
    excludeLocations: ex.locations,
    excludeCompanies: [],
    excludeKeywords: ex.keywords,
    preferred: [...preferred],
    // sanitizeFilters turns these into whole-dimension preferences when nothing is required alongside them.
    preferLocations: prefLocations,
    preferIndustries: prefIndustries,
    summary: "",
    assumptions,
  };
}
