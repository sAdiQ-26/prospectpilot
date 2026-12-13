import {
  COMPANY_SIZE_BOUNDS,
  COMPANY_SIZES,
  type CompanySize,
  type Department,
  type SearchFilters,
  type Seniority,
} from "@/lib/filters";
import { parseRole } from "@/lib/roles";
import type { ContactProvider, Prospect, ProviderSearchOptions } from "@/lib/providers/types";

/**
 * Synthetic demo-data provider.
 *
 * Generates fictional prospects so the product can be demonstrated without a
 * contact-data contract. Records are NOT real people:
 *  - every email and company domain uses the reserved `.example` TLD (RFC 2606),
 *    so nothing here can be mailed or resolved;
 *  - no LinkedIn URLs are generated;
 *  - the provider reports `isSynthetic: true`, which the UI and CSV export use
 *    to label the data.
 *
 * Output is deterministic for a given set of targeting criteria (seeded PRNG),
 * which keeps demos and tests stable. Toggling a criterion between required
 * and preferred does not change the pool, so relaxation previews compare like
 * with like. Roughly two thirds of records are generated "on target" and the
 * rest are random, so relevance scoring has a realistic spread.
 *
 * Because the generator is conditioned on the query it is NOT used for the
 * ranking benchmark; that uses a fixed, independently labelled pool
 * (tests/fixtures/candidate-pool.json).
 */

export const SYNTHETIC_DOMAIN_TLD = ".example";

const FIRST_NAMES = [
  "Avery", "Jordan", "Priya", "Mateo", "Hannah", "Kenji", "Amara", "Lucas", "Sofia", "Noah",
  "Leila", "Ethan", "Zara", "Diego", "Mei", "Oliver", "Aisha", "Tomas", "Ingrid", "Rahul",
  "Chloe", "Samuel", "Nadia", "Felix", "Grace", "Omar", "Elena", "Kwame", "Isla", "Arjun",
];
const LAST_NAMES = [
  "Reyes", "Okafor", "Lindqvist", "Sharma", "Novak", "Tanaka", "Dubois", "Mensah", "Kowalski",
  "Fischer", "Haddad", "Silva", "Morgan", "Ivanova", "Chen", "Patel", "Brennan", "Costa",
  "Nakamura", "Adeyemi", "Larsen", "Romero", "Weiss", "Gupta", "Hughes", "Moreau",
];
const COMPANY_PREFIXES = [
  "Brightpath", "Northwind", "Bluefin", "Quarry", "Lumen", "Cobalt", "Harbor", "Atlas",
  "Fernway", "Juniper", "Kestrel", "Meridian", "Orbit", "Pinecrest", "Silverline", "Tidal",
];
const COMPANY_SUFFIXES = ["Labs", "Systems", "Analytics", "Cloud", "Works", "Health", "Logistics", "Commerce", "Partners", "AI"];

const DEFAULT_INDUSTRIES = [
  "SaaS", "Fintech", "Healthcare", "E-commerce", "Logistics", "Manufacturing",
  "Cybersecurity", "Education", "Real Estate", "Marketing Agency",
];
const DEFAULT_LOCATIONS = [
  "United States", "United Kingdom", "Germany", "India", "Canada", "Australia",
  "Singapore", "France", "Netherlands", "Brazil",
];

const SENIORITY_PREFIX: Record<Seniority, string> = {
  c_suite: "Chief",
  vp: "VP of",
  director: "Director of",
  manager: "Manager,",
  senior: "Senior",
  entry: "Associate,",
};
const DEPARTMENT_NAME: Record<Department, string> = {
  executive: "Executive Office",
  sales: "Sales",
  marketing: "Marketing",
  engineering: "Engineering",
  product: "Product",
  operations: "Operations",
  finance: "Finance",
  hr: "People",
  it: "IT",
  customer_success: "Customer Success",
};
const C_SUITE_TITLES: Partial<Record<Department, string>> = {
  executive: "Chief Executive Officer",
  sales: "Chief Revenue Officer",
  marketing: "Chief Marketing Officer",
  engineering: "Chief Technology Officer",
  product: "Chief Product Officer",
  operations: "Chief Operating Officer",
  finance: "Chief Financial Officer",
  hr: "Chief People Officer",
  it: "Chief Information Officer",
  customer_success: "Chief Customer Officer",
};

const ALL_SENIORITIES: Seniority[] = ["c_suite", "vp", "director", "manager", "senior", "entry"];
const ALL_DEPARTMENTS: Department[] = ["sales", "marketing", "engineering", "product", "operations", "finance", "hr", "customer_success"];

/** FNV-1a 32-bit hash. */
export function hashString(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Mulberry32 seeded PRNG returning floats in [0, 1). */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

/** Prefer a value from the filter list with probability `p`, else a random one. */
function preferred<T>(rng: () => number, wanted: readonly T[], pool: readonly T[], p: number): T {
  return wanted.length > 0 && rng() < p ? pick(rng, wanted) : pick(rng, pool);
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function buildTitle(seniority: Seniority, department: Department): string {
  if (seniority === "c_suite") return C_SUITE_TITLES[department] ?? "Chief Executive Officer";
  const dept = DEPARTMENT_NAME[department];
  if (seniority === "senior") return `Senior ${dept} Specialist`;
  return `${SENIORITY_PREFIX[seniority]} ${dept}`;
}

function companySizeFor(count: number): CompanySize {
  return COMPANY_SIZES.find((s) => count >= COMPANY_SIZE_BOUNDS[s][0] && count <= COMPANY_SIZE_BOUNDS[s][1]) ?? "5001+";
}

function randomHeadcount(rng: () => number, min: number, max: number): number {
  // Log-uniform so small ranges and large ranges both look plausible.
  const lo = Math.log(Math.max(1, min));
  const hi = Math.log(Math.max(min, max));
  return Math.max(min, Math.min(max, Math.round(Math.exp(lo + rng() * (hi - lo)))));
}

export function generateSyntheticProspects(filters: SearchFilters, count: number): Prospect[] {
  const seed = hashString(
    JSON.stringify([
      filters.jobTitles, filters.seniorities, filters.departments, filters.industries,
      filters.locations, filters.employeeRange, filters.keywords,
    ]),
  );
  const rng = createRng(seed);
  const prospects: Prospect[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < count; i++) {
    const onTarget = rng() < 0.68;
    const p = onTarget ? 0.85 : 0;

    let title: string;
    let seniority: Seniority;
    let department: Department;
    if (onTarget && filters.jobTitles.length > 0 && rng() < 0.7) {
      title = pick(rng, filters.jobTitles);
      const role = parseRole(title);
      seniority = role.seniority ?? preferred(rng, filters.seniorities, ALL_SENIORITIES, p);
      department = role.function ?? preferred(rng, filters.departments, ALL_DEPARTMENTS, p);
    } else {
      seniority = preferred(rng, filters.seniorities, ALL_SENIORITIES, p);
      department = preferred(rng, filters.departments, ALL_DEPARTMENTS, p);
      title = buildTitle(seniority, department);
    }

    const industry = preferred(rng, filters.industries, DEFAULT_INDUSTRIES, p);
    const location = preferred(rng, filters.locations, DEFAULT_LOCATIONS, p);
    const range = filters.employeeRange;
    const employeeCount =
      range && rng() < p
        ? randomHeadcount(rng, range.min ?? 1, range.max ?? Math.max(20_000, (range.min ?? 1) * 4))
        : randomHeadcount(rng, 2, 20_000);
    const companySize = companySizeFor(employeeCount);

    let first = pick(rng, FIRST_NAMES);
    let last = pick(rng, LAST_NAMES);
    for (let attempt = 0; usedNames.has(`${first} ${last}`) && attempt < 5; attempt++) {
      first = pick(rng, FIRST_NAMES);
      last = pick(rng, LAST_NAMES);
    }
    usedNames.add(`${first} ${last}`);

    const company = `${pick(rng, COMPANY_PREFIXES)} ${pick(rng, COMPANY_SUFFIXES)}`;
    const companyDomain = `${slug(company)}${SYNTHETIC_DOMAIN_TLD}`;
    const hasEmail = rng() < 0.85;

    prospects.push({
      id: `syn_${seed.toString(36)}_${i}`,
      fullName: `${first} ${last}`,
      title,
      seniority,
      department,
      company,
      companyDomain,
      industry,
      companySize,
      employeeCount,
      location,
      technologies: null,
      email: hasEmail ? `${slug(first)}.${slug(last)}@${companyDomain}` : null,
      // Synthetic emails are never verified: there is no mailbox behind them.
      emailStatus: hasEmail ? "unverified" : "unavailable",
      linkedinUrl: null,
    });
  }
  return prospects;
}

export const syntheticProvider: ContactProvider = {
  id: "synthetic",
  label: "Synthetic demo data",
  isSynthetic: true,
  hasTechnologyData: false,
  async search(filters: SearchFilters, options: ProviderSearchOptions) {
    return generateSyntheticProspects(filters, options.limit);
  },
};
