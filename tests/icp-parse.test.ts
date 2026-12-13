import { describe, expect, it, vi } from "vitest";
import { sanitizeFilters } from "@/lib/filters";
import { extractEmployeeRange, extractExclusions, extractTitles, parseIcpHeuristically } from "@/lib/icp/heuristic";
import { LlmParseError, isLlmConfigured } from "@/lib/icp/llm";
import { parseIcp, unresolvedLocations } from "@/lib/icp/parse";
import { wantedRoles } from "@/lib/scoring";

const silent = { warn: vi.fn() };

const validLlmOutput = {
  jobTitles: ["Head of Sales", "VP of Sales"],
  seniorities: ["director", "vp"],
  departments: ["sales"],
  industries: ["SaaS"],
  locations: ["United States"],
  employeeMin: 50,
  employeeMax: 500,
  keywords: [],
  excludeTitles: [],
  excludeIndustries: ["Marketing Agency"],
  excludeLocations: [],
  excludeCompanies: [],
  excludeKeywords: [],
  preferred: [],
  summary: "Sales leaders at US SaaS companies with 50-500 employees.",
  assumptions: [],
};

const parse = (text: string) => sanitizeFilters(parseIcpHeuristically(text)).filters;

describe("heuristic parser: evaluation report page-3 regressions", () => {
  it("keeps the CFO title (was dropped, so an engineering associate ranked first)", () => {
    const f = parse("CFOs at fintech companies in India");
    expect(f.jobTitles).toEqual(["CFO"]);
    // The role comes from the title; derived seniority/department are not stored as separate criteria.
    expect(wantedRoles(f)).toEqual([{ seniority: "c_suite", function: "finance" }]);
    expect(f.seniorities).toEqual([]);
    expect(f.departments).toEqual([]);
    expect(f.industries).toEqual(["Fintech"]);
    expect(f.locations).toEqual(["India"]);
  });

  it("puts every item of a compound exclusion into typed exclusions (recruiters was a wanted title)", () => {
    const f = parse("Founders in India excluding agencies and recruiters");
    expect(f.jobTitles).toEqual(["Founder"]);
    expect(f.exclusions.titles).toEqual(["Recruiter"]);
    expect(f.exclusions.industries).toEqual(["Marketing Agency"]);
    expect(f.departments).not.toContain("hr");
  });

  it("recognises city locations such as Berlin (was dropped)", () => {
    const f = parse("CTOs in Berlin");
    expect(f.jobTitles).toEqual(["CTO"]);
    expect(f.locations).toEqual(["Berlin"]);
  });

  it("treats 'US only' as a required location", () => {
    const f = parse("VP of Sales at SaaS companies in the US only");
    expect(f.locations).toEqual(["United States"]);
    expect(f.preferred).not.toContain("location");
  });

  it("keeps exact employee bounds: 'under 51' is 1–50, not 51–200", () => {
    const f = parse("HR directors at companies with under 51 employees");
    expect(f.employeeRange).toEqual({ min: null, max: 50 });
    expect(f.companySizes).toEqual(["1-10", "11-50"]);
  });

  it("parses '50-500 person' sizes (was lost)", () => {
    expect(parse("Heads of Sales at 50-500 person SaaS companies").employeeRange).toEqual({ min: 50, max: 500 });
  });

  it("expands 'VPs and Heads of Sales' into both titles", () => {
    const f = parse(
      "VPs and Heads of Sales at B2B SaaS companies with 50-500 employees in the United States, excluding agencies",
    );
    expect(f.jobTitles).toEqual(["VP of Sales", "Head of Sales"]);
    expect(f.employeeRange).toEqual({ min: 50, max: 500 });
    expect(f.exclusions.industries).toEqual(["Marketing Agency"]);
  });

  it("types location exclusions (Europe excluding Germany)", () => {
    const f = parse("Marketing managers in Europe excluding Germany");
    expect(f.locations).toEqual(["Europe"]);
    expect(f.exclusions.locations).toEqual(["Germany"]);
    expect(f.jobTitles).toEqual(["Marketing Manager"]);
  });

  it("keeps technology signals as keywords", () => {
    const f = parse("VP Sales at B2B SaaS companies using HubSpot");
    expect(f.jobTitles).toEqual(["VP of Sales"]);
    expect(f.keywords).toEqual(["HubSpot"]);
  });
});

describe("heuristic parser: general behaviour", () => {
  it("does not treat the pronouns 'it' and 'us' as IT or United States", () => {
    const raw = parseIcpHeuristically("Founders who want us to help them grow it fast");
    expect(raw.departments).not.toContain("it");
    expect(raw.locations).not.toContain("United States");
    expect(raw.jobTitles).toEqual(["Founder"]);
    expect(wantedRoles(sanitizeFilters(raw).filters)).toEqual([{ seniority: "c_suite", function: "executive", execs: ["founder"] }]);
  });

  it("does not read 'Australia' or 'Ukraine' as US / UK", () => {
    expect(parse("CEOs in Australia").locations).toEqual(["Australia"]);
    expect(parse("CEOs in Ukraine").locations).toEqual(["Ukraine"]);
  });

  it.each([
    ["companies with over 1000 employees", { min: 1001, max: null }],
    ["at least 1000 employees", { min: 1000, max: null }],
    ["under 50 employees", { min: null, max: 49 }],
    ["up to 50 employees", { min: null, max: 50 }],
    ["5k+ employees", { min: 5000, max: null }],
    ["between 100 and 250 employees", { min: 100, max: 250 }],
  ])("parses %s", (text, expected) => {
    const r = extractEmployeeRange(text);
    expect({ min: r.min, max: r.max }).toEqual(expected);
    expect(r.inferred).toBe(false);
  });

  it("marks descriptive sizes as inferred preferences", () => {
    const raw = parseIcpHeuristically("Founders of enterprise software companies");
    expect(raw.employeeMin).toBe(1001);
    expect(raw.preferred).toContain("companySize");
  });

  it("marks 'ideally' clauses as preferences", () => {
    const f = parse("Heads of Marketing at SaaS companies, ideally in Germany");
    expect(f.locations).toEqual(["Germany"]);
    expect(f.preferred).toEqual(["location"]);
  });

  it("splits exclusion clauses without swallowing the rest of the sentence", () => {
    const ex = extractExclusions("CTOs excluding consultants in Germany");
    expect(ex.keywords.concat(ex.titles)).toHaveLength(1);
    expect(ex.rest).toMatch(/in Germany/);
  });

  it("extracts IC and function-first titles", () => {
    expect(extractTitles("Account Executives and Sales Directors").titles).toEqual(["Account Executive", "Sales Director"]);
  });
});

describe("unresolvedLocations", () => {
  it("flags place-like words that did not become a location filter", () => {
    const f = parse("fintech companies in Xyzville");
    expect(unresolvedLocations("fintech companies in Xyzville", f)).toEqual(["Xyzville"]);
    expect(unresolvedLocations("CTOs in Berlin", parse("CTOs in Berlin"))).toEqual([]);
  });
});

describe("parseIcp", () => {
  it("uses the rule-based parser when no LLM extractor is configured", async () => {
    const r = await parseIcp("CTOs at fintech startups in Germany");
    expect(r.source).toBe("heuristic");
    expect(r.filters.industries).toContain("Fintech");
    expect(r.filters.locations).toContain("Germany");
  });

  it("returns validated LLM output when the extractor succeeds", async () => {
    const extractor = vi.fn().mockResolvedValue(validLlmOutput);
    const r = await parseIcp("anything", { extractor, logger: silent });
    expect(r.source).toBe("llm");
    expect(r.filters.jobTitles).toEqual(["Head of Sales", "VP of Sales"]);
    expect(r.filters.employeeRange).toEqual({ min: 50, max: 500 });
    expect(r.warnings).toEqual([]);
    expect(extractor).toHaveBeenCalledWith("anything", { signal: undefined });
  });

  it("canonicalises LLM locations and industries (USA → United States)", async () => {
    const extractor = vi.fn().mockResolvedValue({ ...validLlmOutput, locations: ["USA"], industries: ["fintech"] });
    const r = await parseIcp("anything", { extractor, logger: silent });
    expect(r.filters.locations).toEqual(["United States"]);
    expect(r.filters.industries).toEqual(["Fintech"]);
  });

  it("sanitises LLM output (drops unknown enums, dedupes)", async () => {
    const extractor = vi.fn().mockResolvedValue({ ...validLlmOutput, seniorities: ["manager", "Manager", "emperor", "vp"] });
    const r = await parseIcp("anything", { extractor, logger: silent });
    // "manager" is independent of the titles and kept once; "vp" is implied by "VP of Sales" and dropped as derived.
    expect(r.filters.seniorities).toEqual(["manager"]);
    expect(r.warnings.some((w) => w.includes("emperor"))).toBe(true);
  });

  it.each([
    ["API error", new LlmParseError("api_error", "boom")],
    ["timeout", new LlmParseError("timeout", "slow")],
    ["refusal", new LlmParseError("refusal", "declined")],
    ["unexpected exception", new Error("kaboom")],
  ])("falls back to the rule-based parser on %s", async (_label, err) => {
    const extractor = vi.fn().mockRejectedValue(err);
    const r = await parseIcp("Heads of Sales at SaaS companies in the UK", { extractor, logger: silent });
    expect(r.source).toBe("heuristic");
    expect(r.filters.industries).toContain("SaaS");
    expect(r.warnings[0]).toMatch(/rule-based parser/);
  });

  it("falls back when the LLM returns output that fails validation", async () => {
    const extractor = vi.fn().mockResolvedValue({ jobTitles: "not-an-array" });
    const r = await parseIcp("Marketing managers at e-commerce companies", { extractor, logger: silent });
    expect(r.source).toBe("heuristic");
    expect(r.filters.jobTitles).toEqual(["Marketing Manager"]);
    expect(r.filters.industries).toEqual(["E-commerce"]);
  });

  it("throws when neither parser finds any criteria", async () => {
    await expect(parseIcp("hello there friend")).rejects.toThrow(/usable targeting criteria/);
  });
});

describe("isLlmConfigured", () => {
  it("requires an API key and respects the heuristic override", () => {
    expect(isLlmConfigured({})).toBe(false);
    expect(isLlmConfigured({ ANTHROPIC_API_KEY: "  " })).toBe(false);
    expect(isLlmConfigured({ ANTHROPIC_API_KEY: "k" })).toBe(true);
    expect(isLlmConfigured({ ANTHROPIC_API_KEY: "k", ICP_PARSER: "heuristic" })).toBe(false);
  });
});
