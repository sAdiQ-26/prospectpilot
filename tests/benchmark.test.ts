import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_CANDIDATE_LIMIT } from "@/lib/search";
import {
  candidateRows,
  expectedToRaw,
  loadFixtures,
  runCase,
  scoreExtraction,
  type Case,
  type FieldCounts,
  type ListMetrics,
  type PipelineRun,
} from "./benchmark/harness";

/**
 * Reproducible ICP benchmark, measured through the production pipeline.
 *
 *   npm run benchmark      → runs this file and writes docs/benchmark-results.{md,json}
 *
 * Fixtures (tests/fixtures/icp-eval.json, candidate-pool.json) are unchanged
 * from the first benchmark run. The live-LLM path is not part of this file:
 * it needs an API key and has NOT been run.
 */

const { cases, rows } = loadFixtures();
const UNRESTRICTED = 10_000;
const BUDGETS = { unrestricted: UNRESTRICTED, default: DEFAULT_CANDIDATE_LIMIT } as const;
type Budget = keyof typeof BUDGETS;
const ORDERINGS = ["unranked", "filterOnly", "ranked"] as const;
const PREVIEWS = ["previewsFilterOnly", "previewsRanked"] as const;
type ListKey = (typeof ORDERINGS)[number] | (typeof PREVIEWS)[number];

interface CaseResult {
  id: string;
  icp: string;
  candidates: number;
  violations: string[];
  runs: Record<Budget, PipelineRun>;
  oracle: PipelineRun;
}

async function run(): Promise<{ results: CaseResult[]; fieldTotals: Record<string, FieldCounts> }> {
  const fieldTotals: Record<string, FieldCounts> = {};
  const results: CaseResult[] = [];
  for (const c of cases as Case[]) {
    const unrestricted = await runCase(c, rows, BUDGETS.unrestricted);
    const def = await runCase(c, rows, BUDGETS.default);
    const oracle = await runCase(c, rows, BUDGETS.unrestricted, expectedToRaw(c.expected));
    const ex = scoreExtraction(unrestricted.filters, c.expected);
    for (const [k, v] of Object.entries(ex.fields)) {
      const t = (fieldTotals[k] ??= { tp: 0, fp: 0, fn: 0 });
      t.tp += v.tp;
      t.fp += v.fp;
      t.fn += v.fn;
    }
    results.push({
      id: c.id,
      icp: c.icp,
      candidates: candidateRows(rows, c.relevance).length,
      violations: ex.violations,
      runs: { unrestricted, default: def },
      oracle,
    });
  }
  return { results, fieldTotals };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => sum(xs) / Math.max(1, xs.length);
const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

function aggregate(runs: PipelineRun[], key: ListKey) {
  const lists: ListMetrics[] = runs.map((r) => r[key]);
  return {
    shown: sum(lists.map((l) => l.shown)),
    relevant: sum(lists.map((l) => l.relevant)),
    /** Σ relevant ÷ Σ shown. */
    pooledPrecision: ratio(sum(lists.map((l) => l.relevant)), sum(lists.map((l) => l.shown))),
    /** Mean of per-case precision, an empty list counting as 0. */
    meanPrecision: mean(lists.map((l) => ratio(l.relevant, l.shown))),
    /** Mean of relevant-in-top-10 ÷ ALL relevant candidates for the case (rows outside the budget included). */
    recallAt10: mean(runs.map((r, i) => ratio(lists[i].relevant, r.relevantTotal))),
    /** Mean of relevant-in-top-10 ÷ min(10, all relevant candidates). Normalised; not standard recall. */
    normalizedRecallAt10: mean(runs.map((r, i) => ratio(lists[i].relevant, Math.min(10, r.relevantTotal)))),
    casesWith5Shown: lists.filter((l) => l.shown >= 5).length,
    casesWith5Relevant: lists.filter((l) => l.relevant >= 5).length,
  };
}
type Aggregate = ReturnType<typeof aggregate>;

interface BudgetSummary {
  candidateLimit: string | number;
  casesTruncated: number;
  retrieved: number;
  relevantRetrieved: number;
  relevantDisqualified: number;
  lists: Record<ListKey, Aggregate>;
}

function summarise(results: CaseResult[], fieldTotals: Record<string, FieldCounts>) {
  const budgets = {} as Record<Budget, BudgetSummary>;
  for (const b of Object.keys(BUDGETS) as Budget[]) {
    const runs = results.map((r) => r.runs[b]);
    budgets[b] = {
      candidateLimit: BUDGETS[b] === UNRESTRICTED ? "all candidates" : BUDGETS[b],
      casesTruncated: results.filter((r) => r.candidates > r.runs[b].retrieved).length,
      retrieved: sum(runs.map((r) => r.retrieved)),
      relevantRetrieved: sum(runs.map((r) => r.relevantRetrieved)),
      relevantDisqualified: sum(runs.map((r) => r.relevantDisqualified)),
      lists: Object.fromEntries([...ORDERINGS, ...PREVIEWS].map((k) => [k, aggregate(runs, k)])) as Record<ListKey, Aggregate>,
    };
  }
  const oracleRuns = results.map((r) => r.oracle);
  const micro = Object.values(fieldTotals).reduce((a, v) => ({ tp: a.tp + v.tp, fp: a.fp + v.fp, fn: a.fn + v.fn }), { tp: 0, fp: 0, fn: 0 });
  return {
    cases: results.length,
    poolRows: rows.length,
    relevantTotal: sum(results.map((r) => r.runs.unrestricted.relevantTotal)),
    budgets,
    oracleUnrestricted: {
      ranked: aggregate(oracleRuns, "ranked"),
      previewsRanked: aggregate(oracleRuns, "previewsRanked"),
      relevantDisqualified: sum(oracleRuns.map((r) => r.relevantDisqualified)),
    },
    extraction: {
      parser: "rule-based (via runSearch, no API key)",
      microPrecision: ratio(micro.tp, micro.tp + micro.fp),
      microRecall: ratio(micro.tp, micro.tp + micro.fn),
      casesWithHardConstraintViolation: results.filter((r) => r.violations.length).length,
      fields: Object.fromEntries(
        Object.entries(fieldTotals).map(([k, v]) => [
          k,
          { ...v, precision: v.tp + v.fp ? v.tp / (v.tp + v.fp) : 1, recall: v.tp + v.fn ? v.tp / (v.tp + v.fn) : 1 },
        ]),
      ),
    },
  };
}
type Summary = ReturnType<typeof summarise>;

function markdown(s: Summary, results: CaseResult[]): string {
  const row = (name: string, a: Aggregate) =>
    `| ${name} | ${pct(a.pooledPrecision)} | ${pct(a.meanPrecision)} | ${a.relevant} / ${a.shown} | ${pct(a.recallAt10)} | ${pct(a.normalizedRecallAt10)} |`;
  const prow = (name: string, a: Aggregate) =>
    `| ${name} | ${a.shown} | ${a.relevant} | ${a.shown - a.relevant} | ${pct(a.pooledPrecision)} | ${a.casesWith5Shown} / ${s.cases} | ${a.casesWith5Relevant} / ${s.cases} |`;
  const budgetSection = (b: Budget, title: string) => {
    const x = s.budgets[b];
    return [
      `### ${title}`,
      "",
      `Candidate limit: ${x.candidateLimit}. Cases where the limit cut the candidate set: ${x.casesTruncated} / ${s.cases}. Rows retrieved: ${x.retrieved}; relevant among them: ${x.relevantRetrieved} of ${s.relevantTotal}.`,
      "",
      "| Top 10 per case | Pooled precision | Mean precision | Relevant / shown | Recall@10 | Normalised recall@10 |",
      "|---|---|---|---|---|---|",
      row("Unranked (provider order, no filtering)", x.lists.unranked),
      row("Filtering only (eligibility rules, provider order)", x.lists.filterOnly),
      row("Filtering + ranking (the app)", x.lists.ranked),
      "",
      "| Free previews (limit 10 per case) | Previews | Relevant | Wasted | Precision | Cases with ≥ 5 previews | Cases with ≥ 5 relevant previews |",
      "|---|---|---|---|---|---|---|",
      prow("Allocation over filtering-only order", x.lists.previewsFilterOnly),
      prow("Allocation over ranked order (the app)", x.lists.previewsRanked),
      "",
      `Relevant retrieved rows the pipeline disqualified: ${x.relevantDisqualified}.`,
      "",
    ];
  };
  const o = s.oracleUnrestricted;
  return [
    "# ICP benchmark results",
    "",
    "Generated by `npm run benchmark`. Every measured list comes from the production pipeline (`runSearch`: rule-based parser → `sanitizeFilters` → provider → `cleanProspects` → `rankProspects` → `allocatePreviews`). Fixtures are unchanged since the first run. Synthetic pool; labels derived from ground-truth attributes; same author as the code (see README → Benchmark). Live-LLM extraction was **not** run.",
    "",
    `Cases: ${s.cases} · pool rows: ${s.poolRows} · relevant rows across all candidate sets: ${s.relevantTotal}`,
    "",
    "Definitions: *pooled precision* = Σ relevant ÷ Σ shown. *Mean precision* = mean of per-case precision, an empty list counting as 0. *Recall@10* = relevant in the top 10 ÷ all relevant candidates for the case (so it can't reach 100% when a case has more than 10). *Normalised recall@10* divides by min(10, relevant) instead and is shown only for comparison with earlier runs.",
    "",
    "## Ranking and previews",
    "",
    ...budgetSection("unrestricted", "Unrestricted retrieval (diagnostic)"),
    ...budgetSection("default", `Default retrieval budget (${DEFAULT_CANDIDATE_LIMIT} records, as the app requests)`),
    "### Oracle filters (expected filters entered as edited filters; unrestricted)",
    "",
    `Ranked: ${pct(o.ranked.pooledPrecision)} pooled precision (${o.ranked.relevant} / ${o.ranked.shown}). Previews: ${o.previewsRanked.relevant} relevant of ${o.previewsRanked.shown}. Relevant rows disqualified: ${o.relevantDisqualified}.`,
    "",
    "## Extraction: rule-based parser vs expected filters",
    "",
    `Micro precision ${pct(s.extraction.microPrecision)}, micro recall ${pct(s.extraction.microRecall)}; cases with at least one hard-constraint violation: ${s.extraction.casesWithHardConstraintViolation} / ${s.cases}.`,
    "",
    "| Field | TP | FP | FN | Precision | Recall |",
    "|---|---|---|---|---|---|",
    ...Object.entries(s.extraction.fields).map(([k, v]) => `| ${k} | ${v.tp} | ${v.fp} | ${v.fn} | ${pct(v.precision)} | ${pct(v.recall)} |`),
    "",
    "## Per case",
    "",
    `| Case | ICP | Cand. | Rel. | P@10 unranked | P@10 filter-only | P@10 ranked | Previews (rel/all) | Previews @${DEFAULT_CANDIDATE_LIMIT} (rel/all) | Violations |`,
    "|---|---|---|---|---|---|---|---|---|---|",
    ...results.map((c) => {
      const u = c.runs.unrestricted;
      const d = c.runs.default;
      const p = (m: ListMetrics) => `${pct(ratio(m.relevant, m.shown))} (${m.shown})`;
      return `| ${c.id} | ${c.icp.replace(/\|/g, "/")} | ${c.candidates} | ${u.relevantTotal} | ${p(u.unranked)} | ${p(u.filterOnly)} | ${p(u.ranked)} | ${u.previewsRanked.relevant}/${u.previewsRanked.shown} | ${d.previewsRanked.relevant}/${d.previewsRanked.shown} | ${c.violations.join("; ") || "–"} |`;
    }),
    "",
  ].join("\n");
}

describe("ICP benchmark (production pipeline)", async () => {
  const { results, fieldTotals } = await run();
  const s = summarise(results, fieldTotals);

  it("has 30–50 cases, each with relevant candidates", () => {
    expect(s.cases).toBeGreaterThanOrEqual(30);
    expect(s.cases).toBeLessThanOrEqual(50);
    expect(results.every((r) => r.runs.unrestricted.relevantTotal > 0)).toBe(true);
  });

  // Re-runs all 120 pipeline searches; CI runners need more than the 5 s default.
  it("is deterministic", { timeout: 60_000 }, async () => {
    const again = await run();
    expect(summarise(again.results, again.fieldTotals)).toEqual(s);
  });

  it("respects the retrieval budget and the preview limit", () => {
    for (const r of results) {
      expect(r.runs.default.retrieved).toBeLessThanOrEqual(DEFAULT_CANDIDATE_LIMIT);
      for (const b of ["unrestricted", "default"] as const) expect(r.runs[b].previewsRanked.shown).toBeLessThanOrEqual(10);
    }
  });

  it("filtering is not worse than provider order (sanity guard)", () => {
    for (const b of ["unrestricted", "default"] as const) {
      expect(s.budgets[b].lists.filterOnly.pooledPrecision).toBeGreaterThanOrEqual(s.budgets[b].lists.unranked.pooledPrecision);
    }
  });

  it("writes the report when asked", () => {
    if (process.env.BENCHMARK_WRITE !== "1") return;
    mkdirSync("docs", { recursive: true });
    const strip = (r: PipelineRun) => ({ ...r, filters: undefined });
    writeFileSync(
      "docs/benchmark-results.json",
      JSON.stringify(
        {
          summary: s,
          cases: results.map((r) => ({ ...r, runs: { unrestricted: strip(r.runs.unrestricted), default: strip(r.runs.default) }, oracle: strip(r.oracle) })),
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync("docs/benchmark-results.md", markdown(s, results));
  });
});
