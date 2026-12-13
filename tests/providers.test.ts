import { describe, expect, it, vi } from "vitest";
import { selectProvider } from "@/lib/providers";
import { createHttpProvider, validateProviderUrl } from "@/lib/providers/http";
import { generateSyntheticProspects, syntheticProvider } from "@/lib/providers/synthetic";
import { ProspectSchema, ProviderError, cleanProspects } from "@/lib/providers/types";
import { filters, prospect } from "./fixtures";

const f = filters({ jobTitles: ["Head of Sales"], industries: ["SaaS"], locations: ["Germany"], employeeRange: { min: 51, max: 200 } });

describe("synthetic provider", () => {
  it("is labelled synthetic", () => {
    expect(syntheticProvider.isSynthetic).toBe(true);
  });

  it("is deterministic for the same filters", () => {
    expect(generateSyntheticProspects(f, 20)).toEqual(generateSyntheticProspects(f, 20));
  });

  it("keeps the same pool when only required/preferred flags change (relaxation compares like with like)", () => {
    expect(generateSyntheticProspects({ ...f, preferred: ["location"] }, 20)).toEqual(generateSyntheticProspects(f, 20));
  });

  it("varies with the filters", () => {
    const other = generateSyntheticProspects(filters({ industries: ["Healthcare"] }), 20);
    expect(other).not.toEqual(generateSyntheticProspects(f, 20));
  });

  it("only uses reserved .example domains and never fabricates LinkedIn URLs or verified emails", () => {
    const rows = generateSyntheticProspects(f, 60);
    for (const r of rows) {
      expect(ProspectSchema.safeParse(r).success).toBe(true);
      expect(cleanProspects([r]).prospects).toHaveLength(1);
      expect(r.companyDomain).toMatch(/\.example$/);
      if (r.email) expect(r.email).toMatch(/@[a-z0-9-]+\.example$/);
      expect(r.linkedinUrl).toBeNull();
      expect(r.emailStatus).not.toBe("verified");
    }
  });

  it("biases records toward the requested filters", () => {
    const rows = generateSyntheticProspects(f, 100);
    const saas = rows.filter((r) => r.industry === "SaaS").length;
    expect(saas).toBeGreaterThan(40);
    expect(saas).toBeLessThan(100);
  });
});

describe("http provider", () => {
  const okFetch = (body: unknown, status = 200) =>
    vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

  it("posts filters with bearer auth and returns raw records for pipeline validation", async () => {
    const fetchImpl = okFetch({ prospects: [prospect(), { bogus: true }] });
    const provider = createHttpProvider({ url: "https://api.test/search", apiKey: "secret", fetchImpl });
    const rows = await provider.search(f, { limit: 10 });

    expect(rows).toHaveLength(2);
    expect(provider.isSynthetic).toBe(false);
    const [, init] = fetchImpl.mock.calls[0];
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer secret");
    expect(JSON.parse(init.body)).toEqual({ filters: f, limit: 10 });
  });

  it("respects the limit", async () => {
    const fetchImpl = okFetch({ prospects: [prospect({ id: "a" }), prospect({ id: "b" })] });
    const provider = createHttpProvider({ url: "https://api.test", apiKey: "k", fetchImpl });
    expect(await provider.search(f, { limit: 1 })).toHaveLength(1);
  });

  it.each([
    ["HTTP error", okFetch({ error: "x" }, 503)],
    ["contract mismatch", okFetch({ results: [] })],
    ["invalid JSON", vi.fn().mockResolvedValue(new Response("not json", { status: 200 }))],
    ["network failure", vi.fn().mockRejectedValue(new TypeError("fetch failed"))],
  ])("throws ProviderError on %s", async (_label, fetchImpl) => {
    const provider = createHttpProvider({ url: "https://api.test", apiKey: "k", fetchImpl });
    await expect(provider.search(f, { limit: 5 })).rejects.toBeInstanceOf(ProviderError);
  });

  it("reports a timeout distinctly and honours the caller's cancellation signal", async () => {
    const hanging = vi.fn(
      (_url: unknown, init: { signal: AbortSignal }) =>
        new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    );
    const timed = createHttpProvider({ url: "https://api.test", apiKey: "k", timeoutMs: 20, fetchImpl: hanging as unknown as typeof fetch });
    const err = (await timed.search(f, { limit: 5 }).catch((e: unknown) => e)) as ProviderError;
    expect(err.kind).toBe("timeout");

    const controller = new AbortController();
    const slow = createHttpProvider({ url: "https://api.test", apiKey: "k", timeoutMs: 5000, fetchImpl: hanging as unknown as typeof fetch });
    const pending = slow.search(f, { limit: 5, signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    expect(((await pending) as ProviderError).kind).toBe("aborted");
  });

  it("refuses to send keys over plain HTTP to remote hosts", () => {
    expect(() => validateProviderUrl("http://api.example.com")).toThrow(/https/);
    expect(validateProviderUrl("http://localhost:4000/search").hostname).toBe("localhost");
    expect(() => validateProviderUrl("not a url")).toThrow();
  });
});

describe("selectProvider", () => {
  it("defaults to synthetic", () => {
    expect(selectProvider({}).provider.id).toBe("synthetic");
  });

  it("falls back to synthetic with a warning when http is misconfigured", () => {
    const sel = selectProvider({ CONTACT_PROVIDER: "http" });
    expect(sel.provider.id).toBe("synthetic");
    expect(sel.configWarning).toMatch(/CONTACT_PROVIDER_URL/);

    const insecure = selectProvider({
      CONTACT_PROVIDER: "http",
      CONTACT_PROVIDER_URL: "http://remote.example.com",
      CONTACT_PROVIDER_API_KEY: "k",
    });
    expect(insecure.provider.id).toBe("synthetic");
    expect(insecure.configWarning).toMatch(/https/);
  });

  it("selects the http provider when fully configured", () => {
    const sel = selectProvider({
      CONTACT_PROVIDER: "http",
      CONTACT_PROVIDER_URL: "https://data.example.com/search",
      CONTACT_PROVIDER_API_KEY: "k",
    });
    expect(sel.provider.id).toBe("http");
    expect(sel.configWarning).toBeUndefined();
  });
});
