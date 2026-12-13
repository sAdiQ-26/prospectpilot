import { normalize, singular, tokensCover } from "@/lib/text";

/** Canonical industries with whole-token aliases. Unknown industries are kept as written. */
export const INDUSTRIES: { name: string; aliases: string[] }[] = [
  { name: "SaaS", aliases: ["saas", "software as a service", "b2b software", "b2b saas", "cloud software"] },
  { name: "Fintech", aliases: ["fintech", "fin tech", "payments", "payment", "neobank", "neobanks", "banking technology"] },
  { name: "Financial Services", aliases: ["financial services", "insurance", "wealth management", "asset management", "banking", "banks"] },
  { name: "Healthcare", aliases: ["healthcare", "health care", "healthtech", "health tech", "medical", "hospital", "hospitals", "clinic", "clinics"] },
  { name: "E-commerce", aliases: ["e commerce", "ecommerce", "online retail", "d2c", "dtc", "direct to consumer", "retail"] },
  { name: "Cybersecurity", aliases: ["cybersecurity", "cyber security", "security software"] },
  { name: "Logistics", aliases: ["logistics", "supply chain", "freight", "shipping"] },
  { name: "Manufacturing", aliases: ["manufacturing", "manufacturer", "manufacturers", "industrial"] },
  { name: "Real Estate", aliases: ["real estate", "proptech", "property"] },
  { name: "Education", aliases: ["edtech", "education", "university", "universities", "school", "schools"] },
  { name: "Marketing Agency", aliases: ["marketing agency", "marketing agencies", "digital agency", "digital agencies", "agency", "agencies", "ad agency", "ad agencies"] },
  { name: "Recruiting", aliases: ["recruiting firm", "recruiting firms", "staffing", "staffing agency", "recruitment agency", "recruitment agencies"] },
  { name: "AI / ML", aliases: ["ai", "artificial intelligence", "machine learning", "ml"] },
  { name: "Consulting", aliases: ["consulting", "consultancy", "consultancies", "consulting firms"] },
];

// Aliases are matched on singular tokens, so "staffing agencies" finds the
// "staffing agency" alias instead of splitting into "staffing" + "agencies".
const singularPhrase = (s: string) => normalize(s).split(" ").map(singular).join(" ");
const INDEX = INDUSTRIES.flatMap((i) => i.aliases.map((a) => ({ alias: singularPhrase(a), name: i.name })))
  .filter((e, k, all) => all.findIndex((x) => x.alias === e.alias) === k)
  .sort((a, b) => b.alias.length - a.alias.length);

/** Industries mentioned in free text, canonical names in order found. */
export function findIndustries(text: string): string[] {
  let norm = ` ${singularPhrase(text)} `;
  const out: string[] = [];
  for (const { alias, name } of INDEX) {
    const needle = ` ${alias} `;
    if (norm.includes(needle)) {
      if (!out.includes(name)) out.push(name);
      norm = norm.split(needle).join(" ".repeat(needle.length));
    }
  }
  return out;
}

export function canonicalIndustry(value: string): string {
  const hit = INDEX.find((i) => i.alias === singularPhrase(value));
  return hit?.name ?? value.trim();
}

export type IndustryEvidence = "match" | "mismatch" | "unknown";

const CANONICAL = new Set(INDUSTRIES.map((i) => i.name));

/** True when the label maps to an industry in our taxonomy. */
export function isKnownIndustry(value: string): boolean {
  return CANONICAL.has(canonicalIndustry(value));
}

/**
 * Compare a wanted industry with a record's industry label.
 * A label we don't recognise (e.g. a vendor taxonomy term we have no mapping
 * for) is "unknown", not "mismatch": we only disqualify on evidence.
 */
export function matchIndustry(wanted: string, actual: string | null): IndustryEvidence {
  if (!actual || !actual.trim()) return "unknown";
  const w = canonicalIndustry(wanted);
  const a = canonicalIndustry(actual);
  if (normalize(w) === normalize(a)) return "match";
  // e.g. wanted "agencies" vs actual "Marketing Agency"
  if (tokensCover(actual, wanted) || tokensCover(a, w)) return "match";
  return isKnownIndustry(actual) ? "mismatch" : "unknown";
}
