/**
 * Shared role vocabulary. Kept in its own module so both the filter schema
 * (filters.ts) and the title normaliser (roles.ts) can use it without an
 * import cycle.
 */
export const SENIORITIES = ["c_suite", "vp", "director", "manager", "senior", "entry"] as const;
export type Seniority = (typeof SENIORITIES)[number];

export const DEPARTMENTS = [
  "executive",
  "sales",
  "marketing",
  "engineering",
  "product",
  "operations",
  "finance",
  "hr",
  "it",
  "customer_success",
] as const;
export type Department = (typeof DEPARTMENTS)[number];
