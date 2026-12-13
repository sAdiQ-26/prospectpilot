import { describe, expect, it } from "vitest";
import { CSV_COLUMNS, SYNTHETIC_CSV_LABEL, escapeCsvCell, prospectsToCsv } from "@/lib/csv";
import { scoreProspect } from "@/lib/scoring";
import type { ProspectResult } from "@/lib/search";
import { filters, prospect } from "./fixtures";

function row(overrides = {}, locked = false): ProspectResult {
  const scored = scoreProspect(prospect(overrides), filters({ industries: ["SaaS"], locations: ["United States"] }));
  return { ...scored, email: locked ? null : scored.email, emailLocked: locked };
}

describe("escapeCsvCell", () => {
  it("quotes commas, quotes and newlines", () => {
    expect(escapeCsvCell("a,b")).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
  });

  it("neutralises spreadsheet formula injection", () => {
    expect(escapeCsvCell("=HYPERLINK(\"http://evil\")")).toBe('"\'=HYPERLINK(""http://evil"")"');
    expect(escapeCsvCell("+1")).toBe("'+1");
    expect(escapeCsvCell("-2")).toBe("'-2");
    expect(escapeCsvCell("@cmd")).toBe("'@cmd");
  });

  it("renders null/undefined as empty and numbers as-is", () => {
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell(42)).toBe("42");
  });
});

describe("prospectsToCsv", () => {
  it("writes a header and one CRLF-terminated row per prospect", () => {
    const csv = prospectsToCsv([row(), row({ id: "p2" })], { isSynthetic: false, providerLabel: "Acme API" });
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(CSV_COLUMNS.join(","));
    expect(lines).toHaveLength(4); // header + 2 rows + trailing empty
    expect(lines[1]).toContain("Acme API");
  });

  it("labels synthetic data in every row", () => {
    const csv = prospectsToCsv([row(), row()], { isSynthetic: true, providerLabel: "x" });
    expect(csv.split(SYNTHETIC_CSV_LABEL)).toHaveLength(3);
  });

  it("exports only the rows passed in (the shortlist) and keeps their ranked position", () => {
    const csv = prospectsToCsv([{ ...row({ id: "p7", fullName: "Seventh Person" }), rank: 7 }], { isSynthetic: false, providerLabel: "x" });
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[1].startsWith("7,100,hot,eligible,Seventh Person")).toBe(true);
  });

  it("marks unverified criteria and evidence in the export", () => {
    const csv = prospectsToCsv([row({ location: null })], { isSynthetic: false, providerLabel: "x" });
    expect(csv).toContain(",unverified,");
    expect(csv).toContain("Location: unknown");
  });

  it("never exports locked emails", () => {
    const csv = prospectsToCsv([row({}, true)], { isSynthetic: true, providerLabel: "x" });
    expect(csv).toContain("LOCKED - requires credits");
    expect(csv).not.toContain("test.person@");
  });

  it("never offers credits for a hidden email on a lead that doesn't fully match", () => {
    const unqualified = row({ location: null }, true);
    expect(unqualified.eligibility).not.toBe("eligible");
    const csv = prospectsToCsv([unqualified], { isSynthetic: true, providerLabel: "x" });
    expect(csv).toContain("HIDDEN - not fully qualified");
    expect(csv).not.toContain("requires credits");
  });
});
