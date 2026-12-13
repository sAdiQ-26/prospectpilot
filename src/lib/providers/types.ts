import { z } from "zod";
import { COMPANY_SIZES, DEPARTMENTS, SENIORITIES, type SearchFilters } from "@/lib/filters";

export const ProspectSchema = z.object({
  id: z.string().min(1).max(100),
  fullName: z.string().min(1).max(120),
  title: z.string().max(120),
  seniority: z.enum(SENIORITIES).nullable(),
  department: z.enum(DEPARTMENTS).nullable(),
  company: z.string().max(120),
  companyDomain: z.string().max(120).nullable(),
  industry: z.string().max(80).nullable(),
  companySize: z.enum(COMPANY_SIZES).nullable(),
  /** Exact headcount when the source has it; preferred over the band for size matching. */
  employeeCount: z.number().int().min(1).max(10_000_000).nullable().optional().default(null),
  location: z.string().max(120).nullable(),
  /**
   * Technologies the company is known to use. `null` means the source has no
   * technology data, so keyword criteria such as "uses HubSpot" are reported
   * as unverifiable rather than scored.
   */
  technologies: z.array(z.string().max(60)).max(100).nullable().optional().default(null),
  email: z.string().max(200).nullable(),
  emailStatus: z.enum(["verified", "unverified", "unavailable"]),
  linkedinUrl: z.string().max(300).nullable(),
});
export type Prospect = z.infer<typeof ProspectSchema>;
export type ProspectInput = z.input<typeof ProspectSchema>;

// Pragmatic address check: one @, no spaces, a dot in the domain, sane lengths.
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isValidEmail(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length <= 200 && EMAIL_RE.test(value);
}

export type DiscardReason =
  | "invalid_shape"
  | "duplicate_id"
  | "duplicate_email"
  | "invalid_email"
  | "verified_without_email"
  | "unavailable_with_email";

export interface CleanProspectsResult {
  prospects: Prospect[];
  discarded: Partial<Record<DiscardReason, number>>;
  discardedTotal: number;
}

/**
 * Validate provider records one by one and apply cross-field integrity rules.
 * Invalid records are dropped and counted, never silently "fixed" into
 * something the provider did not say.
 *
 *  - shape must match ProspectSchema
 *  - ids and email addresses must be unique (first occurrence wins)
 *  - an email must look like an address
 *  - "verified" requires an email; "unavailable" requires no email
 */
export function cleanProspects(records: readonly unknown[]): CleanProspectsResult {
  const discarded: Partial<Record<DiscardReason, number>> = {};
  const drop = (r: DiscardReason) => {
    discarded[r] = (discarded[r] ?? 0) + 1;
  };
  const ids = new Set<string>();
  const emails = new Set<string>();
  const prospects: Prospect[] = [];

  for (const record of records) {
    const parsed = ProspectSchema.safeParse(record);
    if (!parsed.success) {
      drop("invalid_shape");
      continue;
    }
    const p = parsed.data;
    if (ids.has(p.id)) {
      drop("duplicate_id");
      continue;
    }
    if (p.email !== null && !isValidEmail(p.email)) {
      drop("invalid_email");
      continue;
    }
    if (p.emailStatus === "verified" && p.email === null) {
      drop("verified_without_email");
      continue;
    }
    if (p.emailStatus === "unavailable" && p.email !== null) {
      drop("unavailable_with_email");
      continue;
    }
    if (p.email !== null) {
      const key = p.email.toLowerCase();
      if (emails.has(key)) {
        drop("duplicate_email");
        continue;
      }
      emails.add(key);
    }
    ids.add(p.id);
    prospects.push(p);
  }
  const discardedTotal = Object.values(discarded).reduce((a, b) => a + (b ?? 0), 0);
  return { prospects, discarded, discardedTotal };
}

export interface ProviderSearchOptions {
  /** Maximum number of candidate records to return. */
  limit: number;
  signal?: AbortSignal;
}

export interface ContactProvider {
  /** Stable identifier, e.g. "synthetic" or "http". */
  readonly id: string;
  /** Human-readable label shown in the UI. */
  readonly label: string;
  /** True when records are generated, not real people. Drives UI labelling and CSV tagging. */
  readonly isSynthetic: boolean;
  /** True when records carry a `technologies` list that keyword criteria can be checked against. */
  readonly hasTechnologyData?: boolean;
  /** Returns raw records; the search pipeline validates them with `cleanProspects`. */
  search(filters: SearchFilters, options: ProviderSearchOptions): Promise<unknown[]>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly providerId: string,
    public readonly kind: "timeout" | "http" | "network" | "invalid_response" | "aborted" = "http",
  ) {
    super(message);
    this.name = "ProviderError";
  }
}
