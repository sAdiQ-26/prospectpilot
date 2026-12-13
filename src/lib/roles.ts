import { DEPARTMENTS, SENIORITIES, type Department, type Seniority } from "@/lib/taxonomy";
import { normalize } from "@/lib/text";

/**
 * Role normalisation: turn a free-text job title into (seniority, function).
 *
 * "VP Sales", "Vice President, Sales" and "VP of Sales" all become
 * (vp, sales); "CTO" and "Chief Technology Officer" become (c_suite,
 * engineering). Matching is on whole tokens, and title / seniority /
 * department are compared as one role, so they are not double-counted.
 */

export interface Role {
  seniority: Seniority | null;
  function: Department | null;
  /**
   * Distinct top-executive identities ("ceo", "founder", "owner", "president").
   * They share (c_suite, executive) but are not interchangeable: a CEO is close
   * to, not the same as, a founder.
   */
  execs?: string[];
  /**
   * The title names a role the person does not hold themselves: support
   * roles ("Executive Assistant to the VP of Sales", "Chief of Staff to the
   * CTO") or past/future roles ("Former CTO", "Aspiring Product Manager").
   * Such a title never matches the role it mentions.
   */
  indirect?: boolean;
}

// Support roles attached to someone else's title, and non-current roles.
const INDIRECT_RE =
  /\b(?:(?:executive|personal|administrative|admin|office|virtual) assistants?|assistants? to|(?:ea|pa|aide|secretary|advisor|adviser|consultant|deputy) to|chief of staff|office of the|reporting to|reports to)\b|^(?:former|ex|retired|previous|past|aspiring|future|incoming|outgoing|prospective)\b/;
// The part of a support title that describes the person's own job ("Executive Assistant" in "Executive Assistant to the CEO").
const SUPPORT_SPLIT_RE = /\s(?:to|reporting to|reports to|for)\s(?:the\s)?/;

const EXEC_PATTERNS: [RegExp, string][] = [
  [/\b(ceos?|chief executive( officers?)?)\b/, "ceo"],
  [/\b(co ?founders?|cofounders?|founders?)\b/, "founder"],
  [/\b(owners?)\b/, "owner"],
  [/\b(presidents?)\b/, "president"],
];

function execsOf(norm: string): string[] {
  return EXEC_PATTERNS.filter(([re]) => re.test(norm)).map(([, k]) => k);
}

const C_LEVEL: Record<string, { title: string; function: Department }> = {
  ceo: { title: "CEO", function: "executive" },
  cto: { title: "CTO", function: "engineering" },
  cfo: { title: "CFO", function: "finance" },
  cmo: { title: "CMO", function: "marketing" },
  coo: { title: "COO", function: "operations" },
  cro: { title: "CRO", function: "sales" },
  cio: { title: "CIO", function: "it" },
  ciso: { title: "CISO", function: "it" },
  cpo: { title: "CPO", function: "product" },
  chro: { title: "CHRO", function: "hr" },
  cco: { title: "CCO", function: "customer_success" },
};

/** Function words → department, longest phrases first. */
const FUNCTION_WORDS: [string, Department][] = (
  [
    ["customer success", "customer_success"],
    ["customer support", "customer_success"],
    ["customer experience", "customer_success"],
    ["information technology", "it"],
    ["information security", "it"],
    ["human resources", "hr"],
    ["talent acquisition", "hr"],
    ["people operations", "hr"],
    ["business development", "sales"],
    ["account executive", "sales"],
    ["account management", "sales"],
    ["demand generation", "marketing"],
    ["demand gen", "marketing"],
    ["revenue operations", "operations"],
    ["sales operations", "operations"],
    ["product management", "product"],
    ["software engineer", "engineering"],
    ["data science", "engineering"],
    ["sales", "sales"],
    ["revenue", "sales"],
    ["sdr", "sales"],
    ["sdrs", "sales"],
    ["bdr", "sales"],
    ["bdrs", "sales"],
    ["marketing", "marketing"],
    ["growth", "marketing"],
    ["brand", "marketing"],
    ["content", "marketing"],
    ["engineering", "engineering"],
    ["engineer", "engineering"],
    ["engineers", "engineering"],
    ["technology", "engineering"],
    ["tech", "engineering"],
    ["software", "engineering"],
    ["developer", "engineering"],
    ["developers", "engineering"],
    ["devops", "engineering"],
    ["data", "engineering"],
    ["product", "product"],
    ["operations", "operations"],
    ["ops", "operations"],
    ["revops", "operations"],
    ["finance", "finance"],
    ["financial", "finance"],
    ["accounting", "finance"],
    ["controller", "finance"],
    ["hr", "hr"],
    ["people", "hr"],
    ["talent", "hr"],
    ["recruiting", "hr"],
    ["recruiter", "hr"],
    ["recruiters", "hr"],
    ["recruitment", "hr"],
    ["it", "it"],
    ["security", "it"],
    ["infosec", "it"],
    ["support", "customer_success"],
    ["cx", "customer_success"],
    ["executive", "executive"],
    ["customer", "customer_success"],
    // Spelled-out C-level titles ("Chief Operating Officer", "Chief Technical Officer").
    ["operating", "operations"],
    ["technical", "engineering"],
    ["information", "it"],
    ["human resources", "hr"],
  ] as [string, Department][]
).sort((a, b) => b[0].length - a[0].length);

const SENIORITY_WORDS: [string, Seniority][] = [
  ["co founder", "c_suite"],
  ["cofounder", "c_suite"],
  ["founder", "c_suite"],
  ["founders", "c_suite"],
  ["owner", "c_suite"],
  ["president", "c_suite"],
  ["chief", "c_suite"],
  ["c suite", "c_suite"],
  ["c level", "c_suite"],
  ["cxo", "c_suite"],
  ["vice president", "vp"],
  ["svp", "vp"],
  ["evp", "vp"],
  ["vp", "vp"],
  ["vps", "vp"],
  ["head", "director"],
  ["heads", "director"],
  ["director", "director"],
  ["directors", "director"],
  ["manager", "manager"],
  ["managers", "manager"],
  ["team lead", "manager"],
  ["lead", "manager"],
  ["leads", "manager"],
  ["principal", "senior"],
  ["senior", "senior"],
  ["sr", "senior"],
  ["staff", "senior"],
  ["specialist", "senior"],
  ["account executive", "senior"],
  ["recruiter", "senior"],
  ["recruiters", "senior"],
  ["engineer", "senior"],
  ["associate", "entry"],
  ["junior", "entry"],
  ["jr", "entry"],
  ["intern", "entry"],
  ["coordinator", "entry"],
  ["controller", "manager"],
  ["sdr", "entry"],
  ["sdrs", "entry"],
  ["bdr", "entry"],
  ["bdrs", "entry"],
  ["development representative", "entry"],
  ["development rep", "entry"],
  ["controllers", "manager"],
  ["assistant", "entry"],
];
// Order matters: the most senior signal in a title wins ("Senior Vice President" → vp).
const SENIORITY_ORDER = new Map(SENIORITIES.map((s, i) => [s, i]));

function hasPhrase(norm: string, phrase: string): boolean {
  return ` ${norm} `.includes(` ${phrase} `);
}

export function parseRole(title: string): Role {
  // "Vice President" must not also count as "President".
  const full = normalize(title).replace(/\bvice president(s?)\b/g, "vp$1");
  if (!full) return { seniority: null, function: null };
  if (INDIRECT_RE.test(full)) {
    // Describe the person's own job; the role they support is not theirs.
    const own = full.replace(/^(?:former|ex|retired|previous|past|aspiring|future|incoming|outgoing|prospective)\s+/, "");
    const base = own === full ? parseOwnRole(full.split(SUPPORT_SPLIT_RE)[0]) : parseOwnRole(own);
    return { ...base, indirect: true };
  }
  return parseOwnRole(full);
}

function parseOwnRole(norm: string): Role {
  if (!norm) return { seniority: null, function: null };

  const execs = execsOf(norm);
  const withExecs = (r: Role): Role => (execs.length && r.function === "executive" ? { ...r, execs } : r);

  const toks = norm.split(" ");
  for (const t of toks) {
    const c = C_LEVEL[t.replace(/s$/, "")] ?? C_LEVEL[t];
    if (c) return withExecs({ seniority: "c_suite", function: c.function });
  }

  let seniority: Seniority | null = null;
  for (const [phrase, s] of SENIORITY_WORDS) {
    if (hasPhrase(norm, phrase)) {
      if (seniority === null || SENIORITY_ORDER.get(s)! < SENIORITY_ORDER.get(seniority)!) seniority = s;
    }
  }

  let fn: Department | null = null;
  // "Chief Executive Officer", "Founder", "Owner", "President" → executive function.
  if (/\b(founders?|co ?founders?|owner|president|chief executive)\b/.test(norm) && !/\bvice president\b/.test(norm)) {
    fn = "executive";
  } else {
    for (const [phrase, d] of FUNCTION_WORDS) {
      if (hasPhrase(norm, phrase)) {
        fn = d;
        break;
      }
    }
  }
  if (seniority === "c_suite" && /\bchief\b/.test(norm) && fn === null) fn = "executive";
  return withExecs({ seniority, function: fn });
}

/** Human-readable title for a role, used when building titles from seniority + department. */
export function roleLabel(role: Role): string {
  const fn = role.function ? FUNCTION_LABEL[role.function] : null;
  if (role.seniority === "c_suite") {
    const entry = Object.values(C_LEVEL).find((c) => c.function === role.function);
    return entry?.title ?? "C-suite";
  }
  const sen = role.seniority ? SENIORITY_LABEL[role.seniority] : null;
  if (sen && fn) return role.seniority === "vp" || role.seniority === "director" ? `${sen} of ${fn}` : `${fn} ${sen}`;
  return sen ?? fn ?? "Any role";
}

const FUNCTION_LABEL: Record<Department, string> = {
  executive: "Executive",
  sales: "Sales",
  marketing: "Marketing",
  engineering: "Engineering",
  product: "Product",
  operations: "Operations",
  finance: "Finance",
  hr: "HR",
  it: "IT",
  customer_success: "Customer Success",
};
const SENIORITY_LABEL: Record<Seniority, string> = {
  c_suite: "C-suite",
  vp: "VP",
  director: "Director",
  manager: "Manager",
  senior: "Senior",
  entry: "Associate",
};

export type RoleEvidence = "match" | "near" | "mismatch" | "unknown";

/**
 * Compare a wanted role with a prospect's role.
 *  match: every specified part agrees
 *  near:  same function, adjacent seniority (e.g. Director when VP was asked)
 */
export function compareRoles(wanted: Role, actual: Role): RoleEvidence {
  if (Boolean(wanted.indirect) !== Boolean(actual.indirect)) return "mismatch";
  if (!actual.function && !actual.seniority) return "unknown";
  if (wanted.function) {
    if (!actual.function) return "unknown";
    if (wanted.function !== actual.function) return "mismatch";
  }
  if (wanted.seniority) {
    if (!actual.seniority) return "unknown";
    if (wanted.seniority === actual.seniority) {
      // Founder vs CEO: same level and function, different role.
      const w = wanted.execs ?? [];
      const a = actual.execs ?? [];
      if (w.length && a.length && !w.some((x) => a.includes(x))) return "near";
      return "match";
    }
    const d = Math.abs(SENIORITY_ORDER.get(wanted.seniority)! - SENIORITY_ORDER.get(actual.seniority)!);
    return d === 1 && wanted.function ? "near" : "mismatch";
  }
  return "match";
}

/**
 * Seniority and department criteria that are NOT already implied by a job
 * title. When a parser or LLM returns {titles: ["CTO"], seniorities:
 * ["c_suite"], departments: ["engineering"]}, the latter two are derived
 * from the title and must not live on as separate criteria: editing the
 * title would otherwise keep a hidden "engineering" requirement, and
 * independent lists would combine into roles nobody asked for
 * ("VP of Sales" + "Marketing Manager" → "VP of Marketing").
 */
export function independentRoleParts(
  jobTitles: readonly string[],
  seniorities: readonly Seniority[],
  departments: readonly Department[],
): { seniorities: Seniority[]; departments: Department[] } {
  const roles = jobTitles.map(parseRole);
  return {
    seniorities: seniorities.filter((s) => !roles.some((r) => r.seniority === s)),
    departments: departments.filter((d) => !roles.some((r) => r.function === d)),
  };
}

export function roleKey(role: Role): string {
  return `${role.seniority ?? "*"}:${role.function ?? "*"}`;
}

export { DEPARTMENTS, SENIORITIES };
