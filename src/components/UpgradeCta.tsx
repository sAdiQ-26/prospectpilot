"use client";

import { useEffect, useRef, useState } from "react";
import { track } from "@/lib/analytics-client";

/**
 * Conversion CTA for additional contact credits.
 *
 * - An impression is recorded only when at least half of the CTA has actually
 *   been on screen (IntersectionObserver), once per result set.
 * - Live data + UPGRADE_URL: the click opens the credits page (UTM-tagged).
 * - Live data without UPGRADE_URL: an honest "fake door" that records demand.
 * - Demo data: never links to a purchase page (there is nothing real to buy
 *   on fictional records); it asks whether the user WOULD buy credits for
 *   live data, and the click is recorded in the demo cohort only.
 */
export function UpgradeCta({
  locked,
  revealed,
  upgradeUrl,
  requestId,
  isDemo,
  disabled,
}: {
  locked: number;
  revealed: number;
  upgradeUrl: string | null;
  requestId: string;
  isDemo: boolean;
  disabled?: boolean;
}) {
  // Remember which result set the click belonged to, so a new search resets the message.
  const [clickedFor, setClickedFor] = useState<string | null>(null);
  const clicked = clickedFor === requestId;
  const ref = useRef<HTMLDivElement>(null);
  const viewedFor = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || locked <= 0 || disabled || viewedFor.current === requestId) return;
    if (typeof IntersectionObserver === "undefined") return; // no reliable impression signal: record none
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting && e.intersectionRatio >= 0.5) && viewedFor.current !== requestId) {
          viewedFor.current = requestId;
          void track("upgrade_cta_viewed", { request_id: requestId, placement: "results_footer" });
          observer.disconnect();
        }
      },
      { threshold: [0.5] },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [locked, requestId, disabled]);

  if (locked <= 0) return null;

  const safeUrl = !isDemo && upgradeUrl && /^https:\/\//i.test(upgradeUrl) ? upgradeUrl : null;

  const onClick = () => {
    void track("upgrade_cta_clicked", { request_id: requestId, placement: "results_footer" });
    if (safeUrl) {
      const url = new URL(safeUrl);
      url.searchParams.set("utm_source", "prospectpilot");
      url.searchParams.set("utm_medium", "product");
      url.searchParams.set("utm_campaign", "contact_credits");
      window.open(url.toString(), "_blank", "noopener,noreferrer");
    }
    setClickedFor(requestId);
  };

  return (
    <div ref={ref} className="rounded-xl border border-indigo-200 bg-gradient-to-br from-indigo-50 to-white p-5" data-testid="upgrade-cta">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            {isDemo ? "Would you pay to unlock leads like these?" : `Unlock ${locked} more email${locked === 1 ? "" : "s"}`}
          </h3>
          <p className="mt-1 text-sm text-slate-600">
            {isDemo
              ? `These are fictional demo records, so there is nothing to buy here. With live data, your free preview covers the top ${revealed} qualified leads; credits unlock the other ${locked}.`
              : `Your free preview revealed the top ${revealed} qualified leads. Credits unlock the other ${locked}, and are never spent on leads that fail your required criteria.`}
          </p>
        </div>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          className="shrink-0 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-indigo-500 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
        >
          {isDemo ? "Yes, I'd buy credits" : "Get more credits"}
        </button>
      </div>
      {clicked && (
        <p role="status" className="mt-4 rounded-lg bg-white p-3 text-sm text-slate-700 ring-1 ring-slate-200">
          {safeUrl
            ? "Opened the credits page in a new tab."
            : isDemo
              ? "Thanks. Your answer was recorded anonymously as demo interest (it is not counted as a live conversion). Nothing was charged."
              : "Thanks for your interest. Credit purchases aren't connected yet, so nothing was charged. Your click was recorded anonymously to measure demand."}
        </p>
      )}
    </div>
  );
}
