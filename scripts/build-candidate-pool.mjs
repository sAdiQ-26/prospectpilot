#!/usr/bin/env node
/**
 * Builds tests/fixtures/candidate-pool.json: a FIXED, synthetic candidate pool
 * for the ICP benchmark. Run once; the output is committed so every benchmark
 * run scores the same rows.
 *
 *   node scripts/build-candidate-pool.mjs
 *
 * Each row has
 *   - display fields, shaped like a provider record (noisy title / location /
 *     industry spellings, some missing values, some band-only sizes), which is
 *     all the ranker sees; and
 *   - `truth`: structured ground-truth attributes (role key, country, city,
 *     regions, industry key, exact headcount) from which relevance labels are
 *     derived. Labels never use ProspectPilot's own parsing or matching code.
 *
 * The pool is seeded with on-target and near-miss rows for every case in
 * tests/fixtures/icp-eval.json, plus random background rows, then shuffled.
 * All people and companies are fictional (.example domains).
 */
import { readFileSync, writeFileSync } from "node:fs";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(20261213);
const pick = (xs) => xs[Math.floor(rng() * xs.length)];
const chance = (p) => rng() < p;

const ROLES = {
  ceo: { s: "c_suite", d: "executive", v: ["CEO", "Chief Executive Officer", "CEO & Managing Director"] },
  founder: { s: "c_suite", d: "executive", v: ["Founder", "Co-Founder", "Co-founder & Managing Director"] },
  cto: { s: "c_suite", d: "engineering", v: ["CTO", "Chief Technology Officer", "Chief Technical Officer"] },
  cfo: { s: "c_suite", d: "finance", v: ["CFO", "Chief Financial Officer", "Group CFO"] },
  cmo: { s: "c_suite", d: "marketing", v: ["CMO", "Chief Marketing Officer"] },
  coo: { s: "c_suite", d: "operations", v: ["COO", "Chief Operating Officer"] },
  vp_sales: { s: "vp", d: "sales", v: ["VP of Sales", "VP Sales", "Vice President, Sales", "SVP, Global Sales"] },
  head_sales: { s: "director", d: "sales", v: ["Head of Sales", "Director of Sales", "Sales Director", "Regional Sales Director"] },
  vp_marketing: { s: "vp", d: "marketing", v: ["VP Marketing", "Vice President of Marketing"] },
  head_marketing: { s: "director", d: "marketing", v: ["Head of Marketing", "Marketing Director", "Director of Demand Generation"] },
  marketing_manager: { s: "manager", d: "marketing", v: ["Marketing Manager", "Growth Marketing Manager", "Product Marketing Manager"] },
  hr_director: { s: "director", d: "hr", v: ["HR Director", "Head of People", "Director of Talent Acquisition", "People Director"] },
  recruiter: { s: "senior", d: "hr", v: ["Recruiter", "Technical Recruiter", "Senior Talent Acquisition Partner"] },
  eng_manager: { s: "manager", d: "engineering", v: ["Engineering Manager", "Software Engineering Manager"] },
  engineer: { s: "senior", d: "engineering", v: ["Software Engineer", "Senior Backend Engineer", "Full Stack Developer"] },
  sdr: { s: "entry", d: "sales", v: ["SDR", "Sales Development Representative", "Business Development Representative"] },
  ae: { s: "senior", d: "sales", v: ["Account Executive", "Senior Account Executive", "Enterprise Account Executive"] },
  head_cs: { s: "director", d: "customer_success", v: ["Head of Customer Success", "Director of Customer Success", "Customer Success Director"] },
  ops_manager: { s: "manager", d: "operations", v: ["Operations Manager", "Logistics Operations Manager"] },
  controller: { s: "manager", d: "finance", v: ["Financial Controller", "Controller", "Finance Controller"] },
};

const COUNTRIES = {
  US: { v: ["United States", "USA", "United States of America"], cities: { "San Francisco": ["San Francisco, CA", "San Francisco Bay Area"], "New York": ["New York, NY"], Austin: ["Austin, Texas"] }, r: ["North America"] },
  CA: { v: ["Canada"], cities: { Toronto: ["Toronto, ON, Canada"], Vancouver: ["Vancouver, BC"] }, r: ["North America"] },
  GB: { v: ["United Kingdom", "UK", "England"], cities: { London: ["London, UK", "Greater London"], Manchester: ["Manchester, England"] }, r: ["Europe", "EMEA"] },
  UA: { v: ["Ukraine"], cities: { Kyiv: ["Kyiv, Ukraine"] }, r: ["Europe", "EMEA"] },
  DE: { v: ["Germany", "Deutschland"], cities: { Berlin: ["Berlin, Germany", "Berlin"], Munich: ["Munich, Bavaria"], Hamburg: ["Hamburg, Germany"] }, r: ["Europe", "EMEA", "DACH"] },
  AT: { v: ["Austria"], cities: { Vienna: ["Vienna, Austria"] }, r: ["Europe", "EMEA", "DACH"] },
  CH: { v: ["Switzerland"], cities: { Zurich: ["Zurich, Switzerland"] }, r: ["Europe", "EMEA", "DACH"] },
  FR: { v: ["France"], cities: { Paris: ["Paris, Île-de-France"] }, r: ["Europe", "EMEA"] },
  NL: { v: ["Netherlands", "The Netherlands"], cities: { Amsterdam: ["Amsterdam, North Holland"] }, r: ["Europe", "EMEA"] },
  ES: { v: ["Spain"], cities: { Barcelona: ["Barcelona, Catalonia"], Madrid: ["Madrid, Spain"] }, r: ["Europe", "EMEA"] },
  IN: { v: ["India"], cities: { Bangalore: ["Bengaluru, Karnataka", "Bangalore"], Mumbai: ["Mumbai, Maharashtra"], Pune: ["Pune, India"] }, r: ["APAC"] },
  SG: { v: ["Singapore"], cities: {}, r: ["APAC"] },
  AU: { v: ["Australia"], cities: { Sydney: ["Sydney NSW", "Sydney, Australia"], Melbourne: ["Melbourne, VIC"] }, r: ["APAC"] },
  BR: { v: ["Brazil", "Brasil"], cities: { "Sao Paulo": ["São Paulo, Brazil"] }, r: ["Latin America"] },
};

const INDUSTRIES = {
  saas: ["SaaS", "Software as a Service", "B2B Software", "Computer Software"],
  fintech: ["Fintech", "Payments", "Financial Technology"],
  healthcare: ["Healthcare", "Health Tech", "Hospital & Health Care"],
  ecommerce: ["E-commerce", "Online Retail", "Retail"],
  cybersecurity: ["Cybersecurity", "Computer & Network Security"],
  logistics: ["Logistics", "Logistics & Supply Chain", "Freight"],
  agency: ["Marketing Agency", "Advertising Services", "Digital Agency"],
  staffing: ["Staffing & Recruiting", "Recruitment Agency", "Staffing"],
  manufacturing: ["Manufacturing", "Industrial Machinery Manufacturing"],
  edtech: ["EdTech", "Education Technology", "E-Learning"],
  consulting: ["Management Consulting", "Consulting"],
};

// Plausible confusions for near-miss rows.
const ROLE_CONFUSION = {
  ceo: ["founder", "coo", "cto"], founder: ["ceo", "coo"], cto: ["ceo", "eng_manager", "engineer"], cfo: ["controller", "coo"],
  cmo: ["vp_marketing", "head_marketing"], coo: ["ops_manager", "ceo"], vp_sales: ["head_sales", "ae", "vp_marketing"],
  head_sales: ["vp_sales", "ae", "head_marketing"], vp_marketing: ["head_marketing", "vp_sales"], head_marketing: ["vp_marketing", "marketing_manager", "head_sales"],
  marketing_manager: ["head_marketing", "ops_manager"], hr_director: ["recruiter", "ops_manager"], recruiter: ["hr_director", "sdr"],
  eng_manager: ["engineer", "cto"], engineer: ["eng_manager", "recruiter"], sdr: ["ae", "recruiter"], ae: ["sdr", "head_sales"],
  head_cs: ["head_sales", "ops_manager"], ops_manager: ["coo", "head_cs"], controller: ["cfo", "ops_manager"],
};
const PLACE_CONFUSION = { US: ["AU", "CA"], GB: ["UA", "FR"], DE: ["AT", "NL"], IN: ["SG"], AU: ["US", "SG"], CA: ["US"], UA: ["GB"], SG: ["IN", "AU"], FR: ["ES"], NL: ["DE"], ES: ["FR"], BR: ["ES"] };

const FIRST = ["Avery", "Jordan", "Priya", "Mateo", "Hannah", "Kenji", "Amara", "Lucas", "Sofia", "Noah", "Leila", "Ethan", "Zara", "Diego", "Mei", "Oliver", "Aisha", "Tomas", "Ingrid", "Rahul", "Chloe", "Samuel", "Nadia", "Felix", "Grace", "Omar", "Elena", "Kwame", "Isla", "Arjun", "Yara", "Bruno"];
const LAST = ["Reyes", "Okafor", "Lindqvist", "Sharma", "Novak", "Tanaka", "Dubois", "Mensah", "Kowalski", "Fischer", "Haddad", "Silva", "Morgan", "Ivanova", "Chen", "Patel", "Brennan", "Costa", "Nakamura", "Adeyemi", "Larsen", "Romero", "Weiss", "Gupta", "Hughes", "Moreau", "Kaur", "Schmidt"];
const CO_A = ["Brightpath", "Northwind", "Bluefin", "Quarry", "Lumen", "Cobalt", "Harbor", "Atlas", "Fernway", "Juniper", "Kestrel", "Meridian", "Orbit", "Pinecrest", "Silverline", "Tidal", "Vantage", "Wren"];
const CO_B = ["Labs", "Systems", "Analytics", "Cloud", "Works", "Group", "Technologies", "Partners", "Co", "Hub"];

const BANDS = [["1-10", 1, 10], ["11-50", 11, 50], ["51-200", 51, 200], ["201-500", 201, 500], ["501-1000", 501, 1000], ["1001-5000", 1001, 5000], ["5001+", 5001, Infinity]];
const bandOf = (n) => BANDS.find(([, lo, hi]) => n >= lo && n <= hi)[0];
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
function headcount(min = 2, max = 20000) {
  const lo = Math.log(Math.max(1, min));
  const hi = Math.log(Math.max(min, max));
  return Math.max(min, Math.min(max, Math.round(Math.exp(lo + rng() * (hi - lo)))));
}

const cityCountry = {};
for (const [code, c] of Object.entries(COUNTRIES)) for (const city of Object.keys(c.cities)) cityCountry[city] = code;

/** Resolve a relevance place spec to a concrete { country, city }. */
function samplePlace(places, excludePlaces = []) {
  const blocked = (country, city) => excludePlaces.some((x) => x === country || x === city || COUNTRIES[country].r.includes(x));
  for (let attempt = 0; attempt < 50; attempt++) {
    const spec = places?.length ? pick(places) : pick(Object.keys(COUNTRIES));
    let country;
    let city = null;
    if (COUNTRIES[spec]) country = spec;
    else if (cityCountry[spec]) {
      country = cityCountry[spec];
      city = spec;
    } else country = pick(Object.keys(COUNTRIES).filter((c) => COUNTRIES[c].r.includes(spec)));
    if (!city && chance(0.5)) {
      const cities = Object.keys(COUNTRIES[country].cities);
      if (cities.length) city = pick(cities);
    }
    if (!blocked(country, city)) return { country, city };
  }
  throw new Error("could not sample place");
}

let n = 0;
const usedNames = new Set();
function row({ role, country, city, industry, employees }) {
  let name;
  do name = `${pick(FIRST)} ${pick(LAST)}`;
  while (usedNames.has(name) && usedNames.size < FIRST.length * LAST.length - 1);
  usedNames.add(name);
  const company = `${pick(CO_A)} ${pick(CO_B)}`;
  const domain = `${slug(company)}.example`;
  const r = ROLES[role];
  const loc = !chance(0.04)
    ? city
      ? pick(COUNTRIES[country].cities[city])
      : pick(COUNTRIES[country].v)
    : null;
  const exact = chance(0.6);
  const hasEmail = chance(0.85);
  const showRoleFields = chance(0.5);
  n++;
  return {
    id: `pool_${String(n).padStart(4, "0")}`,
    fullName: name,
    title: pick(r.v),
    seniority: showRoleFields ? r.s : null,
    department: showRoleFields ? r.d : null,
    company,
    companyDomain: domain,
    industry: chance(0.04) ? null : pick(INDUSTRIES[industry]),
    companySize: bandOf(employees),
    employeeCount: exact ? employees : null,
    location: loc,
    technologies: null,
    email: hasEmail ? `${slug(name).replace(/-/g, ".")}@${domain}` : null,
    emailStatus: hasEmail ? (chance(0.5) ? "verified" : "unverified") : "unavailable",
    linkedinUrl: null,
    truth: {
      role,
      country,
      city,
      regions: COUNTRIES[country].r,
      industry,
      employees,
    },
  };
}

function onTarget(rel) {
  const role = rel.roles?.length ? pick(rel.roles) : pick(Object.keys(ROLES).filter((r) => !(rel.excludeRoles ?? []).includes(r)));
  const { country, city } = samplePlace(rel.places, rel.excludePlaces);
  const industry = rel.industries?.length
    ? pick(rel.industries)
    : pick(Object.keys(INDUSTRIES).filter((i) => !(rel.excludeIndustries ?? []).includes(i)));
  const [min, max] = rel.employees ?? [null, null];
  const employees = headcount(min ?? 2, max ?? 20000);
  return { role, country, city, industry, employees };
}

function nearMiss(rel) {
  const base = onTarget(rel);
  const options = ["role"];
  if (rel.places?.length) options.push("place");
  if (rel.industries?.length) options.push("industry");
  if (rel.employees) options.push("size");
  if (rel.excludeRoles?.length || rel.excludeIndustries?.length || rel.excludePlaces?.length) options.push("exclusion", "exclusion");
  const what = pick(options);
  if (what === "role") base.role = pick(ROLE_CONFUSION[base.role].filter((r) => !rel.roles?.includes(r)) .concat(["sdr"]));
  if (what === "place") {
    const conf = PLACE_CONFUSION[base.country] ?? ["US"];
    base.country = pick(conf.filter((c) => !rel.places.includes(c)).concat(["BR"]));
    base.city = null;
  }
  if (what === "industry") base.industry = pick(Object.keys(INDUSTRIES).filter((i) => !rel.industries.includes(i)));
  if (what === "size") {
    const [min, max] = rel.employees;
    base.employees = max !== null && (min === null || chance(0.5)) ? headcount(max + 1, Math.max(max + 2, max * 3)) : headcount(1, Math.max(1, (min ?? 2) - 1));
  }
  if (what === "exclusion") {
    if (rel.excludeRoles?.length) base.role = pick(rel.excludeRoles);
    else if (rel.excludeIndustries?.length) base.industry = pick(rel.excludeIndustries);
    else {
      const x = pick(rel.excludePlaces);
      if (COUNTRIES[x]) {
        base.country = x;
        base.city = null;
      } else {
        base.country = cityCountry[x];
        base.city = x;
      }
    }
  }
  return base;
}

const { cases } = JSON.parse(readFileSync(new URL("../tests/fixtures/icp-eval.json", import.meta.url), "utf8"));
const rows = [];
for (const c of cases) {
  for (let i = 0; i < 6; i++) rows.push(row(onTarget(c.relevance)));
  for (let i = 0; i < 5; i++) rows.push(row(nearMiss(c.relevance)));
}
for (let i = 0; i < 200; i++) rows.push(row(onTarget({})));

// Deterministic shuffle so "provider order" is unrelated to relevance.
for (let i = rows.length - 1; i > 0; i--) {
  const j = Math.floor(rng() * (i + 1));
  [rows[i], rows[j]] = [rows[j], rows[i]];
}

writeFileSync(
  new URL("../tests/fixtures/candidate-pool.json", import.meta.url),
  JSON.stringify({ generatedBy: "scripts/build-candidate-pool.mjs", seed: 20261213, rows }, null, 0) + "\n",
);
console.log(`wrote ${rows.length} rows`);
