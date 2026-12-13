import { describe, expect, it, vi } from "vitest";
import { sanitizeFilters, toRawFilters } from "@/lib/filters";
import { findTargetPlaces } from "@/lib/geo";
import { extractEmployeeRange, parseIcpHeuristically } from "@/lib/icp/heuristic";
import { compareRoles, parseRole } from "@/lib/roles";
import { scoreProspect, wantedRoles } from "@/lib/scoring";
import { ProviderUnavailableError, runSearch, suggestRelaxation } from "@/lib/search";
import type { ContactProvider } from "@/lib/providers/types";
import { filters, prospect } from "./fixtures";

/**
 * Regression and adversarial tests for the second review's targeting
 * findings. Each block tests the general rule behind a reported failure with
 * inputs that are NOT the reported examples (those are covered too, but as
 * one case among many).
 */

const parse = (icp: string) => sanitizeFilters(parseIcpHeuristically(icp)).filters;
const silent = { warn: vi.fn() };

function fixture(rows: Parameters<typeof prospect>[0][], extra: Partial<ContactProvider> = {}): ContactProvider {
  return {
    id: "http",
    label: "Live",
    isSynthetic: false,
    search: async () => rows.map((r, i) => prospect({ id: `r${i}`, email: `p${i}@x${i}.example`, emailStatus: "verified", ...r })),
    ...extra,
  };
}

// ------------------------------------------------------------- numeric bounds

describe("employee bounds: every comparator at the 49 / 50 / 51 boundary", () => {
  // [phrase, does N satisfy "phrase 50"?]
  const table: [string, (n: number) => boolean][] = [
    ["no more than", (n) => n <= 50],
    ["not more than", (n) => n <= 50],
    ["at most", (n) => n <= 50],
    ["up to", (n) => n <= 50],
    ["a maximum of", (n) => n <= 50],
    ["fewer than", (n) => n < 50],
    ["less than", (n) => n < 50],
    ["under", (n) => n < 50],
    ["below", (n) => n < 50],
    ["at least", (n) => n >= 50],
    ["no fewer than", (n) => n >= 50],
    ["not fewer than", (n) => n >= 50],
    ["no less than", (n) => n >= 50],
    ["a minimum of", (n) => n >= 50],
    ["more than", (n) => n > 50],
    ["over", (n) => n > 50],
    ["above", (n) => n > 50],
    ["greater than", (n) => n > 50],
    ["exactly", (n) => n === 50],
  ];
  const units = ["employees", "people", "staff", "FTEs"];

  for (const [phrase, ok] of table) {
    for (const unit of units) {
      it(`"${phrase} 50 ${unit}"`, () => {
        const r = extractEmployeeRange(`CTOs at companies with ${phrase} 50 ${unit} in Spain`);
        const inRange = (n: number) => (r.min === null || n >= r.min) && (r.max === null || n <= r.max);
        expect([49, 50, 51].map(inRange)).toEqual([49, 50, 51].map(ok));
        expect(r.inferred).toBe(false);
      });
    }
  }

  it.each([
    ["250 employees or fewer", null, 250],
    ["250 or fewer employees", null, 250],
    ["250 people or less", null, 250],
    ["100 or more employees", 100, null],
    ["100 employees and up", 100, null],
    ["500+ employees", 500, null],
    ["a 300-person company", 300, 300],
    ["companies with 75 employees", 75, 75],
    ["more than 50 and fewer than 500 employees", 51, 499],
    ["between 1k and 5k employees", 1000, 5000],
    ["headcount under 200", null, 199],
    ["under 1,000 employees", null, 999],
  ])("%s → [%s, %s]", (text, min, max) => {
    const r = extractEmployeeRange(text);
    expect([r.min, r.max]).toEqual([min, max]);
  });

  it("does not treat numbers without a headcount unit as a size", () => {
    expect(extractEmployeeRange("Top 50 CTOs in Spain").min).toBeNull();
    expect(extractEmployeeRange("Founders who raised more than 5 rounds").min).toBeNull();
  });

  it("applies the parsed bound end to end: 967 employees never qualifies for 'no more than 50'", async () => {
    const r = await runSearch("CTOs at companies with no more than 50 employees", {
      selection: { provider: fixture([{ title: "CTO", employeeCount: 967 }, { title: "CTO", employeeCount: 50 }, { title: "CTO", employeeCount: 51 }]) },
      logger: silent,
    });
    expect(r.prospects.map((p) => p.employeeCount)).toEqual([50]);
  });
});

// ---------------------------------------------------------------- exclusions

describe("exclusions: negation words are triggers unless they start a comparator", () => {
  it.each([
    ["Founders in India, no recruiters or agencies", ["Recruiter"], ["Marketing Agency"]],
    ["Heads of Sales in Spain with no agencies and no recruiters", ["Recruiter"], ["Marketing Agency"]],
    ["No recruiters. CTOs in Poland", ["Recruiter"], []],
    ["CMOs in France, apart from agencies", [], ["Marketing Agency"]],
    ["CMOs in France aside from consultancies", [], ["Consulting"]],
    ["CFOs in Italy, avoiding staffing agencies", [], ["Recruiting"]],
  ])("%s", (icp, titles, industries) => {
    const f = parse(icp);
    expect(f.exclusions.titles).toEqual(titles);
    expect(f.exclusions.industries).toEqual(industries);
    // Nothing excluded may come back as a wanted criterion.
    for (const t of titles) expect(f.jobTitles).not.toContain(t);
    for (const i of industries) expect(f.industries).not.toContain(i);
  });

  it.each(["no more than", "no fewer than", "not more than", "no less than"])("'%s' stays a size bound, not an exclusion", (phrase) => {
    const f = parse(`CTOs at companies with ${phrase} 50 employees`);
    expect(f.exclusions).toEqual({ titles: [], industries: [], locations: [], companies: [], keywords: [] });
    expect(f.employeeRange).not.toBeNull();
  });

  it("inverts an excluded one-sided size instead of requiring it", () => {
    expect(parse("CTOs in Spain, excluding companies with over 1000 employees").employeeRange).toEqual({ min: null, max: 1000 });
    expect(parse("CTOs in Spain, excluding companies with fewer than 20 employees").employeeRange).toEqual({ min: 20, max: null });
  });

  it("never turns a generic noun into an exclusion keyword", () => {
    const f = parse("Founders in Spain excluding companies with over 1000 employees");
    expect(f.exclusions.keywords).toEqual([]);
  });
});

// ------------------------------------------------------------------- places

describe("locations: qualifiers vs alternatives", () => {
  it.each([
    ["CTOs in Berlin, Germany", ["Berlin"]],
    ["Engineers in Toronto, ON, Canada", ["Toronto"]],
    ["Sales managers in Lisbon Portugal", ["Lisbon"]],
    ["Heads of Sales in Germany or Austria", ["Germany", "Austria"]],
    ["CTOs in Berlin and Hamburg", ["Berlin", "Hamburg"]],
    ["CTOs in Berlin or elsewhere in Germany", ["Berlin", "Germany"]],
  ])("%s → %j", (icp, places) => {
    expect(findTargetPlaces(icp)).toEqual(places);
  });

  it("a city qualified by its country excludes other cities in that country", () => {
    const f = parse("CTOs in Munich, Germany");
    expect(scoreProspect(prospect({ title: "CTO", location: "Munich, Germany" }), f).eligibility).toBe("eligible");
    expect(scoreProspect(prospect({ title: "CTO", location: "Berlin, Germany" }), f).eligibility).toBe("ineligible");
    // A record that only says "Germany" can't confirm the city: kept, but unverified.
    expect(scoreProspect(prospect({ title: "CTO", location: "Germany" }), f).eligibility).toBe("unverified");
  });

  it("warns when edited or LLM filters list a place together with a place that contains it", () => {
    const r = sanitizeFilters({ jobTitles: ["CTO"], locations: ["Berlin", "Germany"] });
    expect(r.filters.locations).toEqual(["Berlin", "Germany"]);
    expect(r.warnings.join(" ")).toMatch(/Germany already includes Berlin/);
  });
});

// ------------------------------------------------------------- preferences

describe("mixed preferences: a preferred value never weakens a required one", () => {
  it.each([
    ["CTOs in India, ideally in Bangalore", "India", "Bangalore", "Pune, India", "Toronto, Canada"],
    ["CMOs in the United States, preferably in Boston", "United States", "Boston", "Austin, TX", "London, UK"],
    ["Heads of Product in Europe, ideally Spain", "Europe", "Spain", "Paris, France", "Sydney, Australia"],
  ])("%s", (icp, required, nice, otherInside, outside) => {
    const f = parse(icp);
    expect(f.locations).toEqual([required]);
    expect(f.niceToHave.locations).toEqual([nice]);
    expect(f.preferred).not.toContain("location");
    const title = f.jobTitles[0];
    const preferredRow = scoreProspect(prospect({ title, location: `${nice}` }), f);
    const insideRow = scoreProspect(prospect({ title, location: otherInside }), f);
    expect(preferredRow.eligibility).toBe("eligible");
    expect(insideRow.eligibility).toBe("eligible");
    expect(preferredRow.score).toBeGreaterThan(insideRow.score);
    expect(scoreProspect(prospect({ title, location: outside }), f).eligibility).toBe("ineligible");
  });

  it("a preference with nothing required in its dimension becomes a whole-dimension preference", () => {
    const f = parse("CTOs, ideally in Germany");
    expect(f.locations).toEqual(["Germany"]);
    expect(f.preferred).toContain("location");
    expect(scoreProspect(prospect({ title: "CTO", location: "Paris, France" }), f).eligibility).toBe("eligible");
  });

  it("keeps required and preferred industries separate too", () => {
    const f = parse("CFOs at fintech companies in Spain, ideally SaaS");
    expect(f.industries).toEqual(["Fintech"]);
    expect(f.niceToHave.industries).toEqual(["SaaS"]);
  });
});

describe("a preference word only covers the list it qualifies", () => {
  // Found in browser testing: criteria after "ideally X," were silently dropped.
  it.each([
    ["Heads of Sales at SaaS companies in Germany, ideally Berlin, with no more than 200 employees, no recruiters", null, 200],
    ["CFOs in Spain, preferably Madrid, with 50-500 employees", 50, 500],
    ["CTOs in India, ideally Bangalore, at companies with over 1000 employees", 1001, null],
    ["CMOs in France, ideally Paris or Lyon, under 51 employees", null, 50],
  ])("%s", (icp, min, max) => {
    const f = parse(icp);
    expect(f.employeeRange).toEqual({ min, max });
    expect(f.preferred).not.toContain("companySize");
    expect(f.niceToHave.locations.length).toBeGreaterThan(0);
    expect(f.locations).toHaveLength(1);
  });

  it("keeps exclusions and titles after the preference", () => {
    const f = parse("Heads of Sales in Germany, ideally Berlin, no recruiters");
    expect(f.jobTitles).toEqual(["Head of Sales"]);
    expect(f.exclusions.titles).toEqual(["Recruiter"]);
    expect(f.niceToHave.locations).toEqual(["Berlin"]);
  });

  it("continues over a list of places", () => {
    const f = parse("VPs of Sales in Germany, ideally Berlin, Munich or Hamburg");
    expect(f.locations).toEqual(["Germany"]);
    expect([...f.niceToHave.locations].sort()).toEqual(["Berlin", "Hamburg", "Munich"]);
  });

  it("a size inside the preference is a preferred size, not a required one", () => {
    for (const icp of ["CFOs in Spain, ideally with under 200 employees", "CFOs in Spain, preferably 50-200 employees"]) {
      const f = parse(icp);
      expect(f.employeeRange).not.toBeNull();
      expect(f.preferred).toContain("companySize");
      expect(f.locations).toEqual(["Spain"]);
    }
  });
});

// -------------------------------------------------------------------- roles

describe("roles: each title keeps its own seniority and function", () => {
  it.each([
    ["VP of Sales and Marketing Managers in the UK", ["VP of Marketing", "Sales Manager"], ["VP Sales", "Marketing Manager"]],
    ["Directors of Engineering and Product Managers", ["Director of Product", "Engineering Manager"], ["Director of Engineering", "Product Manager"]],
    ["CFOs and Heads of Marketing", ["Head of Finance", "CMO"], ["CFO", "Head of Marketing"]],
  ])("%s", (icp, notAsked, asked) => {
    const f = parse(icp);
    for (const t of asked) expect(scoreProspect(prospect({ title: t, location: "London, UK" }), f).eligibility).toBe("eligible");
    for (const t of notAsked) expect(scoreProspect(prospect({ title: t, location: "London, UK" }), f).eligibility).not.toBe("eligible");
  });

  it("still combines seniority and department when they were given without titles", () => {
    expect(wantedRoles(filters({ seniorities: ["vp"], departments: ["sales", "marketing"] }))).toEqual([
      { seniority: "vp", function: "sales" },
      { seniority: "vp", function: "marketing" },
    ]);
  });

  it("drops seniority/department values implied by a title as derived (any source)", () => {
    const f = sanitizeFilters({ jobTitles: ["CTO"], seniorities: ["c_suite"], departments: ["engineering", "sales"] }).filters;
    expect(f.seniorities).toEqual([]);
    expect(f.departments).toEqual(["sales"]);
  });

  it("replacing a title in the editor leaves no hidden criteria from the old one", async () => {
    const first = parse("CTOs in Berlin");
    const edited = { ...toRawFilters(first), jobTitles: ["CFO"] };
    const rows = [
      { title: "Chief Technology Officer", location: "Berlin, Germany" },
      { title: "Chief Financial Officer", location: "Berlin, Germany" },
      { title: "VP of Engineering", location: "Berlin, Germany" },
    ];
    const r = await runSearch({ icp: "CTOs in Berlin", filters: edited }, { selection: { provider: fixture(rows) }, logger: silent });
    expect(r.prospects.map((p) => p.title)).toEqual(["Chief Financial Officer"]);
    expect(r.filters.departments).toEqual([]);
  });
});

describe("roles: people who support, or used to hold, a role don't match it", () => {
  it.each([
    "Executive Assistant to the VP of Sales",
    "Assistant to the VP Sales",
    "EA to VP of Sales",
    "Chief of Staff to the VP of Sales",
    "Former VP of Sales",
    "Ex-VP Sales",
    "Aspiring VP of Sales",
    "Advisor to the VP of Sales",
  ])("%s is not a VP of Sales", (title) => {
    const s = scoreProspect(prospect({ title }), filters({ jobTitles: ["VP of Sales"] }));
    expect(s.eligibility).not.toBe("eligible");
    expect(s.score).toBeLessThan(100);
  });

  it.each(["VP of Sales", "SVP, Sales", "Vice President of Sales", "VP Sales EMEA", "Interim VP of Sales"])("%s still matches", (title) => {
    expect(scoreProspect(prospect({ title }), filters({ jobTitles: ["VP of Sales"] })).eligibility).toBe("eligible");
  });

  it("a user who asks for assistants gets assistants", () => {
    expect(compareRoles(parseRole("Executive Assistants"), parseRole("Executive Assistant to the CEO"))).toBe("match");
    expect(compareRoles(parseRole("Executive Assistants"), parseRole("CEO"))).toBe("mismatch");
  });

  it("a title phrase inside a different role is not a match ('Head of Sales Operations')", () => {
    const s = scoreProspect(prospect({ title: "Head of Sales Operations" }), filters({ jobTitles: ["Head of Sales"] }));
    expect(s.eligibility).toBe("ineligible");
  });
});

describe("near matches on a required role are partial: shown, never previewed", () => {
  it("Director when VP is required", async () => {
    const r = await runSearch("VP of Sales in Canada", {
      selection: { provider: fixture([{ title: "Director of Sales", location: "Toronto, Canada" }, { title: "VP Sales", location: "Toronto, Canada" }]) },
      logger: silent,
    });
    const director = r.prospects.find((p) => p.title === "Director of Sales")!;
    expect(director.eligibility).toBe("partial");
    expect(director.email).toBeNull();
    expect(r.prospects[0].title).toBe("VP Sales");
    expect(r.credits.revealed).toBe(1);
  });

  it("is eligible when the user made role a preference", () => {
    const s = scoreProspect(prospect({ title: "Director of Sales" }), filters({ jobTitles: ["VP of Sales"], preferred: ["role"] }));
    expect(s.eligibility).toBe("eligible");
  });
});

// ----------------------------------------------------- mandatory evidence

describe("no previews without the evidence the user asked for", () => {
  it.each([
    "Accountants in Germany",
    "Companies using Salesforce in France",
    "Fintech companies in London with 50-200 employees",
    "Bookkeepers in Spain",
  ])("no role → clarification and zero previews: %s", async (icp) => {
    const r = await runSearch(icp, {
      selection: { provider: fixture([{ title: "CFO", location: "Berlin, Germany" }, { title: "Accountant", location: "Paris, France" }]) },
      logger: silent,
    });
    expect(r.clarification).not.toBeNull();
    expect(r.credits.revealed).toBe(0);
    expect(r.credits.heldReason).toMatch(/role/);
    expect(r.prospects.every((p) => p.email === null)).toBe(true);
    // Nothing is offered for sale either.
    expect(r.credits.purchasable).toBe(0);
  });

  it("credits are only offered for hidden emails on fully qualified leads", async () => {
    const r = await runSearch("VP of Sales in Canada", {
      selection: {
        provider: fixture([
          { title: "VP Sales", location: "Toronto, Canada" },
          { title: "VP of Sales", location: "Vancouver, Canada" },
          { title: "Director of Sales", location: "Toronto, Canada" }, // partial
          { title: "VP Sales", location: null }, // unverified
        ]),
      },
      freeRevealLimit: 1,
      logger: silent,
    });
    expect(r.credits.revealed).toBe(1);
    expect(r.credits.locked).toBe(3);
    expect(r.credits.purchasable).toBe(1);
  });

  it("a required signal the source can't check yields no previews; a preferred one does", async () => {
    const rows = [{ title: "VP of Sales", location: "Toronto, Canada" }];
    const req = await runSearch("VP of Sales in Canada using HubSpot", { selection: { provider: fixture(rows) }, logger: silent });
    expect(req.credits.revealed).toBe(0);
    expect(req.prospects[0].eligibility).toBe("unverified");

    const pref = await runSearch(
      { icp: "VP of Sales in Canada using HubSpot", filters: { ...toRawFilters(req.filters), preferred: ["keywords"] } },
      { selection: { provider: fixture(rows) }, logger: silent },
    );
    expect(pref.credits.revealed).toBe(1);
  });

  it("checks a signal when the source has technology data", async () => {
    const rows = [
      { title: "VP of Sales", location: "Toronto, Canada", technologies: ["HubSpot", "Slack"] },
      { title: "VP of Sales", location: "Vancouver, Canada", technologies: ["Salesforce"] },
    ];
    const r = await runSearch("VP of Sales in Canada using HubSpot", {
      selection: { provider: fixture(rows, { hasTechnologyData: true }) },
      logger: silent,
    });
    expect(r.prospects.map((p) => p.location)).toEqual(["Toronto, Canada"]);
    expect(r.credits.revealed).toBe(1);
  });
});

// ------------------------------------------------------ provider fallback

describe("invalid provider data takes the same recovery path as an outage", () => {
  const garbage = fixtureRaw([{ nope: true }, { id: 3 }]);
  function fixtureRaw(rows: unknown[]): ContactProvider {
    return { id: "http", label: "Live", isSynthetic: false, search: async () => rows };
  }

  it("without opt-in: 503-style error, no demo data", async () => {
    await expect(runSearch("CTOs in Berlin", { selection: { provider: garbage }, logger: silent })).rejects.toMatchObject({
      name: "ProviderUnavailableError",
      kind: "invalid_response",
    });
  });

  it("with opt-in: clearly labelled demo data", async () => {
    const r = await runSearch({ icp: "CTOs in Berlin", allowDemoFallback: true }, { selection: { provider: garbage }, logger: silent });
    expect(r.dataSource.kind).toBe("demo_fallback");
    expect(r.dataSource.isSynthetic).toBe(true);
    expect(r.dataSource.notice).toMatch(/none passed validation/);
  });

  it("still a ProviderUnavailableError class for the route", async () => {
    await expect(runSearch("CTOs in Berlin", { selection: { provider: garbage }, logger: silent })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

// ---------------------------------------------------------------- relaxation

describe("relaxation projects only fully qualified leads", () => {
  it("does not count unverified or partial leads as recovered", () => {
    const f = filters({ jobTitles: ["VP of Sales"], locations: ["Canada"] });
    const candidates = [
      prospect({ id: "a", title: "VP of Sales", location: "Toronto, Canada" }),
      // Location unknown: unverified under both the current and the relaxed role filter.
      prospect({ id: "b", title: "Director of Sales", location: null }),
      prospect({ id: "c", title: "Director of Sales", location: null }),
    ];
    const s = suggestRelaxation(candidates, f, 1, {});
    // Relaxing role alone can't make b/c fully qualified (location still unknown); relaxing location can't fix the role.
    // Making location a preference turns b and c into partial (role near), still not eligible.
    expect(s).toBeNull();
  });

  it("counts leads that become fully qualified", () => {
    const f = filters({ jobTitles: ["VP of Sales"], locations: ["Canada"] });
    const candidates = [
      prospect({ id: "a", title: "VP of Sales", location: "Toronto, Canada" }),
      prospect({ id: "b", title: "VP of Sales", location: "Austin, TX" }),
      prospect({ id: "c", title: "VP of Sales", location: "Boston, MA" }),
    ];
    expect(suggestRelaxation(candidates, f, 1, {})).toMatchObject({ dimension: "location", current: 1, projected: 3 });
  });
});
