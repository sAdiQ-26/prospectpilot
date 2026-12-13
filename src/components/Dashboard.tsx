"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { getSessionId, track } from "@/lib/analytics-client";
import { csvFilename, prospectsToCsv } from "@/lib/csv";
import { labelFor, toRawFilters, type RawFilters } from "@/lib/filters";
import type { ProspectResult, SearchResponse } from "@/lib/search";
import { FiltersPanel } from "@/components/FiltersPanel";
import { FunnelPanel } from "@/components/FunnelPanel";
import { ResultsTable } from "@/components/ResultsTable";
import { UpgradeCta } from "@/components/UpgradeCta";
import { Badge, Card, Spinner } from "@/components/ui";

const MAX_LEN = 1000;
const MIN_LEN = 10;
const SHORTLIST_TARGET = 5;
const EXAMPLES = [
  "VPs and Heads of Sales at B2B SaaS companies with 50-500 employees in the United States, excluding agencies",
  "CFOs at fintech companies in India",
  "Founders and CTOs of early-stage fintech startups in the UK, excluding recruiters",
];

interface Status {
  llmConfigured: boolean;
  provider: { id: string; label: string; isSynthetic: boolean };
  providerWarning: string | null;
  configWarnings: string[];
  freeRevealLimit: number;
  metricsInPage: boolean;
  upgradeUrl: string | null;
}

type SubmitSource = "typed" | "example" | "edited" | "relaxed" | "role_suggestion" | "demo_fallback";

interface SearchRequest {
  icp: string;
  filters?: RawFilters;
  allowDemoFallback?: boolean;
  source: SubmitSource;
}

interface ProviderDown {
  message: string;
  request: SearchRequest;
}

export function Dashboard() {
  const [icp, setIcp] = useState("");
  const [usedExample, setUsedExample] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerDown, setProviderDown] = useState<ProviderDown | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [relaxedFrom, setRelaxedFrom] = useState<{ label: string; before: number } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [examplesOpen, setExamplesOpen] = useState(true);
  const [funnelKey, setFunnelKey] = useState(0);
  const tracked = useRef(false);
  const inflight = useRef<AbortController | null>(null);
  const seq = useRef(0);
  const resultsHeading = useRef<HTMLHeadingElement>(null);

  const bumpFunnel = useCallback(() => setFunnelKey((k) => k + 1), []);

  useEffect(() => {
    if (!tracked.current) {
      tracked.current = true;
      const viewport = window.matchMedia("(max-width: 767px)").matches ? "mobile" : "desktop";
      void track("page_viewed", { viewport }).then(bumpFunnel);
    }
    fetch("/api/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [bumpFunnel]);

  // Move focus and scroll to the results once they arrive (mobile time-to-first-value).
  useEffect(() => {
    if (result && !loading) {
      resultsHeading.current?.focus({ preventScroll: true });
      resultsHeading.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [result, loading]);

  // Any failed or invalid submission removes the previous result and its actions,
  // so nothing can be exported or upgraded from criteria the user has moved away from.
  const clearResults = useCallback(() => {
    setResult(null);
    setSelected(new Set());
    setRelaxedFrom(null);
  }, []);

  const runSearch = useCallback(
    async (req: SearchRequest) => {
      inflight.current?.abort();
      const controller = new AbortController();
      inflight.current = controller;
      const mySeq = ++seq.current;

      setLoading(true);
      setError(null);
      setProviderDown(null);
      setAnnouncement("Searching…");
      void track("icp_submitted", { source: req.source });

      try {
        const res = await fetch("/api/search", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-session-id": getSessionId() },
          body: JSON.stringify({ icp: req.icp, filters: req.filters, allowDemoFallback: req.allowDemoFallback }),
          signal: controller.signal,
        });
        const body = await res.json().catch(() => null);
        if (mySeq !== seq.current) return; // a newer search superseded this one
        if (!res.ok) {
          clearResults();
          if (res.status === 503 && body?.error?.canUseDemo) {
            setProviderDown({ message: body.error.message, request: req });
          } else {
            setError(body?.error?.message ?? `Search failed (HTTP ${res.status}).`);
          }
          setAnnouncement("Search failed.");
          return;
        }
        const data = body as SearchResponse;
        setResult(data);
        setSelected(new Set());
        setExamplesOpen(false);
        if (req.source !== "relaxed") setRelaxedFrom(null);
        setAnnouncement(
          data.prospects.length
            ? `${data.stats.eligible} qualified lead${data.stats.eligible === 1 ? "" : "s"} found.`
            : "No leads met your required criteria.",
        );
      } catch (e) {
        if ((e as Error).name === "AbortError" || mySeq !== seq.current) return;
        clearResults();
        setError("Network error. Check your connection and try again.");
        setAnnouncement("Search failed.");
      } finally {
        if (mySeq === seq.current) {
          setLoading(false);
          bumpFunnel();
        }
      }
    },
    [bumpFunnel, clearResults],
  );

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const text = icp.trim();
    if (text.length < MIN_LEN) {
      // Cancel anything in flight and drop the previous result: it no longer matches what the user asked.
      inflight.current?.abort();
      seq.current++;
      setLoading(false);
      setProviderDown(null);
      clearResults();
      setError(`Describe your ideal customer in at least ${MIN_LEN} characters.`);
      setAnnouncement("Search not run.");
      return;
    }
    void runSearch({ icp: text, source: usedExample ? "example" : "typed" });
  }

  function applyFilters(raw: RawFilters, source: SubmitSource = "edited") {
    if (!result) return;
    void track("filters_edited", { request_id: result.requestId });
    void runSearch({ icp: icp.trim() || result.filters.summary, filters: raw, source });
  }

  function acceptRelaxation() {
    if (!result?.relaxation) return;
    const r = result.relaxation;
    void track("relaxation_accepted", { request_id: result.requestId, dimension: r.dimension });
    setRelaxedFrom({ label: r.label, before: result.stats.eligible });
    const raw = toRawFilters(result.filters);
    void runSearch({ icp: icp.trim() || result.filters.summary, filters: { ...raw, preferred: [...raw.preferred, r.dimension] }, source: "relaxed" });
  }

  function addRole(title: string) {
    if (!result) return;
    const raw = toRawFilters(result.filters);
    void runSearch({ icp: icp.trim() || result.filters.summary, filters: { ...raw, jobTitles: [...raw.jobTitles, title] }, source: "role_suggestion" });
  }

  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  function selectTop() {
    if (!result) return;
    const top = result.prospects.filter((p) => p.eligibility === "eligible").slice(0, SHORTLIST_TARGET);
    setSelected(new Set(top.map((p) => p.id)));
  }

  function exportShortlist() {
    if (!result || loading) return;
    const rows = result.prospects
      .map((p, i) => ({ ...p, rank: i + 1 }))
      .filter((p) => selected.has(p.id));
    if (!rows.length) return;
    const csv = prospectsToCsv(rows, { isSynthetic: result.dataSource.isSynthetic, providerLabel: result.dataSource.label });
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = csvFilename();
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    // The server works out how many of these were qualified and unlocked; the client only says which rows.
    void track("shortlist_exported", { request_id: result.requestId, prospect_ids: rows.map((r) => r.id) }).then(bumpFunnel);
  }

  const onExplain = useCallback(
    (_p: ProspectResult, rank: number) => {
      if (result) void track("lead_explained", { request_id: result.requestId, rank });
    },
    [result],
  );

  const selectedLocked = result ? result.prospects.filter((p) => selected.has(p.id) && (p.email === null || p.emailLocked)).length : 0;
  const isDemo = result ? result.dataSource.isSynthetic : (status?.provider.isSynthetic ?? true);
  const stale = loading && result !== null;

  return (
    <div className="min-h-full bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2">
            <div className="grid h-8 w-8 place-items-center rounded-lg bg-indigo-600 text-sm font-bold text-white" aria-hidden="true">
              P
            </div>
            <span className="text-base font-semibold text-slate-900">ProspectPilot</span>
          </div>
          {status && (
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge tone={status.llmConfigured ? "indigo" : "slate"}>ICP parsing: {status.llmConfigured ? "Claude" : "Rule-based"}</Badge>
              <Badge tone={isDemo ? "amber" : "emerald"}>
                {result
                  ? result.dataSource.kind === "demo_fallback"
                    ? "Data: demo (live provider failed)"
                    : result.dataSource.isSynthetic
                      ? "Data: synthetic demo"
                      : `Data: ${result.dataSource.label}`
                  : status.provider.isSynthetic
                    ? "Data: synthetic demo"
                    : `Data: ${status.provider.label}`}
              </Badge>
            </div>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:py-8">
        <div className="max-w-2xl">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
            Spend contact credits only on leads that fit.
          </h1>
          <p className="mt-2 text-sm text-slate-600 sm:text-base">
            Describe your ideal customer. ProspectPilot turns it into editable criteria, drops contacts that fail them,
            ranks the rest with the evidence behind every score, and lets you export a shortlist.
          </p>
        </div>

        <div className="mt-5 grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <div className="space-y-6">
            <Card className="p-4 sm:p-5">
              <form onSubmit={onSubmit} noValidate>
                <label htmlFor="icp" className="text-sm font-semibold text-slate-900">
                  Ideal customer profile
                </label>
                <textarea
                  id="icp"
                  value={icp}
                  onChange={(e) => {
                    setIcp(e.target.value.slice(0, MAX_LEN));
                    setUsedExample(false);
                  }}
                  rows={4}
                  placeholder="e.g. Marketing directors at fintech companies in London with 100-500 employees, excluding agencies"
                  className="mt-2 block w-full resize-y rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  aria-describedby="icp-help"
                />
                <div id="icp-help" className="mt-1 flex justify-between text-xs text-slate-500">
                  <span>Role, industry, size, location, exclusions. Say “ideally” for nice-to-haves.</span>
                  <span className="tabular-nums">
                    {icp.length}/{MAX_LEN}
                  </span>
                </div>

                <details className="mt-3" open={examplesOpen} onToggle={(e) => setExamplesOpen((e.target as HTMLDetailsElement).open)}>
                  <summary className="cursor-pointer text-xs font-medium text-slate-500">Try an example</summary>
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {EXAMPLES.map((ex) => (
                      <button
                        key={ex}
                        type="button"
                        onClick={() => {
                          setIcp(ex);
                          setUsedExample(true);
                        }}
                        className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-left text-xs text-slate-700 hover:border-indigo-300 hover:bg-indigo-50"
                      >
                        {ex}
                      </button>
                    ))}
                  </div>
                </details>

                <button
                  type="submit"
                  disabled={loading}
                  className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                >
                  {loading && <Spinner />}
                  {loading ? "Finding prospects…" : "Find prospects"}
                </button>
                {error && (
                  <p role="alert" className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
                    {error}
                  </p>
                )}
                {providerDown && (
                  <div role="alert" className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
                    {providerDown.message}
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void runSearch({ ...providerDown.request })}
                        className="rounded-md bg-white px-2.5 py-1 text-xs font-semibold text-rose-800 ring-1 ring-rose-200"
                      >
                        Retry live data
                      </button>
                      <button
                        type="button"
                        onClick={() => void runSearch({ ...providerDown.request, allowDemoFallback: true, source: "demo_fallback" })}
                        className="rounded-md px-2.5 py-1 text-xs font-medium text-rose-800 underline"
                      >
                        Show fictional demo data instead
                      </button>
                    </div>
                  </div>
                )}
              </form>
            </Card>
          </div>

          <div className="min-w-0 space-y-4">
            <p className="sr-only" aria-live="polite">
              {announcement}
            </p>

            {(isDemo || status?.configWarnings.length) && (
              <details className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
                <summary className="cursor-pointer">
                  <strong className="font-semibold">
                    {result?.dataSource.kind === "demo_fallback" ? "Demo data (live provider failed)" : isDemo ? "Demo mode: fictional people" : "Configuration warnings"}
                  </strong>
                </summary>
                <div className="mt-1 space-y-1 text-xs">
                  {isDemo && (
                    <p>
                      {result?.dataSource.notice ?? status?.providerWarning ?? "No live contact provider is configured."} Records are generated
                      locally; emails use the reserved <code>.example</code> domain and cannot be delivered.
                    </p>
                  )}
                  {status?.configWarnings.map((w) => <p key={w}>{w}</p>)}
                </div>
              </details>
            )}

            {!result && !loading && (
              <Card className="grid place-items-center p-8 text-center">
                <div className="max-w-sm">
                  <h2 className="text-sm font-semibold text-slate-900">No search yet</h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Describe who you sell to, or pick an example, then press <em>Find prospects</em>.
                  </p>
                </div>
              </Card>
            )}

            {loading && !result && (
              <Card className="p-5" aria-busy="true">
                <div className="space-y-3">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div key={i} className="h-10 animate-pulse rounded-md bg-slate-100" />
                  ))}
                </div>
              </Card>
            )}

            {result && (
              <div className={`space-y-4 ${stale ? "pointer-events-none opacity-50" : ""}`} aria-busy={stale}>
                {stale && <p className="text-xs font-medium text-slate-600">Previous results. Updating…</p>}
                <h2 ref={resultsHeading} tabIndex={-1} className="scroll-mt-4 text-base font-semibold text-slate-900 focus:outline-none">
                  {result.stats.eligible} qualified lead{result.stats.eligible === 1 ? "" : "s"}
                  {result.stats.unverified + result.stats.partial > 0 && (
                    <span className="font-normal text-slate-500"> + {result.stats.unverified + result.stats.partial} to check</span>
                  )}
                  <span className="block text-xs font-normal text-slate-500">
                    {result.stats.candidates} candidates checked · {result.stats.ineligible + result.stats.excluded} filtered out before spending credits
                  </span>
                </h2>

                <FiltersPanel
                  key={result.requestId}
                  filters={result.filters}
                  assumptions={result.assumptions}
                  warnings={result.warnings}
                  source={result.parseSource}
                  disabled={loading}
                  onApply={(raw) => applyFilters(raw)}
                />

                {relaxedFrom && (
                  <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900">
                    Made {relaxedFrom.label.toLowerCase()} a preference: {relaxedFrom.before} → {result.stats.eligible} qualified leads.
                    Exclusions still apply.
                  </p>
                )}

                {result.clarification && (
                  <Card className="border-sky-200 bg-sky-50 p-4">
                    <p className="text-sm text-sky-900">{result.clarification.question}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {result.clarification.suggestions.map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => addRole(s)}
                          className="rounded-full bg-white px-2.5 py-1 text-xs font-medium text-sky-800 ring-1 ring-sky-200 hover:bg-sky-100"
                        >
                          + {s}
                        </button>
                      ))}
                    </div>
                  </Card>
                )}

                {result.relaxation && (
                  <Card className="border-amber-200 bg-amber-50 p-4">
                    <p className="text-sm text-amber-900">
                      Only {result.relaxation.current} lead{result.relaxation.current === 1 ? "" : "s"} meet every required criterion.
                      Making <strong>{result.relaxation.label.toLowerCase()}</strong> a preference would qualify{" "}
                      {result.relaxation.projected} of the same candidates. Misses would lower the score instead of
                      removing the lead; exclusions stay enforced.
                    </p>
                    <button
                      type="button"
                      onClick={acceptRelaxation}
                      className="mt-2 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
                    >
                      Make {result.relaxation.label.toLowerCase()} a preference
                    </button>
                  </Card>
                )}

                <Card className="overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
                    <div className="text-xs text-slate-600">
                      <span className="font-semibold text-slate-900">Shortlist: {selected.size}</span> selected
                      {selectedLocked > 0 && ` (${selectedLocked} without a free email)`} ·{" "}
                      {result.credits.revealed} free email preview{result.credits.revealed === 1 ? "" : "s"}
                      {result.credits.locked > 0 && `, ${result.credits.locked} locked`}
                      {result.credits.heldReason && <span className="block text-sky-800">{result.credits.heldReason}</span>}
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={selectTop}
                        disabled={loading || result.stats.eligible === 0}
                        className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                      >
                        Select top {SHORTLIST_TARGET}
                      </button>
                      <button
                        type="button"
                        onClick={exportShortlist}
                        disabled={loading || selected.size === 0}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                      >
                        Export shortlist (CSV)
                      </button>
                    </div>
                  </div>
                  {result.prospects.length > 0 ? (
                    <ResultsTable
                      prospects={result.prospects}
                      isSynthetic={result.dataSource.isSynthetic}
                      selected={selected}
                      onToggle={toggle}
                      onExplain={onExplain}
                      disabled={loading}
                    />
                  ) : (
                    <p className="p-6 text-sm text-slate-600">
                      {result.outcome === "empty"
                        ? "The data source returned no candidates for these criteria."
                        : "No candidates met your required criteria. Edit the filters or accept the suggestion above."}
                    </p>
                  )}
                  {result.disqualified.length > 0 && (
                    <details className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">
                      <summary className="cursor-pointer">Why {result.stats.ineligible + result.stats.excluded} candidates were filtered out</summary>
                      <ul className="mt-1 space-y-0.5">
                        {result.disqualified.map((d) => (
                          <li key={d.reason}>
                            {d.count} × {d.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </Card>

                <UpgradeCta
                  locked={result.credits.purchasable}
                  revealed={result.credits.revealed}
                  upgradeUrl={status?.upgradeUrl ?? null}
                  requestId={result.requestId}
                  isDemo={result.dataSource.isSynthetic}
                  disabled={loading}
                />
              </div>
            )}

            {status?.metricsInPage && <FunnelPanel refreshKey={funnelKey} defaultCohort={isDemo ? "demo" : "live"} />}
          </div>
        </div>
      </main>

      <footer className="mx-auto max-w-7xl px-4 pb-8 text-xs text-slate-500 sm:px-6">
        Fit scores are rule-based estimates of how well a record matches your stated criteria. They are not predictions of
        reply or conversion. {labelFor("role")}, industry, location and size are required unless marked as preferences.
      </footer>
    </div>
  );
}
