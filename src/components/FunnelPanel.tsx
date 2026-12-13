"use client";

import { useEffect, useState } from "react";
import type { CohortFunnel, DataSourceCohort, FunnelSummary } from "@/lib/events";
import { Card } from "@/components/ui";

const STEP_LABELS: Record<string, string> = {
  page_viewed: "Visited",
  icp_submitted: "Submitted ICP",
  results_shown: "Got qualified leads",
  shortlist_exported: "Exported a shortlist",
  activated: "Exported ≥ 5 qualified, unlocked",
};

function CohortView({ funnel }: { funnel: CohortFunnel }) {
  const max = Math.max(1, ...funnel.steps.map((f) => f.sessions));
  return (
    <>
      <ol className="mt-3 space-y-2.5">
        {funnel.steps.map((f) => (
          <li key={f.step} className="grid grid-cols-[8.5rem_1fr_auto] items-center gap-3 text-xs sm:grid-cols-[10rem_1fr_6rem]">
            <span className="truncate text-slate-700">{STEP_LABELS[f.step] ?? f.step}</span>
            <span className="h-2 overflow-hidden rounded-full bg-slate-100">
              <span className="block h-full rounded-full bg-indigo-500 transition-[width] duration-500" style={{ width: `${(100 * f.sessions) / max}%` }} />
            </span>
            <span className="text-right font-mono tabular-nums text-slate-600">
              {f.sessions}
              {f.conversionFromPrevious !== null && <span className="ml-1 text-slate-400">({f.conversionFromPrevious}%)</span>}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-xs text-slate-600">
        Upgrade CTA: {funnel.cta.clickedAfterViewSessions} of {funnel.cta.viewedSessions} sessions that saw it clicked
        {funnel.cta.clickRate !== null ? ` (${funnel.cta.clickRate}%)` : ""}.
      </p>
    </>
  );
}

/**
 * Instrumentation check for the experiment funnel. Only rendered in local
 * development (production metrics need METRICS_TOKEN and are not exposed to
 * the browser).
 */
export function FunnelPanel({ refreshKey, defaultCohort }: { refreshKey: number; defaultCohort: DataSourceCohort }) {
  const [data, setData] = useState<FunnelSummary | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const [cohort, setCohort] = useState<DataSourceCohort | null>(null);
  const active = cohort ?? defaultCohort;

  useEffect(() => {
    const controller = new AbortController();
    // Small delay so fire-and-forget events have landed before we read counts.
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/api/events/summary", { signal: controller.signal, cache: "no-store" });
        if (!res.ok) return setState("error");
        setData(await res.json());
        setState("ok");
      } catch (e) {
        if ((e as Error).name !== "AbortError") setState("error");
      }
    }, 400);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
  }, [refreshKey]);

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">Experiment funnel (dev only)</h2>
        <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs" role="group" aria-label="Data source cohort">
          {(["live", "demo"] as const).map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCohort(c)}
              aria-pressed={active === c}
              className={`rounded-md px-2 py-1 ${active === c ? "bg-white font-semibold text-slate-900 shadow-sm" : "text-slate-600"}`}
            >
              {c === "live" ? "Live data" : "Demo data"}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-xs text-slate-500">
        Ordered, unique-session counts on this server instance; resets on restart. Instrumentation check, not experiment
        results.
      </p>
      {state === "error" && <p className="mt-4 text-sm text-rose-700">Could not load metrics.</p>}
      {state === "loading" && !data && <p className="mt-4 text-sm text-slate-500">Loading…</p>}
      {data && <CohortView funnel={data.cohorts[active]} />}
      {data && data.unjoinedEvents > 0 && (
        <p className="mt-2 text-[11px] text-slate-400">{data.unjoinedEvents} event(s) could not be joined to a search and were not counted.</p>
      )}
    </Card>
  );
}
