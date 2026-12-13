import { z } from "zod";
import { DIMENSIONS } from "@/lib/filters";

/**
 * Conversion-event tracking with experiment-safe aggregation.
 *
 * - Outcome events (search_completed / search_failed) are recorded by the
 *   server only, with the data source (live / demo) and outcome attached.
 * - Client events are validated against a per-event property allowlist.
 *   Events about a result carry its request_id and are joined to the
 *   server-side search record; events that can't be joined (unknown request
 *   or another session's request) are kept in the log but never counted in
 *   a funnel.
 * - Shortlist exports send the exported prospect IDs, never counts. The
 *   server intersects them with the IDs that search actually returned and
 *   revealed, and stores only the resulting counts: distinct qualified rows
 *   with an unlocked email ("unlocked") vs rows exported without one
 *   ("locked"). The client can't inflate activation.
 * - Funnels are ordered per session (a step only counts if it happened after
 *   the previous step), so every conversion rate is ≤ 100%, and they are
 *   split by data source so demo traffic can't inflate live activation.
 *
 * Events are written to stdout as JSON lines and aggregated in memory per
 * server instance (resets on restart). See README for a production backend.
 */

export const EVENT_NAMES = [
  "page_viewed",
  "icp_submitted",
  "search_completed",
  "search_failed",
  "filters_edited",
  "relaxation_accepted",
  "lead_explained",
  "shortlist_exported",
  "upgrade_cta_viewed",
  "upgrade_cta_clicked",
] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export const SERVER_ONLY_EVENTS: ReadonlySet<EventName> = new Set(["search_completed", "search_failed"]);

const requestId = z.string().regex(/^[a-zA-Z0-9-]{8,64}$/);
const placement = z.enum(["results_footer", "credits_banner"]);
const count = z.number().int().min(0).max(1000);
/** Prospect IDs as the provider issued them (ProspectSchema allows up to 100 chars). */
const prospectIds = z.array(z.string().min(1).max(100).regex(/^[^\u0000-\u001f]+$/)).min(1).max(100);

/** Allowed properties per client event. Anything else is rejected. */
const CLIENT_PROPS = {
  page_viewed: z.object({ viewport: z.enum(["mobile", "desktop"]).optional() }).strict(),
  icp_submitted: z.object({ source: z.enum(["typed", "example", "edited", "relaxed", "role_suggestion", "demo_fallback"]) }).strict(),
  filters_edited: z.object({ request_id: requestId }).strict(),
  relaxation_accepted: z.object({ request_id: requestId, dimension: z.enum(DIMENSIONS) }).strict(),
  lead_explained: z.object({ request_id: requestId, rank: count }).strict(),
  shortlist_exported: z.object({ request_id: requestId, prospect_ids: prospectIds }).strict(),
  upgrade_cta_viewed: z.object({ request_id: requestId, placement }).strict(),
  upgrade_cta_clicked: z.object({ request_id: requestId, placement }).strict(),
} as const;
type ClientEventName = keyof typeof CLIENT_PROPS;

const SESSION_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export const ClientEventSchema = z
  .object({
    name: z.enum(EVENT_NAMES),
    sessionId: z.string().regex(SESSION_RE, "sessionId must be 8-64 URL-safe characters"),
    props: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    if (SERVER_ONLY_EVENTS.has(e.name)) {
      ctx.addIssue({ code: "custom", message: "This event is recorded server-side." });
      return;
    }
    const schema = CLIENT_PROPS[e.name as ClientEventName];
    const r = schema.safeParse(e.props ?? {});
    if (!r.success) ctx.addIssue({ code: "custom", message: `Invalid props for ${e.name}: ${r.error.issues[0]?.message}` });
  });

export type Props = Record<string, string | number | boolean | null | string[]>;
export interface EventInput {
  name: EventName;
  sessionId: string;
  props?: Props;
}

export type DataSourceCohort = "live" | "demo";

export interface StoredEvent extends EventInput {
  at: number;
  origin: "client" | "server";
  /** Data source of the search this event refers to, when it could be joined. */
  cohort: DataSourceCohort | null;
  /** False when the event names a request that is unknown or belongs to another session. */
  joined: boolean;
}

export interface SearchRecord {
  sessionId: string;
  cohort: DataSourceCohort;
  outcome: string;
  /** IDs of the prospects the search returned, in order. */
  resultIds: readonly string[];
  /** IDs whose email was revealed as a free preview (fully qualified leads only). */
  revealedIds: readonly string[];
}

interface StoredSearch {
  sessionId: string;
  cohort: DataSourceCohort;
  results: ReadonlySet<string>;
  revealed: ReadonlySet<string>;
}

export const FUNNEL_STEPS = ["page_viewed", "icp_submitted", "results_shown", "shortlist_exported", "activated"] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

export const ACTIVATION_MIN_CONTACTS = 5;

export interface CohortFunnel {
  steps: { step: FunnelStep; sessions: number; conversionFromPrevious: number | null }[];
  cta: { viewedSessions: number; clickedAfterViewSessions: number; clickRate: number | null };
}

export interface FunnelSummary {
  since: string;
  sessions: number;
  totals: Record<EventName, number>;
  unjoinedEvents: number;
  searches: { live: number; demo: number; failed: number; empty: number; noEligible: number };
  cohorts: Record<DataSourceCohort, CohortFunnel>;
  definitions: Record<FunnelStep | "cta_click_rate", string>;
}

const DEFINITIONS: FunnelSummary["definitions"] = {
  page_viewed: "Sessions that loaded the app.",
  icp_submitted: "…that then submitted an ICP.",
  results_shown: "…that then received at least one qualifying lead from this data source.",
  shortlist_exported: "…that then exported a shortlist from those results.",
  activated: `…that exported at least ${ACTIVATION_MIN_CONTACTS} distinct, fully qualified leads with unlocked emails from one search (counted server-side).`,
  cta_click_rate: "Sessions that clicked the upgrade CTA after it was actually visible ÷ sessions that saw it.",
};

const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

export class EventStore {
  private events: StoredEvent[] = [];
  private searches = new Map<string, StoredSearch>();
  private readonly startedAt = new Date().toISOString();

  constructor(
    private readonly maxEvents = 5000,
    private readonly sink: (line: string) => void = (line) => console.log(line),
    private readonly now: () => number = Date.now,
  ) {}

  /** Server-side record of a search, used to join client events to their data source. */
  recordSearch(id: string, rec: SearchRecord, props: Props): StoredEvent {
    this.searches.set(id, {
      sessionId: rec.sessionId,
      cohort: rec.cohort,
      results: new Set(rec.resultIds),
      revealed: new Set(rec.revealedIds.filter((x) => rec.resultIds.includes(x))),
    });
    if (this.searches.size > this.maxEvents) {
      const oldest = this.searches.keys().next().value;
      if (oldest !== undefined) this.searches.delete(oldest);
    }
    return this.push(
      { name: "search_completed", sessionId: rec.sessionId, props: { ...props, outcome: rec.outcome, request_id: id } },
      "server",
      rec.cohort,
      true,
    );
  }

  record(event: EventInput, origin: StoredEvent["origin"] = "client"): StoredEvent {
    const rid = typeof event.props?.request_id === "string" ? event.props.request_id : null;
    let cohort: DataSourceCohort | null = null;
    let joined = true;
    if (rid !== null && origin === "client") {
      const s = this.searches.get(rid);
      joined = Boolean(s && s.sessionId === event.sessionId);
      cohort = joined && s ? s.cohort : null;
    }
    if (event.name === "shortlist_exported") {
      // Replace the submitted IDs with server-computed counts; IDs are not stored or logged.
      const ids = Array.isArray(event.props?.prospect_ids) ? new Set(event.props.prospect_ids) : new Set<string>();
      const s = joined && rid !== null ? this.searches.get(rid) : undefined;
      const inResults = s ? [...ids].filter((x) => s.results.has(x)) : [];
      const unlocked = s ? inResults.filter((x) => s.revealed.has(x)).length : 0;
      event = {
        ...event,
        props: {
          request_id: rid,
          count: inResults.length,
          unlocked,
          locked: inResults.length - unlocked,
          unknown_ids: ids.size - inResults.length,
        },
      };
    }
    return this.push(event, origin, cohort, joined);
  }

  private push(event: EventInput, origin: StoredEvent["origin"], cohort: DataSourceCohort | null, joined: boolean) {
    const stored: StoredEvent = { ...event, props: event.props ?? {}, at: this.now(), origin, cohort, joined };
    this.events.push(stored);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    this.sink(JSON.stringify({ type: "analytics_event", ...stored, at: new Date(stored.at).toISOString() }));
    return stored;
  }

  summary(): FunnelSummary {
    const totals = Object.fromEntries(EVENT_NAMES.map((n) => [n, 0])) as Record<EventName, number>;
    const bySession = new Map<string, StoredEvent[]>();
    let unjoined = 0;
    const searches = { live: 0, demo: 0, failed: 0, empty: 0, noEligible: 0 };
    for (const e of this.events) {
      totals[e.name]++;
      if (!e.joined) {
        unjoined++;
        continue;
      }
      if (e.name === "search_completed") {
        if (e.cohort) searches[e.cohort]++;
        if (e.props?.outcome === "empty") searches.empty++;
        if (e.props?.outcome === "no_eligible") searches.noEligible++;
      }
      if (e.name === "search_failed") searches.failed++;
      const list = bySession.get(e.sessionId) ?? [];
      list.push(e);
      bySession.set(e.sessionId, list);
    }

    const cohorts = {
      live: this.cohortFunnel(bySession, "live"),
      demo: this.cohortFunnel(bySession, "demo"),
    };
    return { since: this.startedAt, sessions: bySession.size, totals, unjoinedEvents: unjoined, searches, cohorts, definitions: DEFINITIONS };
  }

  private cohortFunnel(bySession: Map<string, StoredEvent[]>, cohort: DataSourceCohort): CohortFunnel {
    const reached = FUNNEL_STEPS.map(() => 0);
    let viewed = 0;
    let clickedAfterView = 0;

    const matchers: ((e: StoredEvent) => boolean)[] = [
      (e) => e.name === "page_viewed",
      (e) => e.name === "icp_submitted",
      (e) => e.name === "search_completed" && e.cohort === cohort && e.props?.outcome === "results",
      (e) => e.name === "shortlist_exported" && e.cohort === cohort && Number(e.props?.count ?? 0) > 0,
      (e) =>
        e.name === "shortlist_exported" && e.cohort === cohort && Number(e.props?.unlocked ?? 0) >= ACTIVATION_MIN_CONTACTS,
    ];

    for (const events of bySession.values()) {
      const sorted = [...events].sort((a, b) => a.at - b.at);
      // Ordered funnel: each step must occur at or after the previous step's first occurrence.
      let since = -Infinity;
      for (let i = 0; i < matchers.length; i++) {
        const hit = sorted.find((e) => e.at >= since && matchers[i](e));
        if (!hit) break;
        reached[i]++;
        since = hit.at;
      }
      const firstView = sorted.find((e) => e.name === "upgrade_cta_viewed" && e.cohort === cohort);
      if (firstView) {
        viewed++;
        if (sorted.some((e) => e.name === "upgrade_cta_clicked" && e.cohort === cohort && e.at >= firstView.at)) clickedAfterView++;
      }
    }
    return {
      steps: FUNNEL_STEPS.map((step, i) => ({
        step,
        sessions: reached[i],
        conversionFromPrevious: i === 0 ? null : pct(reached[i], reached[i - 1]),
      })),
      cta: { viewedSessions: viewed, clickedAfterViewSessions: clickedAfterView, clickRate: pct(clickedAfterView, viewed) },
    };
  }

  clear(): void {
    this.events = [];
    this.searches.clear();
  }
}

// One store per server process. `globalThis` keeps it across dev hot reloads.
const g = globalThis as unknown as { __prospectPilotEventsV2?: EventStore };
export const eventStore: EventStore = (g.__prospectPilotEventsV2 ??= new EventStore());
