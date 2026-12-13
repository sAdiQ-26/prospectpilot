import type { SearchFilters } from "@/lib/filters";
import type { Prospect } from "@/lib/providers/types";

export const NO_EXCLUSIONS = { titles: [], industries: [], locations: [], companies: [], keywords: [] };

type FilterOverrides = Omit<Partial<SearchFilters>, "exclusions"> & { exclusions?: Partial<SearchFilters["exclusions"]> };

export function filters(overrides: FilterOverrides = {}): SearchFilters {
  const { exclusions, ...rest } = overrides;
  return {
    jobTitles: [],
    seniorities: [],
    departments: [],
    industries: [],
    locations: [],
    employeeRange: null,
    companySizes: [],
    keywords: [],
    preferred: [],
    niceToHave: { locations: [], industries: [] },
    summary: "test",
    ...rest,
    exclusions: { ...NO_EXCLUSIONS, ...exclusions },
  };
}

export function prospect(overrides: Partial<Prospect> = {}): Prospect {
  return {
    id: "p1",
    fullName: "Test Person",
    title: "VP of Sales",
    seniority: "vp",
    department: "sales",
    company: "Test Co",
    companyDomain: "test-co.example",
    industry: "SaaS",
    companySize: "51-200",
    employeeCount: null,
    location: "United States",
    technologies: null,
    email: "test.person@test-co.example",
    emailStatus: "unverified",
    linkedinUrl: null,
    ...overrides,
  };
}
