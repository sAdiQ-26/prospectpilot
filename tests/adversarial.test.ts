import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ContactProvider } from "@/lib/providers/types";
import { runSearch } from "@/lib/search";

/**
 * Held-out adversarial set (tests/fixtures/adversarial-icp.json), frozen before
 * the second correction pass. Each case runs end to end through the production
 * pipeline (rule-based parser → validation → scoring → preview allocation) and
 * checks what actually happens to each row, not just the extracted filters.
 */

const FILE = "tests/fixtures/adversarial-icp.json";
const FROZEN_SHA256 = "589873ac0d9deb7a273116202f905081680927a6adef1662b5cdb252a7f8e5f6";

type Expect = "preview" | "no_preview" | "drop";
interface Row { t: string; l: string; i?: string; n?: number; expect: Expect }
interface Case { id: string; icp: string; rows: Row[] }

const text = readFileSync(FILE, "utf8");
const cases = (JSON.parse(text) as { cases: Case[] }).cases;

function fixtureProvider(rows: Row[]): ContactProvider {
  return {
    id: "fixture",
    label: "Test fixture",
    isSynthetic: false,
    async search() {
      return rows.map((r, k) => ({
        id: `r${k}`,
        fullName: `Fixture Person ${k}`,
        title: r.t,
        seniority: null,
        department: null,
        company: `Fixture Co ${k}`,
        companyDomain: `fixture-${k}.example`,
        industry: r.i ?? "SaaS",
        companySize: null,
        employeeCount: r.n ?? 100,
        location: r.l,
        email: `person${k}@fixture-${k}.example`,
        emailStatus: "verified",
        linkedinUrl: null,
      }));
    },
  };
}

describe("adversarial held-out set", () => {
  it("is frozen", () => {
    expect(createHash("sha256").update(text).digest("hex")).toBe(FROZEN_SHA256);
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  for (const c of cases) {
    it(`${c.id}: ${c.icp}`, async () => {
      const res = await runSearch(c.icp, {
        selection: { provider: fixtureProvider(c.rows) },
        freeRevealLimit: 100,
        candidateLimit: 100,
        logger: { warn: () => {} },
      });
      const byId = new Map(res.prospects.map((p) => [p.id, p]));
      const got = c.rows.map((r, k) => {
        const p = byId.get(`r${k}`);
        const actual: Expect = !p ? "drop" : p.email && !p.emailLocked ? "preview" : "no_preview";
        return { title: r.t, location: r.l, n: r.n ?? 100, expected: r.expect, actual };
      });
      const wrong = got.filter((g) =>
        g.expected === "no_preview" ? g.actual === "preview" : g.expected !== g.actual,
      );
      expect(wrong, JSON.stringify(res.filters)).toEqual([]);
    });
  }
});
