import { describe, expect, it } from "vitest";
import { EmptyFiltersError, LIMITS, describeFilters, sanitizeFilters } from "@/lib/filters";
import { filters } from "./fixtures";

const base = {
  jobTitles: [],
  seniorities: [],
  departments: [],
  industries: [],
  locations: [],
  employeeMin: null,
  employeeMax: null,
  companySizes: [],
  keywords: [],
  excludeTitles: [],
  excludeIndustries: [],
  excludeLocations: [],
  excludeCompanies: [],
  excludeKeywords: [],
  preferred: [],
  summary: "",
  assumptions: [],
};

describe("sanitizeFilters", () => {
  it("trims, de-duplicates case-insensitively and strips control characters", () => {
    const { filters } = sanitizeFilters({
      ...base,
      jobTitles: ["  Head of Sales ", "head of sales", "VP\u0000 Sales", ""],
    });
    expect(filters.jobTitles).toEqual(["Head of Sales", "VP Sales"]);
  });

  it("maps enum aliases and drops unknown enum values with a warning", () => {
    const result = sanitizeFilters({
      ...base,
      seniorities: ["VP", "C-Level", "Head", "galactic overlord"],
      departments: ["Sales", "Human Resources", "astrology"],
    });
    expect(result.filters.seniorities).toEqual(["vp", "c_suite", "director"]);
    expect(result.filters.departments).toEqual(["sales", "hr"]);
    expect(result.warnings).toHaveLength(2);
  });

  it("turns vendor bands into an employee range and derives overlapping bands", () => {
    const { filters, warnings } = sanitizeFilters({ ...base, companySizes: ["51 - 200", "201-500", "lots"] });
    expect(filters.employeeRange).toEqual({ min: 51, max: 500 });
    expect(filters.companySizes).toEqual(["51-200", "201-500"]);
    expect(warnings).toHaveLength(1);
  });

  it("keeps exact employee bounds and derives bands that overlap them", () => {
    const { filters } = sanitizeFilters({ ...base, employeeMin: 50, employeeMax: 500 });
    expect(filters.employeeRange).toEqual({ min: 50, max: 500 });
    expect(filters.companySizes).toEqual(["11-50", "51-200", "201-500"]);
  });

  it("swaps inverted bounds and rejects invalid ones", () => {
    expect(sanitizeFilters({ ...base, employeeMin: 500, employeeMax: 50 }).filters.employeeRange).toEqual({ min: 50, max: 500 });
    const r = sanitizeFilters({ ...base, industries: ["SaaS"], employeeMin: -5, employeeMax: 99_999_999_999 });
    expect(r.filters.employeeRange).toBeNull();
    expect(r.warnings).toHaveLength(2);
    expect(() => sanitizeFilters({ ...base, employeeMin: Number.NaN })).toThrow();
  });

  it("canonicalises locations and industries, and lets an exclusion win over the same location", () => {
    const { filters } = sanitizeFilters({ ...base, locations: ["USA", "Germany"], industries: ["fintech"], excludeLocations: ["Deutschland"] });
    expect(filters.locations).toEqual(["United States"]);
    expect(filters.exclusions.locations).toEqual(["Germany"]);
    expect(filters.industries).toEqual(["Fintech"]);
  });

  it("validates preferred dimensions", () => {
    const r = sanitizeFilters({ ...base, industries: ["SaaS"], preferred: ["location", "size", "vibes"] });
    expect(r.filters.preferred).toEqual(["location", "companySize"]);
    expect(r.warnings.some((w) => w.includes("vibes"))).toBe(true);
  });

  it("caps list length and item length", () => {
    const many = Array.from({ length: 30 }, (_, i) => `Title ${i} ${"x".repeat(100)}`);
    const { filters } = sanitizeFilters({ ...base, jobTitles: many });
    expect(filters.jobTitles).toHaveLength(LIMITS.maxItemsPerList);
    expect(filters.jobTitles.every((t) => t.length <= LIMITS.maxItemLength)).toBe(true);
  });

  it("rejects structurally invalid payloads", () => {
    expect(() => sanitizeFilters("not an object")).toThrow();
    expect(() => sanitizeFilters({ ...base, jobTitles: "CEO" })).toThrow();
  });

  it("throws EmptyFiltersError when nothing usable remains", () => {
    expect(() => sanitizeFilters({ ...base, seniorities: ["nonsense"] })).toThrow(EmptyFiltersError);
  });

  it("does not count exclusions alone as targeting criteria", () => {
    expect(() => sanitizeFilters({ ...base, excludeKeywords: ["agencies"], excludeTitles: ["Recruiter"] })).toThrow(EmptyFiltersError);
  });

  it("generates a summary when none is provided", () => {
    const { filters } = sanitizeFilters({ ...base, industries: ["SaaS"], locations: ["Germany"] });
    expect(filters.summary).toContain("SaaS");
    expect(filters.summary).toContain("Germany");
  });

  it("keeps full-length assumptions (not the shorter list-item limit)", () => {
    const long = "Company size was inferred from descriptive words such as startup or mid-market.";
    const { assumptions } = sanitizeFilters({ ...base, industries: ["SaaS"], assumptions: [long] });
    expect(assumptions).toEqual([long]);
  });

  it("limits the number of assumptions", () => {
    const { assumptions } = sanitizeFilters({
      ...base,
      industries: ["SaaS"],
      assumptions: Array.from({ length: 10 }, (_, i) => `assumption ${i}`),
    });
    expect(assumptions).toHaveLength(LIMITS.maxAssumptions);
  });
});

describe("describeFilters", () => {
  it("produces a readable line", () => {
    expect(
      describeFilters(filters({ seniorities: ["vp"], departments: ["sales"], employeeRange: { min: 51, max: 200 } })),
    ).toBe("VP in Sales (51–200 employees)");
  });
});
