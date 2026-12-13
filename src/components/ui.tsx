import type { ReactNode } from "react";
import type { Tier } from "@/lib/scoring";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-xl border border-slate-200 bg-white shadow-sm ${className}`}>{children}</section>
  );
}

type Tone = "slate" | "indigo" | "amber" | "emerald" | "rose" | "sky";
const TONES: Record<Tone, string> = {
  slate: "bg-slate-100 text-slate-700 ring-slate-200",
  indigo: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  amber: "bg-amber-50 text-amber-800 ring-amber-200",
  emerald: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  rose: "bg-rose-50 text-rose-700 ring-rose-200",
  sky: "bg-sky-50 text-sky-700 ring-sky-200",
};

export function Badge({ children, tone = "slate", title }: { children: ReactNode; tone?: Tone; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

const TIER_STYLE: Record<Tier, { tone: Tone; label: string }> = {
  hot: { tone: "emerald", label: "Strong fit" },
  warm: { tone: "amber", label: "Partial fit" },
  cold: { tone: "slate", label: "Weak fit" },
  ineligible: { tone: "rose", label: "Ineligible" },
  excluded: { tone: "rose", label: "Excluded" },
};

export function ScorePill({ score, tier }: { score: number; tier: Tier }) {
  const style = TIER_STYLE[tier];
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 text-right font-mono text-sm font-semibold tabular-nums text-slate-900" aria-label={`Fit score ${score} of 100`}>
        {score}
      </span>
      <Badge tone={style.tone}>{style.label}</Badge>
    </div>
  );
}

export type { Tone };

export function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`animate-spin ${className}`} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="4" />
      <path d="M22 12a10 10 0 0 0-10-10" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
    </svg>
  );
}
