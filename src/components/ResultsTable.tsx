"use client";

import { Fragment, useState } from "react";
import type { Evidence } from "@/lib/scoring";
import type { ProspectResult } from "@/lib/search";
import { Badge, ScorePill, type Tone } from "@/components/ui";

function EmailCell({ p }: { p: ProspectResult }) {
  if (p.emailLocked) {
    return (
      <span className="inline-flex items-center gap-1.5 text-slate-500">
        <LockIcon />
        <span className="select-none rounded bg-slate-100 px-1.5 font-mono text-xs blur-[3px]" aria-hidden="true">
          name@company.com
        </span>
        <span className="sr-only">
          {p.eligibility === "eligible" ? "Email available, locked — requires credits" : "Email hidden: this lead doesn't fully match your criteria"}
        </span>
      </span>
    );
  }
  if (!p.email) return <span className="text-xs text-slate-400">No email on record</span>;
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate font-mono text-xs text-slate-800" title={p.email}>
        {p.email}
      </span>
      <span className="text-[11px] text-slate-500">{p.emailStatus === "verified" ? "Verified" : "Unverified"}</span>
    </span>
  );
}

function LockIcon() {
  return (
    <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M10 1a4.5 4.5 0 0 0-4.5 4.5V9H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-.5V5.5A4.5 4.5 0 0 0 10 1Zm3 8V5.5a3 3 0 1 0-6 0V9h6Z"
        clipRule="evenodd"
      />
    </svg>
  );
}

const EVIDENCE: Record<Evidence, { tone: Tone; label: string; bar: string }> = {
  match: { tone: "emerald", label: "Match", bar: "bg-emerald-500" },
  near: { tone: "amber", label: "Close", bar: "bg-amber-400" },
  unknown: { tone: "sky", label: "No data", bar: "bg-slate-300" },
  mismatch: { tone: "rose", label: "Miss", bar: "bg-slate-300" },
  unsupported: { tone: "slate", label: "Not scored", bar: "bg-slate-200" },
};

function Reasons({ p }: { p: ProspectResult }) {
  return (
    <div>
      <ul className="grid gap-2 sm:grid-cols-2">
        {p.reasons.map((r) => (
          <li key={r.factor} className="text-xs">
            <div className="flex items-baseline justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-slate-700">
                {r.factor}
                <span className="font-normal text-slate-400">{r.required ? "required" : "preferred"}</span>
              </span>
              <Badge tone={EVIDENCE[r.evidence].tone}>{EVIDENCE[r.evidence].label}</Badge>
            </div>
            {r.max > 0 && (
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-100">
                <div className={`h-full rounded-full ${EVIDENCE[r.evidence].bar}`} style={{ width: `${(100 * r.earned) / r.max}%` }} />
              </div>
            )}
            <p className="mt-1 text-slate-500">{r.detail}</p>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-[11px] text-slate-500">
        Fit score covers only the criteria you set. Contact availability (
        {p.contact === "verified" ? "verified email" : p.contact === "unverified" ? "unverified email" : "no email"}) is
        shown separately and does not change it.
      </p>
    </div>
  );
}

function RowFlags({ p, isSynthetic }: { p: ProspectResult; isSynthetic: boolean }) {
  return (
    <>
      {isSynthetic && (
        <Badge tone="amber" title="Fictional record generated for the demo">
          Demo
        </Badge>
      )}
      {p.unverified.length > 0 && (
        <Badge tone="sky" title={`No data on the record for: ${p.unverified.join(", ")}. No free preview.`}>
          Check {p.unverified.join(", ").toLowerCase()}
        </Badge>
      )}
      {p.partial.length > 0 && (
        <Badge tone="sky" title={`Close to, but not exactly, your required ${p.partial.join(", ").toLowerCase()}. No free preview.`}>
          Close {p.partial.join(", ").toLowerCase()}
        </Badge>
      )}
    </>
  );
}

function sizeLabel(p: ProspectResult): string | null {
  if (p.employeeCount != null) return `${p.employeeCount.toLocaleString("en-US")} emp.`;
  return p.companySize ? `${p.companySize} emp.` : null;
}

export function ResultsTable({
  prospects,
  isSynthetic,
  selected,
  onToggle,
  onExplain,
  disabled,
}: {
  prospects: ProspectResult[];
  isSynthetic: boolean;
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onExplain: (p: ProspectResult, rank: number) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (p: ProspectResult, rank: number) => {
    const next = open === p.id ? null : p.id;
    setOpen(next);
    if (next) onExplain(p, rank);
  };

  const checkbox = (p: ProspectResult) => (
    <input
      type="checkbox"
      checked={selected.has(p.id)}
      onChange={() => onToggle(p.id)}
      disabled={disabled}
      aria-label={`Add ${p.fullName} to shortlist`}
      className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
    />
  );

  return (
    <>
      {/* Desktop table */}
      <div className="hidden xl:block">
        <table className="w-full table-fixed text-left text-sm">
          <thead className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="w-10 px-4 py-2">
                <span className="sr-only">Shortlist</span>
              </th>
              <th scope="col" className="w-40 px-2 py-2 font-medium">Fit</th>
              <th scope="col" className="px-4 py-2 font-medium">Prospect</th>
              <th scope="col" className="px-4 py-2 font-medium">Company</th>
              <th scope="col" className="w-32 px-4 py-2 font-medium">Location</th>
              <th scope="col" className="w-52 px-4 py-2 font-medium">Contact</th>
              <th scope="col" className="w-20 px-4 py-2">
                <span className="sr-only">Details</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {prospects.map((p, i) => (
              <Fragment key={p.id}>
                <tr className={`align-top hover:bg-slate-50/60 ${selected.has(p.id) ? "bg-indigo-50/40" : ""}`}>
                  <td className="px-4 py-3">{checkbox(p)}</td>
                  <td className="px-2 py-3">
                    <ScorePill score={p.score} tier={p.tier} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="truncate font-medium text-slate-900" title={p.fullName}>
                      {p.fullName}
                    </div>
                    <div className="truncate text-xs text-slate-500" title={p.title}>
                      {p.title}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <RowFlags p={p} isSynthetic={isSynthetic} />
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="truncate text-slate-800">{p.company}</div>
                    <div className="truncate text-xs text-slate-500">{[p.industry, sizeLabel(p)].filter(Boolean).join(" · ")}</div>
                  </td>
                  <td className="truncate px-4 py-3 text-slate-700">{p.location ?? "—"}</td>
                  <td className="px-4 py-3">
                    <EmailCell p={p} />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => toggle(p, i + 1)}
                      aria-expanded={open === p.id}
                      aria-controls={`why-${p.id}`}
                      className="rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50 focus-visible:outline-2 focus-visible:outline-indigo-600"
                    >
                      {open === p.id ? "Hide" : "Why?"}
                    </button>
                  </td>
                </tr>
                {open === p.id && (
                  <tr id={`why-${p.id}`} className="bg-slate-50/80">
                    <td colSpan={7} className="px-4 py-4">
                      <Reasons p={p} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <ul className="divide-y divide-slate-100 xl:hidden">
        {prospects.map((p, i) => (
          <li key={p.id} className={`p-4 ${selected.has(p.id) ? "bg-indigo-50/40" : ""}`}>
            <div className="flex items-start gap-3">
              <div className="pt-0.5">{checkbox(p)}</div>
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-900">{p.fullName}</div>
                    <div className="truncate text-xs text-slate-500">{p.title}</div>
                    <div className="mt-0.5 truncate text-xs text-slate-500">
                      {[p.company, p.industry, p.location].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  <ScorePill score={p.score} tier={p.tier} />
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  <RowFlags p={p} isSynthetic={isSynthetic} />
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="min-w-0 text-sm">
                    <EmailCell p={p} />
                  </div>
                  <button
                    type="button"
                    onClick={() => toggle(p, i + 1)}
                    aria-expanded={open === p.id}
                    className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                  >
                    {open === p.id ? "Hide" : "Why this score?"}
                  </button>
                </div>
                {open === p.id && (
                  <div className="mt-3 rounded-lg bg-slate-50 p-3">
                    <Reasons p={p} />
                  </div>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
