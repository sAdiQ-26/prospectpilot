import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Capture what the route would send to Claude without any network access.
const { parseMock } = vi.hoisted(() => ({ parseMock: vi.fn() }));
vi.mock("@anthropic-ai/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/sdk")>();
  class FakeAnthropic {
    beta = { messages: { parse: parseMock } };
    static AuthenticationError = actual.default.AuthenticationError;
    static PermissionDeniedError = actual.default.PermissionDeniedError;
    static RateLimitError = actual.default.RateLimitError;
    static APIConnectionTimeoutError = actual.default.APIConnectionTimeoutError;
    static APIUserAbortError = actual.default.APIUserAbortError;
    static APIConnectionError = actual.default.APIConnectionError;
    static APIError = actual.default.APIError;
  }
  return { ...actual, default: FakeAnthropic };
});
vi.mock("next/server", () => ({ connection: async () => {} }));

import { DEFAULT_MODEL, getConfig, parseIntSetting, SETTINGS } from "@/lib/config";
import { eventStore } from "@/lib/events";
import { POST as searchPOST } from "@/app/api/search/route";
import { POST as eventsPOST } from "@/app/api/events/route";
import { GET as summaryGET } from "@/app/api/events/summary/route";
import { GET as statusGET } from "@/app/api/status/route";

const ORIGINAL_ENV = { ...process.env };
const ICP = "VPs of Sales at SaaS companies with 50-200 employees in the United States";

/** Parse .env.example the way a user copying it to .env.local would get it. */
function envExample(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(".env.example", "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function setEnv(vars: Record<string, string | undefined>) {
  for (const k of Object.keys(process.env)) if (!(k in ORIGINAL_ENV)) delete process.env[k];
  Object.assign(process.env, ORIGINAL_ENV);
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": "test_session_1", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  setEnv({ ...envExample(), SEARCH_RATE_LIMIT_PER_MINUTE: "1000", EVENTS_RATE_LIMIT_PER_MINUTE: "1000" });
  eventStore.clear();
  parseMock.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  setEnv({});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("configuration parsing", () => {
  it.each([
    [undefined, 10, 0],
    ["", 10, 0],
    ["   ", 10, 0],
    ["0", 0, 0],
    ["3", 3, 0],
    ["abc", 10, 1],
    ["-1", 10, 1],
    ["2.5", 10, 1],
    ["1e3", 10, 1],
  ])("FREE_REVEAL_LIMIT=%s → %s (%s warnings)", (raw, expected, warnings) => {
    const w: string[] = [];
    expect(parseIntSetting({ FREE_REVEAL_LIMIT: raw }, "FREE_REVEAL_LIMIT", SETTINGS.FREE_REVEAL_LIMIT, w)).toBe(expected);
    expect(w).toHaveLength(warnings);
  });

  it("a copied .env.example selects a non-empty model and sane defaults", () => {
    const c = getConfig(envExample());
    expect(c.anthropicModel).toBe(DEFAULT_MODEL);
    expect(c.freeRevealLimit).toBe(10);
    expect(c.warnings).toEqual([]);
  });

  it("keeps the total time budget bounded", () => {
    const c = getConfig({});
    expect(c.searchDeadlineMs).toBeGreaterThanOrEqual(c.llmTimeoutMs + c.providerTimeoutMs);
    expect(c.searchDeadlineMs).toBeLessThanOrEqual(30_000);
  });
});

describe("POST /api/search", () => {
  it("sends a non-empty model name when ANTHROPIC_MODEL is blank in a copied .env.example", async () => {
    setEnv({ ...envExample(), ANTHROPIC_API_KEY: "test-key", ANTHROPIC_MODEL: "", SEARCH_RATE_LIMIT_PER_MINUTE: "1000" });
    parseMock.mockResolvedValue({ stop_reason: "end_turn", parsed_output: { jobTitles: ["VP of Sales"], locations: ["United States"] } });
    const res = await searchPOST(post({ icp: ICP }));
    expect(res.status).toBe(200);
    expect(parseMock).toHaveBeenCalledTimes(1);
    expect(parseMock.mock.calls[0][0].model).toBe(DEFAULT_MODEL);
    expect((await res.json()).parseSource).toBe("llm");
  });

  it.each([
    [undefined, 10],
    ["", 10],
    ["0", 0],
    ["2", 2],
    ["nonsense", 10],
  ])("FREE_REVEAL_LIMIT=%s reveals at most %s emails in the response", async (raw, max) => {
    setEnv({ ...envExample(), FREE_REVEAL_LIMIT: raw, SEARCH_RATE_LIMIT_PER_MINUTE: "1000" });
    const res = await searchPOST(post({ icp: ICP }));
    expect(res.status).toBe(200);
    const body = await res.json();
    const shown = body.prospects.filter((p: { email: string | null }) => p.email !== null).length;
    expect(body.credits.freeRevealLimit).toBe(max);
    expect(shown).toBeLessThanOrEqual(max);
    if (max === 0) expect(JSON.stringify(body.prospects)).not.toMatch(/@[a-z0-9-]+\.example/);
    else {
      // Previews go only to fully qualified leads that have an email.
      const previewable = body.prospects.filter(
        (p: { eligibility: string; contact: string }) => p.eligibility === "eligible" && p.contact !== "none",
      ).length;
      expect(shown).toBe(Math.min(max, previewable));
      expect(body.credits.revealed).toBe(shown);
    }
  });

  it("rejects bad bodies with specific statuses", async () => {
    expect((await searchPOST(post("{not json"))).status).toBe(400);
    expect((await searchPOST(post({ icp: "short" }))).status).toBe(400);
    expect((await searchPOST(post({ icp: ICP, admin: true }))).status).toBe(400);
    expect((await searchPOST(post({ icp: ICP }, { "content-type": "application/x-www-form-urlencoded" }))).status).toBe(415);
    expect((await searchPOST(post({ icp: "x".repeat(20_000) }))).status).toBe(413);
  });

  it("enforces the body limit while streaming, even without Content-Length", async () => {
    const big = new TextEncoder().encode(JSON.stringify({ icp: "y".repeat(40_000) }));
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < big.length; i += 1024) c.enqueue(big.slice(i, i + 1024));
        c.close();
      },
    });
    const req = new Request("http://localhost/api/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await searchPOST(req)).status).toBe(413);
  });

  it("returns 503 (not demo data) when the live provider fails, and 200 demo_fallback only on opt-in", async () => {
    setEnv({
      ...envExample(),
      CONTACT_PROVIDER: "http",
      CONTACT_PROVIDER_URL: "https://provider.test/search",
      CONTACT_PROVIDER_API_KEY: "k",
      SEARCH_RATE_LIMIT_PER_MINUTE: "1000",
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("down", { status: 503 })));
    const res = await searchPOST(post({ icp: ICP }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatchObject({ code: "provider_unavailable", canUseDemo: true });
    expect(eventStore.summary().totals).toMatchObject({ search_failed: 1, search_completed: 0 });

    const optIn = await searchPOST(post({ icp: ICP, allowDemoFallback: true }));
    expect(optIn.status).toBe(200);
    expect((await optIn.json()).dataSource.kind).toBe("demo_fallback");
    expect(eventStore.summary().searches.demo).toBe(1);
    expect(eventStore.summary().searches.live).toBe(0);
  });

  it("accepts edited filters and still validates them", async () => {
    const ok = await searchPOST(post({ icp: ICP, filters: { jobTitles: ["CFO"], locations: ["India"] } }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).filters.jobTitles).toEqual(["CFO"]);
    expect((await searchPOST(post({ icp: ICP, filters: { jobTitles: "CFO" } }))).status).toBe(400);
    expect((await searchPOST(post({ icp: ICP, filters: { excludeTitles: ["Recruiter"] } }))).status).toBe(422);
  });

  it("rate-limits with the configured limit", async () => {
    setEnv({ ...envExample(), SEARCH_RATE_LIMIT_PER_MINUTE: "1", TRUST_PROXY_HEADERS: "true" });
    const ip = { "x-forwarded-for": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
    expect((await searchPOST(post({ icp: ICP }, ip))).status).toBe(200);
    expect((await searchPOST(post({ icp: ICP }, ip))).status).toBe(429);
  });
});

describe("events and metrics routes", () => {
  const event = (body: unknown) =>
    eventsPOST(new Request("http://localhost/api/events", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("records allowlisted events and rejects anything else", async () => {
    expect((await event({ name: "page_viewed", sessionId: "test_session_1", props: { viewport: "mobile" } })).status).toBe(204);
    expect((await event({ name: "page_viewed", sessionId: "test_session_1", props: { email: "x@y.z" } })).status).toBe(400);
    expect((await event({ name: "search_completed", sessionId: "test_session_1" })).status).toBe(400);
  });

  it("joins client events to the server-side search and its data source", async () => {
    const res = await searchPOST(post({ icp: ICP }));
    const { requestId } = await res.json();
    await event({ name: "upgrade_cta_viewed", sessionId: "test_session_1", props: { request_id: requestId, placement: "results_footer" } });
    await event({ name: "upgrade_cta_clicked", sessionId: "test_session_1", props: { request_id: requestId, placement: "results_footer" } });
    const s = eventStore.summary();
    expect(s.cohorts.demo.cta).toEqual({ viewedSessions: 1, clickedAfterViewSessions: 1, clickRate: 100 });
    expect(s.cohorts.live.cta.viewedSessions).toBe(0);
  });

  it.each([
    ["0", 0],
    ["4", 0],
    ["5", 1],
  ])("FREE_REVEAL_LIMIT=%s: exporting five qualified rows activates %s session(s)", async (limit, activated) => {
    setEnv({ ...envExample(), FREE_REVEAL_LIMIT: limit, SEARCH_RATE_LIMIT_PER_MINUTE: "1000" });
    const body = await (await searchPOST(post({ icp: ICP }))).json();
    const top5 = body.prospects.filter((p: { eligibility: string; contact: string }) => p.eligibility === "eligible" && p.contact !== "none").slice(0, 5);
    expect(top5).toHaveLength(5);
    await event({ name: "page_viewed", sessionId: "test_session_1" });
    await event({ name: "icp_submitted", sessionId: "test_session_1", props: { source: "typed" } });
    // Re-record the search after the earlier steps so the ordered funnel sees it in sequence.
    const again = await (await searchPOST(post({ icp: ICP }))).json();
    const res = await event({
      name: "shortlist_exported",
      sessionId: "test_session_1",
      props: { request_id: again.requestId, prospect_ids: top5.map((p: { id: string }) => p.id) },
    });
    expect(res.status).toBe(204);
    const demo = eventStore.summary().cohorts.demo.steps;
    expect(demo.find((x) => x.step === "shortlist_exported")!.sessions).toBe(1);
    expect(demo.find((x) => x.step === "activated")!.sessions).toBe(activated);
  });

  it("disables metrics in production without a token and requires the token when set", async () => {
    setEnv({ ...envExample(), NODE_ENV: "production", METRICS_TOKEN: "" });
    expect((await summaryGET(new Request("http://localhost/api/events/summary"))).status).toBe(404);
    setEnv({ ...envExample(), NODE_ENV: "production", METRICS_TOKEN: "s3cret" });
    expect((await summaryGET(new Request("http://localhost/api/events/summary"))).status).toBe(401);
    const ok = await summaryGET(new Request("http://localhost/api/events/summary", { headers: { authorization: "Bearer s3cret" } }));
    expect(ok.status).toBe(200);
  });

  it("never offers the upgrade link next to demo data", async () => {
    setEnv({ ...envExample(), UPGRADE_URL: "https://example.com/pricing" });
    const status = await (await statusGET()).json();
    expect(status.provider.isSynthetic).toBe(true);
    expect(status.upgradeUrl).toBeNull();
  });
});
