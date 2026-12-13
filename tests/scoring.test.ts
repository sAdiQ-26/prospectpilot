import { describe, expect, it } from "vitest";
import { matchLocation } from "@/lib/geo";
import { compareRoles, parseRole } from "@/lib/roles";
import { contactAvailability, matchEmployeeRange, rankProspects, scoreProspect, tierFor } from "@/lib/scoring";
import { filters, prospect } from "./fixtures";

describe("matchLocation (whole-token, alias-aware)", () => {
  it.each([
    ["United States", "Australia", "mismatch"], // "us" inside "australia" used to match
    ["United Kingdom", "Ukraine", "mismatch"], // "uk" inside "ukraine" used to match
    ["United States", "USA", "match"], // alias used to be missed
    ["US", "San Francisco, CA", "match"],
    ["Europe", "Berlin, Germany", "match"],
    ["Germany", "Munich", "match"],
    ["Berlin", "Germany", "unknown" as const],
    ["India", "Germany", "mismatch"],
    ["India", null, "unknown"],
  ])("%s vs %s → %s", (wanted, actual, expected) => {
    const r = matchLocation(wanted, actual);
    expect(expected === "unknown" ? ["unknown", "unconfirmed"] : [expected]).toContain(r);
  });
});

describe("roles", () => {
  it("does not give CEO credit for CTO (shared 'chief … officer' tokens)", () => {
    expect(compareRoles(parseRole("CEO"), parseRole("CTO"))).toBe("mismatch");
    expect(compareRoles(parseRole("CEO"), parseRole("Chief Technology Officer"))).toBe("mismatch");
  });

  it("normalises title variants", () => {
    expect(parseRole("Vice President, Sales")).toEqual({ seniority: "vp", function: "sales" });
    expect(parseRole("SVP Sales")).toEqual({ seniority: "vp", function: "sales" });
    expect(parseRole("Chief Financial Officer")).toEqual({ seniority: "c_suite", function: "finance" });
    expect(parseRole("Head of People")).toEqual({ seniority: "director", function: "hr" });
    expect(parseRole("Co-founder & CEO")).toEqual({ seniority: "c_suite", function: "executive", execs: ["ceo", "founder"] });
  });

  it("treats adjacent seniority in the same function as near", () => {
    expect(compareRoles(parseRole("VP of Sales"), parseRole("Director of Sales"))).toBe("near");
    expect(compareRoles(parseRole("VP of Sales"), parseRole("VP of Marketing"))).toBe("mismatch");
  });
});

describe("matchEmployeeRange", () => {
  it("uses exact headcount when available and refuses to confirm straddling bands", () => {
    const over50 = { min: 51, max: null };
    expect(matchEmployeeRange(over50, prospect({ companySize: "11-50" })).evidence).toBe("mismatch"); // used to score full points
    expect(matchEmployeeRange({ min: 50, max: 500 }, prospect({ companySize: "11-50" })).evidence).toBe("unknown");
    expect(matchEmployeeRange({ min: null, max: 50 }, prospect({ companySize: "51-200" })).evidence).toBe("mismatch");
    expect(matchEmployeeRange({ min: 50, max: 500 }, prospect({ employeeCount: 120 })).evidence).toBe("match");
    expect(matchEmployeeRange({ min: 50, max: 500 }, prospect({ employeeCount: 501 })).evidence).toBe("mismatch");
  });
});

describe("scoreProspect", () => {
  const f = filters({
    jobTitles: ["VP of Sales"],
    seniorities: ["vp"],
    departments: ["sales"],
    industries: ["SaaS"],
    employeeRange: { min: 51, max: 200 },
    locations: ["United States"],
  });

  it("gives a perfect match 100 and explains every stated dimension once", () => {
    const s = scoreProspect(prospect(), f);
    expect(s.score).toBe(100);
    expect(s.eligibility).toBe("eligible");
    expect(s.tier).toBe("hot");
    // Title, seniority and department are ONE role dimension (no double counting).
    expect(s.reasons.map((r) => r.factor)).toEqual(["Role", "Industry", "Location", "Company size"]);
  });

  it("keeps ICP fit independent of contact availability", () => {
    const withEmail = scoreProspect(prospect(), f);
    const without = scoreProspect(prospect({ email: null, emailStatus: "unavailable" }), f);
    expect(without.score).toBe(withEmail.score);
    expect(without.contact).toBe("none");
    expect(withEmail.contact).toBe("unverified");
  });

  it("disqualifies a lead that fails a required criterion (German VP for 'US only')", () => {
    const s = scoreProspect(prospect({ location: "Germany" }), f);
    expect(s.eligibility).toBe("ineligible");
    expect(s.tier).toBe("ineligible");
    expect(s.disqualifiedBy[0]).toMatch(/location/i);
  });

  it("only lowers the score when the failed criterion is a preference", () => {
    const s = scoreProspect(prospect({ location: "Germany" }), { ...f, preferred: ["location"] });
    expect(s.eligibility).toBe("eligible");
    expect(s.score).toBeLessThan(100);
  });

  it("flags missing evidence on required criteria instead of passing it", () => {
    const s = scoreProspect(prospect({ location: null }), f);
    expect(s.eligibility).toBe("unverified");
    expect(s.unverified).toEqual(["Location"]);
  });

  it("gives a CFO search no credit for an engineering associate (top result was 100)", () => {
    const cfo = filters({ jobTitles: ["CFO"], seniorities: ["c_suite"], departments: ["finance"], industries: ["Fintech"], locations: ["India"] });
    const s = scoreProspect(prospect({ title: "Associate, Engineering", seniority: "entry", department: "engineering", industry: "Fintech", location: "India" }), cfo);
    expect(s.eligibility).toBe("ineligible");
  });

  it("applies typed exclusions, including location exclusions", () => {
    const eu = filters({ jobTitles: ["Marketing Manager"], locations: ["Europe"], exclusions: { locations: ["Germany"] } });
    expect(scoreProspect(prospect({ title: "Marketing Manager", location: "Berlin, Germany" }), eu).eligibility).toBe("excluded");
    expect(scoreProspect(prospect({ title: "Marketing Manager", location: "Paris, France" }), eu).eligibility).toBe("eligible");

    const founders = filters({ jobTitles: ["Founder"], exclusions: { titles: ["Recruiter"], industries: ["Marketing Agency"] } });
    expect(scoreProspect(prospect({ title: "Recruiter" }), founders).eligibility).toBe("excluded");
    expect(scoreProspect(prospect({ title: "Founder", industry: "Marketing Agency" }), founders).eligibility).toBe("excluded");
    expect(scoreProspect(prospect({ title: "Founder", industry: "SaaS" }), founders).eligibility).toBe("eligible");
  });

  it("reports preferred technology keywords as unsupported when the source has no technology data", () => {
    const s = scoreProspect(prospect(), filters({ jobTitles: ["VP of Sales"], keywords: ["HubSpot"], preferred: ["keywords"] }));
    const signal = s.reasons.find((r) => r.factor === "Signals")!;
    expect(signal.evidence).toBe("unsupported");
    expect(signal.max).toBe(0);
    expect(s.score).toBe(100);
    expect(s.eligibility).toBe("eligible");

    // A required signal that can't be checked is unverified: shown, but never a free preview.
    const required = scoreProspect(prospect(), filters({ jobTitles: ["VP of Sales"], keywords: ["HubSpot"] }));
    expect(required.reasons.find((r) => r.factor === "Signals")!.evidence).toBe("unknown");
    expect(required.eligibility).toBe("unverified");

    const withTech = scoreProspect(prospect({ technologies: ["Salesforce"] }), filters({ jobTitles: ["VP of Sales"], keywords: ["HubSpot"] }));
    expect(withTech.reasons.find((r) => r.factor === "Signals")!.evidence).toBe("mismatch");
  });

  it("is deterministic", () => {
    expect(scoreProspect(prospect(), f)).toEqual(scoreProspect(prospect(), f));
  });
});

describe("rankProspects", () => {
  it("ranks eligible before unverified, then fit, then contact availability, then provider order", () => {
    const f = filters({ industries: ["SaaS"], locations: ["United States"], preferred: ["industry"] });
    const { ranked, ineligible, excluded } = rankProspects(
      [
        prospect({ id: "weak", industry: "Logistics" }),
        prospect({ id: "no-email", email: null, emailStatus: "unavailable" }),
        prospect({ id: "verified", emailStatus: "verified" }),
        prospect({ id: "unknown-loc", location: null }),
        prospect({ id: "wrong-country", location: "Canada" }),
      ],
      f,
    );
    expect(ranked.map((p) => p.id)).toEqual(["verified", "no-email", "weak", "unknown-loc"]);
    expect(ineligible.map((p) => p.id)).toEqual(["wrong-country"]);
    expect(excluded).toEqual([]);
  });
});

describe("contactAvailability", () => {
  it("does not count an invalid address as reachable", () => {
    expect(contactAvailability(prospect({ email: "not-an-email" }))).toBe("none");
    expect(contactAvailability(prospect({ emailStatus: "verified" }))).toBe("verified");
  });
});

describe("tierFor", () => {
  it("uses fixed thresholds", () => {
    expect(tierFor(75)).toBe("hot");
    expect(tierFor(74)).toBe("warm");
    expect(tierFor(50)).toBe("warm");
    expect(tierFor(49)).toBe("cold");
  });
});

describe("executive roles", () => {
  it("treats a CEO as close to, not the same as, a founder", () => {
    expect(compareRoles(parseRole("Founder"), parseRole("CEO"))).toBe("near");
    expect(compareRoles(parseRole("Founder"), parseRole("Co-founder & CEO"))).toBe("match");
    expect(compareRoles(parseRole("CEO"), parseRole("Chief Executive Officer"))).toBe("match");
  });
});

describe("benchmark-found regressions", () => {
  it("maps spelled-out C-level titles to their function", () => {
    expect(parseRole("Chief Operating Officer")).toMatchObject({ seniority: "c_suite", function: "operations" });
    expect(parseRole("Chief Technical Officer")).toMatchObject({ seniority: "c_suite", function: "engineering" });
    expect(compareRoles(parseRole("Founder"), parseRole("Chief Operating Officer"))).toBe("mismatch");
    expect(compareRoles(parseRole("COO"), parseRole("Chief Operating Officer"))).toBe("match");
  });

  it("gives SDRs entry seniority so a VP of Sales is not an SDR match", () => {
    expect(parseRole("SDR")).toEqual({ seniority: "entry", function: "sales" });
    expect(parseRole("Business Development Representative")).toEqual({ seniority: "entry", function: "sales" });
    expect(compareRoles(parseRole("SDR"), parseRole("VP of Sales"))).toBe("mismatch");
  });

  it("keeps executive identity when scoring (CEO is near, not equal, to Founder)", () => {
    const f = filters({ jobTitles: ["Founder"], seniorities: ["c_suite"], departments: ["executive"] });
    const s = scoreProspect(prospect({ title: "Chief Executive Officer" }), f);
    expect(s.reasons[0].evidence).toBe("near");
    expect(s.score).toBeLessThan(100);
  });

  it("treats an unrecognised industry label as unknown, not a mismatch", () => {
    const f = filters({ industries: ["Fintech"] });
    expect(scoreProspect(prospect({ industry: "Some Vendor Category" }), f).eligibility).toBe("unverified");
    expect(scoreProspect(prospect({ industry: "Logistics" }), f).eligibility).toBe("ineligible");
  });
});
