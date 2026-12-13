"use client";

import { useState, type KeyboardEvent } from "react";
import {
  DIMENSIONS,
  formatRange,
  labelFor,
  toRawFilters,
  type Dimension,
  type RawFilters,
  type SearchFilters,
} from "@/lib/filters";
import type { ParseSource } from "@/lib/icp/parse";
import { Badge, Card } from "@/components/ui";

type ListKey =
  | "jobTitles"
  | "industries"
  | "locations"
  | "keywords"
  | "preferLocations"
  | "preferIndustries"
  | "excludeTitles"
  | "excludeIndustries"
  | "excludeLocations"
  | "excludeCompanies"
  | "excludeKeywords";

const INCLUDE_FIELDS: { key: ListKey; label: string; placeholder: string }[] = [
  { key: "jobTitles", label: "Job titles", placeholder: "e.g. CFO" },
  { key: "industries", label: "Industries", placeholder: "e.g. Fintech" },
  { key: "locations", label: "Locations", placeholder: "e.g. Berlin" },
  { key: "keywords", label: "Signals (e.g. technologies)", placeholder: "e.g. HubSpot" },
  { key: "preferLocations", label: "Preferred locations (bonus only)", placeholder: "e.g. Bangalore" },
  { key: "preferIndustries", label: "Preferred industries (bonus only)", placeholder: "e.g. SaaS" },
];
const EXCLUDE_FIELDS: { key: ListKey; label: string; placeholder: string }[] = [
  { key: "excludeTitles", label: "Exclude titles", placeholder: "e.g. Recruiter" },
  { key: "excludeIndustries", label: "Exclude industries", placeholder: "e.g. Marketing Agency" },
  { key: "excludeLocations", label: "Exclude locations", placeholder: "e.g. Germany" },
  { key: "excludeCompanies", label: "Exclude companies", placeholder: "e.g. Acme" },
  { key: "excludeKeywords", label: "Exclude keywords", placeholder: "e.g. consultant" },
];

const SOURCE_LABEL: Record<ParseSource, { tone: "indigo" | "slate" | "sky"; text: string; title: string }> = {
  llm: { tone: "indigo", text: "Parsed by AI", title: "Filters extracted by Claude and validated server-side" },
  heuristic: { tone: "slate", text: "Rule-based parser", title: "Filters extracted by the deterministic parser" },
  edited: { tone: "sky", text: "Edited by you", title: "Filters you edited" },
};

function ChipList({ values, onRemove, tone = "slate" }: { values: string[]; onRemove?: (v: string) => void; tone?: "slate" | "rose" }) {
  return (
    <>
      {values.map((v) => (
        <Badge key={v} tone={tone}>
          {v}
          {onRemove && (
            <button
              type="button"
              onClick={() => onRemove(v)}
              className="-mr-1 ml-0.5 rounded-full px-1 text-current opacity-60 hover:opacity-100"
              aria-label={`Remove ${v}`}
            >
              ×
            </button>
          )}
        </Badge>
      ))}
    </>
  );
}

function ListEditor({
  label,
  values,
  placeholder,
  tone,
  onChange,
}: {
  label: string;
  values: string[];
  placeholder: string;
  tone?: "slate" | "rose";
  onChange: (next: string[]) => void;
}) {
  const [text, setText] = useState("");
  const add = () => {
    const v = text.trim();
    if (v && !values.some((x) => x.toLowerCase() === v.toLowerCase()) && values.length < 10) onChange([...values, v.slice(0, 60)]);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      add();
    }
  };
  const id = `f-${label.replace(/\W+/g, "-").toLowerCase()}`;
  return (
    <div>
      <label htmlFor={id} className="text-xs font-medium text-slate-600">
        {label}
      </label>
      <div className="mt-1 flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-200 bg-white p-1.5">
        <ChipList values={values} tone={tone} onRemove={(v) => onChange(values.filter((x) => x !== v))} />
        <input
          id={id}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          onBlur={add}
          placeholder={values.length ? "" : placeholder}
          className="min-w-[6rem] flex-1 bg-transparent px-1 py-0.5 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none"
        />
      </div>
    </div>
  );
}

/**
 * Filter summary with an inline editor. Edits are sent back to the server,
 * which validates them with the same `sanitizeFilters` used for parser output.
 */
export function FiltersPanel({
  filters,
  assumptions,
  warnings,
  source,
  disabled,
  onApply,
}: {
  filters: SearchFilters;
  assumptions: string[];
  warnings: string[];
  source: ParseSource;
  disabled?: boolean;
  onApply: (raw: RawFilters) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<RawFilters>(() => toRawFilters(filters));
  const set = <K extends keyof RawFilters>(key: K, value: RawFilters[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const togglePreferred = (d: Dimension) =>
    set("preferred", draft.preferred.includes(d) ? draft.preferred.filter((x) => x !== d) : [...draft.preferred, d]);

  const numberInput = (key: "employeeMin" | "employeeMax", label: string) => (
    <label className="flex min-w-0 flex-1 flex-col text-xs font-medium text-slate-600">
      {label}
      <input
        type="number"
        min={1}
        inputMode="numeric"
        value={draft[key] ?? ""}
        onChange={(e) => set(key, e.target.value === "" ? null : Math.max(1, Math.floor(Number(e.target.value))))}
        className="mt-1 w-full min-w-0 rounded-lg border border-slate-200 px-2 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
      />
    </label>
  );

  const ex = filters.exclusions;
  const exclusions = [...ex.titles, ...ex.industries, ...ex.locations, ...ex.companies, ...ex.keywords];
  // Titles carry their own seniority and function; only independent seniority/department criteria are shown separately.
  const roleChips = [...filters.jobTitles, ...filters.seniorities.map(labelFor), ...filters.departments.map(labelFor)];

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-900">Your criteria</h2>
          <Badge tone={SOURCE_LABEL[source].tone} title={SOURCE_LABEL[source].title}>
            {SOURCE_LABEL[source].text}
          </Badge>
        </div>
        <button
          type="button"
          onClick={() => setEditing((e) => !e)}
          aria-expanded={editing}
          className="rounded-md px-2 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
        >
          {editing ? "Close editor" : "Edit filters"}
        </button>
      </div>

      {!editing && (
        <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
          {roleChips.length > 0 && <ChipList values={roleChips} />}
          <ChipList values={filters.industries} />
          {filters.employeeRange && <Badge>{formatRange(filters.employeeRange)}</Badge>}
          <ChipList values={filters.locations} />
          {filters.keywords.map((k) => (
            <Badge key={k} tone="sky" title="Signal: checked only when the data source has technology data">
              {k}
            </Badge>
          ))}
          {[...filters.niceToHave.locations, ...filters.niceToHave.industries].map((v) => (
            <Badge key={`n-${v}`} tone="amber" title="Preferred value: adds to the score, never disqualifies">
              ideally {v}
            </Badge>
          ))}
          {exclusions.map((v) => (
            <Badge key={`x-${v}`} tone="rose">
              not {v}
            </Badge>
          ))}
          {filters.preferred.map((d) => (
            <Badge key={`p-${d}`} tone="amber" title="Preferred: misses lower the score but don't disqualify">
              {labelFor(d)}: preferred
            </Badge>
          ))}
        </div>
      )}

      {editing && (
        <form
          className="mt-3 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            onApply(draft);
            setEditing(false);
          }}
        >
          {INCLUDE_FIELDS.map((f) => (
            <ListEditor key={f.key} label={f.label} placeholder={f.placeholder} values={draft[f.key] ?? []} onChange={(v) => set(f.key, v)} />
          ))}
          {(draft.seniorities.length > 0 || draft.departments.length > 0) && (
            <div className="text-xs text-slate-600">
              <span className="font-medium">Seniority / function: </span>
              <span className="inline-flex flex-wrap gap-1">
                <ChipList values={draft.seniorities.map(labelFor)} onRemove={(v) => set("seniorities", draft.seniorities.filter((s) => labelFor(s) !== v))} />
                <ChipList values={draft.departments.map(labelFor)} onRemove={(v) => set("departments", draft.departments.filter((s) => labelFor(s) !== v))} />
              </span>
            </div>
          )}
          <div className="flex gap-2">
            {numberInput("employeeMin", "Min employees")}
            {numberInput("employeeMax", "Max employees")}
          </div>
          <fieldset>
            <legend className="text-xs font-medium text-slate-600">Must match (uncheck to make a preference)</legend>
            <div className="mt-1 flex flex-wrap gap-3">
              {DIMENSIONS.map((d) => (
                <label key={d} className="inline-flex items-center gap-1.5 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={!draft.preferred.includes(d)}
                    onChange={() => togglePreferred(d)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                  />
                  {labelFor(d)}
                </label>
              ))}
            </div>
          </fieldset>
          <details className="rounded-lg border border-slate-200 p-2" open={exclusions.length > 0}>
            <summary className="cursor-pointer text-xs font-medium text-slate-600">Exclusions (always enforced)</summary>
            <div className="mt-2 space-y-2">
              {EXCLUDE_FIELDS.map((f) => (
                <ListEditor key={f.key} label={f.label} placeholder={f.placeholder} tone="rose" values={draft[f.key] ?? []} onChange={(v) => set(f.key, v)} />
              ))}
            </div>
          </details>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={disabled}
              className="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              Re-run with these filters
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(toRawFilters(filters));
                setEditing(false);
              }}
              className="rounded-lg px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {(assumptions.length > 0 || warnings.length > 0) && (
        <details className="mt-3 text-xs" open={warnings.length > 0}>
          <summary className="cursor-pointer font-medium text-slate-500">
            {warnings.length > 0 ? `${warnings.length} warning${warnings.length > 1 ? "s" : ""}` : "How we read your ICP"}
            {assumptions.length > 0 && warnings.length > 0 ? " · assumptions" : ""}
          </summary>
          {warnings.length > 0 && (
            <ul className="mt-2 space-y-1 rounded-lg bg-amber-50 p-3 text-amber-900">
              {warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {assumptions.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-600">
              {assumptions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          )}
        </details>
      )}
    </Card>
  );
}
