# ProspectPilot

**Explainable lead prioritisation: spend contact credits only on leads that fit.**

**Live demo: https://prospectpilot-gamma.vercel.app**. No sign-up or API key needed. It runs on clearly labelled fictional data with the rule-based ICP parser, and payments are disabled.

Source: https://github.com/sAdiQ-26/prospectpilot · Prompts: [PROMPTS.md](PROMPTS.md)

**Try it:**
1. Pick an example ICP or type your own, e.g. "VPs of Sales at SaaS companies in Germany, ideally Berlin, with no more than 500 employees, no recruiters".
2. Check the parsed criteria chips; use **Edit filters** to change them and re-run.
3. Open **Why this score?** on a lead.
4. Use **Select top 5**, then **Export shortlist (CSV)**.

ProspectPilot is a growth experiment for a B2B contact-data platform (think AeroLeads). A user describes their ideal customer in one sentence. ProspectPilot turns that into editable criteria, drops contacts that fail a stated requirement *before* any credit is spent, ranks the rest with a per-criterion explanation, and lets the user shortlist and export just the contacts worth paying for.

> **Data honesty.** Out of the box, ProspectPilot runs in **demo mode**: every prospect is a fictional record generated locally, labelled "Demo" in the UI and `SYNTHETIC DEMO DATA` in every CSV row, with emails on the reserved `.example` domain (RFC 2606). No real contact data, vendor integration, live LLM evaluation or conversion results are included or claimed. The benchmark below runs on a synthetic, AI-authored candidate pool; read its caveats before quoting a number.

---

## Contents

- [Growth hypothesis](#growth-hypothesis)
- [What it does](#what-it-does)
- [Architecture](#architecture)
- [How matching and scoring work](#how-matching-and-scoring-work)
- [Benchmark](#benchmark)
- [Event tracking and success metrics](#event-tracking-and-success-metrics)
- [Setup](#setup)
- [Configuration](#configuration)
- [Connecting a real data provider](#connecting-a-real-data-provider)
- [Testing](#testing)
- [Deployment](#deployment)
- [Reliability pass (2026-12-13)](#reliability-pass-2026-12-13)
- [Verified vs not verified](#verified-vs-not-verified)
- [Limitations](#limitations)
- [Project structure](#project-structure)

---

## Growth hypothesis

> **If** a new user can describe their ICP in one sentence and get a short, explained list of leads that actually satisfy their requirements, with contact credits spent only on those, **then** more users will build and export a first shortlist (activation), and more of them will buy credits, **compared with** a traditional filter search where credits go on whatever the query returns.

The pitch to the user is **less waste**: a credit spent on a CFO in Australia when you asked for CFOs in India is lost money. The pitch to the business is **faster first value**: a usable shortlist in one step instead of a dozen filter fields.

What would disprove it: activation (a shortlist export with ≥ 5 distinct, fully qualified leads whose emails were unlocked) doesn't beat the filter form, users override the parsed criteria most of the time, or credit purchases don't rise.

## What it does

| Feature | How |
| --- | --- |
| ICP → structured criteria | Claude (structured outputs, validated with zod) when `ANTHROPIC_API_KEY` is set; a deterministic rule-based parser otherwise, and as the fallback when the LLM call fails or times out. Both pass through one validation gate (`sanitizeFilters`) |
| Hard requirements vs preferences | Every stated criterion is **required**, including signals such as "using HubSpot", unless phrased as a preference ("ideally in Germany") or inferred ("startup" → size). A preferred value next to a required one in the same dimension ("in India, ideally Bangalore") is a bonus only and never weakens the requirement. Exclusions ("excluding agencies", "no recruiters", "other than Germany") are typed: title, industry, location, company, keyword; an excluded headcount becomes a bound |
| Editable criteria | "Edit filters" lets the user change titles, industries, locations, employee bounds, signals, exclusions and which dimensions must match, then re-run without re-parsing |
| Fit scoring with evidence | Per-criterion Match / Near / Unknown / Mismatch / Not checkable, with required/preferred labels. Fit is computed separately from contact availability |
| Credit protection | Records that contradict a requirement or hit an exclusion are dropped and counted. Free email previews go only to fully evidenced leads with a valid email: not to unverified rows (missing data), not to close role matches ("Director" when "VP" is required), and not at all when no role was given |
| Relaxation, only with consent | When fewer than 5 leads qualify, the app proposes softening **one** requirement and shows how many leads that would add. Nothing is relaxed unless the user clicks; exclusions are never relaxed |
| Shortlist + export | Checkbox selection, "Select top 5", and CSV export of the selected rows only, with rank, fit score, eligibility, unverified criteria and reasons |
| Credits CTA | Placed after the list. Counted as *viewed* only when ≥ 50% visible. Only offered for hidden emails on **fully qualified** leads, never for unverified or close-match rows, and not at all when no role was given. Links to `UPGRADE_URL` only for live data; demo data gets an honest "would you buy?" fake door. No payment is processed anywhere in the app |
| Event tracking | Server-joined, session-ordered funnel split into live vs demo cohorts |
| Data sources | Pluggable `ContactProvider`. Synthetic demo provider (default) or a generic HTTP adapter. A live-provider failure returns an error with an explicit "show demo data instead" option, never a silent swap |

## Architecture

```
Browser (Dashboard client component)
  │  POST /api/search {icp, filters?, allowDemoFallback?}     POST /api/events
  ▼
Next.js Route Handlers (Node runtime; secrets server-side only)
  ├─ body validation: content type, streamed 16 KB cap, strict zod schema
  ├─ rate limit (per client if behind a trusted proxy, else one shared bucket)
  └─ runSearch()                            src/lib/search.ts
       │  one overall deadline (SEARCH_DEADLINE_MS) shared by every step
       ├─ edited filters? → sanitizeFilters()   (skip parsing)
       │  else parseIcp()                       src/lib/icp/parse.ts
       │     ├─ Claude extractor               src/lib/icp/llm.ts (timeout, no retries)
       │     └─ rule-based parser              src/lib/icp/heuristic.ts
       │        → sanitizeFilters()            src/lib/filters.ts (single gate)
       ├─ provider.search() → cleanProspects()  dedupe, validate emails, discard + count
       │     live failure → 503 {canUseDemo}; demo only if the user opts in
       ├─ rankProspects()                       src/lib/scoring.ts
       │     ├─ geo.ts (gazetteer), roles.ts (title normaliser), industries.ts
       │     └─ eligible → unverified → (dropped: ineligible, excluded)
       ├─ suggestRelaxation() when < 5 qualify
       └─ email gating: previews only for eligible leads; others are null server-side
  └─ eventStore.recordSearch(requestId, cohort)  src/lib/events.ts
```

Design decisions:

- **One validation gate.** LLM output, rule-based output and user-edited filters all go through `sanitizeFilters`: strict zod schema, canonical locations and industries, exact employee bounds (inverted bounds are swapped with a warning), alias handling, de-duplication, caps, and a "has targeting criteria" check.
- **The ICP is data.** It is wrapped in `<icp>` tags; the model can only return the filter schema. This limits what a prompt injection can do (it can still distort the extracted filters, which the user sees and can edit), but it is not a guarantee.
- **No silent degradation.** LLM failure or timeout → rule-based parser with a visible notice. Provider failure → an error with an explicit demo option. Unresolvable place names ("in Xyzville") → a warning instead of a dropped requirement.
- **Deterministic scoring.** Rules, not an LLM: instant, testable, and the explanation is exactly what produced the number.
- **Config can't leak credits.** Every numeric setting is parsed centrally (`src/lib/config.ts`): blank → default, invalid or out of range → default plus a warning, `0` respected where allowed. `FREE_REVEAL_LIMIT=0` reveals nothing.

### LLM call details

- `@anthropic-ai/sdk`, `client.beta.messages.parse` with a zod output format, `effort: "low"`.
- Model `claude-opus-5-5` by default; a blank `ANTHROPIC_MODEL` also means the default.
- Server-side refusal fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) on supported models.
- `LLM_TIMEOUT_MS` (15 s) per call, `maxRetries: 0`, and cancelled by the overall search deadline. Timeouts and aborts map to a typed `timeout` error that triggers the rule-based fallback.
- The exact prompt is in [`src/lib/icp/llm.ts`](src/lib/icp/llm.ts) and reproduced in [PROMPTS.md](PROMPTS.md) (a test keeps them in sync).

## How matching and scoring work

**Dimensions and weights.** Only dimensions the user stated are scored, then normalised to 0–100.

| Dimension | Weight | Match | Near (half credit) |
| --- | --- | --- | --- |
| Role (title + seniority + function, one combined check) | 40 | Same function and level; C-level titles compared by office (CEO ≠ CTO) | One seniority level away in the same function; Founder vs CEO |
| Industry | 20 | Canonical industry match (aliases such as "B2B Software" → SaaS) | — |
| Location | 15 | Prospect is inside the wanted place (gazetteer with aliases and containment: Berlin ⊂ Germany ⊂ DACH ⊂ Europe) | — |
| Company size | 15 | Exact headcount within bounds, or a vendor band fully inside them | — |
| Keywords / signals | 10 | Found in title, company, industry or `technologies` | — |
| Preferred values ("ideally Bangalore") | +5 each | Bonus when matched; never disqualifies | — |

**Evidence, not guesses.**

- **Mismatch** on a required criterion → the lead is **ineligible** and dropped (counted in "filtered out before spending credits").
- **Near match** on a required role (one level away, e.g. Director for VP) → **partial**: shown with a "close role" flag and ranked after fully qualified leads, never previewed.
- **Unknown** (missing location, band straddling a bound, unrecognised industry label, a required signal the provider has no data for) → the lead stays visible as **unverified**, ranked after fully evidenced leads, with no free preview and a "check" flag.
- **Exclusion hit** → **excluded** and dropped.
- **Not checkable** → a *preferred* signal the provider has no data for. Shown, but scores nothing either way.

**Roles.** A job title carries its own seniority and function; the parser no longer stores those separately next to the title, so editing "CTO" to "CFO" leaves nothing of the CTO behind. "VP Sales and Marketing Managers" means VP of Sales or Marketing Manager, not VP of Marketing. Support roles and former holders ("Executive Assistant to the VP of Sales", "former CFO") don't match the role they mention.

**Locations.** "Berlin, Germany" is one place (Berlin); "Berlin or Munich" are alternatives. Listing a place together with a region that contains it produces a warning.

Location matching uses whole tokens and case-sensitive short aliases, so "US" no longer matches "Australia" and "UK" no longer matches "Ukraine".

**Fit vs contact availability.** The fit score never includes contact data. Contact availability (verified / unverified / none) is shown separately and only breaks ties.

**Ranking:** eligibility → fit score → contact availability → provider order.

Tiers shown in the UI: **Strong fit** ≥ 75, **Partial fit** ≥ 50, **Weak fit** < 50. The score estimates fit with stated criteria; it does not predict replies or conversions.

## Benchmark

`npm run benchmark` → [docs/benchmark-results.md](docs/benchmark-results.md) (and `.json`).

### Method

- **40 ICP cases** ([`tests/fixtures/icp-eval.json`](tests/fixtures/icp-eval.json)): the evaluation report's failure examples plus varied roles, regions, size bounds, exclusions and preferences. Each case has the expected filters and a relevance spec written against ground-truth attributes.
- **One fixed pool of 640 fictional rows** ([`tests/fixtures/candidate-pool.json`](tests/fixtures/candidate-pool.json)), generated once by [`scripts/build-candidate-pool.mjs`](scripts/build-candidate-pool.mjs) with a fixed seed. Per case it plants 6 on-target rows and 5 near misses (one attribute flipped, or an exclusion hit), plus 200 background rows. Rows are written the way vendors write them: title variants, "Computer Software"-style industry labels, city-only or country-only locations, missing fields, and band-only company sizes. Both fixtures are unchanged since the first run (SHA-256 `f402de40…c874` and `3e97db6c…6e5`).
- **Labels are independent of the product code.** Each row carries a hidden `truth`. Relevance is decided from `truth` with exact comparisons in [`tests/benchmark/harness.ts`](tests/benchmark/harness.ts); it never calls ProspectPilot's parser, gazetteer, role normaliser or scorer.
- **Measured through the production pipeline.** Each case runs `runSearch` (rule-based parser → `sanitizeFilters` → provider → `cleanProspects` → `rankProspects` → `allocatePreviews`) with a fixture provider that returns the case's candidate rows in pool order. Three orderings are scored on the **same retrieved rows**: provider order (no filtering), filtering only (the app's eligibility decisions, provider order kept), and filtering + ranking (what the app shows). Previews are the app's own allocation applied to the filtering-only order and to the ranked order.
- **Two retrieval budgets.** "Unrestricted" gives the pipeline every candidate (diagnostic). "Default" uses the 40 records the app actually requests from a provider.
- **Metrics.** Pooled precision (Σ relevant ÷ Σ shown) and mean per-case precision (an empty list counts as 0). **Recall@10 is standard**: relevant in the top 10 ÷ all relevant candidates for the case, so it can't reach 100% when a case has more than 10. A normalised variant (÷ min(10, relevant)) is reported only for comparison with earlier runs.

### Results (rule-based parser; live LLM not run)

From the current [docs/benchmark-results.md](docs/benchmark-results.md):

| Top 10 per case, unrestricted retrieval | Pooled precision | Mean precision | Relevant / shown | Recall@10 |
| --- | --- | --- | --- | --- |
| Provider order, no filtering | 9.5% | 9.5% | 38 / 400 | 11.8% |
| Filtering only | 70.0% | 73.0% | 245 / 350 | 84.0% |
| Filtering + ranking (the app) | 81.4% | 83.0% | 285 / 350 | 93.8% |

| Free previews (limit 10 per case) | Previews | Relevant | Cases with ≥ 5 previews |
| --- | --- | --- | --- |
| Unrestricted retrieval | 201 | 201 | 24 / 40 |
| Default budget (40 records) | 85 | 85 | 3 / 40 |

- **Filtering does most of the work; ranking adds 40 relevant rows** (245 → 285 of 350) on the same candidates. The filtering-only number matches the reviewer's independent measurement (245 / 350, 73.0% mean).
- **Every preview went to a relevant row**, but previews are scarce: they only go to leads with full evidence. Relevant rows wrongly disqualified: 0 of 327.
- **The 40-record budget is the binding constraint.** With a provider that returns candidates in an order unrelated to the ICP, 39 of 40 cases lose candidates to the budget and only 3 of 40 reach 5 previews; ranking can't help when fewer than 10 rows qualify. A real provider that applies the filters server-side (the HTTP adapter sends them) should do much better, but that is **not measured**.
- **Main remaining preview loss: vendor industry labels the taxonomy doesn't know** ("Financial Technology", "Computer & Network Security", "Education Technology"…) are treated as unknown, so those rows are unverified and get no preview (e.g. c14 "Founders of fintech startups in Singapore": 6 relevant rows, 0 previews). These labels were deliberately **not** added to the alias list here because that would tune the vocabulary to this fixture; mapping a real provider's taxonomy is integration work.
- Extraction vs expected filters: micro precision and recall 100%; 0 of 40 cases with a dropped or inverted hard constraint. Oracle (expected) filters give the same ranking.

**History, reported as is.**

- Run 1 ([docs/benchmark-results-run1.md](docs/benchmark-results-run1.md)) wrongly disqualified 49 relevant rows; four general bugs were fixed.
- Run 2 ([docs/benchmark-results-run2.md](docs/benchmark-results-run2.md)) published 98.6% recall@10 and 93.6% preview precision. Both were wrong in method:
  - recall was normalised by min(10, relevant);
  - the harness re-implemented preview allocation and counted rows without an email as previews.
  
  The current harness uses the app's own allocation and standard recall.

### Held-out adversarial set

[`tests/fixtures/adversarial-icp.json`](tests/fixtures/adversarial-icp.json): 32 ICPs written **before** the reliability fixes, as paraphrases and boundary cases of each failure class in the reassessment, not copies of its examples. They cover comparators at the boundary, negations, city-country qualifiers, mixed preferences, title pairing, support roles, near roles, unsupported signals and role-less ICPs. Each has candidate rows labelled preview / no preview / drop. The file is frozen by SHA-256 in `tests/adversarial.test.ts`, and every case runs through `runSearch`. **13 of 32 passed on the old code; 32 of 32 pass now.** The same AI wrote the cases and the fixes, so this is a regression guard, not an independent evaluation.

### Caveats (read before quoting)

- **Synthetic and AI-authored.** The cases, the pool generator and the labels were written by the same AI assistant that wrote the matching code. Nobody else labelled anything. The numbers are an **upper bound**, not an estimate of real-world precision.
- **The rule parser is tested on cases its author wrote.** Extraction scores near 100% mainly show that the documented failure examples are fixed, not general NLU quality.
- **Live Claude extraction was not benchmarked** (no API key in this environment). The numbers describe the rule-based path.
- **Provider order is pool order**, a stand-in for a provider's own ordering, and the fixture provider ignores filters. Real providers filter and rank server-side.
- To make this a real benchmark: have someone independent label 50+ ICPs against a sample of actual provider records, and freeze the labels before running.

## Event tracking and success metrics

### Events

| Event | Recorded by | When |
| --- | --- | --- |
| `page_viewed` | client | App load |
| `icp_submitted` | client | Search submitted (text length only, never the text) |
| `search_completed` / `search_failed` | **server** | After each search, with `request_id`, data-source cohort and outcome |
| `filters_edited` | client | Re-run with edited filters |
| `relaxation_accepted` | client | User accepted a suggested relaxation |
| `lead_explained` | client | "Why this score?" opened |
| `shortlist_exported` | client sends IDs; **server** counts | Selected rows exported. The client sends the exported prospect IDs; the server stores only counts: distinct IDs the search returned, how many had an unlocked email, how many were locked, how many were unknown |
| `upgrade_cta_viewed` | client | CTA ≥ 50% visible, once per search |
| `upgrade_cta_clicked` | client | CTA clicked |

- Each client event has an allowlist of properties and a strict schema; anything else is rejected.
- Client events that reference a search (`request_id`) are joined to the server's record of that search **for the same session**. They inherit its live/demo cohort. Events that can't be joined are counted as "unjoined" and excluded from the funnel. Export counts are computed on the server from the IDs the search actually returned and revealed; duplicate, foreign and made-up IDs add nothing, and the IDs themselves are not stored.
- The analytics session expires after 30 minutes idle.
- Events are written to stdout as JSON lines (`{"type":"analytics_event",...}`) and aggregated in memory for `GET /api/events/summary`.

### Funnel (per cohort: live, demo)

Ordered, unique sessions, so each step is a subset of the previous one and no rate can exceed 100%:

`page_viewed → icp_submitted → results_shown (≥ 1 qualifying lead) → shortlist_exported → activated (one export containing ≥ 5 distinct, fully qualified leads with unlocked emails)`

A shortlist of locked or unqualified rows is an export, not an activation.

CTA click rate = sessions that clicked after a real impression ÷ sessions with an impression. Demo traffic is never mixed into live rates. Searches with no candidates and searches where nothing qualified are counted separately.

### Success metrics for an experiment

Run as an A/B test against the existing filter search, with the session (or account) as the unit.

- **Primary:** first-shortlist activation (live cohort).
- **Business:** credit purchases per activated session; until checkout is wired up, CTA click rate after impression.
- **Quality:** share of revealed contacts that the user keeps in an export; filter-edit rate (high = parser not trusted); relaxation acceptance.
- **Guardrails:** LLM fallback/timeout rate, provider error rate, p95 search latency, LLM cost per search.

**No experiment has been run.** This repo contains no conversion data. The in-page funnel exists only to check instrumentation during development; it is hidden in production.

## Setup

Requirements: **Node.js 24** (`.nvmrc`, `engines: 24.x`; CI and Vercel run 24) and npm. Node 26 also works locally with an engine warning.

```bash
git clone https://github.com/sAdiQ-26/prospectpilot.git
cd prospectpilot
npm ci
cp .env.example .env.local   # optional: everything works in demo mode without it
npm run dev                  # http://localhost:3000
```

To turn on AI parsing, set `ANTHROPIC_API_KEY` in `.env.local` and restart. The header badge changes from "ICP parsing: Rule-based" to "ICP parsing: Claude".

## Configuration

All variables are optional and read on the server only. Numeric values: blank → default; invalid or out of range → default plus a warning in the logs and `/api/status`. See [`.env.example`](.env.example).

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | unset | Enables Claude ICP parsing |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model override (blank = default) |
| `LLM_TIMEOUT_MS` | `15000` | Per-call LLM timeout, no retries |
| `ICP_PARSER` | unset | `heuristic` forces the rule-based parser |
| `CONTACT_PROVIDER` | `synthetic` | `synthetic` or `http` |
| `CONTACT_PROVIDER_URL` | unset | HTTP adapter endpoint (https only, except localhost) |
| `CONTACT_PROVIDER_API_KEY` | unset | Bearer token for the adapter |
| `CONTACT_PROVIDER_TIMEOUT_MS` | `8000` | Adapter timeout |
| `CONTACT_PROVIDER_HAS_TECHNOLOGIES` | unset | `true` if records include `technologies`, so tech signals can be checked |
| `SEARCH_DEADLINE_MS` | `25000` | Overall budget for one search (parse + provider) |
| `SEARCH_CANDIDATE_LIMIT` | `40` | Records requested per search |
| `FREE_REVEAL_LIMIT` | `10` | Free email previews per search (0 allowed) |
| `UPGRADE_URL` | unset | https credits page, linked for live data only (UTM-tagged). Unset = fake door |
| `SEARCH_RATE_LIMIT_PER_MINUTE` | `10` | Search limit per client |
| `EVENTS_RATE_LIMIT_PER_MINUTE` | `120` | Event limit per client |
| `TRUST_PROXY_HEADERS` | unset | Use `X-Forwarded-For` for per-client limits (automatic on Vercel). Otherwise one shared bucket, so a spoofed header can't bypass limits |
| `METRICS_TOKEN` | unset | Production: summary endpoint disabled unless set, then bearer-protected |

## Connecting a real data provider

ProspectPilot does **not** include an integration with AeroLeads or any other vendor. `CONTACT_PROVIDER=http` enables a generic adapter with a small JSON contract, so a thin proxy (or a new `ContactProvider` implementation) can map any vendor API onto it:

```http
POST {CONTACT_PROVIDER_URL}
Authorization: Bearer {CONTACT_PROVIDER_API_KEY}
Content-Type: application/json

{ "filters": { "jobTitles": [], "seniorities": [], "departments": [], "industries": [],
               "locations": [], "employeeRange": {"min": 50, "max": 500} | null,
               "companySizes": [], "keywords": [],
               "exclusions": {"titles": [], "industries": [], "locations": [], "companies": [], "keywords": []},
               "preferred": [], "summary": "..." },
  "limit": 40 }
```

Expected `200` response: `{ "prospects": [ ... ] }`, each with `id`, `fullName`, `title`, `company`, `emailStatus` (`verified | unverified | unavailable`) and optional `seniority`, `department`, `companyDomain`, `industry`, `companySize`, `employeeCount`, `location`, `technologies`, `email`, `linkedinUrl`. See `ProspectSchema` in [`src/lib/providers/types.ts`](src/lib/providers/types.ts).

- Responses over 500 records or 5 MB, invalid JSON, non-2xx, timeouts and network errors become typed `ProviderError`s → the user sees an error with an opt-in demo option.
- Records are validated one by one. Invalid shapes, duplicate IDs or emails, malformed emails, "verified" without an email, and "unavailable" with an email are discarded and counted by reason in the response stats.
- The provider should return candidates broadly; ProspectPilot applies requirements and exclusions itself, so it's safe if the provider ignores some fields.

## Testing

```bash
npm test             # Vitest: unit, route and benchmark tests
npm run typecheck
npm run lint
npm run build
npm run test:e2e     # Playwright against the production build (run `npm run build` first)
npm run benchmark    # writes docs/benchmark-results.{md,json}
npm run check        # lint + typecheck + test + build
```

- **376 Vitest tests in 12 files** (including the benchmark file). Notable suites:
  - `tests/targeting-regressions.test.ts`: table-driven tests over unseen paraphrases and boundaries. Every headcount comparator × 4 unit words at 49/50/51; negation triggers vs comparator phrases; city-country qualifiers vs alternatives; preference scope; title pairing; support and former roles; near roles; role-less ICPs; unsupported signals; invalid provider data; relaxation accuracy.
  - `tests/adversarial.test.ts`: the frozen held-out set above.
  - `tests/events.test.ts` and `tests/search-route.test.ts`: activation at 0, 4 and 5 unlocked rows; duplicates; foreign IDs; locked-only exports; end to end through the real route handlers.
  - Older suites: a regression test for every bug from the first evaluation report.
- `tests/search-route.test.ts` drives the real route handlers with a mocked Anthropic SDK and env values copied from `.env.example`.
- **12 Playwright tests** (`tests/e2e/search.spec.ts`, 6 scenarios × mobile 390 px and desktop 1440 px), checking that:
  - the first lead is visible and focused after search, with the CTA below;
  - the CTA impression is counted only once it scrolls into view;
  - the demo CTA never links out;
  - there is no horizontal overflow;
  - a top-5 export contains exactly 5 rows and sends IDs, not counts;
  - a failed search, **or an input rejected before sending**, clears stale results and actions;
  - **replacing a job title leaves no hidden criteria from the old one**;
  - edited filters re-run.

  Locally they use the installed Google Chrome; CI installs Chromium.
- `npm run typecheck` runs `next typegen` first, so it works on a clean checkout without `.next/` or `next-env.d.ts`.

## Deployment

**Vercel (how the live demo is deployed):**
- Deployed with the Vercel CLI from the repository root:

  ```bash
  npx vercel deploy --prod
  ```
- Next.js is detected automatically, and the Node version comes from `engines`.
- **No environment variables are set on the public demo**, so it runs the synthetic provider and the rule-based parser. `UPGRADE_URL` is unset, so nothing links to a payment page.
- To enable Claude parsing, add `ANTHROPIC_API_KEY` in the Vercel project settings (Environment Variables) and redeploy. It is read server-side only.
- `VERCEL` being set enables per-client rate limits from forwarded headers.

**Any Node 24 host / container:**

```bash
npm ci && npm run build
PORT=3000 npm start
```

Behind your own reverse proxy, set `TRUST_PROXY_HEADERS=true` only if the proxy overwrites `X-Forwarded-For`.

**CI:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `npm ci`, lint, typecheck, tests, build and the Playwright smoke tests on Node from `.nvmrc`.

Security headers (`next.config.ts`): `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options: DENY`, `Permissions-Policy`, and a CSP limited to `frame-ancestors`, `object-src`, `base-uri` and `form-action`. A nonce-based script CSP would force dynamic rendering of every page and was left out.

Before production traffic:

- Move rate limits and events to shared stores (e.g. Redis/Upstash for limits; PostHog, Segment or a warehouse for events). Both are in-memory per instance today.
- Set `METRICS_TOKEN` if you need the summary endpoint.
- Set `UPGRADE_URL` to the real credits page, or keep the fake-door copy.
- Add authentication and a credits ledger if previews should be limited per account.

## Reliability pass (2026-12-13)

Root causes found while working through the reassessment, and what changed. Each change has regression tests on inputs other than the reported examples.

| Area | Root cause | Change |
| --- | --- | --- |
| Stale role after editing | The parser stored the seniority/department a title implies next to the title, and the editor kept them when the title changed | Implied values are no longer stored; titles are matched as titles; separate seniority/department criteria only when the user states them without a title |
| Title cross products | Seniorities and departments from different titles were combined freely ("VP" × "Marketing") | Combinations only across independently stated parts |
| Assistants and near roles | Phrase containment ("VP of Sales" inside "Executive Assistant to VP of Sales") counted as a match; one-level-off roles were eligible | Support/former roles are a separate class; the phrase shortcut needs a structural match; near matches on a required role are `partial` (shown, not previewed) |
| Headcount phrases | Comparators were separate regexes, and negated ones ("no more than") were read as exclusions | One longest-first comparator table: negated, postfix, ranges, "N+" and bare exact counts. Exclusion triggers ignore comparator phrases; an excluded size becomes a bound |
| Exclusions | "no X or Y" wasn't a trigger; "staffing agencies" also matched the generic "agencies" alias | Wider trigger set; industry aliases match on singular tokens, longest first |
| Locations | "Berlin, Germany" was read as two alternatives; "ideally Bangalore" made the whole location dimension optional | Adjacent city-country is one place; preferred values sit beside required ones as a bonus |
| Preference scope (found in browser testing) | "ideally Berlin, with no more than 200 employees" swallowed the rest of the sentence | A preference covers only its list; a size inside it is a preferred size |
| Mandatory evidence | Signals were never required; role-less ICPs spent previews | Signals are required by default and unverified without data; no role → no previews, with the reason shown |
| Provider fallback | A provider returning only invalid records failed outside the "show demo data" path | Treated as a provider error with the same opt-in fallback |
| Relaxation | The projection counted every shown lead | It counts fully qualified leads only, and the UI reports qualified leads before and after |
| Activation | The client sent `count`/`reachable`, so locked rows counted | Client sends IDs; the server counts distinct qualified rows with unlocked emails |
| Stale UI | Local validation failures returned before clearing the previous result | Every failure path clears the result, selection and relaxation state and cancels in-flight requests |
| Benchmark | The harness re-implemented allocation and normalised recall | Runs `runSearch`; adds the filtering-only baseline, standard recall and a 40-record budget run |
| Clean CI | `tsc` needs Next's generated route types, which are git-ignored | `typecheck` = `next typegen && tsc --noEmit` |

## Verified vs not verified

| Claim | Status |
| --- | --- |
| Unit, route and benchmark tests pass; lint, typecheck and production build succeed | Verified locally (Node 26, macOS), in the working tree **and** in a clean copy (`npm ci`, then lint, typecheck, test, build, Playwright; no `node_modules`, `.next` or `next-env.d.ts` beforehand) |
| `typecheck` on a clean checkout | Verified: plain `tsc --noEmit` reproduces the reported `LayoutProps` error; `npm run typecheck` passes |
| Node 24 (the version CI, `.nvmrc` and Vercel use) | Not run locally (only Node 26 is installed here). On GitHub Actions with Node 24, install, lint and typecheck passed; the Vercel production build succeeded |
| Browser behaviour on mobile and desktop widths | Verified with Playwright against a production build, using local Chrome, plus a manual pass on the dev server (preference + size + exclusion ICP, rejected short input, held previews, signal relaxation) |
| Benchmark numbers | Measured, reproducible, but on a synthetic, AI-authored pool and labels (see caveats) |
| Live Claude extraction quality | **Not verified**: no API key in the dev environment; the LLM path is covered by mocked-SDK tests only |
| Any real contact-data provider | **Not verified**: no vendor integration exists; the HTTP adapter is tested against mocked responses |
| Conversion, activation or revenue impact | **Not measured**: no experiment has been run |
| CI workflow (GitHub Actions, Node 24) | First run: lint and typecheck passed; `npm test` failed on a **timeout** (the benchmark determinism test took 6.3 s against the 5 s default; 377 / 378 passed). The test now has an explicit 60 s budget; see the Actions tab for the current status |
| Vercel deployment | **Verified 2026-12-13**: https://prospectpilot-gamma.vercel.app is public (HTTP 200, no login). The `/api/status` endpoint reports the synthetic provider, no LLM, no upgrade URL and no config warnings, and `/api/events/summary` is closed (404). Smoke-tested in a browser on desktop and at 375 px mobile: search, filter editing and re-run, "Why this score?", Select top 5, and CSV export (5 rows, every row labelled `SYNTHETIC DEMO DATA`, checked on desktop). The demo CTA says there is nothing to buy; no console errors |

## Limitations

- **No real contact data and no vendor integration.**
- **In-memory state.** Events and rate limits reset on restart and aren't shared across instances or serverless invocations.
- **No accounts or real credits.** Free previews are limited per search, not per user.
- **Rule-based parser and dictionaries are English-only and finite.** The gazetteer covers about 30 countries, 40 cities and 10 regions; the industry taxonomy has 14 entries. Unknown places produce a warning; unknown industry labels on records are treated as "unknown", not as mismatches, which costs previews (see Benchmark). A real provider's industry taxonomy needs an explicit mapping.
- **Preference scope is heuristic.** "ideally X" covers X and following places or industries in a comma list; a title inside the same preference clause as a place ("ideally CFOs in Berlin") is dropped rather than made a preference.
- **Signals need provider data.** Required signals ("using HubSpot") can't be verified with the demo provider or the default HTTP contract, so such searches show leads but hold all previews until the user makes the signal a preference.
- **Retrieval budget.** The app asks providers for 40 records. If a provider ignores the filters, most ICPs won't reach 5 qualified leads (see the 40-record benchmark).
- **The build downloads Google Fonts** (`next/font/google`), so `npm run build` needs network access. `npm ci` prints an ESLint peer-dependency warning and an `allowScripts` notice for `fsevents`; neither affects the build.
- **Hand-set weights.** They should be tuned against real outcomes (replies, meetings, purchases), not against the synthetic benchmark.
- **Synthetic demo data targets the ICP on purpose**, so demo lists look better than real data would.
- **Prompt injection is mitigated, not solved.** The model can only emit filters, and users see and can edit them.

## Project structure

```
prospectpilot/
├─ src/
│  ├─ app/
│  │  ├─ page.tsx, layout.tsx, globals.css
│  │  └─ api/
│  │     ├─ search/route.ts          POST: ICP or edited filters → ranked prospects
│  │     ├─ events/route.ts          POST: client analytics events (allowlisted)
│  │     ├─ events/summary/route.ts  GET: funnel by cohort (dev, or token in prod)
│  │     └─ status/route.ts          GET: non-secret runtime config + config warnings
│  ├─ components/                    Dashboard, ResultsTable, FiltersPanel, UpgradeCta, FunnelPanel, ui
│  └─ lib/
│     ├─ config.ts                   central env parsing with safe defaults
│     ├─ filters.ts                  filter schema + sanitizeFilters (validation gate)
│     ├─ taxonomy.ts                 seniority and department vocabularies
│     ├─ text.ts, geo.ts, roles.ts, industries.ts   normalisation + matching
│     ├─ icp/                        llm.ts (Claude), heuristic.ts (rules), parse.ts
│     ├─ providers/                  types (+ cleanProspects), synthetic, http adapter, selection
│     ├─ scoring.ts                  eligibility, fit score, evidence, ranking
│     ├─ search.ts                   pipeline, deadline, relaxation, email gating
│     ├─ csv.ts                      shortlist CSV
│     ├─ events.ts                   event schema, store, cohort funnel
│     ├─ rate-limit.ts, http.ts      route helpers
│     └─ analytics-client.ts         browser tracking + session expiry
├─ tests/                            Vitest tests, benchmark harness + fixtures, Playwright e2e
├─ scripts/build-candidate-pool.mjs  regenerates the benchmark pool (fixed seed)
├─ docs/benchmark-results*.{md,json}
├─ PROMPTS.md                        development and runtime prompts
└─ .env.example
```
