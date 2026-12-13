import { describe, expect, it } from "vitest";
import { resolveSession, SESSION_IDLE_MS } from "@/lib/analytics-client";
import { ClientEventSchema, EventStore } from "@/lib/events";
import { RateLimiter, clientKey } from "@/lib/rate-limit";

const RID = "11111111-2222-3333-4444-555555555555";
const RID_DEMO = "99999999-2222-3333-4444-555555555555";
const ids = (n: number, prefix = "p") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
/** A search record: `results` prospect IDs returned, the first `revealed` of them with a free preview. */
const rec = (sessionId: string, cohort: "live" | "demo", outcome: string, results: number, revealed = results) => ({
  sessionId,
  cohort,
  outcome,
  resultIds: ids(results),
  revealedIds: ids(revealed),
});

describe("ClientEventSchema (per-event property allowlist)", () => {
  it("accepts well-formed events", () => {
    expect(ClientEventSchema.safeParse({ name: "page_viewed", sessionId: "abc12345", props: { viewport: "mobile" } }).success).toBe(true);
    expect(
      ClientEventSchema.safeParse({ name: "shortlist_exported", sessionId: "abc12345", props: { request_id: RID, prospect_ids: ["p1", "p2"] } })
        .success,
    ).toBe(true);
  });

  it("accepts relaxation of every dimension the app can suggest", () => {
    for (const dimension of ["role", "industry", "location", "companySize", "keywords"]) {
      expect(
        ClientEventSchema.safeParse({ name: "relaxation_accepted", sessionId: "abc12345", props: { request_id: RID, dimension } }).success,
      ).toBe(true);
    }
  });

  it.each([
    [{ name: "made_up", sessionId: "abc12345" }],
    [{ name: "page_viewed", sessionId: "short" }],
    [{ name: "page_viewed", sessionId: "abc12345", props: { email: "a@b.com" } }], // not allowlisted
    [{ name: "shortlist_exported", sessionId: "abc12345", props: { request_id: RID, count: 5, reachable: 5 } }], // counts are server-side only
    [{ name: "shortlist_exported", sessionId: "abc12345", props: { request_id: RID, prospect_ids: [] } }],
    [{ name: "shortlist_exported", sessionId: "abc12345", props: { request_id: RID, prospect_ids: ids(101) } }],
    [{ name: "upgrade_cta_clicked", sessionId: "abc12345", props: { request_id: "x" } }],
    [{ name: "search_completed", sessionId: "abc12345" }], // server-only
    [{ name: "page_viewed", sessionId: "abc12345", extra: 1 }],
  ])("rejects %o", (payload) => {
    expect(ClientEventSchema.safeParse(payload).success).toBe(false);
  });
});

function storeWithClock() {
  let t = 0;
  const store = new EventStore(1000, () => {}, () => ++t);
  return store;
}

describe("EventStore funnel", () => {
  it("counts a CTA click without an export as valid, with impressions as the denominator (was 400%)", () => {
    const store = storeWithClock();
    const sessions = ["sess_aaaa", "sess_bbbb", "sess_cccc", "sess_dddd"];
    sessions.forEach((s, i) => {
      store.record({ name: "page_viewed", sessionId: s });
      store.record({ name: "icp_submitted", sessionId: s, props: { source: "typed" } });
      store.recordSearch(`${RID.slice(0, -1)}${i}`, rec(s, "live", "results", 10), {});
      store.record({ name: "upgrade_cta_viewed", sessionId: s, props: { request_id: `${RID.slice(0, -1)}${i}`, placement: "results_footer" } });
      store.record({ name: "upgrade_cta_clicked", sessionId: s, props: { request_id: `${RID.slice(0, -1)}${i}`, placement: "results_footer" } });
    });
    // Only one session exports.
    store.record({ name: "shortlist_exported", sessionId: "sess_aaaa", props: { request_id: `${RID.slice(0, -1)}0`, prospect_ids: ids(3) } });

    const live = store.summary().cohorts.live;
    expect(live.steps.map((s) => s.sessions)).toEqual([4, 4, 4, 1, 0]);
    expect(live.steps.every((s) => s.conversionFromPrevious === null || s.conversionFromPrevious <= 100)).toBe(true);
    expect(live.cta).toEqual({ viewedSessions: 4, clickedAfterViewSessions: 4, clickRate: 100 });
  });

  it("keeps demo and empty searches out of live activation", () => {
    const store = storeWithClock();
    store.record({ name: "page_viewed", sessionId: "sess_demo" });
    store.record({ name: "icp_submitted", sessionId: "sess_demo", props: { source: "example" } });
    store.recordSearch(RID_DEMO, rec("sess_demo", "demo", "results", 10), {});
    store.record({ name: "shortlist_exported", sessionId: "sess_demo", props: { request_id: RID_DEMO, prospect_ids: ids(5) } });

    store.record({ name: "page_viewed", sessionId: "sess_empty" });
    store.record({ name: "icp_submitted", sessionId: "sess_empty", props: { source: "typed" } });
    store.recordSearch(RID, rec("sess_empty", "live", "empty", 0), {});

    const s = store.summary();
    expect(s.cohorts.live.steps.find((x) => x.step === "results_shown")!.sessions).toBe(0);
    expect(s.cohorts.live.steps.find((x) => x.step === "activated")!.sessions).toBe(0);
    expect(s.cohorts.demo.steps.find((x) => x.step === "activated")!.sessions).toBe(1);
    expect(s.searches).toMatchObject({ live: 1, demo: 1, empty: 1 });
  });

  it("does not count a CTA click that happened before any impression", () => {
    const store = storeWithClock();
    store.recordSearch(RID, rec("sess_aaaa", "live", "results", 5), {});
    store.record({ name: "upgrade_cta_clicked", sessionId: "sess_aaaa", props: { request_id: RID, placement: "results_footer" } });
    const cta = store.summary().cohorts.live.cta;
    expect(cta).toEqual({ viewedSessions: 0, clickedAfterViewSessions: 0, clickRate: null });
  });

  it("orders steps in time: an export before results doesn't count", () => {
    const store = storeWithClock();
    store.record({ name: "page_viewed", sessionId: "sess_aaaa" });
    store.record({ name: "icp_submitted", sessionId: "sess_aaaa", props: { source: "typed" } });
    store.recordSearch(RID, rec("sess_aaaa", "live", "no_eligible", 0), {});
    store.record({ name: "shortlist_exported", sessionId: "sess_aaaa", props: { request_id: RID, prospect_ids: ids(1) } });
    expect(store.summary().cohorts.live.steps.map((s) => s.sessions)).toEqual([1, 1, 0, 0, 0]);
  });

  it("does not join events that name another session's (or an unknown) request", () => {
    const store = storeWithClock();
    store.recordSearch(RID, rec("sess_owner", "live", "results", 5), {});
    const forged = store.record({ name: "shortlist_exported", sessionId: "sess_other", props: { request_id: RID, prospect_ids: ids(5) } });
    const unknown = store.record({ name: "upgrade_cta_clicked", sessionId: "sess_other", props: { request_id: RID_DEMO, placement: "results_footer" } });
    expect(forged.joined).toBe(false);
    expect(unknown.joined).toBe(false);
    expect(store.summary().unjoinedEvents).toBe(2);
    // An unjoined export carries no credit at all.
    expect(forged.props).toMatchObject({ count: 0, unlocked: 0 });
  });

  it("counts only IDs the search returned, each once, and never stores the IDs", () => {
    const store = storeWithClock();
    store.recordSearch(RID, rec("sess_aaaa", "live", "results", 3), {});
    const e = store.record({
      name: "shortlist_exported",
      sessionId: "sess_aaaa",
      props: { request_id: RID, prospect_ids: ["p0", "p0", "p1", "p2", "p2", "made-up", "p9"] },
    });
    expect(e.props).toEqual({ request_id: RID, count: 3, unlocked: 3, locked: 0, unknown_ids: 2 });
    expect(JSON.stringify(e.props)).not.toContain("made-up");
  });

  it("caps memory usage", () => {
    const store = new EventStore(3, () => {});
    for (let i = 0; i < 10; i++) store.record({ name: "page_viewed", sessionId: `session_${i}` });
    expect(store.summary().totals.page_viewed).toBe(3);
  });
});

describe("session attribution", () => {
  it("keeps the session within 30 minutes of activity and starts a new one after", () => {
    const stored = JSON.stringify({ id: "sessionabc123", last: 1_000 });
    expect(resolveSession(stored, 1_000 + SESSION_IDLE_MS - 1, () => "new_session_1").id).toBe("sessionabc123");
    expect(resolveSession(stored, 1_000 + SESSION_IDLE_MS, () => "new_session_1").id).toBe("new_session_1");
    expect(resolveSession("garbage", 5, () => "new_session_2").id).toBe("new_session_2");
    expect(resolveSession(null, 5, () => "new_session_3").id).toBe("new_session_3");
  });
});

describe("RateLimiter", () => {
  it("allows up to the limit per window, then blocks until reset", () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    expect(rl.check("ip").allowed).toBe(true);
    expect(rl.check("ip").allowed).toBe(true);
    const blocked = rl.check("ip");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(1);
    expect(rl.check("other-ip").allowed).toBe(true);
    now = 1000;
    expect(rl.check("ip").allowed).toBe(true);
  });

  it("accepts a per-call limit", () => {
    const rl = new RateLimiter(100, 1000, () => 0);
    expect(rl.check("k", 1).allowed).toBe(true);
    expect(rl.check("k", 1).allowed).toBe(false);
  });

  it("ignores spoofable forwarding headers unless the proxy is trusted", () => {
    const h = new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" });
    expect(clientKey(h, false)).toBe("shared");
    expect(clientKey(h, true)).toBe("1.2.3.4");
  });
});

describe("activation: distinct, fully qualified rows with unlocked emails, computed server-side", () => {
  function activated(results: number, revealed: number, exported: string[]) {
    const store = storeWithClock();
    store.record({ name: "page_viewed", sessionId: "sess_aaaa" });
    store.record({ name: "icp_submitted", sessionId: "sess_aaaa", props: { source: "typed" } });
    store.recordSearch(RID, rec("sess_aaaa", "live", "results", results, revealed), {});
    const e = store.record({ name: "shortlist_exported", sessionId: "sess_aaaa", props: { request_id: RID, prospect_ids: exported } });
    const steps = store.summary().cohorts.live.steps;
    return { e, exported: steps[3].sessions, activated: steps[4].sessions };
  }

  it("0 unlocked (free previews set to zero): five locked rows export, but don't activate", () => {
    const r = activated(6, 0, ids(5));
    expect(r.e.props).toMatchObject({ count: 5, unlocked: 0, locked: 5 });
    expect([r.exported, r.activated]).toEqual([1, 0]);
  });

  it("4 unlocked + 1 locked does not activate", () => {
    const r = activated(10, 4, ids(5));
    expect(r.e.props).toMatchObject({ count: 5, unlocked: 4, locked: 1 });
    expect(r.activated).toBe(0);
  });

  it("5 unlocked activates", () => {
    const r = activated(10, 5, ids(5));
    expect(r.e.props).toMatchObject({ count: 5, unlocked: 5, locked: 0 });
    expect(r.activated).toBe(1);
  });

  it("repeating 4 unlocked IDs can't reach 5", () => {
    expect(activated(10, 4, [...ids(4), ...ids(4)]).activated).toBe(0);
  });

  it("revealed IDs are bounded by what the search returned", () => {
    const store = storeWithClock();
    store.recordSearch(RID, { sessionId: "sess_aaaa", cohort: "live", outcome: "results", resultIds: ids(2), revealedIds: ids(9) }, {});
    const e = store.record({ name: "shortlist_exported", sessionId: "sess_aaaa", props: { request_id: RID, prospect_ids: ids(9) } });
    expect(e.props).toMatchObject({ count: 2, unlocked: 2, unknown_ids: 7 });
  });
});
