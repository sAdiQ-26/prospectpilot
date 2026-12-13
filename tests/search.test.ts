import { describe, expect, it, vi } from "vitest";
import { syntheticProvider } from "@/lib/providers/synthetic";
import { ProviderError, type ContactProvider } from "@/lib/providers/types";
import { ProviderUnavailableError, runSearch } from "@/lib/search";
import { prospect } from "./fixtures";

const silent = { warn: vi.fn() };
const ICP = "VPs of Sales at SaaS companies with 50-200 employees in the United States";

function live(rows: unknown[] | (() => Promise<unknown[]>), extra: Partial<ContactProvider> = {}): ContactProvider {
  return {
    id: "http",
    label: "Live",
    isSynthetic: false,
    search: vi.fn(typeof rows === "function" ? rows : async () => rows),
    ...extra,
  };
}

describe("runSearch", () => {
  it("runs the full pipeline on synthetic data and labels it as demo", async () => {
    const r = await runSearch(ICP, { selection: { provider: syntheticProvider }, logger: silent });
    expect(r.dataSource.kind).toBe("demo");
    expect(r.dataSource.notice).toMatch(/fictional/);
    expect(r.parseSource).toBe("heuristic");
    expect(r.outcome).toBe("results");
    expect(r.prospects.length).toBeGreaterThan(0);
    // Every returned lead passed the required criteria.
    expect(r.prospects.every((p) => p.eligibility === "eligible" || p.eligibility === "unverified")).toBe(true);
    expect(r.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("withholds emails beyond the free preview limit on the server, top eligible leads first", async () => {
    const r = await runSearch(ICP, { selection: { provider: syntheticProvider }, freeRevealLimit: 3, logger: silent });
    const shown = r.prospects.filter((p) => p.email);
    expect(shown).toHaveLength(3);
    expect(shown.every((p) => p.eligibility === "eligible")).toBe(true);
    expect(r.prospects.filter((p) => p.emailLocked).every((p) => p.email === null)).toBe(true);
    expect(r.credits.revealed).toBe(3);
  });

  it("reveals zero emails when the free preview limit is 0 (zero-credit leakage)", async () => {
    const r = await runSearch(ICP, { selection: { provider: syntheticProvider }, freeRevealLimit: 0, logger: silent });
    expect(r.prospects.some((p) => p.email !== null)).toBe(false);
    expect(r.credits).toMatchObject({ freeRevealLimit: 0, revealed: 0 });
  });

  it("never spends a free preview on an ineligible, unverified or invalid-email lead", async () => {
    const provider = live([
      prospect({ id: "fit", email: "a@fit.example" }),
      prospect({ id: "wrong-country", location: "Germany", email: "b@x.example" }),
      prospect({ id: "no-location", location: null, email: "c@x.example" }),
    ]);
    const r = await runSearch(ICP, { selection: { provider }, freeRevealLimit: 10, logger: silent });
    expect(r.prospects.map((p) => [p.id, p.email !== null])).toEqual([
      ["fit", true],
      ["no-location", false],
    ]);
    expect(r.credits.revealed).toBe(1);
    expect(r.stats.ineligible).toBe(1);
  });

  it("validates and de-duplicates provider records, counting what was dropped", async () => {
    const provider = live([
      prospect({ id: "a", email: "a@x.example" }),
      prospect({ id: "a", email: "a2@x.example" }), // duplicate id
      prospect({ id: "b", email: "A@X.example" }), // duplicate email
      prospect({ id: "c", email: "not-an-email", emailStatus: "verified" }),
      prospect({ id: "d", email: null, emailStatus: "verified" }),
      prospect({ id: "e", email: "e@x.example", emailStatus: "unavailable" }),
      { garbage: true },
    ]);
    const r = await runSearch(ICP, { selection: { provider }, logger: silent });
    expect(r.prospects.map((p) => p.id)).toEqual(["a"]);
    expect(r.stats.discardedRecords).toBe(6);
    expect(r.stats.discardedByReason).toEqual({
      duplicate_id: 1,
      duplicate_email: 1,
      invalid_email: 1,
      verified_without_email: 1,
      unavailable_with_email: 1,
      invalid_shape: 1,
    });
    expect(r.warnings.join(" ")).toMatch(/6 record\(s\).*dropped/);
  });

  it("does NOT silently substitute demo data when the live provider fails", async () => {
    const provider = live(() => Promise.reject(new ProviderError("Contact provider responded with HTTP 503.", "http", "http")));
    await expect(runSearch(ICP, { selection: { provider }, logger: silent })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it("shows clearly labelled demo data only when the user opts in", async () => {
    const provider = live(() => Promise.reject(new ProviderError("timed out", "http", "timeout")));
    const r = await runSearch({ icp: ICP, allowDemoFallback: true }, { selection: { provider }, logger: silent });
    expect(r.dataSource).toMatchObject({ kind: "demo_fallback", isSynthetic: true });
    expect(r.dataSource.notice).toMatch(/live provider failed/);
  });

  it("reports an empty live result as empty, not as success with results", async () => {
    const r = await runSearch(ICP, { selection: { provider: live([]) }, logger: silent });
    expect(r.outcome).toBe("empty");
    expect(r.dataSource.kind).toBe("live");
  });

  it("aborts a hung provider at the overall deadline and passes the signal downstream", async () => {
    let seen: AbortSignal | undefined;
    const provider = live([], {
      search: vi.fn((_f, opts: { signal?: AbortSignal }) => {
        seen = opts.signal;
        return new Promise<unknown[]>((_, reject) =>
          opts.signal?.addEventListener("abort", () => reject(new ProviderError("aborted", "http", "aborted"))),
        );
      }),
    });
    const started = Date.now();
    await expect(runSearch(ICP, { selection: { provider }, deadlineMs: 50, logger: silent })).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
    expect(seen?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("accepts user-edited filters without re-parsing the ICP text", async () => {
    const extractor = vi.fn();
    const r = await runSearch(
      { icp: ICP, filters: { jobTitles: ["CFO"], locations: ["India"] } },
      { selection: { provider: syntheticProvider }, extractor, logger: silent },
    );
    expect(extractor).not.toHaveBeenCalled();
    expect(r.parseSource).toBe("edited");
    expect(r.filters.jobTitles).toEqual(["CFO"]);
  });

  it("suggests one relaxation when fewer than 5 leads qualify, preserving exclusions", async () => {
    const rows = [
      prospect({ id: "us", location: "United States" }),
      ...Array.from({ length: 6 }, (_, i) => prospect({ id: `ca${i}`, location: "Canada", email: `ca${i}@x.example` })),
      prospect({ id: "agency", location: "Canada", industry: "Marketing Agency", email: "ag@x.example" }),
    ];
    const r = await runSearch(
      { icp: ICP, filters: { jobTitles: ["VP of Sales"], locations: ["United States"], excludeIndustries: ["Marketing Agency"] } },
      { selection: { provider: live(rows) }, logger: silent },
    );
    expect(r.relaxation).toEqual({ dimension: "location", label: "Location", current: 1, projected: 7 });

    const relaxed = await runSearch(
      {
        icp: ICP,
        filters: { jobTitles: ["VP of Sales"], locations: ["United States"], excludeIndustries: ["Marketing Agency"], preferred: ["location"] },
      },
      { selection: { provider: live(rows) }, logger: silent },
    );
    expect(relaxed.prospects).toHaveLength(7);
    expect(relaxed.prospects.map((p) => p.id)).not.toContain("agency");
    expect(relaxed.prospects[0].id).toBe("us"); // the full match still ranks first
  });

  it("asks one clarification question when no role could be resolved", async () => {
    const r = await runSearch("fintech companies in India", { selection: { provider: syntheticProvider }, logger: silent });
    expect(r.clarification?.question).toMatch(/role/);
    const withRole = await runSearch("CFOs at fintech companies in India", { selection: { provider: syntheticProvider }, logger: silent });
    expect(withRole.clarification).toBeNull();
  });

  it("warns that technology signals can't be verified on this data source", async () => {
    const r = await runSearch("VP Sales at SaaS companies using HubSpot", { selection: { provider: syntheticProvider }, logger: silent });
    expect(r.warnings.join(" ")).toMatch(/"HubSpot" can't be verified/);
  });
});
